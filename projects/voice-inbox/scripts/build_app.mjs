#!/usr/bin/env node
/**
 * build_app.mjs — builds the Android app (the wrapper with live mode) on Mac, Linux or Windows.
 *
 * The same steps as android/build.ps1, without PowerShell or Gradle:
 * aapt2 -> javac -> d8 -> zipalign -> apksigner, straight from the Android SDK.
 * A newcomer needs a JDK (17 or newer) and an Android SDK with build-tools and one
 * platform; Android Studio installs both.
 *
 *   node scripts/build_app.mjs --gateway https://<your-gateway-host>/
 *
 * Options:
 *   --gateway <url>     REQUIRED. Your sign-in gateway (https://<host>, no path). The app signs in with
 *                       Google through it; see docs/LIVE-MODE.md.
 *   --version <x.y.z>   version name (default 1.0.0); the version code follows from it.
 *   --sdk <dir>         Android SDK (default: ANDROID_HOME, ANDROID_SDK_ROOT, then the usual install places).
 *   --keystore <file>   signing key (default <PA_HOME>/voice-inbox/apk/voice-inbox-release.keystore).
 *                       Made on the first build when missing; its password goes into <PA_HOME>/secrets.env
 *                       as APK_KEYSTORE_PASSWORD. Keep both: an update must be signed with the same key.
 *   --out <dir>         where the finished app is copied (default projects/voice-inbox/public/download,
 *                       so your phone can download it from your own inbox).
 *
 * Prints the signing fingerprint at the end: the gateway needs it (gateway_setup.mjs deploy --app-cert).
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, createWriteStream } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WIN = process.platform === 'win32';
const PKG = dirname(dirname(fileURLToPath(import.meta.url)));
const ANDROID = join(PKG, 'android');
const LIBS = [
  { name: 'okhttp-3.12.13.jar', url: 'https://repo1.maven.org/maven2/com/squareup/okhttp3/okhttp/3.12.13/okhttp-3.12.13.jar', sha256: '508234e024ef7e270ab1a6d5b356f5b98e786511239ca986d684fd1e2cf7bc82' },
  { name: 'okio-1.17.6.jar', url: 'https://repo1.maven.org/maven2/com/squareup/okio/okio/1.17.6/okio-1.17.6.jar', sha256: '8e88b055523cc80613dfb844d598740e10ada62f4bd98304cdd140c5854cc3b6' },
];

function fail(message) { console.error('build: ' + message); process.exit(1); }
function arg(name, fallback = '') {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function run(cmd, args, what) {
  // .bat tools (d8, apksigner on Windows) need a shell there; nothing here takes outside text into a shell.
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: WIN && /\.(bat|cmd)$/i.test(cmd) });
  if (r.status !== 0) fail(what + ' failed' + (r.error ? ': ' + r.error.message : ''));
}
function output(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell: WIN && /\.(bat|cmd)$/i.test(cmd) });
  return r.status === 0 ? r.stdout : '';
}
function paHome() { return process.env.PA_HOME || join(homedir(), '.pa'); }
function sha256(path) { return createHash('sha256').update(readFileSync(path)).digest('hex'); }

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\*\n?/, '').replace(/^ \* ?/gm, ''));
  process.exit(0);
}

// --- inputs -----------------------------------------------------------------------------------------------
const gateway = arg('gateway');
let gw;
try { gw = new URL(gateway); } catch { /* checked below */ }
if (!gw || gw.protocol !== 'https:' || (gw.pathname !== '/' && gw.pathname !== '') || gw.search || gw.hash) {
  fail('--gateway must be https://<host> with no path (see docs/LIVE-MODE.md, step 5)');
}
const versionName = arg('version', '1.0.0');
const vn = /^(\d+)\.(\d+)\.(\d+)$/.exec(versionName);
if (!vn) fail('--version must look like 1.0.0');
const versionCode = Number(vn[1]) * 10000 + Number(vn[2]) * 100 + Number(vn[3]);

// --- tools ------------------------------------------------------------------------------------------------
function javaTool(name) {
  const exe = WIN ? name + '.exe' : name;
  const places = [];
  if (process.env.JAVA_HOME) places.push(join(process.env.JAVA_HOME, 'bin', exe));
  if (process.platform === 'darwin') {
    places.push('/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/' + name);
    const home = output('/usr/libexec/java_home', []).trim();
    if (home) places.push(join(home, 'bin', name));
  }
  if (process.platform === 'linux') places.push(join(homedir(), 'android-studio', 'jbr', 'bin', name), '/opt/android-studio/jbr/bin/' + name);
  if (WIN) places.push('C:\\Program Files\\Android\\Android Studio\\jbr\\bin\\' + exe);
  for (const p of places) if (existsSync(p)) return p;
  // A bare name on PATH only counts when it runs: macOS has a javac stub that only asks to install Java.
  const onPath = output(WIN ? 'where' : 'which', [name]).split(/\r?\n/)[0].trim();
  if (onPath && name !== 'keytool' && name !== 'jar' && spawnSync(onPath, ['-version'], { encoding: 'utf8' }).status === 0) return onPath;
  if (onPath && (name === 'keytool' || name === 'jar') && spawnSync(onPath, name === 'jar' ? ['--version'] : ['-help'], { encoding: 'utf8' }).status === 0) return onPath;
  fail('no ' + name + ' found: install Android Studio or a JDK 17+, or set JAVA_HOME');
}
function findSdk() {
  const places = [arg('sdk'), process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT,
    join(homedir(), 'Library', 'Android', 'sdk'), join(homedir(), 'Android', 'Sdk'),
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : ''].filter(Boolean);
  for (const p of places) if (existsSync(join(p, 'build-tools')) && existsSync(join(p, 'platforms'))) return resolve(p);
  fail('no Android SDK found: install Android Studio, or pass --sdk <dir>, or set ANDROID_HOME');
}
const sdk = findSdk();
const tool = (dir, name, winExt) => join(dir, WIN ? name + winExt : name);
const bt = readdirSync(join(sdk, 'build-tools')).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  .map((d) => join(sdk, 'build-tools', d)).find((d) => existsSync(tool(d, 'aapt2', '.exe')));
if (!bt) fail('no build-tools with aapt2 under ' + sdk + ' (install them with the SDK Manager)');
const platform = ['android-36', 'android-35', 'android-34', ...readdirSync(join(sdk, 'platforms')).sort().reverse()]
  .map((p) => join(sdk, 'platforms', p, 'android.jar')).find((p) => existsSync(p));
if (!platform) fail('no Android platform under ' + sdk + '/platforms (install one with the SDK Manager)');
const aapt2 = tool(bt, 'aapt2', '.exe');
const d8 = tool(bt, 'd8', '.bat');
const zipalign = tool(bt, 'zipalign', '.exe');
const apksigner = tool(bt, 'apksigner', '.bat');
const javac = javaTool('javac');
const jar = javaTool('jar');
const keytool = javaTool('keytool');

// --- libraries (pinned) -----------------------------------------------------------------------------------
async function fetchLibs() {
  const dir = join(homedir(), '.cache', 'vi-android-libs');
  mkdirSync(dir, { recursive: true });
  for (const lib of LIBS) {
    const path = join(dir, lib.name);
    if (existsSync(path) && sha256(path) === lib.sha256) continue;
    const res = await fetch(lib.url);
    if (!res.ok) fail('could not download ' + lib.name + ' (' + res.status + ')');
    const tmp = path + '.download';
    writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
    if (sha256(tmp) !== lib.sha256) { rmSync(tmp, { force: true }); fail(lib.name + ' does not match its pinned SHA-256; refusing to build'); }
    copyFileSync(tmp, path); rmSync(tmp, { force: true });
    console.log('fetched ' + lib.name);
  }
  return LIBS.map((l) => join(dir, l.name));
}

// --- signing key ------------------------------------------------------------------------------------------
function readSecret(key) {
  if (process.env[key]) return process.env[key];
  const file = join(paHome(), 'secrets.env');
  if (!existsSync(file)) return '';
  const line = readFileSync(file, 'utf8').split(/\r?\n/).find((l) => l.startsWith(key + '='));
  return line ? line.slice(key.length + 1).trim().replace(/^['"]|['"]$/g, '') : '';
}
function signingKey() {
  const keystore = arg('keystore', join(paHome(), 'voice-inbox', 'apk', 'voice-inbox-release.keystore'));
  let password = readSecret('APK_KEYSTORE_PASSWORD');
  if (!existsSync(keystore)) {
    if (!password) {
      password = randomBytes(18).toString('base64url');
      mkdirSync(paHome(), { recursive: true });
      appendFileSync(join(paHome(), 'secrets.env'), '\nAPK_KEYSTORE_PASSWORD=' + password + '\n', { mode: 0o600 });
    }
    mkdirSync(dirname(keystore), { recursive: true });
    run(keytool, ['-genkeypair', '-keystore', keystore, '-alias', 'voiceinbox', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000',
      '-storepass', password, '-keypass', password, '-dname', 'CN=Personal Agent OS app'], 'making the signing key');
    console.log('made a new signing key: ' + keystore + ' (password saved in ' + join(paHome(), 'secrets.env') + ')');
  }
  if (!password) fail('no password for ' + keystore + ': set APK_KEYSTORE_PASSWORD or add it to ' + join(paHome(), 'secrets.env'));
  return { keystore, password };
}

// --- build ------------------------------------------------------------------------------------------------
const [okhttp, okio] = await fetchLibs();
const { keystore, password } = signingKey();
process.env.APK_KS_PASS = password;
const build = join(ANDROID, 'build', 'apk');
rmSync(build, { recursive: true, force: true });
const gen = join(build, 'gen'), classes = join(build, 'classes'), dex = join(build, 'dex'), configRes = join(build, 'res-config', 'values');
for (const d of [gen, classes, dex, configRes]) mkdirSync(d, { recursive: true });

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const host = gw.host;
writeFileSync(join(configRes, 'config.xml'), '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n  <string name="gateway_url">' + esc(gw.origin + '/') +
  '</string>\n  <string name="legacy_inbox_url"></string>\n</resources>\n');

// The sign-in comes back to https://<gateway>/app/... and must open the app, so the manifest claims that path.
const src = join(ANDROID, 'app', 'src', 'main');
const manifestXml = readFileSync(join(src, 'AndroidManifest.xml'), 'utf8');
const marker = manifestXml.indexOf('android.intent.category.LAUNCHER" />');
const close = marker < 0 ? -1 : manifestXml.indexOf('</intent-filter>', marker);
if (close < 0) fail('could not find the launcher entry in AndroidManifest.xml');
const at = close + '</intent-filter>'.length;
const filter = '\n      <intent-filter android:autoVerify="true">\n        <action android:name="android.intent.action.VIEW" />\n' +
  '        <category android:name="android.intent.category.DEFAULT" />\n        <category android:name="android.intent.category.BROWSABLE" />\n' +
  '        <data android:scheme="https" android:host="' + esc(host) + '" android:pathPrefix="/app/" />\n      </intent-filter>';
const manifest = join(build, 'AndroidManifest.xml');
writeFileSync(manifest, manifestXml.slice(0, at) + filter + manifestXml.slice(at));

console.log('SDK          ' + sdk + '\nbuild-tools  ' + bt + '\nandroid.jar  ' + platform + '\njavac        ' + javac + '\ngateway      ' + gw.origin);
const resZip = join(build, 'res.zip'), configZip = join(build, 'res-config.zip'), unsigned = join(build, 'app-unsigned.apk');
const aligned = join(build, 'app-aligned.apk'), classesJar = join(build, 'classes.jar'), apk = join(build, 'VoiceInbox-' + versionName + '.apk');
run(aapt2, ['compile', '--dir', join(src, 'res'), '-o', resZip], 'aapt2 compile');
run(aapt2, ['compile', '--dir', join(build, 'res-config'), '-o', configZip], 'aapt2 compile (config)');
run(aapt2, ['link', '-o', unsigned, '-I', platform, '--manifest', manifest, '-R', resZip, '-R', configZip, '--java', gen, '--auto-add-overlay',
  '--min-sdk-version', '26', '--target-sdk-version', '34', '--version-code', String(versionCode), '--version-name', versionName], 'aapt2 link');
const pkgDir = join(gen, 'com', 'personalagentos', 'voiceinbox');
mkdirSync(pkgDir, { recursive: true });
writeFileSync(join(pkgDir, 'BuildConfig.java'), 'package com.personalagentos.voiceinbox;\n\npublic final class BuildConfig {\n  public static final String VERSION_NAME = "' +
  versionName + '";\n  public static final int VERSION_CODE = ' + versionCode + ';\n}\n');
const sources = [];
(function walk(d) { for (const e of readdirSync(d)) { const p = join(d, e); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.java')) sources.push(p); } })(join(src, 'java'));
sources.push(join(pkgDir, 'R.java'), join(pkgDir, 'BuildConfig.java'));
const list = join(build, 'sources.txt');
writeFileSync(list, sources.map((s) => '"' + s.replace(/\\/g, '/') + '"').join('\n'));
const sep = WIN ? ';' : ':';
// --release 8 needs no bootclasspath warning dance; android.jar still has to come first.
run(javac, ['-encoding', 'UTF-8', '-source', '8', '-target', '8', '-nowarn', '-bootclasspath', platform, '-classpath', okhttp + sep + okio, '-d', classes, '@' + list], 'javac');
run(jar, ['cf', classesJar, '-C', classes, '.'], 'jar');
run(d8, ['--release', '--lib', platform, '--min-api', '26', '--output', dex, classesJar, okhttp, okio], 'd8');
run(jar, ['uMf', unsigned, '-C', dex, 'classes.dex'], 'adding classes.dex');
run(zipalign, ['-f', '-p', '4', unsigned, aligned], 'zipalign');
run(apksigner, ['sign', '--ks', keystore, '--ks-key-alias', 'voiceinbox', '--ks-pass', 'env:APK_KS_PASS', '--key-pass', 'env:APK_KS_PASS', '--out', apk, aligned].map(String), 'apksigner sign');
run(apksigner, ['verify', apk], 'apksigner verify');

const out = arg('out', join(PKG, 'public', 'download'));
mkdirSync(out, { recursive: true });
copyFileSync(apk, join(out, 'VoiceInbox-' + versionName + '.apk'));
const certs = output(apksigner, ['verify', '--print-certs', apk]);
const fp = (/SHA-256 digest:\s*([0-9a-f]{64})/i.exec(certs) || [])[1] || '';
const colon = fp.toUpperCase().match(/../g)?.join(':') ?? '';
console.log('\nBuilt      ' + apk + '\nCopied to  ' + join(out, 'VoiceInbox-' + versionName + '.apk') + '\nApp SHA-256 ' + sha256(apk));
console.log('Signing fingerprint (give it to the gateway: gateway_setup.mjs deploy --app-cert ...):\n  ' + colon);
