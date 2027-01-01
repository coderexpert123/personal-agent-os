/**
 * The engine of quick hands: a child process that runs a program in a context of its own and talks to its parent in
 * JSON lines. The parent starts it with no environment and leave to read this folder only. A program gets the helpers
 * of prelude.mjs and nothing of this process: text and numbers cross, never an object.
 */
import vm from 'node:vm';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createInterface } from 'node:readline';
import { inflateSync } from 'node:zlib';
import { HELPERS, PRELUDE, LINE, LINES } from './prelude.mjs';

// Second lock: should an object of this process ever reach a program, it does not lead to code running here.
for (const f of [function () {}, async function () {}, function* () {}, async function* () {}]) Object.defineProperty(Object.getPrototypeOf(f), 'constructor', { value: undefined, writable: false, configurable: false });

// An error of `import()` is an object of this process: the climb from it ends at things nothing can be added to or
// changed on, so a program cannot reach into the code here.
for (const F of [Object, Function, Error, TypeError, RangeError, Promise]) { Object.freeze(F.prototype); Object.freeze(F); }

const CALLS = new Set(['elements', 'picture', 'press', 'type', 'key', 'drag', 'scroll', 'hold', 'judge', 'choose']);
const ALIVE_MS = 1000, TAIL_MS = 1000;
// What one program may have open at the server: calls waiting at once, and the size of the arguments of one.
const WAITING = 50, ARGS = 65_536;
const LATE = 100; // refusals to code of a run that is over; after these its calls are never answered
const MEMORY = 512e6; // bytes of typed arrays, which the heap limit does not count
const out = m => process.stdout.write(JSON.stringify(m) + '\n');

// 8 bits a channel, RGB or RGBA, not interlaced. Gives RGBA.
function decode(buf) {
  let at = 8, w = 0, h = 0, n = 0; const parts = [];
  while (at + 8 <= buf.length) {
    const len = buf.readUInt32BE(at), kind = buf.toString('latin1', at + 4, at + 8), d = buf.subarray(at + 8, at + 8 + len);
    if (kind === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); if (d[8] !== 8 || ![2, 6].includes(d[9]) || d[12]) throw Error('this kind of picture is not supported'); n = d[9] === 6 ? 4 : 3; }
    else if (kind === 'IDAT') parts.push(d);
    at += len + 12;
  }
  if (!n || !w || !h || w * h > 4_000_000) throw Error('this kind of picture is not supported');
  const line = w * n, raw = inflateSync(Buffer.concat(parts), { maxOutputLength: (line + 1) * h }), cur = Buffer.alloc(line * h);
  if (raw.length !== (line + 1) * h) throw Error('the picture is cut short');
  for (let y = 0; y < h; y++) {
    const f = raw[y * (line + 1)], s = y * (line + 1) + 1, o = y * line;
    if (f > 4) throw Error('this kind of picture is not supported');
    for (let i = 0; i < line; i++) {
      const a = i >= n ? cur[o + i - n] : 0, b = y ? cur[o + i - line] : 0, c = y && i >= n ? cur[o + i - line - n] : 0;
      let p = 0;
      if (f === 1) p = a; else if (f === 2) p = b; else if (f === 3) p = (a + b) >> 1; else if (f === 4) { const t = a + b - c, pa = Math.abs(t - a), pb = Math.abs(t - b), pc = Math.abs(t - c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[o + i] = raw[s + i] + p;
    }
  }
  if (n === 4) return { width: w, height: h, data: cur };
  const data = Buffer.alloc(w * h * 4, 255);
  for (let i = 0; i < w * h; i++) { data[4 * i] = cur[3 * i]; data[4 * i + 1] = cur[3 * i + 1]; data[4 * i + 2] = cur[3 * i + 2]; }
  return { width: w, height: h, data };
}

// tail: how many of the newest lines the parent wants; one that asks for none gets the first lines and a count at the end.
let job = null; // the run that gets answers; { run, lines, timers, tail, last, told, due }
const pending = new Map(); // call id -> { job, name }
const pictures = new Map(); // picture id -> pixels, the last 3
let pictureNo = 0;
let late = 0;
// The run whose code is executing. Promises and timers carry it on, so what a run leaves behind stays that run's, and a
// function kept in mem acts as the run that calls it.
const running = new AsyncLocalStorage();
const full = () => { if (process.memoryUsage().arrayBuffers > MEMORY) process.exit(1); };

function finish(j) {
  if (job !== j) return;
  job = null;
  for (const t of j.timers) clearTimeout(t);
  clearTimeout(j.due);
  pending.clear();
}
function note(text) {
  if (!job) return;
  if (job.lines++ < LINES) out({ log: text, run: job.run });
  if (!job.tail) return;
  // A copy: a cut text would keep the whole one it came from.
  job.last.push(JSON.parse(JSON.stringify(text.slice(0, LINE))));
  if (job.last.length > job.tail) job.last.shift();
  if (job.lines <= LINES) return;
  const j = job, wait = j.told + TAIL_MS - Date.now();
  if (wait <= 0) tell(j);
  else j.due ??= setTimeout(() => tell(j), wait);
}
/** Past the first LINES the parent gets the newest lines together, and how many there were in all; at most once in TAIL_MS. */
function tell(j) {
  clearTimeout(j.due);
  j.due = undefined; j.told = Date.now();
  out({ tail: j.last, total: j.lines, run: j.run });
}
// Called from inside; it must never throw and gives back nothing but why a call was not taken.
function ask(name, id, text) {
  full();
  const j = job;
  // Only code of the run now going acts. A loop that goes on asking is left waiting, so it cannot hold up the next run.
  if (!j || running.getStore() !== j.run) return ++late > LATE ? undefined : 'this program is over: it can no longer act';
  if (name === 'log') return note(text);
  if (name === 'read_news') { if (j.news) out({ read_news: j.run }); return; }
  if (name === 'end') {
    if (id !== j.run) return;
    const { ok, result } = JSON.parse(text);
    if (j.tail) { if (j.due) tell(j); } else if (j.lines > LINES) out({ log: '(' + (j.lines - LINES) + ' more lines)', run: j.run });
    out({ end: j.run, ok: !!ok, result: String(result) });
    return finish(j);
  }
  if (pending.size + j.timers.size >= WAITING) return 'too many calls at once: await them';
  if (Buffer.byteLength(text) > ARGS) return 'that is too much at once';
  if (name === 'sleep') {
    const timer = setTimeout(() => { j.timers.delete(timer); if (job === j) settle(id, true, ''); }, Math.min(2 ** 31 - 1, Math.max(0, Number(JSON.parse(text)) || 0)));
    j.timers.add(timer);
    return;
  }
  const args = JSON.parse(text);
  if (!CALLS.has(name) || !args || typeof args !== 'object' || Array.isArray(args)) return settle(id, false, 'no such call');
  pending.set(id, { job: j, name });
  out({ call: id, run: j.run, name, args });
}
// A write of this file that runs out of stack half done leaves the pipe unusable, so a call from the bottom of a
// deep recursion is turned away before anything is touched.
const room = n => n && room(n - 1);
const inside = vm.runInContext(PRELUDE, vm.createContext(Object.create(null), { codeGeneration: { strings: true, wasm: false } }))(
  (name, id, text) => { try { room(500); return ask(String(name), Number(id), String(text)) ?? true; } catch { return false; } },
  (id, view) => { try { pictures.get(id)?.copy(view); } catch { /* nothing may go back */ } });
function settle(id, ok, text) { queueMicrotask(() => inside.settle(id, ok, text)); }

function answer(m) {
  const p = pending.get(m.answer);
  if (!p || p.job !== job) return;
  pending.delete(m.answer);
  if (!m.ok) return settle(m.answer, false, String(m.why || 'it did not work'));
  let data = m.data;
  if (p.name === 'picture') {
    try {
      if (data?.type !== 'png') throw Error('the picture is not a PNG');
      const pic = decode(Buffer.from(String(data.data), 'base64')), id = ++pictureNo;
      pictures.set(id, pic.data); pictures.delete(id - 3);
      data = { id, width: pic.width, height: pic.height, left: data.left, top: data.top, w: data.w, h: data.h, age_ms: data.age_ms };
    } catch (e) { return settle(m.answer, false, e.message); }
  }
  settle(m.answer, true, data === undefined ? '' : JSON.stringify(data));
}

// A promise of a program that fails on its own is the program's business; a fault of this file is said.
const fault = e => { try { if (e instanceof Error) note('the engine failed: ' + e.message); } catch { /* not ours */ } };
process.on('unhandledRejection', fault);
process.on('uncaughtException', fault);

createInterface({ input: process.stdin }).on('line', line => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (!m || typeof m !== 'object') return;
  if (typeof m.answer === 'number') return answer(m);
  if (typeof m.stop === 'number') { if (job?.run === m.stop) finish(job); return; }
  if (typeof m.run !== 'number' || typeof m.program !== 'string') return;
  if (job) finish(job);
  job = { run: m.run, lines: 0, timers: new Set(), tail: Number.isInteger(m.tail) && m.tail > 0 ? Math.min(m.tail, LINES) : 0, last: [], told: 0, due: undefined, news: m.news === true };
  late = 0;
  running.run(m.run, () => inside.run(m.run, m.program, JSON.stringify(m.values ?? {}), JSON.stringify(m.lacks ?? []), typeof m.shown === 'string' ? m.shown : ''));
}).on('close', () => process.exit(0));
setInterval(() => { full(); out({ alive: 1 }); }, ALIVE_MS);
out({ ready: true, helpers: HELPERS });
