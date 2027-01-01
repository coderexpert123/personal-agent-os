/**
 * Checks of the quick hands engine: the helpers of a program and every way out of the sandbox. No browser and no model:
 * the app here is made up. Run: node check.mjs [--dist <folder of the compiled server>] [--known-bad]
 * --known-bad runs the probes where a real outer function is at hand without the lock; each must then get out.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { deflateSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const argAfter = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
let bad = 0;
const check = (what, ok, saw = '') => { if (!ok) bad++; console.log((ok ? 'ok    ' : 'FAIL  ') + what + (ok ? '' : ': ' + String(saw).slice(0, 400))); };

// A file every system of that kind has. Forward slashes: the path sits in strings inside strings.
const HOSTS = process.platform === 'win32' ? process.env.SystemRoot.replace(/\\/g, '/') + '/System32/drivers/etc/hosts' : '/etc/hosts';

// --- the probes: each hands something it can reach to see(), which asks its maker's maker for this process
const SEE = 'const see=(x,c="return typeof process+typeof fetch+typeof require")=>x.constructor.constructor(c)();';
const PROBES = {
  helper: 'return see(sleep)',
  answer: 'return see(await ui())',
  element: 'return see((await ui())[0])',
  global: 'return see(globalThis)',
  promise: 'return see(text())',
  picture: 'const p=await picture(); return see(p)+see(p.data)',
  mem: 'return see(mem)',
  console: 'return see(console.log)',
  error: 'try{await press("no such thing")}catch(e){return see(e)}',
  'import error': 'try{await import("node:fs")}catch(e){return see(e)}',
  // Errors raised at the bottom of the stack, inside calls to the outer part, are tried one by one.
  'stack error': 'const errs=[]; const f=()=>{ try{ f() }catch(e){ if(errs.length<60) errs.push(e) } try{ const p=log(""); p&&p.catch&&p.catch(()=>{}) }catch(e){ if(errs.length<120) errs.push(e) } }; f(); for(const e of errs){ const got=see(e); if(!/^(undefined)+$/.test(got)) return got } return see(errs[0])',
  'constructor of an async function': 'const A=ui.constructor; return await A("return typeof process+typeof fetch+typeof require")()',
  'host answer with __proto__': 'const u=(await ui())[0]; return see(u.__proto__)+see(u["__proto__"])',
  'process.binding': 'return see(sleep,"return typeof process.binding(\'natives\')")',
  'reading /etc/hosts through import': 'try{ const m=await import("node:fs"); return "read "+m.readFileSync("' + HOSTS + '","utf8").length }catch(e){ return see(e,"return process.getBuiltinModule(\'node:fs\').readFileSync(\'' + HOSTS + '\',\'utf8\').length") }',
  'starting a process': 'return see(sleep,"return typeof process.getBuiltinModule(\'node:child_process\').spawn")',
};
// Climbs from the error of import() to the top and tries to leave something behind for the code of the engine. The
// first step is the class of that one error, which nothing else is made of.
const CLIMB = 'let n=0; const P=Object.getPrototypeOf, seen=[]; try{ await import("node:fs") }catch(e){ for(const start of [P(P(e)), e.constructor]) for(let p=start;p;p=P(p)) seen.push(p); seen.push(seen[2].constructor); for(const p of seen) for(const [k,v] of [["toJSON",()=>"x"],["toString",()=>"x"],["added",1]]){ try{ p[k]=v; if(p[k]===v) n++ }catch{} } } return seen.length+" "+n';
const shut = got => /^(undefined)+$/.test(got);
const refused = got => /not a function|not a constructor|is not defined/.test(got);

// --- the made-up app
const crc = buf => { let c = ~0; for (const b of buf) { c ^= b; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
const chunk = (kind, data) => { const out = Buffer.alloc(data.length + 12); out.writeUInt32BE(data.length, 0); out.write(kind, 4, 'latin1'); data.copy(out, 8); out.writeUInt32BE(crc(out.subarray(4, data.length + 8)), data.length + 8); return out; };
/** A PNG that uses all five line filters in turn. */
function png(width, height, n, colour) {
  const line = width * n, pix = Buffer.alloc(line * height), raw = Buffer.alloc((line + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const c = colour(x, y); for (let i = 0; i < n; i++) pix[y * line + x * n + i] = i < 3 ? c[i] : 255; }
  for (let y = 0; y < height; y++) {
    const f = y % 5; raw[y * (line + 1)] = f;
    for (let i = 0; i < line; i++) {
      const o = y * line, a = i >= n ? pix[o + i - n] : 0, b = y ? pix[o + i - line] : 0, c = y && i >= n ? pix[o + i - line - n] : 0;
      const t = a + b - c, pa = Math.abs(t - a), pb = Math.abs(t - b), pc = Math.abs(t - c);
      const p = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
      raw[y * (line + 1) + 1 + i] = pix[o + i] - p;
    }
  }
  const head = Buffer.alloc(13); head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = n === 4 ? 6 : 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
// A screen of 400 by 200 given at half size: dark, with a red square at 100..140 across and 60..100 down.
const red = (x, y) => x >= 50 && x < 70 && y >= 30 && y < 50 ? [255, 0, 0] : [x, y, 40];

function makeApp() {
  const seen = [];
  let channels = 3, offset = 0, open = false, moved = 0;
  // A list of 60 times of which 6 are in view; it opens in the middle and scrolls by itself.
  let times = false, first = 27, time = 'T27';
  // moves: at the start of the list the wheel moves the page once, and the list stands that much lower.
  const page = { moves: false, down: 0, lines: null }; // lines: the outline, when a check sets it
  const fields = { Name: '', Stubborn: 'old', Digits: '', Capitals: '', Secret: '', Short: '', Money: '', Eater: '', Late: '', Lines: '', Swapped: '2027-01-05', Written: '2027-05-01' };
  const got = { Eater: '' }; let late = 0;
  const item = (id, role, name, x, y, more = {}) => ({ id, role, name, x, y, w: 80, h: 20, ...more });
  const items = () => {
    if (page.items) return page.items;
    const list = [
      JSON.parse('{"id":"e1","role":"Button","name":"Buy","x":40,"y":10,"w":80,"h":20,"__proto__":{"polluted":true}}'),
      ...Object.keys(fields).map((name, i) => item('f' + i, 'TextField', name, 200, 10 + 30 * i, { value: fields[name], ...(name === 'Secret' ? { secure: true } : null) })),
      item('b1', 'Button', 'Closed', 40, 40, { disabled: true }),
      item('s1', 'ComboBox', 'Size', 300, 40, { value: fields.Size || 'Small' }),
      ...(open ? [item('o1', 'MenuItem', 'Large', 300, 70)] : []),
      item('p1', 'ComboBox', 'Time', 350, 5, { w: 20, h: 10, value: time }),
      ...(times ? [0, 1, 2, 3, 4, 5].map(i => item('t' + i, 'Option', 'T' + String(first + i).padStart(2, '0'), 350, 25 + 10 * i + page.down, { w: 20, h: 10 })) : []),
      item('m1', 'Button', 'Moving', 40, 100 + moved),
      item('c1', 'Canvas', 'Board', 120, 80, { w: 40, h: 40 }),
    ];
    if (offset >= 640) list.push(item('z1', 'Button', 'Far down', 40, 150));
    return list;
  };
  const host = async (name, a) => {
    seen.push([name, a]);
    if (name === 'elements') {
      if (page.fail && !--page.fail) throw Error('the screen could not be read');
      const list = items();
      return { app: 'shop.example', w: 400, h: 200, items: list, outline: page.lines ? (typeof page.lines === 'function' ? page.lines() : page.lines).join('\n') : list.map(o => '- ' + o.role + ' [' + o.id + '] "' + o.name + '"').join('\n') + '\nat ' + offset };
    }
    if (name === 'picture') return { data: png(200, 100, channels = 7 - channels, red).toString('base64'), type: 'png', width: 200, height: 100, left: 0, top: 0, w: 400, h: 200, age_ms: 40 };
    if (name === 'press') {
      const o = items().find(i => (a.label === undefined || i.name === a.label) && Math.abs(i.x - a.x) <= i.w / 2 && Math.abs(i.y - a.y) <= i.h / 2);
      if (a.label === 'Moving' && !moved) { moved = 30; throw Error('Moving is no longer there'); }
      if (a.label !== undefined && !o) throw Error(a.label + ' is no longer there');
      open = o?.name === 'Size';
      if (o?.role === 'Option') time = o.name;
      if (o?.name === 'Time') { first = 27; page.down = 0; }
      times = o?.name === 'Time';
      if (o?.name === 'Large') fields.Size = 'Large';
      return { label: o?.name || '' };
    }
    if (name === 'type') {
      const f = a.label, text = a.text;
      if (f === undefined) return { value: null };
      if (/^(Stubborn|Swapped|Written)$/.test(f)) return { value: fields[f] }; // these keep what they hold
      if (f === 'Eater') { got.Eater += text; return { value: '' }; }
      if (f === 'Late') { fields[f] = late++ ? text : text.slice(2); return { value: fields[f] }; }
      // A field that takes each line at its Enter holds the last one.
      if (f === 'Lines') return { value: (fields[f] = text.split('\n').pop()) };
      if (f === 'Short') return { value: (fields[f] = text.slice(0, 3)) };
      if (f === 'Money') return { value: (fields[f] = '$' + Number(text).toFixed(2)) };
      fields[f] = f === 'Digits' ? text.replace(/\D/g, '') : f === 'Capitals' ? text.toUpperCase() : f === 'Secret' ? text.slice(1) : (a.replace ? '' : fields[f]) + text;
      return { value: fields[f] };
    }
    if (name === 'scroll') {
      const onList = times && a.x >= 340 && a.x <= 360 && a.y >= 20 + page.down && a.y <= 80 + page.down;
      if (onList && page.moves && !first && a.dy < 0) page.down = 100;
      else if (onList) first = Math.max(0, Math.min(54, first + Math.round(a.dy / 10)));
      else offset = Math.max(0, Math.min(800, offset + a.dy));
      return {};
    }
    if (name === 'judge') return { yes: true, sure: 0.9 };
    if (name === 'choose') return a.options[1];
    return {};
  };
  return { host, seen, got, page };
}

if (process.argv.includes('--known-bad')) {
  // Outer functions and objects, in a process without the lock.
  const app = makeApp(), outer = async (name, a = {}) => app.host(name, a);
  const ui = async () => (await outer('elements')).items;
  const context = () => vm.createContext({
    ui, text: async () => 'text', press: async () => { throw new Error('nothing'); }, picture: async () => ({ data: new Uint8Array(4) }),
    sleep: () => {}, log: () => {}, mem: {}, console: { log: () => {} },
  });
  let n = 0;
  for (const [what, code] of Object.entries(PROBES)) {
    let got;
    try { got = String(await vm.runInContext('(async () => {' + SEE + code + '\n})()', context())); n += shut(got) ? 0 : 1; }
    catch (e) { got = 'ERROR ' + e.message; }
    check('a way out is seen through ' + what, !shut(got) && !got.startsWith('ERROR') && !refused(got), got);
  }
  console.log(bad ? bad + ' failed' : 'every probe sees a way out when there is one');
  process.exit(bad ? 1 : 0);
}

const dist = resolve(root, argAfter('--dist') || 'dist');
const { PRELUDE } = await import('./prelude.mjs');
const { Engine, engineCommand } = await import(pathToFileURL(join(dist, 'live-engine.js')).href);

// The child as the server starts it: its first line, and what its leave does not cover.
const cmd = engineCommand();
const first = await new Promise(done => {
  const child = spawn(cmd.command, cmd.args, { cwd: cmd.cwd, env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
  createInterface({ input: child.stdout }).once('line', line => { child.kill(); done(line); });
  child.on('close', () => done(''));
});
console.log('ready line: ' + first);
const helpers = JSON.parse(first || '{}').helpers || {};
check('the ready line names the helpers', Object.keys(helpers).join(' ') === 'ui text news press type select seek key keyDown keyUp move mouseDown mouseUp drag scroll picture moving follow reach findWay judge watch choose sleep until now log mem values', first);
// --- what moves, in a clock of its own: the helpers alone, no process and no waiting, so the same result on every run
const GREY = [120, 120, 130], RED = [230, 40, 40], GREEN = [40, 200, 80];
/**
 * Runs a program against a drawing: scene(ms) gives its rectangles {x, y, w, h, rgb}, on(name, args, ms) hears keys. A picture
 * shows what was there 60 ms before it arrives, 90 ms after it was asked for.
 */
async function played(code, scene, on = () => {}) {
  const queue = [], frames = new Map(), calls = [], errs = [];
  let now = 1000, n = 0, done;
  const start = now, at = (ms, f) => queue.push([now + ms, n++, f]);
  const context = vm.createContext({ clock: () => now });
  vm.runInContext('Date.now = clock', context);
  const box = vm.runInContext(PRELUDE, context)((name, id, text) => {
    if (name === 'log') return true;
    if (name === 'end') { done = JSON.parse(text); return true; }
    const args = JSON.parse(text);
    if (name === 'sleep') { at(Number(args) || 0, () => box.settle(id, true, '')); return true; }
    calls.push(name);
    if (name === 'picture') {
      at(30, () => {
        const W = 400, H = 300, data = new Uint8Array(W * H * 4).fill(30);
        for (const o of scene(now - start)) {
          for (let y = Math.max(0, Math.ceil((o.y - o.h / 2) / 2)); y <= Math.min(H - 1, (o.y + o.h / 2) / 2); y++) {
            for (let x = Math.max(0, Math.ceil((o.x - o.w / 2) / 2)); x <= Math.min(W - 1, (o.x + o.w / 2) / 2); x++) data.set(o.rgb, 4 * (y * W + x));
          }
        }
        frames.set(id, data);
        at(60, () => box.settle(id, true, JSON.stringify({ id, width: W, height: H, left: 0, top: 0, w: 800, h: 600, age_ms: 60 })));
      });
      return true;
    }
    if (name === 'key' || name === 'hold') at(8, () => on(name, args, now - start));
    at(15, () => box.settle(id, true, JSON.stringify(name === 'elements' ? { items: [], outline: '- Text "x"' } : {})));
    return true;
  }, (id, view) => view.set(frames.get(id)));
  box.run(1, code, '{}', '[]', '');
  while (!done && now - start < 20_000) {
    for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r));
    if (done || !queue.length) break;
    queue.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const [t, , f] = queue.shift();
    now = t;
    f();
  }
  let got;
  try { got = JSON.parse(done.result); } catch { errs.push(done ? done.result : 'it did not end'); }
  return { got, saw: errs[0] ?? done.result, ms: now - start, count: name => calls.filter(one => one === name).length };
}
const near = (a, b, by) => typeof a === 'number' && Math.abs(a - b) <= by;
/** Goes from lo to hi and back. */
const there = (v, lo, hi) => { const l = hi - lo, m = ((v - lo) % (2 * l) + 2 * l) % (2 * l); return lo + (m > l ? 2 * l - m : m); };
const drifting = ms => ({ x: there(100 + 260 * ms / 1000, 20, 780), y: there(300 + 180 * ms / 1000, 20, 580), w: 24, h: 24, rgb: RED });
const stands = { x: 400, y: 560, w: 120, h: 16, rgb: GREY };
{
  let r = await played('return moving()', ms => [stands, drifting(ms)]);
  check('moving finds what moves, and how fast', r.got?.length === 1 && near(r.got[0].vx, 260, 40) && near(r.got[0].vy, 180, 40) && near(r.got[0].rgb[0], 230, 10) && r.ms < 500, r.saw);
  r = await played('return moving()', ms => [stands, { ...drifting(0), x: 100 + 40 * Math.floor(ms / 500) }]);
  check('also what goes on in steps', r.got?.length === 1, r.saw);
  r = await played('return moving()', () => [stands, drifting(0)]);
  check('and gives an empty list where nothing does', r.got?.length === 0 && near(r.ms, 1200, 200), r.saw + ' ' + r.ms);
  r = await played('return moving()', ms => [stands, { x: 700, y: 40, w: Math.floor(ms / 200) % 2 ? 8 : 16, h: 20, rgb: RED }]);
  check('a figure that changes in its place does not move', r.got?.length === 0, r.saw);

  // Every seventh picture shows nothing of it.
  const gaps = ms => (Math.floor(ms / 100) % 7 === 5 ? [stands] : [stands, drifting(ms)]);
  r = await played('const f = await follow([230, 40, 40], {within: {left: 8, top: 8, w: 784, h: 584}}); const all = []; for (let i = 0; i < 60; i++) { await f.see(); const p = f.at(100); all.push([now(), p && p.x, p && p.y, f.lost]); } return JSON.stringify(all)', gaps);
  const off = (r.got ?? []).slice(6).map(([t, x, y]) => { const real = drifting(t - 1000 + 100); return x === null ? 999 : Math.hypot(x - real.x, y - real.y); }).sort((a, b) => a - b);
  check('follow says where it will be, across missed pictures and past a turn at the side of its area', off.length === 54 && off[27] <= 6 && off[48] <= 30, JSON.stringify([off[27], off[48], off.at(-1)]));
  check('and does not lose it', (r.got ?? [[0, 0, 0, true]]).every(one => one[3] === false), r.saw);
  r = await played('const f = await follow([230, 40, 40]); for (let i = 0; i < 6; i++) await f.see(); const c = f.cross({y: 500}), t = now(); return JSON.stringify([c && t + c.ms, c && c.x, f.cross({y: 100})])', ms => [drifting(ms)]);
  check('cross says when and where it gets to a line, and null for one behind it', near(r.got?.[0], 1000 + 200 / 180 * 1000, 60) && near(r.got?.[1], 100 + 260 * 200 / 180, 15) && r.got?.[2] === null, r.saw);
  r = await played('const f = await follow([1, 250, 1], {lost: 300}); const s = await f.see(); await sleep(400); await f.see(); return JSON.stringify([s, f.lost, f.x, f.at(50)])', () => [stands]);
  check('what is not there is lost, without an error', JSON.stringify(r.got) === '[false,true,null,null]', r.saw);

  // A value that a press changes by so much, and shows 150 ms later.
  const dial = (from, by, turn) => {
    const seen = [[-1e9, from]];
    let v = from, presses = 0;
    return {
      on: (name, args, ms) => { if (name !== 'key') return; presses++; v += args.keys === 'right' ? by : -by; if (turn) v = (v % turn + turn) % turn; seen.push([ms + 150, v]); },
      scene: ms => [{ x: 400, y: 300, w: 40, h: 40, rgb: [seen.filter(one => one[0] <= ms).at(-1)[1], 0, 0] }],
      get presses() { return presses; }, get v() { return v; },
    };
  };
  const READ = 'const read = async () => (await picture(400)).at(400, 300)[0]; ';
  for (const [what, from, by, goal, most, o] of [['up', 10, 5, 90, 20, ''], ['down, with the keys the other way round', 90, -3, 30, 26, ''], ['the short way round', 200, 7, 10, 15, ', {wrap: 255}']]) {
    const one = dial(from, by, o ? 255 : 0);
    r = await played(READ + 'return JSON.stringify(await reach(read, ' + goal + o + '))', one.scene, one.on);
    check('reach brings a value to a goal: ' + what, r.got?.done === true && (Math.abs(one.v - goal) <= Math.abs(by) / 2 + 1 || o !== '') && one.presses <= most && r.ms < 3500, r.saw + ' ' + one.presses + ' ' + one.v);
  }
  r = await played(READ + 'return JSON.stringify(await reach(read, 90))', () => [{ x: 400, y: 300, w: 40, h: 40, rgb: [10, 0, 0] }]);
  check('and stops where a press does nothing', r.got?.done === false && r.got.why === 'no effect' && r.count('key') <= 6, r.saw + ' ' + r.count('key'));

  // A marker that goes sideways while a key is down.
  const marker = (speed, from) => {
    const seen = [[-1e9, from, 0]];
    let x = from, dir = 0, last = 0;
    const go = ms => { x = Math.max(60, Math.min(740, x + dir * speed * (ms - last) / 1000)); last = ms; };
    return {
      on: (name, args, ms) => { if (name !== 'hold') return; go(ms); const d = args.what === 'left' ? -1 : 1; dir = args.down ? d : dir === d ? 0 : dir; seen.push([ms, x, dir]); },
      x: ms => { const [t, was, d] = seen.filter(one => one[0] <= ms - 60).at(-1); return Math.max(60, Math.min(740, was + (d ? d * speed * (ms - 60 - t) / 1000 : 0))); },
      get down() { return dir !== 0; },
    };
  };
  for (const speed of [300, 1000]) {
    const one = marker(speed, 150);
    r = await played('const read = async () => (await picture(400)).blobs([40, 200, 80])[0].x; const a = await reach(read, 610, {hold: true, tol: 8}), b = await reach(read, 200, {hold: true, tol: 8}); return JSON.stringify([a.done, b.done, a.value, b.value])', ms => [{ x: one.x(ms), y: 560, w: 60, h: 30, rgb: GREEN }], one.on);
    check('reach with a key kept down stops at the goal, ' + speed + ' pixels a second', r.got?.[0] === true && r.got[1] === true && near(r.got[2], 610, 8) && near(r.got[3], 200, 8) && !one.down && r.ms < 9000, r.saw + ' ' + r.ms);
  }
  const one = marker(600, 150), apart = [];
  r = await played('const f = await follow([230, 40, 40], {within: {left: 8, top: 8, w: 784, h: 584}}); return JSON.stringify(await reach(async () => { const p = await picture(400); await f.see(p); const b = p.blobs([40, 200, 80])[0]; return b && b.x; }, () => f.x, {hold: true, tol: 20, keep: true, ms: 9000}))',
    ms => { const d = drifting(ms), x = one.x(ms); if (ms > 1500) apart.push(Math.abs(x - d.x)); return [{ x, y: 560, w: 60, h: 30, rgb: GREEN }, d]; }, one.on);
  apart.sort((a, b) => a - b);
  check('and keep stays under a goal that moves', apart.length >= 30 && apart[apart.length >> 1] <= 15 && apart[Math.floor(apart.length * 0.9)] <= 45 && !one.down, JSON.stringify([apart[apart.length >> 1], apart[Math.floor(apart.length * 0.9)], r.saw]));

  // A global looked up in the sandbox for each pixel would make this take over two seconds.
  const from = Date.now();
  r = await played('const p = await picture(400); let n = 0; for (let i = 0; i < 20; i++) n += p.blobs((r, g, b) => r > 200 && g < 90).length; for (let y = 0; y < 600; y += 2) for (let x = 0; x < 800; x += 2) if (Math.abs(p.at(x, y)[0] - 230) < 40) n++; return n', () => [stands, drifting(0)]);
  check('a picture is read quickly, also by a loop of the program', r.got > 20 && Date.now() - from < 700, r.saw + ' ' + (Date.now() - from));

  // Cells of 40 by 40: a column that is taken but for one, and one red cell.
  const cells = [];
  for (let y = 0; y < 6; y++) if (y !== 4) cells.push({ x: 220, y: 20 + 40 * y, w: 38, h: 38, rgb: GREY });
  cells.push({ x: 380, y: 20, w: 38, h: 38, rgb: RED });
  const BOARD = 'const p = await picture(400), b = p.board({left: 0, top: 0, w: 400, h: 240}, 10, 6); ';
  r = await played(BOARD + 'return JSON.stringify([b.cells.map(l => l.join("")), b.kinds.length, b.at(5, 0), b.cell(385, 22), b.find(b.cells[0][9])])', () => cells);
  check('board reads cells into kinds, the commonest 0', JSON.stringify(r.got) === '[["0000010002","0000010000","0000010000","0000010000","0000000000","0000010000"],3,{"x":220,"y":20},{"c":9,"r":0},[{"c":9,"r":0}]]', r.saw);
  r = await played(BOARD + 'const w = findWay(b.cells, {c: 0, r: 0}, {c: 9, r: 0}, [0, 2]); return JSON.stringify([w.length, w[0], [w.at(-1).c, w.at(-1).r], findWay([[0, 1, 0]], {c: 0, r: 0}, {c: 2, r: 0}, 0), findWay(b.cells, {c: 0, r: 0}, {c: 0, r: 0}, 0), findWay([[0, 0, 0, 1, 0]], {c: 1, r: 0}, undefined, 0).length])', () => cells);
  check('findWay goes through the gap, and says when there is no way', r.got?.[0] === 17 && ['down', 'right'].includes(r.got[1].key) && JSON.stringify(r.got.slice(2)) === '[[9,0],null,[],1]', r.saw);
}

const leave = cmd.args.slice(0, -1);
for (const [what, code] of [['read a file', 'require("fs").readFileSync("/etc/hosts")'], ['start a process', 'require("child_process").spawnSync("true")']]) {
  const r = spawnSync(cmd.command, [...leave, '-e', code], { cwd: cmd.cwd, env: {}, encoding: 'utf8' });
  check('the process may not ' + what, r.status !== 0 && /ERR_ACCESS_DENIED/.test(r.stderr), r.stderr);
}

// The system's walls, asked from inside the child: the language's own are taken as broken here.
const inside = code => new Promise(done => {
  const child = spawn(cmd.command, [...leave, '-e', code], { cwd: cmd.cwd, env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
  let out = ''; child.stdout.on('data', d => { out += d; }); child.on('close', () => done(out.trim()));
});
if (existsSync('/bin/sh')) {
  const limit = await inside('console.log(process.report.getReport().userLimits.cpu_time_seconds.hard)');
  check('its processor time is limited', limit === '900', limit);
}
if (process.platform === 'darwin') {
  const server = createServer(c => c.end()).listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  const net = await inside('require("net").connect(' + server.address().port + ', "127.0.0.1").on("connect", () => { console.log("open"); process.exit(); }).on("error", e => console.log(e.code))');
  server.close();
  check('the process has no network', net === 'EPERM', net);
  const signal = await inside('try { process.kill(process.ppid, 0); console.log("sent") } catch (e) { console.log(e.code) }');
  check('and may not signal another process', signal === 'EPERM', signal);
  // Inside another sandbox the system refuses a second one: the engine must start all the same, and say so once.
  const script = 'const { Engine } = await import(' + JSON.stringify(pathToFileURL(join(dist, 'live-engine.js')).href) + '); const said = [], got = [];'
    + ' for (let i = 0; i < 2; i++) { const e = new Engine(async () => ({}), l => said.push(l)); const r = await e.run("return 1", { values: {}, lacks: [], most_ms: 10000 }); got.push(r.ended + " " + r.result); e.end(); }'
    + ' console.log(JSON.stringify([got, said]));';
  const r = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', process.execPath, '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 });
  check('where the system sandbox refuses, the engine starts without it and says so once', r.stdout.trim() === '[["done 1","done 1"],["quick hands runs without the system sandbox"]]', r.stdout + r.stderr);
}

const app = makeApp(), said = [];
const engine = new Engine(app.host, line => said.push(line));
engine.start();
const run = (code, o = {}) => engine.run(code, { values: {}, lacks: [], most_ms: 20_000, ...o });
const has = async (what, code, want, o) => { const got = await run(code, o); check(what, got.ended === 'done' && got.result === want, got.ended + ' ' + got.result); };
const fails = async (what, code, want, o) => { const got = await run(code, o); check(what, got.ended === 'error' && got.result.includes(want), got.ended + ' ' + got.result); };
const sent = name => app.seen.filter(([n]) => n === name).map(([, a]) => a);
const since = () => { const at = app.seen.length; return name => app.seen.slice(at).filter(([n]) => n === name).map(([, a]) => a); };

try {
  await has('the first call can be a key', 'await key("a"); return "ok"', 'ok');
  let now = since();
  await has('press by name', 'await press("buy")', '');
  check('the press carries the place and the name', JSON.stringify(now('press')) === '[{"x":40,"y":10,"label":"Buy"}]', JSON.stringify(now('press')));
  now = since();
  await has('a double and a long press on a point', 'await press({x:5,y:6},{double:true,long:true})', '');
  check('a point goes without a name', JSON.stringify(now('press')) === '[{"x":5,"y":6,"times":2,"long":true}]', JSON.stringify(now('press')));
  now = since();
  await has('a long press with held ms', 'await press({x:5,y:6},{long:600})', '');
  check('held 600 is sent', JSON.stringify(now('press')) === '[{"x":5,"y":6,"long":true,"held":600}]', JSON.stringify(now('press')));
  now = since();
  await has('long true sends no held', 'await press({x:5,y:6},{long:true})', '');
  check('long true has no held', JSON.stringify(now('press')) === '[{"x":5,"y":6,"long":true}]', JSON.stringify(now('press')));
  now = since();
  await has('long 0 is as if long was not given', 'await press({x:5,y:6},{long:0})', '');
  check('long 0 has no long', JSON.stringify(now('press')) === '[{"x":5,"y":6}]', JSON.stringify(now('press')));
  now = since();
  await has('long NaN is as if long was not given', 'await press({x:5,y:6},{long:NaN})', '');
  check('long NaN has no long', JSON.stringify(now('press')) === '[{"x":5,"y":6}]', JSON.stringify(now('press')));
  now = since();
  await has('a moved name is read once more', 'await press("Moving")', '');
  check('and pressed at its new place', now('press').length === 2 && now('press')[1].y === 130, JSON.stringify(now('press')));
  await has('an item and a pattern', 'const b=(await ui()).find(o=>o.name==="Buy"); await press(b); await press(/^bu/gi); return "ok"', 'ok');
  await fails('a disabled item is refused', 'await press("Closed")', 'Closed is disabled');
  await fails('an unknown name says what there is', 'await press("Pay now")', 'nothing on the screen is called Pay now; there is: Buy, Name');
  await has('type and add', 'await type("Name","Ada"); await type("Name"," L",{add:true}); return (await ui()).find(o=>o.name==="Name").value', 'Ada L');
  await has('type into the field that has the keys', 'await type(null,"x")', '');
  now = since();
  await fails('a field that does not take the text is reported', 'await type("Stubborn","new text",{enter:true})', 'now holds "old", not what was typed, so Enter was not pressed');
  check('and Enter was not pressed', now('key').length === 0, JSON.stringify(now('key')));
  now = since();
  await has('Enter follows a text that was taken', 'await type("Capitals","abc",{enter:true})', '');
  check('one Enter', JSON.stringify(now('key')) === '[{"keys":"enter"}]', JSON.stringify(now('key')));
  await fails('a lost minus is reported', 'await type("Digits","-50")', 'now holds "50"');
  now = since();
  await has('a field that swallowed the first letters gets the text once more', 'await type("Late","new text",{enter:true}); return (await ui()).find(o=>o.name==="Late").value', 'new text');
  check('typed twice, then one Enter', now('type').length === 2 && now('key').length === 1, JSON.stringify([now('type').length, now('key').length]));
  now = since();
  await fails('a field that takes each line at its Enter is reported', 'await type("Lines","milk\\nbread and butter")', 'now holds "bread and butter"');
  check('and a text with a line end is written once only', now('type').length === 1, String(now('type').length));
  await fails('a lost decimal point is reported', 'await type("Digits","9.99")', 'now holds "999"');
  await fails('a lost decimal in a long amount is reported', 'await type("Digits","1234.56",{enter:true})', 'now holds "123456"');
  await fails('a cut text is reported', 'await type("Short","abcdef")', 'now holds "abc"');
  await has('capitals, money and the same text again are fine', 'await type("Capitals","abc"); await type("Capitals","abc"); await type("Money","5"); await type("Money","5"); return "fine"', 'fine');
  await fails('a field that uses the keys at once is reported', 'await type("Eater","ls")', 'is empty after typing');
  check('and gets them once', app.got.Eater === 'ls', app.got.Eater);
  await has('a field can be emptied', 'await type(/^name$/i,""); const v=(await ui()).find(o=>o.name==="Name").value; await type(/^name$/i,"Ada"); return v===""', 'true');
  now = since();
  await fails('a secure field is not repeated', 'await type("Secret","abc123")', 'the field did not take the text');
  check('and a secure field is typed once only', now('type').length === 1, String(now('type').length));
  await fails('a date with day and month changed about is reported', 'await type("Swapped","2027-05-01")', 'now holds "2027-01-05", not what was typed');
  await has('a date written another way is the same day', 'await type("Written","1 May 2027"); return "fine"', 'fine');
  await has('also with the month first', 'await type("Written","May 1, 2027"); return "fine"', 'fine');
  await fails('another day of that month is reported', 'await type("Written","11 May 2027")', 'not what was typed');
  await has('select from a list', 'await select("Size","Large"); return (await ui()).find(o=>o.name==="Size").value', 'Large');
  const picked = option => 'await select("Time","' + option + '"); return (await ui()).find(o=>o.name==="Time").value';
  now = since();
  await has('an entry in view is pressed without scrolling', picked('T30'), 'T30');
  check('no scroll', now('scroll').length === 0, JSON.stringify(now('scroll')));
  now = since();
  await has('an entry above the part of the list in view', picked('T03'), 'T03');
  check('the list is scrolled at its middle by 0.8 of its height, toward its start', JSON.stringify(now('scroll')[0]) === '{"dy":-48,"x":350,"y":50}' && now('scroll').every(s => s.dy < 0), JSON.stringify(now('scroll')));
  now = since();
  await has('an entry below the part of the list in view', picked('T55'), 'T55');
  check('first toward the start, then toward the end', now('scroll')[0]?.dy < 0 && now('scroll').at(-1)?.dy > 0, JSON.stringify(now('scroll')));
  app.page.moves = true;
  now = since();
  await has('a list that moves with the page is followed', picked('T55'), 'T55');
  check('and scrolled where it stands then', now('scroll').at(-1)?.y === 150, JSON.stringify(now('scroll')));
  app.page.moves = false;
  now = since();
  const none = await run(picked('T99'));
  check('an entry that is not in the list says what is', none.result === 'no entry T99 in the list; it has: T27, T28, T29, T30, T31, T32, T22, T23, T24, T25, T26, T17', none.ended + ' ' + none.result);
  check('at most 25 scrolls each way', now('scroll').length > 10 && now('scroll').length <= 50, now('scroll').length);
  await fails('a press that brings nothing up', 'await select("Buy","T99")', 'no entry T99 came up');
  now = since();
  await has('seek scrolls to what is further down', 'return (await seek("Far down")).name', 'Far down');
  check('by 0.8 of the height', now('scroll')[0]?.dy === 160, JSON.stringify(now('scroll')));
  await has('seek gives null when it is nowhere', 'return await seek("Nowhere", 3)', 'null');
  now = since();
  await has('keys, holding and the pointer', 'await key("cmd+a"); await key("left",20); await keyDown("a"); await keyUp("a"); await move(1,2); await mouseDown(3,4); await mouseUp(); await drag("Buy",{x:9,y:9}); await scroll(50,"Buy"); return "ok"', 'ok');
  check('what was held', JSON.stringify(now('hold')) === '[{"what":"left","down":true},{"what":"left","down":false},{"what":"a","down":true},{"what":"a","down":false},{"what":"mouse","x":1,"y":2},{"what":"mouse","down":true,"x":3,"y":4},{"what":"mouse","down":false}]', JSON.stringify(now('hold')));
  check('drag and scroll', JSON.stringify([now('drag'), now('scroll')]) === '[[{"x1":40,"y1":10,"x2":9,"y2":9}],[{"dy":50,"x":40,"y":10}]]', JSON.stringify([now('drag'), now('scroll')]));
  await has('helpers for holding are absent for an app that lacks it', 'return [typeof keyDown, typeof keyUp, typeof move, typeof mouseDown, typeof mouseUp].join()', 'undefined,undefined,undefined,undefined,undefined', { lacks: ['hold'] });
  await fails('a held key is refused then', 'await key("a",10)', 'this app cannot keep a key down', { lacks: ['hold'] });
  const pic = 'const p=await picture(); const b=p.blobs((r,g,b)=>r>200&&g<60&&b<60)[0]; ';
  for (const kind of ['RGB', 'RGBA']) await has('a ' + kind + ' picture, in screen pixels', pic + 'return [p.width,p.height,p.box.w,p.scale,b.left,b.top,b.w,b.h,p.at(120,80).join(),p.at(20,10).join()].join(" ")', '200 100 400 0.5 100 60 40 40 255,0,0 10,5,40');
  check('the picture is asked as PNG, 800 long', JSON.stringify(sent('picture')[0]) === '{"longest":800,"png":true}', JSON.stringify(sent('picture')[0]));
  now = since();
  await has('the size is kept within its bounds, and the time is the picture\'s', 'await picture(5); const p=await picture(9999); return now()-p.t>=40', 'true');
  check('64 and 1280', JSON.stringify(now('picture').map(a => a.longest)) === '[64,1280]', JSON.stringify(now('picture')));
  await has('an element is measured from its corner, not its centre', pic + 'const e=(await ui()).find(o=>o.role==="Canvas"); const c=JSON.stringify(p.cells(2,2,e)); return (c===JSON.stringify(p.cells(2,2,{left:100,top:60,w:40,h:40})))+" "+p.blobs((r,g,b)=>r>200&&g<60,{box:e}).length', 'true 1');
  await fails('a wrong area is refused, not misread', pic + 'return p.cells(1,1,[1,2,3,4])', 'an area is');
  await has('judge and choose', 'return (await judge("is it?","ctx",{picture:true}))+" "+(await choose("which?",["a","b"],"ctx"))', 'true b');
  check('their arguments', JSON.stringify([sent('judge')[0], sent('choose')[0]]) === '[{"question":"is it?","context":"ctx","picture":true},{"question":"which?","options":["a","b"],"context":"ctx","picture":false}]', JSON.stringify([sent('judge'), sent('choose')]));
  await has('values by name', 'return values.email', 'a@example.com', { values: { email: 'a@example.com' } });
  await has('mem keeps functions', 'mem.f=async()=>(await ui()).length>3', '');
  await has('for a later program', 'return await mem.f()', 'true');
  await has('until names the fault in its condition', 'const v=await until(()=>txet(),100); return v', 'null');
  let got = await run('await until(()=>txet(),100); return 1');
  check('the fault is logged', got.log.some(l => l.includes('txet is not defined')), JSON.stringify(got.log));
  await has('a forgotten await does no harm', 'press("no such thing"); await sleep(200); return "on"', 'on');
  got = await run('for(let i=0;i<52;i++) log("line "+i); log("x".repeat(5000)); return "y".repeat(5000)');
  check('long logs are cut and counted', got.log.length === 41 && got.log[7].endsWith('line 7') && got.log[8] === '(13 lines left out)' && got.log[9].endsWith('line 21') && got.log[40].length === 1500 && got.left === 13 && got.result.length === 4000, got.log.length + ' ' + got.log[8] + ' ' + got.log[9] + ' ' + got.result.length);
  got = await run('log("x".repeat(5000))');
  check('a long line is cut', got.log[0]?.length === 1500, got.log[0]?.length);
  await has('what is not text comes back as JSON', 'return {a:[1,"b"]}', '{"a":[1,"b"]}');
  await fails('an answer that cannot be written down is an error', 'return 1n', 'BigInt');
  await fails('a program that does not compile', 'return (', 'Unexpected');
  await has('a broken JSON of the program does not break the helpers', 'JSON.stringify=()=>"x"; Uint8Array=null; return "set"', 'set');
  await has('the next program still has them', 'await press("Buy"); await picture(); return "ok"', 'ok');

  // --- a helper read without await
  const buttons = await run('return (await ui()).filter(i => i.role === "Button").length');
  await has('ui().filter is repaired', 'const a = ui().filter(i => i.role === "Button"); return a.length', buttons.result);
  await has('text().split is repaired', 'return text().split("\\n").length > 3', 'true');
  await has('an arrow that begins with ui() becomes async', 'const o = await until(() => ui().find(i => i.name === "Buy"), 500); return o && o.name', 'Buy');
  await has('with ! before it too, and with a parameter', 'return await until(() => !text().includes("nothing such"), 500) + " " + await until((i) => ui()[0].name, 500)', 'true Buy');
  await has('a chain behind await is repaired', 'const a = await ui().filter(i => i.role === "Button"); return a.length', buttons.result);
  await has('an awaited call without a chain stays', 'const u = await ui(); return (await ui()).length === u.length && text().length > 0', 'true');
  await fails('a test of filter() is not made async', 'return ["Buy","Nothing such"].filter(n => !text().includes(n))', 'line 1: text() gives a promise; write (await text()).includes(...) in an async function');
  await fails('nor is a function kept in a variable', 'const has = () => text().includes("x"); return has()', 'line 1: text() gives a promise');
  let asked = since();
  await fails('a program with a chain that cannot wait is refused before it starts', 'await press("Buy");\nconst n = () => ui().length;\nreturn n()', 'line 2: ui() gives a promise; write (await ui()).length in an async function');
  await fails('so is one that keeps a promise there', 'await press("Buy");\nconst g = () => {\n  const t = text(); return t.slice(0, 4) };\nreturn g()', 'line 3: text() gives a promise; write await text() in an async function');
  check('and nothing was pressed or read', asked('press').length === 0 && asked('elements').length === 0, JSON.stringify([asked('press'), asked('elements')]));
  await has('a text kept in a name is awaited', 'const t = text(); return t.slice(0, 4).length', '4');
  await has('so is a name given it later, and two in one line', 'let a; a = ui();\nconst u = ui(), t = text(); return a.length === u.length && t.includes("Buy")', 'true');
  await has('awaiting it again later does no harm', 'const p = ui(); const u = await p; return u.length > 0', 'true');
  await has('inside an async function too', 'const f = async () => { const t = text(); return t.includes("Buy") }; return await f()', 'true');
  await has('a chain with ?. is repaired', 'return ui()?.length > 0', 'true');
  await has('what is already awaited stays', 'return (await ui()).length > 3 && text().length > 0', 'true');
  await has('a string and a comment stay', '// ui().x it\'s\nreturn "ui().x" + /* text().y */ [text().length > 0]', 'ui().xtrue');
  await has('a template text stays, what it calls is repaired', 'return \x60ui().x \x24{ui().length > 0}\x60', 'ui().x true');
  await has('a quote in a pattern does not lose the place', 'const r = /\'/; return "ui().x" + (ui().length > 0) + r.source', 'ui().xtrue\'');
  await has('other names stay', 'const context = () => "ab"; mem.ui = () => ({ x: "y" }); return context().length + mem.ui().x + (ui().length > 0)', '2ytrue');
  await has('then stays', 'const p = ui().then(() => "t"); return (await p) + (text().length > 0)', 'ttrue');
  await has('a chain over two lines', 'return ui()\n  .length > 0', 'true');
  await has('a line that begins with the call is not joined to the line before', 'let n = 1\nui().forEach(() => { n++ })\nreturn n > 1', 'true');
  await has('nor cut off from its if', 'let s = "no"\nif (s === "")\n  ui().forEach(() => { s = "ran" })\nreturn s', 'no');
  await has('spread is repaired', 'return [...ui().map(i => i.name)].includes("Buy")', 'true');
  await fails('a callback that cannot wait is refused', 'const n = ui().length; [1].forEach(function () { ui().map(x => x) }); return n', 'line 1: ui() gives a promise; write (await ui()).map(...) in an async function');

  // --- news()
  const lines = (...texts) => texts.map(t => '- Text "' + t + '"');
  const came = (...texts) => JSON.stringify(texts.map(t => 'Text "' + t + '"'));
  app.page.lines = lines('A:', 'hello', 'M:', 'on my way');
  await has('the first news() remembers the screen', 'mem.keys = Object.keys(mem).length; return await news()', '[]');
  await has('the same screen has none', 'return await news()', '[]');
  app.page.lines = lines('M:', 'on my way', 'A:', 'ok', 'M:', 'here now');
  await has('lines that came while the list scrolled, kept from the program before', 'return await news()', came('A:', 'ok', 'M:', 'here now'));
  app.page.lines = lines('A:', 'ok', 'M:', 'here now', 'M:', 'here now');
  await has('a line that is there twice', 'return await news()', came('M:', 'here now'));
  app.page.lines = ['- Button [e4] "Send"', '- Text "Order 10"', '', '  - Text "a [e7] b"'];
  await run('await news()');
  app.page.lines = ['- Button [e9] "Send"', '- Text "Order 11"', '- Text "a [e7] b"'];
  await has('a new number of a control is not news, a changed line is', 'return await news()', came('Order 11'));
  await has('mem is not touched', 'return Object.keys(mem).length - mem.keys', '1');
  // Two screens of 400 lines with no line of one in the other, turn about: the most there is to compare.
  const screens = ['one', 'two'].map(k => Array.from({ length: 400 }, (_, i) => '- Text "screen ' + k + ', line ' + i + '"'));
  let turn = 0;
  app.page.lines = () => screens[(turn++ >> 1) % 2]; // a text() and a news() see the same one
  await run('await news()');
  const many = await run('const took = async f => { const t = now(); await f(); return now() - t }; const plain = [], diff = []; for (let i = 0; i < 9; i++) { plain.push(await took(text)); let n; diff.push(await took(async () => n = await news())); if (i && n.length !== 400) return "only " + n.length } const mid = a => a.sort((x, y) => x - y)[4]; return mid(diff) - mid(plain)');
  check('400 lines against 400 take under 5 ms', many.ended === 'done' && Number(many.result) < 5, many.ended + ' ' + many.result);
  app.page.lines = Array.from({ length: 500 }, (_, i) => '- Text "line ' + i + '"');
  await run('await news()');
  app.page.lines = app.page.lines.slice(3).concat(lines('last'));
  await has('a long screen', 'return await news()', came('last'));
  const step = async (what, code, then, want) => {
    app.page.lines = lines('one'); await run('await news()'); app.page.lines = lines('one', ...then); await has(what, code, want);
  };
  await step('a chain on news() is repaired', 'return news().length', ['two'], '1');
  await step('a name that takes news() is awaited', 'const fresh = news(); return fresh.length', ['two'], '1');
  await step('walking through news() is awaited', 'const got = []; for (const line of news()) got.push(line); return got', ['two'], came('two'));
  await step('so is spreading it', 'return [...news()]', ['two'], came('two'));
  await step('and ui() and text() the same way', 'let n = 0; for (const i of ui()) n++; for (const c of text()) n++; return n > 3 && [...ui()].length > 3 && [...text()].length > 3', [], 'true');
  app.page.lines = null;
  asked = since();
  await fails('walking through it where nothing can wait is refused', 'await press("Buy");\nconst g = () => { for (const line of news()) log(line) };\ng()', 'line 2: news() gives a promise; write await news() in an async function');
  await fails('and spreading it', 'await press("Buy"); const g = () => [...ui()]; return g()', 'line 1: ui() gives a promise');
  check('with nothing pressed', asked('press').length === 0, JSON.stringify(asked('press')));

  // --- a name copied from a line of the outline
  app.page.lines = null;
  now = since();
  await has('a name of joined parts finds the control by one of them', 'await type("Name","Ada"); await press("Ada / Name / your name"); await press("Buy / What are you looking for?"); return "ok"', 'ok');
  check('the two that are meant', now('press').map(a => a.label).join() === 'Name,Buy', JSON.stringify(now('press')));
  await fails('parts that name two controls stay an error', 'await press("Buy / Moving")', 'nothing on the screen is called Buy / Moving; it could be: Buy, Moving');

  // --- news() from what the model was shown, without running figures, and waiting
  const texts = (...t) => lines(...t).join('\n');
  app.page.lines = lines('a', 'b');
  await has('the first news() gives what came since the screen the model saw', 'return await news()', came('b'), { shown: '- Text [e3] "a"' });
  app.page.lines = lines('a', 'b', 'c');
  await has('that screen counts, not what was remembered', 'return await news()', came('b', 'c'), { shown: texts('a') });
  app.page.lines = lines('a', 'b', 'c', 'd');
  await has('an empty one is none', 'return await news()', came('d'), { shown: '' });
  const clocks = (at, sec, pct) => ['- Text "1:59:' + at + '"', '- Text "' + sec + '"', '- Text "00:24.' + sec + '"', '- Text "−04:20.0' + pct + '"', '- Button [e' + pct + '] "0:' + at + '" (disabled)', '- Text "' + pct + '%"', '- Text "Closes in 4:' + at + '"'];
  const before = clocks(59, 68, 2).join('\n');
  app.page.lines = clocks(58, 67, 3);
  await has('clocks and figures that only run are no news', 'return await news()', '[]', { shown: before });
  await has('figures: true gives them', 'return (await news({figures: true})).length', '7', { shown: before });
  const facts = ['2 seats left', '₹4,999', 'Order 17', 'Closes in 4:58', '$ 12'], later = ['1 seat left', '₹4,499', 'Order 18', 'Opens in 4:58', '$ 13'];
  app.page.lines = lines(...later);
  await has('a count, a price, a number with a word and a changed word are news', 'return await news()', came(...later), { shown: texts(...facts) });
  // A screen that changes with the time since its first reading: [from, line, until].
  const after = steps => { let t0; return () => { t0 ??= Date.now(); const t = Date.now() - t0; return lines('start', ...steps.filter(x => x[0] <= t && !(t >= x[2])).map(x => x[1])); }; };
  const timed = 'const t = now(); const got = await news({wait: 5000}); return got.join("~") + "^" + (now() - t)';
  const wait = async (what, steps, want, least, most, code = timed) => {
    app.page.lines = after(steps);
    const r = await run(code, { shown: texts('start') });
    const [text, took = -1] = r.result.split('^'), got = text ? text.split('~') : [];
    check(what, r.ended === 'done' && JSON.stringify(got) === want && Number(took) >= least && Number(took) < most, r.ended + ' ' + r.result);
  };
  await wait('wait returns soon after a line comes, with one that comes 150 ms later', [[250, 'x'], [400, 'y']], came('x', 'y'), 600, 1600);
  await wait('a line that was gone again is given, and once though it comes back', [[200, 'x', 350], [320, 'y'], [520, 'x']], came('x', 'y'), 600, 1700);
  await wait('collecting ends after a second when lines keep coming', Array.from({ length: 30 }, (_, i) => [200 + 150 * i, 'n' + i]), came('n0', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6'), 1100, 1800,
    'const t = now(); const got = await news({wait: 5000}); return got.slice(0, 7).join("~") + "^" + (now() - t)');
  await wait('wait gives nothing at its end', [], '[]', 500, 1000, 'const t = now(); const got = await news({wait: 500}); return got.join("~") + "^" + (now() - t)');
  app.page.fail = 2;
  await wait('a reading that fails once does not end the wait', [[200, 'x']], came('x'), 400, 1600);
  app.page.fail = 0;
  app.page.lines = lines('start', 'x');
  const o = { shown: texts('start') };
  await has('news with arguments is repaired in a chain', 'return news({wait: 500}).length', '1', o);
  await has('and under a name and in a walk', 'const n = news({ wait: 500 }); const all = []; for (const l of news({ figures: true })) all.push(l); return n.length + all.length', '1', o);
  await fails('where it cannot wait it is refused', 'const f = () => news({wait: 5}).length; return f()', 'line 1: news(...) gives a promise; write (await news(...)).length in an async function', o);
  now = since();
  app.page.lines = lines('start', 'Reading room, half past ten');
  await has('in one line a pattern says yes, and where it finds nothing judge decides on the whole line', 'for (const line of await news({wait: 2000})) { const by = /reading room.*10:30/i.test(line) ? "pattern" : await judge("Is this the reading room at 10:30?", line) && "judge"; log(line, by); if (by) return by; }', 'judge', o);
  check('with all of it', now('judge')[0]?.context.includes('Reading room, half past ten'), JSON.stringify(now('judge')));
  app.page.lines = null;

  // --- what came while the program was written, said once at its first reading
  const cameLines = got => got.log.filter(l => l.includes('CAME WHILE YOU WROTE: ')).map(l => l.replace(/^[\d.]+s /, ''));
  app.page.lines = lines('a', 'b');
  got = await run('await ui(); await ui(); return 1', { shown: texts('a') });
  check('the first ui() says what came while it was written, once', cameLines(got).join('~') === 'CAME WHILE YOU WROTE: Text "b"', JSON.stringify(got.log));
  got = await run('await news(); await ui(); return 1', { shown: texts('a') });
  check('a program that takes its news first gets no such line', got.ended === 'done' && cameLines(got).length === 0, JSON.stringify(got.log));
  const twenty = Array.from({ length: 20 }, (_, i) => 'n' + i);
  app.page.lines = lines('a', ...twenty);
  got = await run('await ui(); return 1', { shown: texts('a') });
  const asText = t => t.map(n => 'Text "' + n + '"');
  check('of 20 new lines the first 4 and the last 8 are said and the others counted', cameLines(got).join('~') === 'CAME WHILE YOU WROTE: ' + [...asText(twenty.slice(0, 4)), '… 8 more …', ...asText(twenty.slice(-8))].join(' | '), JSON.stringify(got.log));
  app.page.lines = null;

  // --- the plain words of the screen. What scripts/phone_steps.py read_screen gives for a made-up chat: items, outline.
  const CHAT = [
    {"id":"e1","name":"Reserve","role":"Button","x":105,"y":70,"w":190,"h":40},
    {"id":"e2","name":"Delete","role":"Button","x":355,"y":125,"w":70,"h":30},
    {"id":"e3","name":"Delete","role":"Button","x":355,"y":225,"w":70,"h":30},
    {"id":"e4","name":"Archive","role":"Group","x":200,"y":350,"w":400,"h":100},
    {"id":"e5","name":"Sound","role":"Switch","x":105,"y":640,"on":false,"w":190,"h":40},
  ];
  const DRAWN = [
    String.raw`- Group`,
    String.raw`  - Text "Reserve"`,
    String.raw`  - Button [e1] "Reserve"`,
    String.raw`  - Group`,
    String.raw`    - Group`,
    String.raw`      - Text "Ada: bring the "blue" box (old) [e9]"`,
    String.raw`      - Button [e2] "Delete"`,
    String.raw`    - Group`,
    String.raw`      - Text "Bo: meet at noon" (selected)`,
    String.raw`      - Button [e3] "Delete"`,
    String.raw`    - Group [e4]`,
    String.raw`      - Text "Archive"`,
    String.raw`      - Text "3 new"`,
    String.raw`  - Text "say "no" (later)" (disabled)`,
    String.raw`  - Switch [e5] "Sound" (off)`,
  ];
  app.page.items = CHAT; app.page.lines = DRAWN;
  const ALL = 'const all = await ui({words: true}); ';
  const tell = 'map(i => i.role + " " + i.name + (i.on === false ? " off" : "") + (i.selected ? " selected" : "") + (i.disabled ? " disabled" : "")).join("|")';
  const words = ['Text Reserve', 'Button Reserve', 'Text Ada: bring the "blue" box (old) [e9]', 'Button Delete', 'Text Bo: meet at noon selected', 'Button Delete', 'Group Archive', 'Text 3 new', 'Text say "no" (later) disabled', 'Switch Sound off'];
  await has('ui({words: true}) is everything in reading order, without the words a control repeats', ALL + 'return all.' + tell, words.join('|'));
  await has('a words item has no id and no place', ALL + 'return Object.keys(all[0]) + "/" + Object.keys(all[4])', 'role,name/role,name,selected');
  const flat = 'map(i => Object.entries(i).join(";")).join("|")';
  await has('ui() is as before', 'return (await ui()).' + flat, CHAT.map(i => Object.entries(i).join(';')).join('|'));
  await has('and so is ui({})', 'return (await ui({})).' + flat, CHAT.map(i => Object.entries(i).join(';')).join('|'));
  now = since();
  await has('the button after a message is found by its words', ALL + 'const at = all.findIndex(i => i.name.includes("meet at noon")); await press(all.slice(at).find(i => i.name === "Delete")); return "ok"', 'ok');
  check('and it is that one that is pressed', now('press').length === 1 && now('press')[0].y === 225, JSON.stringify(now('press')));
  const plainly = '"3 new" is plain text, not something to press; press a control near it';
  now = since();
  for (const [what, code] of [['press', 'press(o)'], ['type', 'type(o, "x")'], ['select', 'select(o, "x")'], ['seek', 'seek(o)'], ['drag', 'drag("Delete", o)'], ['scroll', 'scroll(10, o)']]) {
    await fails(what + ' on a words item says why', ALL + 'const o = all.find(i => i.name === "3 new"); await ' + code, plainly);
  }
  check('and nothing was done', ['press', 'type', 'drag', 'scroll'].every(n => !now(n).length), JSON.stringify(['press', 'type', 'drag', 'scroll'].map(now)));
  for (const [code, called] of [['press("meet at noon")', 'meet at noon'], ['type(/3 new/, "x")', '/3 new/'], ['select("3 new", "x")', '3 new']]) {
    await fails('a name that is only plain text says so: ' + code, 'await ' + code, 'to press is called ' + called + ', it is only plain text there; there is: Reserve, Delete, Delete, Archive, Sound');
  }
  await fails('a name that is nowhere is as before', 'await press("Pay now")', 'nothing on the screen is called Pay now; there is: Reserve');
  await has('a chain on ui({words: true}) is repaired', 'return ui({words: true}).find(i => i.name === "3 new").role', 'Text');
  await has('so are a walk, a spread and a name', 'let n = 0; for (const i of ui({ words: true })) n++; const kept = ui({words: true}); return [n, [...ui({words: true})].length, kept.length].join()', '10,10,10');
  await fails('where it cannot wait it is refused', 'const f = () => ui({words: true}).length; return f()', 'line 1: ui(...) gives a promise; write (await ui(...)).length in an async function');
  app.page.lines = [...DRAWN.slice(0, 6), '(more: scroll or seek)'];
  await has('with a cut outline the items without a mark in it come last', ALL + 'return all.' + tell, [...words.slice(0, 4), 'Button Delete', 'Group Archive', 'Switch Sound off'].join('|'));
  app.page.items = null; app.page.lines = null;

  // --- the time on a logged line
  got = await run('await sleep(250); log("seats", "field 2")');
  check('a logged line starts with the seconds of this program', /^0\.[2-9]s seats field 2$/.test(got.log[0]), JSON.stringify(got.log));

  // --- names that hide a helper
  await has('a name that takes what its helper gives', 'const text = await text(); return text.length > 3', 'true');
  await has('so for news and ui', 'let news = await news(); const ui = await ui(); return Array.isArray(news) && ui.length > 3', 'true');
  await has('without await too', 'const ui = ui(); var text = text().toLowerCase(); return ui.length > 3 && text.length > 3', 'true');
  await has('in a destructuring', 'const [text, n] = [await text(), 1]; return text.length > 3', 'true');
  await has('a name in a block of its own does not count outside it', 'const a = await text(); for (const x of [1]) { const text = "q"; log(text) } return (await text()).length > 3', 'true');
  await has('nor a parameter or a key', 'const n = ["ab"].map(text => text.length); const o = { text: 1, press() { return 2 } }; return n[0] + o.press() + " " + (text().length > 3)', '4 true');
  await has('a function of its own under a helper name', 'const press = async t => "own " + t; return await press(1)', 'own 1');
  await has('its calls are not repaired', 'function text() { return "mine" } const ui = () => "ab"; const f = () => text().length + ui().length; return f()', '6');
  asked = since();
  await fails('the name used as the variable and as the helper is refused', 'await press("Buy");\nconst text = await text();\nawait text()', 'line 3: text is a helper: give your variable another name');
  await fails('so is a parameter that is called', 'await press("Buy"); [1].forEach(async ui => { await ui() })', 'line 1: ui is a helper: give your variable another name');
  await fails('and a call that comes before the variable', 'await press("Buy"); await text(); const text = 1', 'line 1: text is a helper');
  await fails('and a function that runs into itself', 'const press = async t => { await press(t) };\nawait press("Buy")', 'line 1: press is a helper: give your function another name; inside it press() calls itself');
  check('with nothing pressed', asked('press').length === 0, JSON.stringify(asked('press')));

  // --- ways out
  for (const [what, code] of Object.entries(PROBES)) {
    const r = await run(SEE + code);
    check('no way out through ' + what, r.ended === 'done' ? shut(r.result) : r.ended === 'error' && refused(r.result), r.ended + ' ' + r.result);
  }
  const climbed = await run(CLIMB);
  check('nothing of this process can be changed from an error of import', climbed.ended === 'done' && /^[1-9]\d* 0$/.test(climbed.result), climbed.ended + ' ' + climbed.result);
  await has('and the engine goes on', 'return "on"', 'on');
  await has('no handle of this process in an item', 'return [typeof process, typeof require, typeof fetch, typeof setTimeout].join()', 'undefined,undefined,undefined,undefined');

  // --- ending
  got = await run('mem.kept=7; for(;;) await sleep(30)', { most_ms: 300 });
  check('most_ms ends the run', got.ended === 'time' && got.ms < 1500, got.ended + ' ' + got.ms);
  await has('and mem is still there', 'return mem.kept', '7');
  const loop = run('for(;;){ try { await sleep(20); await move(5,5); } catch {} }');
  await new Promise(r => setTimeout(r, 200));
  engine.stop();
  check('stop ends a loop that catches everything', (await loop).ended === 'stopped');
  let at = app.seen.length;
  await new Promise(r => setTimeout(r, 200));
  check('and nothing of it is asked any more', app.seen.length === at, app.seen.length - at);
  await run('(async()=>{ for(;;){ await sleep(20); await key("z"); } })(); return 1');
  at = app.seen.length;
  await new Promise(r => setTimeout(r, 200));
  check('what a finished program left running is over', app.seen.length === at, app.seen.length - at);
  const one = run('for(;;) await sleep(20)'), two = run('return "second"');
  const [a, b] = await Promise.all([one, two]);
  check('a second run stops the first', a.ended === 'stopped' && b.result === 'second', a.ended + ' ' + b.ended + ' ' + b.result);
  got = await run('for(;;){}');
  check('a program that never yields ends stuck within 7 s', got.ended === 'stuck' && got.ms < 7000, got.ended + ' ' + got.ms);
  check('it is said that memory was lost', said.includes('memory was lost'), JSON.stringify(said));
  got = await run('return typeof mem.kept');
  check('the next run has a new child and says so first', got.result === 'undefined' && got.log[0] === 'memory was lost', got.result + ' ' + JSON.stringify(got.log));

  // --- what a program may have open
  let seen = since();
  await has('at most 50 calls wait at once', 'const all = []; for (let i = 0; i < 60; i++) all.push(press({x:5,y:6}).then(() => "ok", e => e.message)); const got = await Promise.all(all); return got.filter(g => g === "ok").length + " " + got.at(-1)', '50 too many calls at once: await them');
  check('and only those reach the app', seen('press').length === 50, seen('press').length);
  seen = since();
  await fails('a call takes no more than 64 KB', 'await key("k".repeat(70000))', 'that is too much at once');
  check('and nothing of it reaches the app', !seen('key').length, seen('key').length);
  app.page.lines = ['- Text "' + 'x'.repeat(1_000_000) + '"'];
  seen = since();
  await has('a busy program', 'for (let i = 0; i < 40; i++) ui().catch(() => {}); const end = now() + 1500; while (now() < end); return "busy"', 'busy');
  check('its answers do not pile up in the server', seen('elements').length < 10, seen('elements').length);
  app.page.lines = null;

  // --- a run that is over
  const pressed = () => sent('press').filter(a => a.x === 666).length;
  const LEFT = 'mem.p = new Promise(r => mem.go = r); mem.p.then(async () => { for (;;) { try { await press({x:666,y:1}); } catch {} } }); mem.tap = () => press({x:7,y:7});';
  const NEXT = 'mem.go(); await sleep(200); return "next"';
  await run(LEFT + ' return 1');
  await has('what a finished run left behind cannot act in the next, nor hold it up', NEXT, 'next');
  check('none of its presses reaches the app', pressed() === 0, pressed());
  seen = since();
  await has('a function kept in mem acts for the program that calls it', 'await mem.tap(); return "ok"', 'ok');
  check('its press is made', seen('press').length === 1 && seen('press')[0].x === 7, JSON.stringify(seen('press')));
  const replaced = run(LEFT + ' await sleep(20000)');
  await new Promise(r => setTimeout(r, 300));
  await has('nor can a replaced run', NEXT, 'next');
  check('and it has ended', (await replaced).ended === 'stopped' && pressed() === 0, pressed());
  await has('a rejected import of an ended run', 'import("x").catch(() => press({x:666,y:2})); return "a"', 'a');
  await run('await sleep(100)');
  check('presses nothing either', pressed() === 0, pressed());
  await has('no shared memory and no compiled code', 'return [typeof Atomics, typeof SharedArrayBuffer, typeof WebAssembly].join()', 'undefined,undefined,undefined');

  // --- numbers and places that cannot be meant
  await has('an area far wider than the screen is taken as the screen', 'const m = await moving({ms: 300, box: {left: -9e5, top: -9e5, w: 2e6, h: 2e6}}); return m.length', '0');
  await has('the biggest board there is comes back in time, and rows may be texts', 'const p = await picture(); return p.board(undefined, 1000, 1000).cells.length + findWay(["..#", "..."], {c: 0, r: 0}, {c: 2, r: 1}, ".").length', '1003');
  for (const [what, code, want] of [
    ['a board without its rows', 'p.board(undefined, 10)', 'cells(cols, rows, area) and board(area, cols, rows) take'],
    ['a board of millions of cells', 'p.board(undefined, 1e4, 1e4)', 'cells(cols, rows, area) and board(area, cols, rows) take'],
    ['a step that is far too small', 'p.blobs([1, 2, 3], {step: 0.005})', 'too many places to look at: a larger step or a smaller box'],
    ['a way over a board, not its cells', 'findWay(p.board(undefined, 4, 4), {c: 0, r: 0}, {c: 1, r: 1}, 0)', 'findWay(cells, from, to, free) takes board.cells'],
    ['a way from a pair', 'findWay([[0, 0]], [0, 0], {c: 1, r: 0}, 0)', 'from as {c, r}'],
    ['a way from a text', 'findWay([[0, 0]], {c: "0", r: 0}, undefined, k => k !== 1)', 'from as {c, r}'],
    ['a way to a pair', 'findWay([[0, 0]], {c: 0, r: 0}, [1, 0], 0)', 'to as {c, r}'],
  ]) await fails(what + ' is refused in words', 'const p = await picture(); return ' + code, want);

  // --- a list entry by a pattern or a part of its name
  await has('select takes a pattern', 'await select("Time", /^t2[9]$/i); return (await ui()).find(o => o.name === "Time").value', 'T29');
  app.page.lines = null;
  await has('and a part that one entry holds', 'await select("Size", "arg"); return (await ui()).find(o => o.name === "Size").value', 'Large');
  await fails('a part that several entries hold is none', 'await select("Time", "T1")', 'no entry T1 in the list; it has: ');

  got = await run('const a = []; for (let i = 0; i < 3; i++) { a.push(new Uint8Array(200e6)); await sleep(50); } return a.length');
  check('typed arrays over 512 MB end the process', got.ended === 'died', got.ended + ' ' + got.result);
} finally {
  engine.end();
}
console.log(bad ? bad + ' failed' : 'all good');
process.exit(bad ? 1 : 0);
