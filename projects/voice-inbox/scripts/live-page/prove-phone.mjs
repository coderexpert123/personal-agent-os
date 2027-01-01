// Phone proofs of quick hands, on an emulator only: the real app, the real route and the real hands module, a scripted model.
// 'label', 'sheet', 'blank', 'long', 'chatline', 'enter' and 'keys' have no route or model: a server written here tries the app's
// wall alone ('keys': that a nameless press is a real finger, held as long as asked; its known bad is app 2.1.85).
// Truth is read from the page or from what the app posts. The app is a full trial build that may use http.
//   node scripts/live-page/prove-phone.mjs --adb <file> --serial emulator-<port> --apk <file> [--dist <folder>] [--pin <digits>]
//     [--shots <folder>] [--known-bad] <name ...>
// --pin is the PIN the device already has: the lock proofs then neither set nor clear one. --shots keeps the pictures.
// pause, pausestop, pauselock, banner, script and link prove the pause (app 2.1.85). script runs the real
// scripts/phone_control.py against the app; link drives the app over its own link from a server written here.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync, inflateSync } from 'node:zlib';

const argv = process.argv.slice(2);
const value = name => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1]; };
const ADB = value('--adb'), SERIAL = value('--serial'), APK = value('--apk'), bad = argv.includes('--known-bad');
const names = argv.filter((a, i) => !a.startsWith('--') && !['--adb', '--serial', '--apk', '--dist', '--pin', '--shots'].includes(argv[i - 1]));
const NAMES = ['trip', 'timed', 'many', 'unapproved', 'stop', 'cut', 'private', 'lock', 'relay', 'once', 'label', 'sheet', 'blank', 'long', 'chatline', 'enter',
  'pause', 'pausestop', 'pauselock', 'banner', 'script', 'link', 'keys', 'held'];
if (!ADB || !APK || !/^emulator-\d+$/.test(SERIAL ?? '') || !names.length || names.some(n => !NAMES.includes(n))) {
  console.error('--adb <file> --serial emulator-<port> --apk <file> [--dist <folder>] [--pin <digits>] [--shots <folder>] [--known-bad] ' + NAMES.join('|'));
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
// --pin: the device has this PIN already, and it stays. Without it a PIN is set for the proof and cleared after.
const PIN = value('--pin') ?? '1111', OWN_PIN = !value('--pin');
if (!/^\d{4,16}$/.test(PIN)) { console.error('--pin <digits>'); process.exit(2); }
const SHOTS = resolve(value('--shots') ?? join(home, 'shots'));
const PAUSED_WHY = 'the person paused this and used the phone themselves; look at the screen afresh and go on with the request';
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

// A drawn keyboard: the whole page is one clickable canvas without a name, which hears only a finger.
WALL.keys = {
  html: html(`const pad = add('canvas', '', 'left:0;top:0;width:100vw;height:100vh;touch-action:none;user-select:none');
pad.onclick = () => {};
pad.oncontextmenu = e => e.preventDefault();
for (const kind of ['pointerdown', 'pointerup', 'pointercancel']) pad.addEventListener(kind, () => report({ pointer: kind, at: performance.now() }));`),
  // The fixed times stand for what the server sends for press(t), press(t, {long: 1500}) and press(t, {long: 300}).
  op: read => [{}, { long: true, held: 1500 }, { long: true, held: 300 }]
    .map((how, i) => ({ id: 2 + i, name: 'press', args: { x: Math.round(read.w / 2), y: Math.round(read.h * 0.6), names: [''], ...how } })),
  held(first, all) {
    const touches = outcomes.filter(o => o.pointer).sort((a, b) => a.at - b.at), times = [];
    let down;
    for (const one of touches) {
      if (one.pointer === 'pointerdown') down = one.at;
      else if (down !== undefined) { times.push(Math.round(one.at - down)); down = undefined; }
    }
    console.log('keys: the finger stayed down ' + (times.join(', ') || 'never') + ' ms');
    return all.length === 3 && all.every(a => a.ok) && times.length === 3 && Math.abs(times[1] - 1500) <= 250 && Math.abs(times[2] - 300) <= 250;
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
  // The app's own link, for the link proof only: the other proofs keep their 404s.
  if (proof === 'link' && url.pathname.startsWith('/api/v1/')) {
    const json = o => send(200, 'application/json', JSON.stringify(o));
    // HealthProbe looks for exactly this text.
    if (url.pathname === '/api/v1/health') return send(200, 'application/json', '{"service":"voice-inbox"}');
    if (url.pathname === '/api/v1/conversations') return json({ conversations: [] });
    if (url.pathname === '/api/v1/phone/adb-port') return json({});
    if (url.pathname === '/api/v1/phone/next') { const next = steps.shift(); return json(next ? { op: next } : {}); }
    if (url.pathname === '/api/v1/phone/result') {
      const { id, result } = JSON.parse(body);
      results.set(id, String(result));
      return json({});
    }
  }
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
  const html = PAGES[url.pathname.slice(1)] ?? WALL[url.pathname.slice(1)]?.html ?? OWN_PAGES[url.pathname.slice(1)];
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
  // Words over a running job reach the server at once, also when no look at the screen was taken ahead (1 Jan 2027: a
  // "stop" came 21 s late). Only a trial app whose live-say hears as the microphone does after other talk can fail it:
  // there LiveModeService.overAdb calls live.hear(null, text.trim(), plays, live.player(plays), null, false, true, false,
  // SystemClock.elapsedRealtime()). Known bad: that trial app built from 2.1.86.
  async held() {
    let said;
    const made = await interrupted('stop', 500, 12_000, async () => { said = Date.now(); await op('live-say', 'text', 'Stop.'); });
    // Without a running job nothing is held, and the words would be quick for the wrong reason.
    if (!made.typing) { const none = verdict(false, 'the job never started typing'); none.broke = true; return none; }
    const got = posts.find(p => p.what === 'utterance' && p.body.text === 'Stop.')?.got;    return verdict(got && got - said < 3_000, got ? `"stop" reached the server ${got - said} ms after it was heard` : '"stop" never reached the server');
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
    if (OWN_PIN) await sh(`locksettings set-pin ${PIN}`);
    try {
      const made = await interrupted('lock', 1_000, 6_000, async () => { if (!bad) await sh('input keyevent 26'); });
      // Live mode takes a moment to notice the screen, longer on a loaded computer.
      if (!bad) await until(() => halts().length > 0, 20_000);
      return verdict(made.typing && !made.later && halts().length > 0,
        `${made.later} input(s) after the screen went off, halt: ${halts().join('; ') || 'none'}`);
    } finally {
      if (!bad) await sh(`input keyevent 224; sleep 1; input keyevent 82; sleep 1; input text ${PIN}; input keyevent 66; sleep 1`);
      if (OWN_PIN) await sh(`locksettings clear --old ${PIN}`);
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
  async keys() { return wall('keys'); },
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

// --- the pause ----------------------------------------------------------------------------------------------------
// Truth: what the page reports, what the app posts and answers, and pictures. Known bad: Pause (in pausestop: Stop)
// is never tapped, and with no pill there is no Go on to tap either.

/** One button in the upper half, where the banner stands. */
const OWN_PAGES = { alder: html(`button('Alder', 'left:0;top:0;width:200px;height:30px');`) };
const BANNER = ['PaPhoneControlBannerTop', 'PaPhoneControlBanner'], LIVE = ['PaLiveControls'];
/** Where each icon's centre is, in dp from the window's right edge. */
const ICONS = { first: 78, stop: 30 };

/** The visible window of the first of these titles: its frame on the screen, or null. */
async function frameOf(titles) {
  const blocks = (await sh('dumpsys window windows')).split(/\n(?=\s*Window #\d+ )/);
  for (const title of titles) {
    for (const block of blocks) {
      if (/Window #\d+ Window\{\S+ u0 ([^}]*)\}/.exec(block)?.[1] !== title || !block.includes('isVisible=true')) continue;
      const f = / frame=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(block);
      if (f) return { title, l: +f[1], t: +f[2], r: +f[3], b: +f[4] };
    }
  }
  return null;
}
/** The same, waited for. */
async function shown(titles, ms = 5_000) {
  let found = null;
  await until(async () => (found = await frameOf(titles)), ms);
  return found;
}
const lastNumber = text => +text.match(/\d+(?!.*\d)/s)[0];
async function tapIcon(place, which) {
  const x = Math.round(place.r - ICONS[which] * lastNumber(await sh('wm density')) / 160);
  await sh(`input tap ${x} ${Math.round((place.t + place.b) / 2)}`);
}
/** Taps Pause or Go on. at: just before the tap. missing: the window that should carry it is not there. */
async function tapFirst(titles) {
  const place = bad ? null : await shown(titles);
  const at = Date.now();
  if (place) await tapIcon(place, 'first');
  return { at, place, missing: !bad && !place };
}
/** The paused pill: small, in the middle, at the top. */
async function pill(titles) {
  const place = await shown(titles, 2_000);
  if (!place) return { ok: false, said: 'no paused pill' };
  const width = +/(\d+)x\d+/.exec(await sh('wm size'))[1], w = place.r - place.l;
  return { ok: w <= width * 0.6 && Math.abs(place.l + place.r - width) <= 20 && place.t <= 200, said: `pill ${w}x${place.b - place.t} at ${place.l},${place.t}` };
}

/** Every check is named; the verdict says which did not hold. */
function checks() {
  const said = [], failed = [];
  return {
    need(ok, what) { if (!ok) failed.push(what); return !!ok; },
    note(what) { said.push(what); },
    verdict: () => verdict(!failed.length, [...(failed.length ? ['did not hold: ' + failed.join(', ')] : []), ...said].join('; ')),
  };
}

const screencap = () => new Promise((ok, no) => execFile(ADB, ['-s', SERIAL, 'exec-out', 'screencap', '-p'], { encoding: 'buffer', maxBuffer: 1 << 25 }, (e, out) => (e ? no(e) : ok(out))));
async function picture(name) {
  const png = await screencap();
  mkdirSync(SHOTS, { recursive: true });
  writeFileSync(join(SHOTS, name), png);
  return png;
}
/** The pixels of a picture as screencap writes it: 8 bits, RGB or RGBA, not interlaced. */
function pixels(png) {
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20), deep = png[25] === 6 ? 4 : 3;
  if (png[24] !== 8 || (png[25] !== 6 && png[25] !== 2) || png[28]) throw new Error('a picture of an unknown kind');
  const data = [];
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) {
    if (png.toString('ascii', at + 4, at + 8) === 'IDAT') data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const raw = inflateSync(Buffer.concat(data)), line = width * deep, out = Buffer.alloc(line * height);
  for (let y = 0; y < height; y++) {
    const kind = raw[y * (line + 1)];
    for (let x = 0; x < line; x++) {
      const i = y * line + x, a = x < deep ? 0 : out[i - deep], b = y ? out[i - line] : 0, c = x < deep || !y ? 0 : out[i - line - deep];
      const near = () => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
      out[i] = raw[y * (line + 1) + 1 + x] + [0, a, b, (a + b) >> 1, kind === 4 ? near() : 0][kind];
    }
  }
  return { width, height, deep, out };
}
function differing(one, two, from, to) {
  const a = pixels(one), b = pixels(two);
  let count = 0;
  for (let at = from * a.width * a.deep; at < Math.min(to, a.height) * a.width * a.deep; at += a.deep) {
    if (a.out.compare(b.out, at, at + a.deep, at, at + a.deep)) count++;
  }
  return count;
}

const micRunning = async () => (await sh(`cmd appops get ${PKG} RECORD_AUDIO`)).includes('(running)');
const locked = async () => /mDreamingLockscreen=true|isKeyguardShowing=true/.test(await sh('dumpsys window'));
/** The PIN, and the time a loaded computer takes to act on it: typed twice, it would land in the app.
 *  dismiss-keyguard brings the PIN pad up and leaves one that is up; key 82 would close that one. */
const unlock = async () => {
  await sh(`input keyevent 224; sleep 1; wm dismiss-keyguard; sleep 2; input text ${PIN}; input keyevent 66; sleep 2`);
  await until(async () => !await locked(), 10_000);
};
const liveStatus = () => op('live-status');

/** What the app posted to move on after t. A halt of the hands is the one post a pause sends. */
const movedSince = t => posts.filter(p => p.got > t && (p.what === 'finger' || p.what === 'step' || p.what === 'hands' && !p.body.halt)).length;
const inputsSince = t => inputs().filter(o => o.got > t).length;

/** The typing page of 'private', live mode's own session, while it types. */
async function typing(name) {
  await begin(name, 'private', 'private');
  // "Hey buddy" would hold the microphone too.
  await op('live-wake', 'text', 'off');
  // The first run after an install is slow on a loaded computer.
  if (!await until(() => inputs().length > 3, 120_000)) throw new Error('the typing never started');
}

/** After Go on: the first step post says the person had the phone, with a screen, and nothing was typed before it. */
async function goneOn(c, going, quietFrom) {
  const step = () => posts.find(p => p.what === 'step' && p.got > going);
  await until(step, 30_000);
  const got = step();
  if (!c.need(got, 'a step post after Go on')) return;
  c.need(got.body.status === 'handed_back', 'status handed_back (was ' + got.body.status + ')');
  c.need(got.body.why === PAUSED_WHY, 'why is PAUSED_WHY (was ' + String(got.body.why).slice(0, 60) + ')');
  c.need(typeof got.body.screen === 'string' && got.body.screen.length, 'a screen with it');
  const before = inputs().filter(o => o.got > quietFrom && o.got < got.got).length;
  c.need(!before, before + ' input(s) before that step');
  c.note(`step post ${got.got - going} ms after Go on, screen of ${got.body.screen?.length ?? 0} characters`);
}

PROOFS.pause = async () => {
  const c = checks();
  await typing('pause');
  if (!await micRunning()) throw new Error('the microphone is not in use before the pause, so the proof shows nothing');
  // Live mode's own two signs, low on the screen while it works.
  await picture('live-controls.png');
  const tap = await tapFirst(LIVE), quiet = tap.at + 1_000;
  c.need(!tap.missing, 'a PaLiveControls window');
  await sleep(4_000);
  c.need(!await micRunning(), 'the microphone let go');
  const small = await pill(LIVE);
  c.need(small.ok, 'the pill at the top (' + small.said + ')');
  const one = await picture('paused-1.png');
  await sleep(10_000);
  const two = await picture('paused-2.png');
  const changed = differing(one, two, 300, 1900);
  c.need(changed <= 1000, changed + ' pixels changed');
  const typed = inputsSince(quiet), moved = movedSince(quiet);
  c.need(!typed, typed + ' input(s) later than 1 s after the tap');
  c.need(!moved, moved + ' finger, step or hands post(s) later than 1 s after the tap');
  c.note(`${typed} input(s) and ${moved} post(s) later than 1 s, ${changed} pixels changed in 10 s, ${small.said}`);
  const back = await tapFirst(LIVE);
  c.need(!back.missing, 'a Go on to tap');
  await goneOn(c, back.at, quiet);
  await sleep(2_000);
  await picture('after.png');
  return c.verdict();
};

PROOFS.pausestop = async () => {
  const c = checks();
  await typing('pausestop');
  const place = await shown(LIVE);
  if (place) await tapIcon(place, 'first');
  c.need(place, 'a PaLiveControls window');
  await sleep(2_000);
  const paused = await liveStatus();
  c.need(paused.startsWith('paused'), 'paused before Stop (live-status ' + paused.slice(0, 20) + ')');
  const stop = await shown(LIVE, 2_000);
  if (stop && !bad) await tapIcon(stop, 'stop');
  c.need(stop, 'a Stop to tap');
  const at = Date.now();
  await sleep(5_000);
  const status = await liveStatus(), typed = inputsSince(at);
  c.need(status === 'off', 'live mode off (live-status ' + status.slice(0, 20) + ')');
  c.need(!typed, typed + ' input(s) after Stop');
  c.note(`live-status "${status.slice(0, 20)}", ${typed} input(s) in the 5 s after`);
  return c.verdict();
};

PROOFS.pauselock = async () => {
  const c = checks();
  if (OWN_PIN) await sh(`locksettings set-pin ${PIN}`);
  try {
    await typing('pauselock');
    const tap = await tapFirst(LIVE);
    c.need(!tap.missing, 'a PaLiveControls window');
    await sleep(1_500);
    await sh('input keyevent 223');
    await sleep(3_000);
    // Once more when a loaded computer let the PIN go by.
    for (let i = 0; i < 3 && (i === 0 || await locked()); i++) await unlock();
    if (await locked()) throw new Error('the phone did not unlock');
    await sleep(2_000);
    const status = await liveStatus();
    c.need(status.startsWith('paused'), 'still paused after the lock (live-status ' + status.slice(0, 20) + ')');
    const back = await tapFirst(LIVE);
    c.need(!back.missing, 'the pill after the unlock');
    c.note(`live-status after the unlock "${status.slice(0, 30)}"`);
    await goneOn(c, back.at, tap.at + 1_000);
    return c.verdict();
  } finally {
    if (await locked()) await unlock();
    if (OWN_PIN) await sh(`locksettings clear --old ${PIN}`);
  }
};

/** A broadcast with any extras. */
const tell = async (name, extras = {}) => {
  const more = Object.entries(extras).map(([k, v]) => ` --es ${k} ${quote(v)}`).join('');
  return /data="([\s\S]*)"/.exec(await sh(`am broadcast -n ${PKG}/.PhoneControlReceiver --es op ${name}${more}`))?.[1] ?? '';
};

PROOFS.banner = async () => {
  const c = checks(), sid = 'banner' + Date.now(), other = sid + 'b';
  outcomes = []; posts = [];
  await fresh();
  // Without live mode the microphone is "Hey buddy"'s: it has to be let go while paused too.
  await op('live-wake', 'text', 'on');
  if (!await until(micRunning, 30_000)) throw new Error('the microphone is not in use before the pause, so the proof shows nothing');
  const call = async (name, id, want, extras = {}) => {
    const got = await tell(name, { sid: id, ...extras });
    c.need(typeof want === 'string' ? got === want : want.test(got), `${name}${extras.for ? ' for ' + extras.for : ''}${id === sid ? '' : ' (other)'} ${want} (was ${got.slice(0, 30)})`);
    return got;
  };
  try {
    await call('start', sid, 'active', { purpose: 'To prove the pause' });
    c.need(await shown(BANNER), 'a banner');
    await sleep(500);
    await picture('banner.png');
    const tap = await tapFirst(BANNER);
    c.need(!tap.missing, 'a banner to tap');
    await sleep(1_500);
    c.need(await until(async () => !await micRunning(), 5_000), 'the microphone let go');
    c.note(await micRunning() ? 'microphone in use' : 'microphone not in use');
    await call('beat', sid, 'paused');
    await call('read', sid, 'paused');
    await call('start', other, 'busy');
    await call('queue', other, 'waiting-1');
    const small = await pill(BANNER);
    c.need(small.ok, 'the pill at the top (' + small.said + ')');
    c.note(small.said);
    await picture('banner-paused.png');
    // The other request gives up its place, so it cannot take the phone below.
    await tell('end', { sid: other });
    const back = await tapFirst(BANNER);
    c.need(!back.missing, 'a Go on to tap');
    await sleep(800);
    await call('beat', sid, 'look-first');
    await call('beat', sid, 'active', { for: 'look' });
    await call('looked', sid, 'looked');
    await call('beat', sid, 'active');
    const seconds = await call('paused-for', sid, /^\d+$/);
    c.need(+seconds >= 1, 'paused for at least 1 s (was ' + seconds.slice(0, 12) + ')');
    c.note('paused-for ' + seconds.slice(0, 12));
    await tapFirst(BANNER);
    await sleep(800);
    const stop = await shown(BANNER);
    if (stop) await tapIcon(stop, 'stop');
    await sleep(1_000);
    await call('beat', sid, 'stopped');
    c.need(!await frameOf(BANNER), 'no banner window after Stop');
    return c.verdict();
  } finally {
    await tell('end', { sid }).catch(() => {});
  }
};

const run_ = (file, args, env) => new Promise(ok => execFile(file, args, { env, maxBuffer: 1 << 24 }, (e, out, err) => ok({ code: e ? e.code : 0, out, err })));

/** A PA_HOME with a yes to use the phone, as the tests of phone_control.py make one. */
const LEDGER = `
import json, sqlite3, sys
from datetime import datetime, timezone
sys.path.insert(0, sys.argv[1])
import phone_control as pc
home, task, request = sys.argv[2:5]
db = sqlite3.connect(home + "/voice-inbox/ledger.sqlite")
db.executescript("CREATE TABLE tasks (task_id TEXT, conversation_id TEXT, tenant_id TEXT);"
                 "CREATE TABLE input_requests (request_id TEXT, task_id TEXT, tenant_id TEXT, kind TEXT,"
                 " prompt TEXT, status TEXT, answer_pointer TEXT, answered_at TEXT);")
db.execute("INSERT INTO tasks VALUES (?, 'conv-1', 'op')", (task,))
db.execute("INSERT INTO input_requests VALUES (?, ?, 'op', 'confirm', ?, 'answered', ?, ?)",
           (request, task, pc.PROMPT_HEAD + "prove the pause" + pc.PROMPT_TAIL, home + "/answer",
            datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")))
db.commit()
`;

PROOFS.script = async () => {
  const c = checks(), ph = mkdtempSync(join(home, 'script-')), scripts = resolve(HERE, '..');
  const TASK = 'vi-aaaaaaaaaaaa', REQUEST = 'ir-cccccccccccc';
  outcomes = []; posts = [];
  // The script gets an adb that knows this emulator only, so no fault of it can reach another phone.
  const only = join(ph, 'adb');
  writeFileSync(only, `#!/bin/sh
[ "$1" = devices ] && { printf 'List of devices attached\\n${SERIAL}\\tdevice\\n'; exit 0; }
[ "$1" = -s ] && [ "$2" = ${SERIAL} ] && exec ${quote(ADB)} "$@"
echo "refused: $*" >&2; exit 1
`, { mode: 0o755 });
  mkdirSync(join(ph, 'voice-inbox'));
  writeFileSync(join(ph, 'voice-inbox', 'phone-control.json'), JSON.stringify({ adb: only, devices: [SERIAL] }));
  writeFileSync(join(ph, 'answer'), 'true');
  const env = { ...process.env, PA_HOME: ph, PA_WORKER_TENANT_ROLE: '' };
  const made = await run_('python3', ['-c', LEDGER, scripts, ph, TASK, REQUEST], env);
  if (made.code) throw new Error('the ledger was not made: ' + made.err.trim().split('\n').at(-1));
  const phone = async (command, ...args) => {
    const at = Date.now(), done = await run_('python3', [join(scripts, 'phone_control.py'), command, '--task', TASK, ...args], env);
    let said = {};
    try { said = JSON.parse(done.out.trim().split('\n').at(-1)); } catch { said = { error: (done.err || done.out).trim().split('\n').at(-1) }; }
    return { code: done.code, said, ms: Date.now() - at };
  };
  const brief = r => `exit ${r.code} ${String(r.said.error ?? r.said.session ?? '').slice(0, 50)}`;
  const heard = () => pressed().filter(name => name === 'Alder').length;
  const sessionFile = join(ph, 'voice-inbox', 'phone-control', 'session.json');
  await fresh();
  await sh(`am start -a android.intent.action.VIEW -d ${quote(pageAt + '/alder')}`);
  await sleep(4_000);
  try {
    const opened = await phone('begin', '--request', REQUEST, '--wait', '30');
    if (opened.code) { c.need(false, 'begin (' + brief(opened) + ')'); return c.verdict(); }
    const session = JSON.parse(readFileSync(sessionFile, 'utf8'));
    if (session.serial !== SERIAL || session.via) throw new Error('the script is not on ' + SERIAL);
    // As after live mode could not finish the job and a step was handed back.
    writeFileSync(sessionFile, JSON.stringify({ ...session, jev_handed_back: true, live_given: true }));
    const banner = await shown(BANNER);
    const seen = await phone('screen');
    const alder = seen.said.items?.find(i => i.text === 'Alder');
    if (!alder) throw new Error('the page button was not read: ' + brief(seen));
    c.note(`Alder at ${alder.x},${alder.y}, ${banner && alder.y >= banner.t && alder.y <= banner.b ? 'under' : 'not under'} the top banner`);
    const tap = () => phone('tap', '--x', String(alder.x), '--y', String(alder.y));
    const first = await tap();
    c.need(!first.code && await until(() => heard() === 1, 3_000), 'the page hears the first tap (' + brief(first) + ')');
    const pause = await tapFirst(BANNER);
    c.need(!pause.missing, 'a banner to tap');
    await sleep(1_000);
    const held = await tap();
    await sleep(1_000);
    c.need(held.code === 4 && /paused/.test(held.said.error ?? ''), 'a tap in the pause is exit 4, paused (' + brief(held) + ')');
    c.need(heard() === 1, 'nothing pressed in the pause');
    const waited = await phone('wait', '--wait', '5');
    c.need(!waited.code && waited.said.session === 'paused', 'wait says paused (' + brief(waited) + ')');
    const back = await tapFirst(BANNER);
    c.need(!back.missing, 'a Go on to tap');
    await sleep(1_000);
    const early = await tap();
    c.need(early.code === 4 && /screen/.test(early.said.error ?? ''), 'a tap before a look is exit 4 (' + brief(early) + ')');
    const before = heard();
    const look = await phone('screen');
    c.need(!look.code, 'screen works (' + brief(look) + ')');
    const last = await tap();
    c.need(!last.code && await until(() => heard() === before + 1, 3_000), 'the page hears the tap after the look (' + brief(last) + ')');
    const asked = Date.now();
    await tell('status', { sid: session.sid });
    c.note(`tap ${first.ms}, ${held.ms} (paused), ${early.ms} (look-first), ${last.ms} ms; one status broadcast ${Date.now() - asked} ms`);
    const ended = await phone('end');
    // The script looks for the window right after its end, when a phone may still list it (2.1.84 too): what counts
    // here is that the banner goes, and what the script said is printed.
    c.need(await until(async () => !await frameOf(BANNER), 5_000), 'no banner after end (' + brief(ended) + ')');
    c.note('end: ' + (ended.code ? brief(ended) : 'exit 0'));
    return c.verdict();
  } finally {
    await phone('end').catch(() => {});
  }
};

/** The link proof's steps still to be fetched, and the app's answers by step id. */
let steps = [], results = new Map();
/** The items of a "tree:" answer that carry this word, as places. */
function spotOf(answer, word) {
  const xml = gunzipSync(Buffer.from(answer.split(':')[2] ?? '', 'base64')).toString('utf8');
  for (const node of xml.match(/<node [^>]*>/g) ?? []) {
    const b = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
    if (b && new RegExp(`(text|content-desc)="${word}"`).test(node)) return { x: String((+b[1] + +b[3]) >> 1), y: String((+b[2] + +b[4]) >> 1) };
  }
  return null;
}

PROOFS.link = async () => {
  const c = checks(), sid = 'link' + Date.now();
  // An app still running from the proof before would fetch the first step and be stopped with it.
  await sh(`am force-stop ${PKG}`);
  outcomes = []; posts = []; steps = []; results = new Map();
  let ids = 0;
  const send = (name, extras = {}) => { const id = (Date.now().toString(16) + ++ids).padStart(16, '0'); steps.push({ id, op: name, sid, ...extras }); return id; };
  const answer = async (id, ms = 15_000) => { await until(() => results.has(id), ms); return results.get(id) ?? 'no answer'; };
  const call = async (what, name, want, extras) => {
    const got = await answer(send(name, extras));
    c.need(want.test(got), `${what} (was ${got.slice(0, 30)})`);
    return got;
  };
  const heard = () => pressed().filter(name => name === 'Alder').length;
  // The first step waits before the app starts: the app asks often only for 30 s after a step.
  const started = send('start', { purpose: 'To prove the pause' });
  await fresh();
  try {
    // The app's first look at its server comes some seconds after it starts.
    const first = await answer(started, 60_000);
    c.need(first === 'active', 'start active (was ' + first + ')');
    await sh(`am start -a android.intent.action.VIEW -d ${quote(pageAt + '/alder')}`);
    // While Chrome opens, a loaded computer can hold the app's main thread past the 3 s a step waits for it ("none").
    await sleep(8_000);
    const tree = await call('read gives a tree', 'read', /^tree:/, { for: 'look' });
    const at = tree.startsWith('tree:') ? spotOf(tree, 'Alder') : null;
    if (tree.startsWith('tree:') && !at) throw new Error('the page button was not read');
    if (!at) return c.verdict();
    const tapOp = { ...at, label: 'Alder' };
    await call('a tap is done', 'tap', /^done$/, tapOp);
    c.need(await until(() => heard() === 1, 3_000), 'the page hears it');
    const pause = await tapFirst(BANNER);
    c.need(!pause.missing, 'a banner to tap');
    await sleep(1_000);
    await call('a tap in the pause is paused', 'tap', /^paused$/, tapOp);
    await call('status is paused', 'status', /^paused$/);
    await sleep(1_000);
    c.need(heard() === 1, 'nothing pressed in the pause');
    const back = await tapFirst(BANNER);
    c.need(!back.missing, 'a Go on to tap');
    await sleep(800);
    await call('a tap before a look is look-first', 'tap', /^look-first$/, tapOp);
    const again = await call('read for a look gives a tree', 'read', /^tree:/, { for: 'look' });
    const before = heard();
    await call('the tap after the look is done', 'tap', /^done$/, tapOp);
    c.need(again.startsWith('tree:') && await until(() => heard() === before + 1, 3_000), 'the page hears it after the look');
    await call('end', 'end', /^none$/);
    c.note(`${heard()} presses reached the page`);
    return c.verdict();
  } finally {
    steps = [];
  }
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
  // A PIN that stays is entered here, or the app's folder cannot be written.
  if (!OWN_PIN) {
    for (let i = 0; i < 3 && await locked(); i++) await unlock();
    if (await locked()) throw new Error('the phone did not unlock');
  }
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
