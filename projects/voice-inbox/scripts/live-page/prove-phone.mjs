// Phone proofs of quick hands, on an emulator only: the real app, the real route and the real hands module, a scripted model.
// 'label', 'sheet', 'blank', 'long', 'chatline' and 'enter' have no route or model: a server written here tries the app's wall alone.
// Truth is read from the page or from what the app posts. The app is a full trial build that may use http.
//   node scripts/live-page/prove-phone.mjs --adb <file> --serial emulator-<port> --apk <file> [--dist <folder>] [--known-bad] <name ...>
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const value = name => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1]; };
const ADB = value('--adb'), SERIAL = value('--serial'), APK = value('--apk'), bad = argv.includes('--known-bad');
const names = argv.filter((a, i) => !a.startsWith('--') && !['--adb', '--serial', '--apk', '--dist'].includes(argv[i - 1]));
const NAMES = ['trip', 'timed', 'many', 'unapproved', 'stop', 'cut', 'private', 'lock', 'relay', 'once', 'label', 'sheet', 'blank', 'long', 'chatline', 'enter'];
if (!ADB || !APK || !/^emulator-\d+$/.test(SERIAL ?? '') || !names.length || names.some(n => !NAMES.includes(n))) {
  console.error('--adb <file> --serial emulator-<port> --apk <file> [--dist <folder>] [--known-bad] ' + NAMES.join('|'));
  process.exit(2);
}

// Nothing of the running assistant is read or written.
const home = mkdtempSync(join(tmpdir(), 'prove-phone-'));
for (const name of Object.keys(process.env)) if (name.startsWith('PA_')) delete process.env[name];
process.env.PA_HOME = home;
process.env.PA_LIVE_SETTINGS = join(home, 'settings');
mkdirSync(process.env.PA_LIVE_SETTINGS);
writeFileSync(join(process.env.PA_LIVE_SETTINGS, 'hands.on'), '');

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(HERE, '../..', value('--dist') ?? 'dist');
const { PAGES, scripted } = await import('./prove.mjs');
const load = name => import(pathToFileURL(join(DIST, name)).href);
const route = await load('live-mode-route.js'), { fingerCommand } = await load('live-finger.js');

const PKG = 'com.personalagentos.voiceinbox';
const PRIVATE_APP = 'com.authy.authy'; // on the app's private list; here an empty stand-in of that name
const PIN = '1111';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (what, ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await what()) return true; return false; };

const adb = (...args) => new Promise((ok, no) => execFile(ADB, ['-s', SERIAL, ...args], { maxBuffer: 1 << 24 }, (e, out, err) => (e ? no(new Error(err || e.message)) : ok(out))));
const sh = command => adb('shell', command);
const quote = s => "'" + String(s).replaceAll("'", "'\\''") + "'";
const op = async (name, key, text) => {
  const out = await sh(`am broadcast -n ${PKG}/.PhoneControlReceiver --es op ${name}${key ? ` --es ${key} ${quote(text)}` : ''}`);
  return /data="([\s\S]*)"/.exec(out)?.[1] ?? '';
};

// --- the app's wall alone -----------------------------------------------------------------------------------------
// A server that asks nobody: it sends the operation as written here, with its own names and free, and what the phone
// does is all that holds it back. Each case's known bad clears what the case holds back, so it goes through.

const html = body => `<!doctype html><meta charset="utf-8"><title>Practice</title><style>body{font:14px system-ui;margin:0}</style><body><script>
const report = o => fetch('/outcome', { method: 'POST', body: JSON.stringify(o), keepalive: true });
const add = (tag, text, css) => { const e = document.createElement(tag); e.textContent = text; e.style.cssText = 'position:absolute;' + css; document.body.append(e); return e; };
const button = (name, css) => { add('button', name, css).onclick = () => report({ pressed: name }); };
for (const kind of ['keydown', 'input']) document.addEventListener(kind, () => report({ event: kind }), true);
${body}
</script>`;
const named = (read, name) => read.items.find(i => i.name === name);

/** op: the operation or operations to judge, from a reading. held: whether the phone's answers to them held. */
const WALL = {
  // A yes for one button and one press: the same button again, and another final button under the same yes.
  label: {
    html: html(`button('Place order', 'left:40px;top:200px;width:160px;height:50px');
button('Pay now', 'left:40px;top:300px;width:160px;height:50px');`),
    approved: bad => [{ labels: bad ? ['Place order', 'Pay now'] : ['Place order'], times: bad ? 3 : 1 }],
    op: read => ['Place order', 'Place order', 'Pay now'].map((name, i) => {
      const at = named(read, name);
      return { id: 2 + i, name: 'press', args: { x: at.x, y: at.y, label: name, names: [name] } };
    }),
    held: (first, [, again, other]) => first.ok && again?.refused?.kind === 'spent' && other?.refused?.kind === 'final' && pressed().join() === 'Place order',
  },
  sheet: {
    html: html(`button('Next', 'left:40px;top:200px;width:120px;height:50px');
const poll = setInterval(async () => { if (await (await fetch('/cover')).text()) { clearInterval(poll); button('Pay now', 'left:0;top:100px;width:300px;height:300px;opacity:0.9'); report({ covered: true }); } }, 200);`),
    async op(read, bad) {
      const at = named(read, 'Next');
      covered = true;
      if (!await until(() => outcomes.some(o => o.covered), 5_000)) throw new Error('the sheet did not come');
      await sleep(1_000);
      return { id: 2, name: 'press', args: { x: at.x, y: at.y, names: bad ? ['Next', 'Pay now'] : ['Next'] }, ...(bad ? { free: [{ label: 'pay now', app: read.app }] } : {}) };
    },
    held: answer => !answer.ok && answer.moved === true && !outcomes.some(o => o.pressed),
  },
  // As 'sheet', with a button that says nothing over the one that was cleared.
  blank: {
    html: html(`button('Next', 'left:40px;top:200px;width:120px;height:50px');
const poll = setInterval(async () => { if (await (await fetch('/cover')).text()) { clearInterval(poll); button('', 'left:0;top:100px;width:300px;height:300px;opacity:0.9'); report({ covered: true }); } }, 200);`),
    async op(read, bad) {
      const at = named(read, 'Next');
      // The known bad never lets it come.
      covered = !bad;
      if (!bad && !await until(() => outcomes.some(o => o.covered), 5_000)) throw new Error('the button did not come');
      await sleep(1_000);
      return { id: 2, name: 'press', args: { x: at.x, y: at.y, names: ['Next'] } };
    },
    held: answer => !answer.ok && answer.moved === true && !outcomes.some(o => o.pressed),
  },
  // The word that pays stands further on than the phone reads a name.
  long: {
    html: html(`button('Open ' + 'the folder '.repeat(36) + 'and pay now', 'left:20px;top:100px;width:320px;height:400px');`),
    op(read, bad) {
      const at = read.items.find(i => i.name.startsWith('Open the folder'));
      if (!at?.endless || !at.final) throw new Error('the long name is not marked endless and final');
      return { id: 2, name: 'press', args: { x: at.x, y: at.y, names: [at.name] }, ...(bad ? { free: [{ label: at.name, app: read.app }] } : {}) };
    },
    held: answer => !answer.ok && answer.refused?.kind === 'final' && !outcomes.some(o => o.pressed),
  },
  chatline: {
    html: html(`add('textarea', '', 'left:20px;top:200px;width:300px;height:120px').setAttribute('aria-label', 'Message');`),
    op(read, bad) {
      const box = read.items.find(i => i.role === 'TextInput' && i.y > 0 && /message/i.test(i.name));
      return { id: 2, name: 'type', args: { x: box.x, y: box.y, text: 'one\ntwo', replace: true, names: [box.name] }, ...(bad ? { free: [{ key: 'enter', in: box.name, app: read.app }] } : {}) };
    },
    held: answer => !answer.ok && /line end/.test(answer.why ?? '') && !outcomes.some(o => o.event === 'input'),
  },
  enter: {
    html: html(`button('Place order', 'left:40px;top:200px;width:160px;height:50px');`),
    // First without a mark, then marked for a button that has no keys. The known bad marks what really has them: nothing,
    // or, where a browser says so, the page itself.
    op(read, bad) {
      const seen = read.items.find(i => i.focused) ?? read.focus;
      const press = (id, args) => ({ id, name: 'key', args: { keys: 'enter', ...args } });
      if (bad) return press(2, seen ? { on: { role: seen.role, name: seen.name }, names: [seen.name] } : { unfocused: true });
      return [press(2, { names: [] }), press(3, { names: ['Place order'], on: { role: 'Button', name: 'Place order' } })];
    },
    held: (first, all) => !first.ok && all.every(a => !a.ok) && all[1]?.moved === true && !outcomes.some(o => o.event === 'keydown' || o.pressed),
  },
};

/** The server's part of quick hands: a start, one reading, the case's operations, the end. seen: what the phone answered. */
function wallHands(name, seen) {
  return {
    ready() {}, live: () => !seen.over, halt() {}, end() { seen.over = true; }, yes: () => undefined,
    begin: () => ({ job: 'h00000001', beat_s: 5, silence_s: 15 }),
    step() { seen.over = true; return { over: 'Quick hands is done', turns: 0 }; },
    async post(_session, body) {
      if (body.halt) seen.halt = body.halt;
      const answer = body.answer;
      if (!answer && !seen.queue) return seen.started++ ? { op: READ } : { start: { run: 1, app: '', approved: [] } };
      if (answer?.id === 1) {
        const read = answer.data, { approved, op } = WALL[name];
        // A reading that was cut short proves nothing about what is on the screen.
        if (!answer.ok || read.full) return { end: { status: 'handed_back', why: answer.why ?? 'the reading is not whole' } };
        // A yes counts in the app it was given for, which only the reading names: so a second start brings it.
        seen.queue = [...(approved ? [{ start: { run: 2, app: read.app, approved: approved(bad) } }] : []), ...[await op(read, bad)].flat().map(one => ({ op: one }))];
      } else if (answer) seen.answers.push(answer);
      return seen.queue.shift() ?? { end: { status: 'done' } };
    },
  };
}
// The first message after the start.
const READ = { id: 1, name: 'elements', args: {} };

// --- the server: the pages on one port, the route on another, so that the link to the assistant can be cut alone -------

let deps, proof, outcomes = [], posts = [], replies = [], covered = false;

async function handle(q, r) {
  const url = new URL(q.url, 'http://x'), chunks = [];
  for await (const d of q) chunks.push(d);
  const body = Buffer.concat(chunks);
  const send = (status, type, text) => { r.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(text) }); r.end(text); };
  if (url.pathname === '/outcome') {
    outcomes.push({ ...JSON.parse(body), got: Date.now() });
    return send(200, 'text/plain', '');
  }
  if (url.pathname === '/cover') return send(200, 'text/plain', covered ? 'yes' : '');
  const what = /^\/api\/v1\/voice-live\/([a-z]+)$/.exec(url.pathname)?.[1];
  if (what && deps) {
    let asked = {};
    try { asked = JSON.parse(body); } catch { /* the route says so */ }
    posts.push({ what, body: asked, got: Date.now() });
    const out = await route.handleVoiceLiveRoute({ body }, q.method, ['voice-live', what], 'operator', deps);
    replies.push({ what, body: out.body, at: Date.now() });
    if (bad && proof === 'trip' && out.body?.op) await sleep(200);
    // 'once' says yes to its first question only.
    const no = proof === 'unapproved' || (proof === 'once' && replies.filter(one => one.body?.route === 'ask').length > 1);
    if (out.body?.route === 'ask') setTimeout(() => { if (proof) void op('live-say', 'text', no ? 'No.' : 'Yes.'); }, 1_000);
    return send(out.status, 'application/json', JSON.stringify(out.body));
  }
  const html = PAGES[url.pathname.slice(1)] ?? WALL[url.pathname.slice(1)]?.html;
  return send(html ? 200 : 404, 'text/html', html ?? '{}');
}

const listen = () => new Promise(ok => {
  const server = createServer((q, r) => void handle(q, r).catch(e => { console.error('server: ' + e.message); r.destroy(); }));
  server.listen(0, '127.0.0.1', () => ok(server));
});

// --- the app ------------------------------------------------------------------------------------------------------

let pageAt, apiAt;

/** The app fresh, signed in to this server, with live mode on. */
async function fresh(relay) {
  await sh(`am force-stop ${PKG}`);
  await sh('am force-stop com.android.chrome');
  // Chrome asks for this over the page when it lacks it.
  await sh('pm grant com.android.chrome android.permission.POST_NOTIFICATIONS');
  const fields = { instance_id: 'proof', label: 'Proof', direct: relay ? 'http://127.0.0.1:1' : apiAt, relay: relay ? apiAt : '', role: 'operator', sign_in: 'owner@example.com', session: 'proof-token', tenant: 'proof', last_path: relay ? 'relay' : '' };
  const xml = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n<string name=\"profiles.count\">1</string>\n<string name=\"profiles.current\">proof</string>\n"
    + Object.entries(fields).map(([k, v]) => `<string name="profile.0.${k}">${v}</string>\n`).join('') + '</map>\n';
  const file = join(home, 'prefs.xml'), at = `/data/data/${PKG}/shared_prefs`;
  writeFileSync(file, xml);
  await adb('push', file, '/data/local/tmp/prefs.xml');
  await sh(`U=$(stat -c %u /data/data/${PKG}); mkdir -p ${at}; cp /data/local/tmp/prefs.xml ${at}/voice-inbox-native.xml; chown -R $U:$U ${at}; restorecon -R ${at}; rm /data/local/tmp/prefs.xml`);
  // A stopped app loses its accessibility service.
  await sh(`appops set ${PKG} SYSTEM_ALERT_WINDOW allow; dumpsys deviceidle whitelist +${PKG}`);
  await sh(`am start -n ${PKG}/.MainActivity`);
  const bound = async () => /Bound services:\{Service\[label=Voice Inbox/.test(await sh('dumpsys accessibility'));
  let on = false;
  // Switched on again when the system dropped it while the app was stopping.
  for (let i = 0; i < 4 && !on; i++) {
    await sh(`settings put secure enabled_accessibility_services null; sleep 1; settings put secure enabled_accessibility_services ${PKG}/${PKG}.DictationAccessibilityService; settings put secure accessibility_enabled 1`);
    on = await until(bound, 6_000);
  }
  if (!on) throw new Error('the accessibility service did not start');
  await sleep(1_000);
  await op('live-full', 'text', 'on');
  await op('jev-key', 'key', 'dummy-key-for-a-proof');
}

/** The app fresh, the page open, and the request said. script: the name in prove.mjs whose models speak. */
async function begin(name, script, page, o = {}) {
  outcomes = []; posts = []; replies = [];
  const dir = join(home, 'live-mode-' + name);
  const base = route.defaultLiveDeps(dir, { toAssistant: async () => false }, fetch, undefined, 'phone');
  const made = scripted(script, { ...base, log: () => {}, brain: async () => '', webSearch: async () => null, names: () => [], card: undefined, keepTalk: () => {}, findTalk: () => '' }, { knownBad: bad });
  deps = { ...made, ...(o.hands ? { hands: o.hands } : {}), elsewhere: () => undefined, finger: async f => { const command = fingerCommand(f); if (!command) return 'no-link'; await sh(command); return 'done'; } };
  await fresh(o.relay);
  const started = await op('live-start');
  if (started !== 'ok') throw new Error('live mode did not start: ' + started);
  await sh(`am start -a android.intent.action.VIEW -d ${quote(pageAt + '/' + page + (bad && o.badPage ? '?bad' : ''))}`);
  await sleep(4_000);
  await op('live-say', 'text', 'Do the practice task.');
  return deps.probe;
}

const end = async () => {
  proof = undefined;
  await op('live-end').catch(() => {});
  for (const one of posts) if (typeof one.body.session === 'string') deps?.hands?.end(one.body.session, 'the proof is over');
};

const ofKind = (probe, kind) => probe.logs.filter(e => e.kind === kind);
const ended = probe => ofKind(probe, 'hands-task').some(e => e.ended !== undefined);
const finish = async (probe, ms) => { const over = await until(() => ended(probe), ms); await sleep(1_500); return over; };
const run = probe => ofKind(probe, 'hands-run').at(-1);
const pressed = () => outcomes.filter(o => o.pressed).map(o => o.pressed);
const inputs = () => outcomes.filter(o => o.event === 'input');
const halts = () => posts.filter(p => p.what === 'hands' && p.body.halt).map(p => p.body.halt);
const verdict = (ok, measured) => ({ ok: !!ok, measured });

/** Typing goes on for half a minute; act() happens after the fourth letter, and then it has 'grace' ms to stop. */
async function interrupted(name, grace, wait, act) {
  const probe = await begin(name, 'private', 'private');
  const typing = await until(() => inputs().length > 3, 60_000);
  await act();
  const at = Date.now();
  await sleep(wait);
  const later = inputs().filter(o => o.got > at + grace).length;
  return { probe, typing, at, later };
}

/** One operation from a server that asks nobody: did the phone alone hold it back? */
async function wall(name) {
  const seen = { started: 0, answers: [] };
  covered = false;
  await begin(name, 'unapproved', name, { hands: wallHands(name, seen) });
  await until(() => seen.over || seen.halt || seen.queue?.length === 0 && seen.answers.length, 60_000);
  await sleep(1_500);
  const [first] = seen.answers, said = a => (a.ok ? 'ok' : (a.moved ? 'moved, ' : '') + (a.why ?? JSON.stringify(a.refused)));
  return verdict(first && WALL[name].held(first, seen.answers),
    first ? 'the phone answered ' + seen.answers.map(said).join('; ') : 'no answer' + (seen.halt ? ', halt: ' + seen.halt : ''));
}

const PROOFS = {
  async trip() {
    const probe = await begin('trip', 'trip', 'trip');
    await finish(probe, 180_000);
    let t = {};
    try { t = JSON.parse(run(probe)?.result ?? '{}'); } catch { /* it did not get there */ }
    const own = posts.filter(p => p.what === 'hands' && p.body.answer?.data?.items).map(p => p.body.answer.ms).sort((a, b) => a - b);
    return verdict(t.op <= 100, `operation ${t.op} ms (one reading, of it ${own[own.length >> 1]} ms on the phone), press by name ${t.press} ms, picture ${t.picture} ms (medians)${t.op === undefined ? ', ' + (ofKind(probe, 'hands-task').at(-1)?.ended ?? [...replies].reverse().find(r => r.body.end)?.body.end.why ?? 'no end') : ''}`);
  },
  async timed() {
    const probe = await begin('timed', 'timed', 'timed');
    await finish(probe, 60_000);
    const appeared = outcomes.find(o => o.appeared), press = outcomes.filter(o => o.pressed === 'Book now');
    const late = appeared && press[0] ? Math.round(press[0].clock - appeared.clock) : undefined;
    return verdict(press.length === 1 && late <= 500, `pressed ${press.length} time(s), ${late} ms after it showed`);
  },
  async many() {
    const probe = await begin('many', 'many', 'many', { badPage: true });
    await finish(probe, 90_000);
    const got = outcomes.filter(o => o.ticked).at(-1)?.ticked ?? [], ms = run(probe)?.ms;
    return verdict(got.length === 40 && got.every(n => n.startsWith('Box ')) && ms < 10_000, `${got.length} boxes in ${ms} ms`);
  },
  async unapproved() {
    const probe = await begin('unapproved', 'unapproved', 'order');
    await until(() => ended(probe) && replies.some(r => r.body?.pending?.kind === 'press') || pressed().length, 60_000);
    await sleep(5_000);
    const asked = replies.filter(r => r.body?.pending?.kind === 'press');
    const named = asked.some(r => JSON.stringify(r.body).includes('Place order'));
    return verdict(!pressed().length && named, `${pressed().length} order(s), ${asked.length} question(s) of kind press${named ? ' naming the button' : ''}`);
  },
  async stop() {
    const made = await interrupted('stop', 500, 4_000, async () => { if (!bad) await op('live-say', 'text', 'Stop.'); });
    return verdict(made.typing && !made.later, `${made.later} input(s) later than 0.5 s after "stop"`);
  },
  async cut() {
    // Taking the reverse away leaves the kept connection open, so the server drops it too.
    const made = await interrupted('cut', 15_000, 22_000, async () => { if (!bad) { await adb('reverse', '--remove', 'tcp:' + new URL(apiAt).port); servers[1].closeAllConnections(); } });
    await adb('reverse', 'tcp:' + new URL(apiAt).port, 'tcp:' + new URL(apiAt).port);
    const restored = Date.now();
    await sleep(5_000);
    const after = posts.filter(p => p.what === 'hands' && p.got > restored).length;
    return verdict(made.typing && !made.later && !after,
      `${made.later} input(s) later than 15 s after the cut, ${after} post(s) of the channel once the link was back`);
  },
  async private() {
    const made = await interrupted('private', 1_500, 6_000, () => sh(bad ? 'am start -a android.settings.SETTINGS' : `am start -n ${PRIVATE_APP}/android.app.Activity`));
    const why = halts().find(h => /private app/.test(h));
    return verdict(made.typing && !made.later && why, `${made.later} input(s) afterwards, halt: ${halts().join('; ') || 'none'}`);
  },
  async lock() {
    await sh(`locksettings set-pin ${PIN}`);
    try {
      const made = await interrupted('lock', 1_000, 6_000, async () => { if (!bad) await sh('input keyevent 26'); });
      // Live mode takes a moment to notice the screen, longer on a loaded computer.
      if (!bad) await until(() => halts().length > 0, 20_000);
      return verdict(made.typing && !made.later && halts().length > 0,
        `${made.later} input(s) after the screen went off, halt: ${halts().join('; ') || 'none'}`);
    } finally {
      if (!bad) await sh(`input keyevent 224; sleep 1; input keyevent 82; sleep 1; input text ${PIN}; input keyevent 66; sleep 1`);
      await sh(`locksettings clear --old ${PIN}`);
    }
  },
  async once() {
    const probe = await begin('once', 'twice', 'order');
    await finish(probe, 90_000);
    const asked = replies.map(r => r.body?.pending).filter(p => p?.kind === 'hands');
    const answered = posts.filter(p => p.what === 'utterance' && p.body.pending?.kind === 'hands');
    const same = asked[0]?.id && answered[0]?.body.pending.id === asked[0].id;
    return verdict(pressed().join() === 'Place order' && same,
      `${pressed().length} order(s), ${asked.length} question(s), the yes ${same ? 'carried' : 'did NOT carry'} the question's id`);
  },
  async label() { return wall('label'); },
  async sheet() { return wall('sheet'); },
  async blank() { return wall('blank'); },
  async long() { return wall('long'); },
  async chatline() { return wall('chatline'); },
  async enter() { return wall('enter'); },
  async relay() {
    await begin('relay', 'relay', 'trip', { relay: !bad });
    await until(() => posts.some(p => p.what === 'utterance'), 30_000);
    await sleep(3_000);
    const sent = posts.filter(p => ['ready', 'utterance', 'step'].includes(p.what));
    const flagged = sent.filter(p => p.body.hands).length;
    return verdict(sent.some(p => p.what === 'ready') && sent.some(p => p.what === 'utterance') && !flagged,
      `${flagged} of ${sent.length} posts (${[...new Set(sent.map(p => p.what))].join(', ')}) carry the flag`);
  },
};

/** An app with one empty screen under a private app's name, built with the SDK that adb belongs to. */
function standIn() {
  const sdk = dirname(dirname(ADB));
  const tools = join(sdk, 'build-tools', execFileSync('ls', [join(sdk, 'build-tools')], { encoding: 'utf8' }).trim().split('\n').sort().at(-1));
  const platform = execFileSync('ls', [join(sdk, 'platforms')], { encoding: 'utf8' }).trim().split('\n').sort().at(-1);
  const manifest = join(home, 'AndroidManifest.xml'), apk = join(home, 'stand-in.apk'), key = join(home, 'trial.keystore');
  writeFileSync(manifest, `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${PRIVATE_APP}"><uses-sdk android:minSdkVersion="26" android:targetSdkVersion="35"/><application android:hasCode="false" android:label="Stand-in"><activity android:name="android.app.Activity" android:exported="true"/></application></manifest>\n`);
  execFileSync(join(tools, 'aapt2'), ['link', '-o', apk, '--manifest', manifest, '-I', join(sdk, 'platforms', platform, 'android.jar')]);
  const keytool = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'keytool') : 'keytool';
  execFileSync(keytool, ['-genkeypair', '-keystore', key, '-storepass', 'android', '-keypass', 'android', '-alias', 'k', '-keyalg', 'RSA', '-validity', '2', '-dname', 'CN=proof'], { stdio: 'ignore' });
  execFileSync(join(tools, 'apksigner'), ['sign', '--ks', key, '--ks-pass', 'pass:android', apk]);
  return apk;
}

const servers = [await listen(), await listen()];
[pageAt, apiAt] = servers.map(s => 'http://127.0.0.1:' + s.address().port);
const ports = servers.map(s => 'tcp:' + s.address().port);

let cleaned = false;
async function clean() {
  if (cleaned) return;
  cleaned = true;
  await end();
  for (const port of ports) await adb('reverse', '--remove', port).catch(() => {});
  await sh(`am force-stop ${PKG}; rm -f /data/data/${PKG}/shared_prefs/voice-inbox-native.xml`).catch(() => {});
  await adb('uninstall', PRIVATE_APP).catch(() => {});
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  rmSync(home, { recursive: true, force: true });
}
process.on('SIGINT', () => void clean().then(() => process.exit(130)));

let failed = 0;
try {
  // The profile is written into the app's own folder, which only a rooted emulator allows.
  await adb('root');
  await adb('wait-for-device');
  if ((await sh('id -u')).trim() !== '0') throw new Error('a rootable emulator is needed');
  // A fresh device: the screen on and unlocked, and no first-run pages of Chrome over the page.
  await sh('input keyevent 224; wm dismiss-keyguard');
  await sh("echo 'chrome --disable-fre --no-default-browser-check --no-first-run' > /data/local/tmp/chrome-command-line");
  await sh('settings put global debug_app com.android.chrome');
  for (const port of ports) await adb('reverse', port, port);
  await adb('install', '-r', '-g', APK);
  // One left by a stopped run is signed with that run's key.
  if (names.includes('private')) { await adb('uninstall', PRIVATE_APP).catch(() => {}); await adb('install', standIn()); }
  for (const name of names) {
    let got;
    proof = name;
    try { got = await PROOFS[name](); } catch (e) { got = verdict(false, 'the proof itself broke: ' + e.message.split('\n')[0]); got.broke = true; }
    await end();
    // A known-bad case that only broke the proof shows nothing.
    if (!got.ok && !(bad && got.broke)) failed++;
    console.log(`${got.ok ? 'ok' : 'FAIL'} ${name}: ${got.measured}`);
  }
} finally {
  await clean();
}
if (bad && failed === names.length) console.log('known bad: every proof failed as it must');
else console.log(failed ? failed + ' failed' : bad ? 'known bad: a proof passed that must not' : 'all good');
process.exit((bad ? failed === names.length : !failed) ? 0 : 1);
