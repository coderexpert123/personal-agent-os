#!/usr/bin/env node
/**
 * build_app.mjs — builds the Android app (the wrapper with live mode) on Mac, Linux or Windows.
 *
 * Without Gradle: aapt2 -> javac -> d8 -> zipalign -> apksigner, straight from the Android SDK.
 * A newcomer needs a JDK (17 or newer) and an Android SDK with build-tools and one
 * platform; Android Studio installs both.
 *
 *   node scripts/build_app.mjs --gateway https://<your-gateway-host>/
 *
 * Options:
 *   --gateway <url>     REQUIRED. Your sign-in gateway (https://<host>, no path). The app signs in with
 *                       Google through it; see docs/LIVE-MODE.md.
 *   --version <x.y.z>   version name (default 1.0.0); the version code follows from it.
 *   --family            build the family version, without phone control: same app id, key and version
 *                       code, named VoiceInbox-<x.y.z>-family.apk. Accessibility services, the
 *                       notification listener, live mode, "Hey buddy" and the dictation bubble are left out of
 *                       the manifest (and the wake engine and model out of the file), so a phone accepts a first
 *                       install from a link.
 *   --sdk <dir>         Android SDK (default: ANDROID_HOME, ANDROID_SDK_ROOT, then the usual install places).
 *   --keystore <file>   signing key (default <PA_HOME>/voice-inbox/apk/voice-inbox-release.keystore).
 *                       Made on the first build when missing; its password goes into <PA_HOME>/secrets.env
 *                       as APK_KEYSTORE_PASSWORD. Keep both: an update must be signed with the same key.
 *   --out <dir>         where the finished app is copied (default projects/voice-inbox/public/download,
 *                       so your phone can download it from your own inbox). Where several computers share the code
 *                       (a git remote named "private"), a build into that folder stops while app changes are not
 *                       committed or are still only on another computer; any other folder gives a trial app.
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
// "Hey buddy", in the full version only: the sherpa-onnx keyword spotter (Java API, its arm64 library) and its model.
const SHERPA = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/';
const KWS = 'sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01';
const WAKE_LIBS = [
  { name: 'sherpa-onnx-jvm-2.0.4.jar', url: SHERPA + 'v2.0.4/sherpa-onnx-jvm-2.0.4.jar', sha256: 'fcafcfc2f038d3b6837f6169fb1a1ff58fa67d75dc1461b0045a9f40669df899' },
  { name: 'sherpa-onnx-static-link-onnxruntime-2.0.4.aar', url: SHERPA + 'v2.0.4/sherpa-onnx-static-link-onnxruntime-2.0.4.aar', sha256: '0a8a733aeec4da28f0a22375606ee1c7d8b9c7125babd707a9a0d4e3a3975087' },
  { name: KWS + '.tar.bz2', url: SHERPA + 'kws-models/' + KWS + '.tar.bz2', sha256: 'f170013b4716e41b62b9bfd809687c207cef798ef9bc6534d524e17af9b6561a' },
];
const WAKE_MODEL = [['encoder', 'encoder.onnx'], ['decoder', 'decoder.onnx'], ['joiner', 'joiner.onnx']]
  .map(([part, as]) => [part + '-epoch-12-avg-2-chunk-16-left-64.int8.onnx', as]).concat([['tokens.txt', 'tokens.txt']]);
const WAKE_KEYWORDS = '\u2581HE Y \u2581BU D D Y :3.0 #0.05\n';

function fail(message) { console.error('build: ' + message); process.exit(1); }
function arg(name, fallback = '') {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function run(cmd, args, what, cwd) {
  // .bat tools (d8, apksigner on Windows) need a shell there; nothing here takes outside text into a shell.
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd, shell: WIN && /\.(bat|cmd)$/i.test(cmd) });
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
const family = process.argv.includes('--family');
const fullName = family ? versionName + '-family' : versionName;
const out = resolve(arg('out', join(PKG, 'public', 'download')));

// --- release gate -----------------------------------------------------------------------------------------
// App files once went to the phone without fixes that only another computer had. So where several computers
// share the code (a remote named "private", docs/release-flow.md), an app for the phones, meaning one built into the
// download folder, needs every app change committed here and brought in from there.
const APP_FILES = ['android/app', 'scripts/build_app.mjs'];
function git(...args) {
  const r = spawnSync('git', ['-C', PKG, ...args], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return r.status === 0 ? r.stdout.trimEnd() : null;
}
// Unpacked from a download instead of cloned: there is no history to compare with.
const tracked = git('ls-files', 'scripts/build_app.mjs');
const commit = tracked ? git('rev-parse', 'HEAD') : null;
const uncommitted = commit ? git('status', '--porcelain', '--', ...APP_FILES) : '';
// Git itself may not run here: then the remote is looked up in its file, and the failing fetch below stops the release.
function namesPrivate() {
  try { return readFileSync(join(PKG, '..', '..', '.git', 'config'), 'utf8').includes('[remote "private"]'); } catch { return false; }
}
const shared = tracked === null ? namesPrivate() : tracked !== '' && git('remote', 'get-url', 'private') !== null;
const missing = [];
if (shared) {
  if (uncommitted !== '') missing.push('Not committed yet:\n' + (uncommitted ?? 'could not be read'));
  // Every branch, and none that was deleted there: a computer that is gone must not hold up releases for ever.
  if (git('fetch', '--quiet', '--no-tags', '--prune', 'private', '+refs/heads/*:refs/remotes/private/*') === null) missing.push('Your other computers could not be asked for their latest changes ("git fetch private" failed).');
  for (const ref of (git('for-each-ref', '--format=%(refname)', 'refs/remotes/private/') || '').split('\n')) {
    const name = (/^refs\/remotes\/private\/([^/]+)$/.exec(ref) || [])[1];
    if (!name || name === 'HEAD') continue;
    const there = git('log', '--cherry-pick', '--right-only', '--no-merges', '--format=%h %s', 'HEAD...' + ref, '--', ...APP_FILES);
    if (there !== '') missing.push('Only on "' + name + '" so far (bring it in with "pa update --from peers"):\n' + (there ?? 'could not be read'));
  }
}
if (missing.length) {
  const text = 'the app code is not ready for a release.\n' + missing.join('\n');
  if (out === join(PKG, 'public', 'download')) fail(text + '\nFor a trial app pass --out <another folder>.');
  console.warn('build: ' + text);
}
// The name says it too: a trial app built elsewhere is easily copied into the download folder by hand.
const fileName = 'VoiceInbox-' + fullName + (missing.length ? '-trial' : '') + '.apk';

// --- family manifest --------------------------------------------------------------------------------------
// What the family version leaves out. Each must be in the source manifest exactly once.
const FAMILY_REMOVES = [
  ...['.LiveMedia', '.DictationAccessibilityService', '.TouchBackupService', '.LiveModeService', '.DictationService', '.WakeService'].map((n) => ['service', n]),
  ['activity', '.LiveModeActivity'],
  ['activity', '.WakeStartActivity'],
  ['activity', '.AssistActivity'],
  ['receiver', '.PhoneControlReceiver'],
  ['meta-data', 'android.app.shortcuts'],
  ...['SYSTEM_ALERT_WINDOW', 'WRITE_SECURE_SETTINGS', 'FOREGROUND_SERVICE_MICROPHONE'].map((n) => ['uses-permission', 'android.permission.' + n]),
];
const FORBIDDEN = ['BIND_ACCESSIBILITY_SERVICE', 'BIND_NOTIFICATION_LISTENER_SERVICE'];
function familyManifest(xml) {
  // Comments go first, so that nothing is matched (or counted) inside one.
  let text = xml.replace(/<!--[\s\S]*?-->/g, '');
  const attrs = '(?:[^<>"]|"[^"]*")*?';
  for (const [tag, name] of FAMILY_REMOVES) {
    const element = new RegExp('<' + tag + '(?=\\s)' + attrs + '\\sandroid:name="' + name.replace(/\./g, '\\.') + '"' + attrs +
      '(?:/>|>[\\s\\S]*?</' + tag + '>)', 'g');
    const found = text.match(element) || [];
    if (found.length !== 1) fail('--family: expected ' + tag + ' ' + name + ' once in AndroidManifest.xml, found ' + found.length);
    text = text.replace(element, '');
  }
  for (const word of FORBIDDEN) if (text.includes(word)) fail('--family: the manifest still declares ' + word);
  return text;
}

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
async function fetchLibs(libs) {
  const dir = join(homedir(), '.cache', 'vi-android-libs');
  mkdirSync(dir, { recursive: true });
  for (const lib of libs) {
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
  return libs.map((l) => join(dir, l.name));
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
const [okhttp, okio] = await fetchLibs(LIBS);
// The family version compiles against the engine's Java API and carries none of it.
const [sherpaJar, sherpaAar, kwsTar] = await fetchLibs(family ? WAKE_LIBS.slice(0, 1) : WAKE_LIBS);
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
const fullManifest = manifestXml.slice(0, at) + filter + manifestXml.slice(at);
writeFileSync(manifest, family ? familyManifest(fullManifest) : fullManifest);

console.log('SDK          ' + sdk + '\nbuild-tools  ' + bt + '\nandroid.jar  ' + platform + '\njavac        ' + javac + '\ngateway      ' + gw.origin);
const resZip = join(build, 'res.zip'), configZip = join(build, 'res-config.zip'), unsigned = join(build, 'app-unsigned.apk');
const aligned = join(build, 'app-aligned.apk'), classesJar = join(build, 'classes.jar'), apk = join(build, fileName);
run(aapt2, ['compile', '--dir', join(src, 'res'), '-o', resZip], 'aapt2 compile');
run(aapt2, ['compile', '--dir', join(build, 'res-config'), '-o', configZip], 'aapt2 compile (config)');
// The engine's library and the model, taken out of the pinned downloads.
const wake = join(build, 'wake'), assets = join(build, 'assets'), wakeLib = join(wake, 'apk');
mkdirSync(assets);
// Which code is in this file, readable from the file itself: unzip -p <app>.apk assets/build.json
writeFileSync(join(assets, 'build.json'), JSON.stringify({ commit, uncommitted: uncommitted !== '', builtAt: new Date().toISOString() }) + '\n');
if (!family) {
  const aar = join(wake, 'aar'), model = join(wake, 'model');
  for (const d of [aar, model, join(assets, 'wake'), join(wakeLib, 'lib', 'arm64-v8a')]) mkdirSync(d, { recursive: true });
  const so = 'jni/arm64-v8a/libsherpa-onnx-jni.so';
  run(jar, ['xf', sherpaAar, so], 'unpacking the wake engine', aar);
  copyFileSync(join(aar, so), join(wakeLib, 'lib', 'arm64-v8a', 'libsherpa-onnx-jni.so'));
  run('tar', ['-xjf', kwsTar, ...WAKE_MODEL.map(([file]) => KWS + '/' + file)], 'unpacking the wake model', model);
  for (const [file, as] of WAKE_MODEL) copyFileSync(join(model, KWS, file), join(assets, 'wake', as));
  writeFileSync(join(assets, 'wake', 'keywords.txt'), WAKE_KEYWORDS);
}

run(aapt2, ['link', '-o', unsigned, '-I', platform, '--manifest', manifest, '-R', resZip, '-R', configZip, '--java', gen, '--auto-add-overlay',
  '--min-sdk-version', '26', '--target-sdk-version', '34', '--version-code', String(versionCode), '--version-name', fullName, '-A', assets, ...(family ? [] : ['-0', 'onnx'])], 'aapt2 link');
const pkgDir = join(gen, 'com', 'personalagentos', 'voiceinbox');
mkdirSync(pkgDir, { recursive: true });
writeFileSync(join(pkgDir, 'BuildConfig.java'), 'package com.personalagentos.voiceinbox;\n\npublic final class BuildConfig {\n  public static final String VERSION_NAME = "' +
  fullName + '";\n  public static final int VERSION_CODE = ' + versionCode + ';\n}\n');
const sources = [];
(function walk(d) { for (const e of readdirSync(d)) { const p = join(d, e); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.java')) sources.push(p); } })(join(src, 'java'));
sources.push(join(pkgDir, 'R.java'), join(pkgDir, 'BuildConfig.java'));
const list = join(build, 'sources.txt');
writeFileSync(list, sources.map((s) => '"' + s.replace(/\\/g, '/') + '"').join('\n'));
const sep = WIN ? ';' : ':';
// --release 8 needs no bootclasspath warning dance; android.jar still has to come first.
run(javac, ['-encoding', 'UTF-8', '-source', '8', '-target', '8', '-nowarn', '-bootclasspath', platform, '-classpath', okhttp + sep + okio + sep + sherpaJar, '-d', classes, '@' + list], 'javac');
run(jar, ['cf', classesJar, '-C', classes, '.'], 'jar');
run(d8, ['--release', '--lib', platform, '--min-api', '26', '--output', dex, classesJar, okhttp, okio, ...(family ? [] : [sherpaJar])], 'd8');
run(jar, ['uMf', unsigned, '-C', dex, 'classes.dex'], 'adding classes.dex');
if (!family) run(jar, ['uMf', unsigned, '-C', wakeLib, 'lib'], 'adding the wake engine');
run(zipalign, ['-f', '-p', '4', unsigned, aligned], 'zipalign');
run(apksigner, ['sign', '--ks', keystore, '--ks-key-alias', 'voiceinbox', '--ks-pass', 'env:APK_KS_PASS', '--key-pass', 'env:APK_KS_PASS', '--out', apk, aligned].map(String), 'apksigner sign');
run(apksigner, ['verify', apk], 'apksigner verify');
if (family) {
  // Read back from the signed file itself: what a phone will be asked to install.
  const tree = output(aapt2, ['dump', 'xmltree', '--file', 'AndroidManifest.xml', apk]);
  if (!tree) fail('--family: could not read the manifest back from ' + apk);
  for (const word of FORBIDDEN) if (tree.includes(word)) fail('--family: ' + apk + ' declares ' + word);
}

mkdirSync(out, { recursive: true });
copyFileSync(apk, join(out, fileName));
const certs = output(apksigner, ['verify', '--print-certs', apk]);
const fp = (/SHA-256 digest:\s*([0-9a-f]{64})/i.exec(certs) || [])[1] || '';
const colon = fp.toUpperCase().match(/../g)?.join(':') ?? '';
console.log('\nBuilt      ' + apk + '\nCopied to  ' + join(out, fileName) + '\nApp SHA-256 ' + sha256(apk));
console.log('Signing fingerprint (give it to the gateway: gateway_setup.mjs deploy --app-cert ...):\n  ' + colon);
