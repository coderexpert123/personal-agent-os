/**
 * The quick hands engine, end to end: scripts/live-engine/check.mjs runs the compiled Engine and its real child process
 * against a made-up app (the helpers of a program, every way out of the sandbox, every way a run ends).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HANDS } from '../live-hands-types.js';

const dist = join(dirname(fileURLToPath(import.meta.url)), '..');
const folder = join(dist, '..', 'scripts', 'live-engine');
const check = (...args: string[]) => execFileSync(process.execPath, [join(folder, 'check.mjs'), '--dist', basename(dist), ...args], { encoding: 'utf8', timeout: 180_000 });

test('a program gets its helpers and no way out, and every run ends', () => {
  assert.match(check(), /\nall good\n$/);
});

test('the probes see a way out when there is one', () => {
  assert.match(check('--known-bad'), /every probe sees a way out when there is one\n$/);
});

test('what a running program has logged can be read before it ends', async () => {
  const { Engine } = await import('../live-engine.js');
  const engine = new Engine(async () => ({}));
  try {
    const run = engine.run('log("one"); await sleep(20000)', { values: {}, lacks: [], most_ms: 30_000 });
    for (let i = 0; i < 200 && !engine.sofar().length; i++) await new Promise((r) => setTimeout(r, 25));
    assert.match(engine.sofar().join(), /^\d+\.\ds one$/);
    engine.stop();
    assert.equal((await run).ended, 'stopped');
    assert.deepEqual(engine.sofar(), []);
  } finally { engine.end(); }
});

test('the limits a program meets are those of the server', async () => {
  const { RESULT, LINE, LINES } = await import(pathToFileURL(join(folder, 'prelude.mjs')).href);
  assert.deepEqual([RESULT, LINE, LINES], [HANDS.result, HANDS.line, HANDS.lines]);
});

test('a long log keeps its first 8 lines and its last 32', async () => {
  const { Engine } = await import('../live-engine.js');
  const engine = new Engine(async () => ({}));
  const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => 'row ' + (from + i));
  const plain = (log: string[]) => log.map((line) => line.replace(/^[\d.]+s /, ''));
  const o = { values: {}, lacks: [], most_ms: 30_000 };
  try {
    for (const [n, want, left] of [[40, rows(1, 40), undefined], [41, [...rows(1, 8), '(1 lines left out)', ...rows(10, 41)], 1], [500, [...rows(1, 8), '(460 lines left out)', ...rows(469, 500)], 460]] as const) {
      const got = await engine.run('for (let i = 1; i <= ' + n + '; i++) log("row " + i); return 1', o);
      assert.deepEqual([plain(got.log), got.left], [want, left], String(n));
    }
    // While it runs: at most about a second old, and gone with the program.
    const run = engine.run('for (let i = 1; i <= 60; i++) log("row " + i); await sleep(1200); log("row 61"); await sleep(20000)', o);
    for (let i = 0; i < 160 && !/row 61$/.test(engine.sofar().at(-1) ?? ''); i++) await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual([plain(engine.sofar()), engine.left()], [[...rows(1, 8), '(21 lines left out)', ...rows(30, 61)], 21]);
    engine.stop();
    assert.deepEqual([plain((await run).log).at(-1), (await run).left, engine.left()], ['row 61', 21, 0]);
  } finally { engine.end(); }
});

test('a program that logs in a tight loop costs 40 lines and one message a second, and a server that asks for no tail gets what it knows', async () => {
  const { engineCommand } = await import('../live-engine.js');
  const { command, args, cwd } = engineCommand();
  const program = 'const t = now(); let n = 0; while (now() - t < 2500) { log("x".repeat(3000)); if (++n % 1000 === 0) await sleep(1) } return n';
  for (const tail of [32, undefined]) {
    const child = spawn(command, args, { cwd, env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
    const got: any[] = [];
    createInterface({ input: child.stdout! }).on('line', (line) => got.push(JSON.parse(line)));
    try {
      child.stdin!.write(JSON.stringify({ run: 1, program, values: {}, lacks: [], ...(tail ? { tail } : {}) }) + '\n');
      for (let i = 0; i < 400 && !got.some((m) => m.end === 1); i++) await new Promise((r) => setTimeout(r, 25));
      const n = Number(got.find((m) => m.end === 1).result), logs = got.filter((m) => 'log' in m), tails = got.filter((m) => 'tail' in m);
      assert.ok(n > 1000, String(n));
      if (tail) {
        assert.equal(logs.length, 40);
        assert.ok(tails.length >= 2 && tails.length <= 5, String(tails.length));
        assert.deepEqual([tails.at(-1).total, tails.at(-1).tail.length, tails.at(-1).tail[31].length], [n, 32, 1500]);
      } else assert.deepEqual([logs.length, logs.at(-1).log, tails.length], [41, '(' + (n - 40) + ' more lines)', 0]);
    } finally { child.kill('SIGKILL'); }
  }
});

test('a run without the news flag, as a server from before it sends it, never gets a message it does not know', async () => {
  const { engineCommand } = await import('../live-engine.js');
  const { command, args, cwd } = engineCommand();
  const known = ['ready', 'alive', 'log', 'tail', 'call', 'end'];
  for (const news of [undefined, true]) {
    const child = spawn(command, args, { cwd, env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
    const got: any[] = [];
    createInterface({ input: child.stdout! }).on('line', (line) => {
      const said = JSON.parse(line);
      got.push(said);
      // Every reading shows a line that the model was not shown: only then does news() tell the server that it was read.
      if (said.call !== undefined) child.stdin!.write(JSON.stringify({ answer: said.call, ok: true, data: { app: 'a', w: 1, h: 1, items: [], outline: '- text "old"\n- text "just came"' } }) + '\n');
    });
    try {
      child.stdin!.write(JSON.stringify({ run: 1, program: 'await ui(); await news(); return 1', values: {}, lacks: [], shown: '- text "old"', ...(news ? { news } : {}) }) + '\n');
      for (let i = 0; i < 400 && !got.some((m) => m.end === 1); i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(got.find((m) => m.end === 1)?.result, '1');
      assert.deepEqual(got.filter((m) => 'read_news' in m), news ? [{ read_news: 1 }] : []);
      if (!news) assert.deepEqual(got.filter((m) => !known.some((key) => key in m)), []);
    } finally { child.kill('SIGKILL'); }
  }
});

// --- the helpers that wait, judge and watch, through the real engine against a made-up screen

type Row = { line: string; name?: string; role?: string; disabled?: boolean };
/** screen(ms since the first reading) gives the rows; a row with a name is also an item of ui(), with its mark. */
async function play(program: string, screen: (ms: number, calls: [string, any][]) => Row[], o: { judge?: (context: string) => { yes: boolean; sure: number } | Promise<{ yes: boolean; sure: number }>; shown?: Row[]; stopAfter?: number; most_ms?: number } = {}) {
  const { Engine } = await import('../live-engine.js');
  const calls: [string, any][] = [];
  let start = 0, reads = 0;
  const made = (rows: Row[]) => {
    const items: object[] = [];
    const outline = rows.map((row, i) => {
      if (row.name === undefined) return row.line;
      items.push({ id: 'e' + i, role: row.role ?? 'Button', name: row.name, x: 100, y: 10 + 20 * i, w: 80, h: 16, ...(row.disabled ? { disabled: true } : null) });
      return row.line + '- ' + (row.role ?? 'Button') + ' [e' + i + '] "' + row.name + '"';
    }).join('\n');
    return { app: 'notes.example', w: 400, h: 600, items, outline };
  };
  const engine = new Engine(async (name: string, args: any) => {
    calls.push([name, args]);
    if (name === 'elements') { reads++; start ||= Date.now(); return made(screen(Date.now() - start, calls)); }
    if (name === 'judge') return (o.judge ?? (() => ({ yes: false, sure: 0 })))(args.context);
    if (name === 'type') return { value: args.text };
    return {};
  });
  try {
    engine.start();
    await engine.run('return 1', { values: {}, lacks: [], most_ms: 10_000 });
    const began = Date.now();
    const running = engine.run(program, { values: {}, lacks: [], most_ms: o.most_ms ?? 20_000, ...(o.shown ? { shown: made(o.shown).outline } : null) });
    let atStop = 0;
    if (o.stopAfter) setTimeout(() => { atStop = reads; engine.stop(); }, o.stopAfter);
    const got = await running;
    const ms = Date.now() - began;
    if (o.stopAfter) await new Promise((r) => setTimeout(r, 400));
    const of = (kind: string) => calls.filter(([n]) => n === kind).map(([, a]) => a);
    return { got, ms, of, readsAfterStop: o.stopAfter ? reads - atStop : 0 };
  } finally { engine.end(); }
}
const button = (name: string, more: Partial<Row> = {}): Row => ({ line: '', name, ...more });
const textRow = (words: string, indent = ''): Row => ({ line: indent + '- Text "' + words + '"' });
const at = (rows: Row[], when: number, later: Row[]) => (ms: number) => (ms < when ? rows : later);

test('a thing that appears is waited for, by press, type and select', async () => {
  const r = await play('await press("Send"); await type("Note", "hello"); await select("Size", "Large"); return "ok"',
    at([button('Back')], 600, [button('Back'), button('Send'), button('Note', { role: 'TextField' }), button('Size', { role: 'ComboBox' }), button('Large', { role: 'MenuItem' })]));
  assert.equal(r.got.result, 'ok');
  assert.deepEqual([r.of('press').map((a) => a.label), r.of('type').length], [['Send', 'Size', 'Large'], 1]);
});

test('a disabled button is pressed once it is enabled, a plain text once it is a button', async () => {
  const r = await play('await press("Send"); await press("Archive"); return "ok"',
    at([button('Send', { disabled: true }), textRow('Archive')], 600, [button('Send'), button('Archive')]));
  assert.equal(r.got.result, 'ok');
  assert.deepEqual(r.of('press').map((a) => a.label), ['Send', 'Archive']);
});

test('what never appears fails with the same words as before, after about two seconds', async () => {
  for (const [code, words, rows] of [
    ['await press("Send")', 'nothing on the screen is called Send; there is: Back', [button('Back')]],
    ['await press("Archive")', 'nothing on the screen to press is called Archive, it is only plain text there; there is: Back', [button('Back'), textRow('Archive')]],
    ['await press("Send")', 'Send is disabled', [button('Send', { disabled: true })]],
  ] as const) {
    const r = await play(code, () => [...rows]);
    assert.equal(r.got.result, words);
    assert.ok(r.ms >= 1900 && r.ms < 5000, 'took ' + r.ms);
  }
});

test('wait: 0 does not wait, where the same target without it does', async () => {
  const r = await play('const t = now(); let said; try { await press("Send", { wait: 0 }) } catch (e) { said = e.message } const first = now() - t; await press("Send"); return [said, first < 400].join("|")',
    at([button('Back')], 600, [button('Send')]));
  assert.equal(r.got.result, 'nothing on the screen is called Send; there is: Back|true');
});

test('an item that goes while it is waited for is reported at once', async () => {
  const r = await play('await press((await ui())[0])', at([button('Send', { disabled: true })], 500, [button('Back')]));
  assert.equal(r.got.result, 'Send is no longer there');
  assert.ok(r.ms >= 400 && r.ms < 1500, 'took ' + r.ms);
});

test('a stopped program stops waiting', async () => {
  const r = await play('await press("Send", { wait: 10000 })', () => [button('Back')], { stopAfter: 500 });
  assert.equal(r.got.ended, 'stopped');
  assert.equal(r.readsAfterStop, 0);
});

const meant = (words: string) => (context: string) => (context.split('\n')[0]!.includes(words) ? { yes: true, sure: 0.95 } : { yes: false, sure: 0.02 });

test('judge gives yes or no and logs what was unsure', async () => {
  const r = await play('return [await judge("open?", "the door\\nstands open"), await judge("shut?", "x".repeat(200)), await judge("locked?", "key")].join()', () => [],
    { judge: (c) => (c.startsWith('the') ? { yes: true, sure: 0.99 } : c.startsWith('x') ? { yes: false, sure: 0.55 } : { yes: false, sure: 0.05 }) });
  assert.equal(r.got.result, 'true,false,false');
  assert.deepEqual(r.got.log.map((l: string) => l.replace(/^[\d.]+s /, '')), ['unsure (0.55): ' + 'x'.repeat(120)]);
});

const WATCH = 'const hit = await watch("is it my turn?", { ms: 3000 }); return hit && [hit.text, hit.items.map(i => i.name).join("+")].join("|")';

test('watch: a line that was there does not count', async () => {
  const rows = [textRow('your turn')];
  const r = await play(WATCH.replace('3000', '500'), () => rows, { judge: meant('turn'), shown: rows });
  assert.equal(r.got.result, 'null');
  assert.equal(r.of('judge').length, 0);
});

test('watch: a line that came while the program was written counts, with the items beside it and its surroundings', async () => {
  const before = [textRow('Room'), textRow('Ada: hello')];
  const now = [...before, { line: '- Group' }, textRow('Bo: your turn', '  '), button('Answer', { line: '  ' }), { line: '- Group' }, button('Leave', { line: '  ' })];
  const r = await play(WATCH.replace('{ ms: 3000 }', '{ ms: 3000, context: "I am Cy" }'), () => now, { judge: meant('Bo: your turn'), shown: before });
  assert.equal(r.got.result, 'Text "Bo: your turn"|Answer');
  const context: string = r.of('judge').map((a) => a.context).find((c: string) => c.startsWith('THE NEW LINE: Text "Bo'));
  assert.equal(context, ['THE NEW LINE: Text "Bo: your turn"', 'I am Cy', 'around it, before: Text "Room"', 'around it, before: Text "Ada: hello"', 'around it, before: Group',
    'around it, after: Button "Answer"', 'around it, after: Group', 'around it, after: Button "Leave"'].join('\n'));
});

test('watch: of two lines that come together only the meant one is given, and the items of its own block', async () => {
  const card = (who: string, words: string): Row[] => [{ line: '- Group' }, textRow(words, '  '), button(who, { line: '  ' })];
  const r = await play(WATCH, at([], 300, [...card('Reply Ada', 'Ada: not yet'), ...card('Reply Bo', 'Bo: now')]), { judge: meant('Bo: now') });
  assert.equal(r.got.result, 'Text "Bo: now"|Reply Bo');
});

test('watch: an unsure line is logged once and the watch goes on', async () => {
  const one = [textRow('maybe soon')], two = [...one, textRow('now')];
  const r = await play(WATCH, (ms) => (ms < 300 ? [] : ms < 900 ? one : two),
    { judge: (c) => (c.split('\n')[0]!.includes('maybe') ? { yes: false, sure: 0.55 } : meant('"now"')(c)) });
  assert.equal(r.got.result, 'Text "now"|');
  assert.equal(r.got.log.filter((l: string) => l.includes('unsure (0.55): THE NEW LINE: Text "maybe soon"')).length, 1);
  assert.equal(r.of('judge').length, 2);
});

test('watch: a line without any button is judged like every other', async () => {
  const r = await play(WATCH, (ms) => (ms < 300 ? [button('Send')] : ms < 800 ? [button('Send'), textRow('planned for later')]
    : [button('Send'), textRow('planned for later'), { line: '- Group' }, textRow('held back: it is open', '  ')]), { judge: meant('it is open') });
  assert.equal(r.got.result, 'Text "held back: it is open"|');
});

test('watch: more lines than are judged at once, and a second yes stays for the next watch', async () => {
  const many = Array.from({ length: 9 }, (_, i) => textRow(i === 7 || i === 8 ? 'go ' + i : 'no ' + i));
  const r = await play('const a = await watch("go?"), b = await watch("go?"), c = await watch("go?", { ms: 400 }); return [a.text, b.text, c].join("|")',
    at([], 300, many), { judge: meant('"go') });
  assert.equal(r.got.result, 'Text "go 7"|Text "go 8"|');
  assert.equal(r.of('judge').length, 10);
});

test('watch: null when the time is over, and a running clock is never asked about', async () => {
  const r = await play(WATCH.replace('3000', '900'), (ms) => [textRow('1:' + String(10 + Math.floor(ms / 100))), textRow('Closes in 4:' + String(10 + Math.floor(ms / 100)))],
    { judge: meant('Closes'), shown: [textRow('1:05'), textRow('Closes in 4:05')] });
  assert.equal(r.got.result, 'null');
  assert.ok(r.ms >= 850 && r.ms < 3000, 'took ' + r.ms);
  assert.equal(r.of('judge').length, 0);
});

// --- an answer nobody waited for never leads to an act

const NO = () => ({ yes: false, sure: 0.02 });
const YES = () => ({ yes: true, sure: 0.98 });
const ASK = 'judge("may I send?", "not yet")';
const SENDS = () => [button('Send')];

for (const [what, code] of [
  ['if (judge(..))', 'if (' + ASK + ') await press("Send")'],
  ['a kept answer', 'const ok = ' + ASK + '; if (ok) await press("Send")'],
  ['an arrow that gives the answer', 'const may = () => ' + ASK + '; if (may()) await press("Send")'],
  ['judge in filter()', '["a"].filter(x => judge("may I send?", x)).length && await press("Send")'],
  ['if (watch(..))', 'if (watch("my turn?", { ms: 400 })) await press("Send")'],
  ['judge && press', ASK + ' && await press("Send")'],
  ['while (judge(..))', 'while (' + ASK + ') { await press("Send"); break }'],
  ['judge(..) ? press : nothing', 'const n = 1;\n' + ASK + ' ? await press("Send") : n'],
] as const) {
  test('a no presses nothing: ' + what, async () => {
    const r = await play(code, SENDS, { judge: NO });
    assert.deepEqual(r.of('press'), [], r.got.result);
  });
}

test('a yes turned round by ! presses nothing', async () => {
  const r = await play('if (!' + ASK + ') await press("Send")', SENDS, { judge: YES });
  assert.deepEqual([r.of('press'), r.got.ended], [[], 'done'], r.got.result);
});

test('watch(..); press waits for the watch: nothing is pressed while it still waits', async () => {
  const r = await play('watch("my turn?"); await press("Send")', SENDS, { judge: NO, most_ms: 1200 });
  assert.deepEqual([r.of('press'), r.got.ended], [[], 'time']);
});

test('every acting call refuses before it sends anything while an answer is left unasked', async () => {
  for (const act of ['press("Send")', 'type("Send", "x")', 'select("Send", "x")', 'seek("Nowhere")', 'key("a")', 'keyDown("a")', 'keyUp("a")', 'move(1, 1)', 'mouseDown()', 'mouseUp()', 'drag("Send", "Send")', 'scroll(10)']) {
    const r = await play('const later = () => choose("which?", ["a"], "c"); const x = later(); await ' + act, SENDS);
    assert.equal(r.got.result, 'choose(...) gives a promise; write await choose(...)', act);
    assert.deepEqual(['press', 'type', 'key', 'hold', 'drag', 'scroll'].flatMap((n) => r.of(n)), [], act);
  }
});

test('a program that ends with an answer left unasked says so', async () => {
  const r = await play('[1].map(x => ' + ASK + '); return "fine"', SENDS);
  assert.deepEqual([r.got.ended, r.got.result], ['done', 'fine (note: judge(...) gives a promise; write await judge(...); its answer was not used)']);
});

test('an answer handed on by a test that is not async is waited for', async () => {
  const code = 'const ok = await until(() => 1 && judge("a?", "1"), 500); if (ok) await press("Send"); return ok ? "yes" : "no"';
  const yes = await play(code, SENDS, { judge: YES }), no = await play(code, SENDS, { judge: NO });
  assert.deepEqual([yes.got.result, yes.of('press').length, no.got.result, no.of('press').length], ['yes', 1, 'no', 0]);
});

test('text by a part of its label goes in at once after other typing', async () => {
  const boxes = [{ id: 'e1', role: 'TextInput', name: 'Full name', x: 100, y: 50, field: true }, { id: 'e2', role: 'TextInput', name: 'Home town', x: 100, y: 90, field: true }];
  const r = await play('await type("name", "Ada"); const t = now(); await type("town", "Oslo"); return now() - t', (() => boxes) as never);
  assert.ok(Number(r.got.result) < 500, r.got.result);
});

test('answers asked through Promise.all, or kept and awaited later, count', async () => {
  for (const code of [
    'await Promise.all([judge("a?", "1"), judge("b?", "2")]); await press("Send"); return "ok"',
    'const p = judge("a?", "1"); const q = judge("b?", "2"); if (await p && await q) await press("Send"); return "ok"',
    'await Promise.race([judge("a?", "1")]); await Promise.allSettled([watch("b?", { ms: 0 })]); await press("Send"); return "ok"',
    'const ok = await until(() => judge("a?", "1"), 500); if (ok) await press("Send"); return "ok"',
  ]) {
    const r = await play(code, SENDS, { judge: YES });
    assert.deepEqual([r.got.result, r.of('press').length], ['ok', 1], code);
  }
});

test('where await is not allowed a forgotten one is refused before anything runs', async () => {
  const r = await play('await press("Send"); const f = () => { if (judge("a?", "1")) return 1 }; return f()', SENDS);
  assert.deepEqual([r.got.result, r.of('press')], ['line 1: judge(...) gives a promise; write await judge(...) in an async function', []]);
});

// --- watch: a failed answer, its time, figures, neighbours

test('watch: a line whose question failed is asked again', async () => {
  let failed = false;
  const r = await play(WATCH, () => [textRow('your turn')], { shown: [textRow('Room')], judge: (c) => { if (!failed) { failed = true; throw new Error('no answer'); } return meant('your turn')(c); } });
  assert.equal(r.got.result, 'Text "your turn"|');
});

test('watch: when only failures are left at the end it throws the last one, and the line stays new', async () => {
  let since = 0;
  const r = await play('let said; try { await watch("turn?", { ms: 300 }) } catch (e) { said = e.message } await sleep(400); const hit = await watch("turn?", { ms: 2000 }); return [said, hit && hit.text].join("|")',
    () => [textRow('your turn')], { shown: [textRow('Room')], judge: (c) => { since ||= Date.now(); if (Date.now() - since < 500) throw new Error('the model is away'); return meant('your turn')(c); }, most_ms: 8000 });
  assert.equal(r.got.result, 'the model is away|Text "your turn"', r.got.result);
});

const word = (i: number) => [...String(i).padStart(3, '0')].map((d) => 'abcdefghij'[Number(d)]).join('');
const HEAD = [textRow('Room')];

test('watch: 250 new lines and slow answers still end in time', async () => {
  const many = [...HEAD, ...Array.from({ length: 250 }, (_, i) => textRow('row ' + word(i)))];
  const r = await play(WATCH, () => many, { shown: HEAD, judge: () => new Promise((yes) => setTimeout(() => yes(NO()), 300)) });
  assert.equal(r.got.result, 'null');
  assert.ok(r.ms < 3800, 'took ' + r.ms);
});

test('watch: at most 24 lines in one look, in reading order, and the rest at the next', async () => {
  const many = [...HEAD, ...Array.from({ length: 30 }, (_, i) => textRow('row ' + word(i)))];
  let reads = 0;
  const at: [number, string][] = [];
  const r = await play(WATCH.replace('3000', '600'), () => { reads++; return many; }, { shown: HEAD, judge: (c) => { at.push([reads, c.split('\n')[0]!]); return NO(); } });
  assert.equal(r.got.result, 'null');
  assert.deepEqual([at.filter(([n]) => n === 1).length, at.length], [24, 30]);
  assert.match(at[24]![1], new RegExp(word(24)));
});

test('watch: a countdown is asked about when it comes, at its first change, and then every 2 s', async () => {
  const r = await play(WATCH.replace('3000', '1500'), (ms) => [...HEAD, textRow('Offer ends in ' + (87 - Math.floor(ms / 200)) + ' s')], { shown: HEAD, judge: NO });
  assert.equal(r.of('judge').length, 2);
});

test('watch: a countdown of 10 seconds makes at most 7 asks, each of the newest line', async () => {
  let now = 0;
  const asked: [number, number][] = [];
  const r = await play(WATCH.replace('3000', '10000'), (ms) => { now = 87 - Math.floor(ms / 500); return [textRow('Offer ends in ' + now + ' s')]; },
    { shown: [textRow('Offer ends in 90 s')], judge: (c) => { asked.push([Number(/in (\d+)/.exec(c)![1]), now]); return NO(); }, most_ms: 20_000 });
  const count = r.of('judge').length;
  assert.ok(count >= 5 && count <= 7, 'asks: ' + count);
  for (const [said, then] of asked) assert.equal(said, then);
});

test('watch: a figure that changed is judged at once', async () => {
  const r = await play('const t = now(); const hit = await watch("is number 42 served?", { ms: 3000 }); return [hit && hit.text, now() - t].join("|")',
    at([textRow('Now serving 41')], 600, [textRow('Now serving 42')]), { shown: [textRow('Now serving 41')], judge: (c) => ({ yes: c.split('\n')[0]!.includes('42'), sure: 1 }) });
  const [text, ms] = String(r.got.result).split('|');
  assert.ok(text === 'Text "Now serving 42"' && Number(ms) < 1100, r.got.result);
});

test('watch: a message that differs only in a figure from the one it replaced is judged', async () => {
  const r = await play('const hit = await watch("did they say 7?", { ms: 2000 }); return hit && hit.text',
    at([textRow('Ana: meet at 5?'), textRow('Me: hm')], 500, [textRow('Me: hm'), textRow('Ana: meet at 7?')]),
    { shown: [textRow('Ana: meet at 5?'), textRow('Me: hm')], judge: (c) => ({ yes: c.split('\n')[0]!.includes('at 7'), sure: 1 }) });
  assert.equal(r.got.result, 'Text "Ana: meet at 7?"');
});

test('watch: what it did not judge is still new for news()', async () => {
  const r = await play('await watch("is it over?", { ms: 900 }); return JSON.stringify(await news())',
    (ms) => [textRow('Offer ends in ' + (ms < 200 ? 87 : ms < 500 ? 86 : 85) + ' s')], { shown: [textRow('Offer ends in 88 s')], judge: NO });
  assert.deepEqual(JSON.parse(String(r.got.result)), ['Text "Offer ends in 85 s"']);
});

test('watch: a second line of the same shape is asked too', async () => {
  const one = [...HEAD, textRow('Order 1042 is ready')], two = [...one, textRow('Order 1043 is ready')];
  const r = await play(WATCH.replace('3000', '900'), at(one, 300, two), { shown: HEAD, judge: NO });
  assert.deepEqual(r.of('judge').map((a) => a.context.split('\n')[0]), ['THE NEW LINE: Text "Order 1042 is ready"', 'THE NEW LINE: Text "Order 1043 is ready"']);
});

for (const grouped of [false, true]) {
  test('watch: with buttons above their text, or below, the found line gets its own first' + (grouped ? ', in a block' : ''), async () => {
    const inBlock = (rows: Row[]): Row[] => (grouped ? [{ line: '- Group' }, ...rows.map((row) => ({ ...row, line: '  ' + row.line }))] : rows);
    const names = ['Ada asks', 'Bo asks', 'Cy asks'];
    const above = inBlock(names.flatMap((n) => [button('Accept'), textRow(n)])), below = inBlock(names.flatMap((n) => [textRow(n), button('Accept')]));
    for (const rows of [above, below]) {
      const r = await play('const hit = await watch("Bo?", { ms: 2000 }); await press(hit.items.find(i => i.name === "Accept")); return hit.text', () => rows, { shown: HEAD, judge: meant('Bo asks') });
      const mine = rows === above ? rows.findIndex((row) => row.line.includes('Bo asks')) - 1 : rows.findIndex((row) => row.line.includes('Bo asks')) + 1;
      assert.deepEqual(r.of('press').map((a) => a.y), [10 + 20 * mine], r.got.result);
    }
  });
}

// --- waiting on a disabled item, partial names right after an act

test('a disabled item whose row went away is not swapped for the next row', async () => {
  const bo = [textRow('Bo'), button('Delete')];
  const r = await play('await press((await ui()).find(o => o.disabled))', at([textRow('Ada'), button('Delete', { disabled: true }), ...bo], 500, bo));
  assert.deepEqual([r.got.result, r.of('press')], ['Delete is no longer there', []]);
});

test('right after an act a part of a name does not count: the button of that name is waited for', async () => {
  const old = [button('Open'), button('Send feedback to us')];
  // The next page builds up: its list of names changes every 100 ms until the button is there.
  const r = await play('await press("Open"); await press("Send"); return "ok"',
    (ms) => (ms < 400 ? [...old, button('Part ' + Math.floor(ms / 100))] : [...old, button('Send')]));
  assert.deepEqual([r.got.result, r.of('press').map((a) => a.label)], ['ok', ['Open', 'Send']]);
});

test('a part of a name counts at once with no act before, and after one once the list of names stands still', async () => {
  const rows = () => [button('Open'), button('Send feedback to us')];
  const first = await play('await press("feedback"); return "ok"', rows);
  assert.ok(first.got.result === 'ok' && first.ms < 500, first.got.result + ' ' + first.ms);
  const later = await play('await press("Open"); await press("feedback"); return "ok"', rows);
  assert.ok(later.got.result === 'ok' && later.ms >= 290 && later.ms < 900, later.got.result + ' ' + later.ms);
  const changing = await play('await press("Open"); await press("feedback"); return "ok"', (ms) => [...rows(), button('Part ' + Math.floor(ms / 100))]);
  assert.ok(changing.got.result === 'ok' && changing.ms >= 900 && changing.ms < 1900, changing.got.result + ' ' + changing.ms);
});

test('a part of a name is taken at the end of the wait, not refused', async () => {
  const rows = () => [button('Open invites'), button('Accept invitation'), button('Delete invitation')];
  const r = await play('await press("Open invites"); await press("Accept", { wait: 0 }); await press("Open invites"); await press("Accept", { wait: 500 }); return "ok"', rows);
  assert.deepEqual([r.got.result, r.of('press').map((a) => a.label)], ['ok', ['Open invites', 'Accept invitation', 'Open invites', 'Accept invitation']]);
});

test('six presses by a part of a name on a still screen take under 2.5 s', async () => {
  const r = await play('for (const n of ["Accept", "Delete", "Accept", "Delete", "Accept", "Delete"]) await press(n); return "ok"', () => [button('Accept invitation'), button('Delete invitation')]);
  assert.ok(r.got.result === 'ok' && r.ms < 2500, r.got.result + ' ' + r.ms);
});

// --- an answer kept for later

const YES_ = () => ({ yes: true, sure: 0.99 }), NO_ = () => ({ yes: false, sure: 0.01 });
// The line comes only once the program has pressed: a watch that is waited for before the press never sees it.
const turned = (_: number, calls: [string, any][]) => (calls.some(([name]) => name === 'press') ? [button('Start'), textRow('your turn')] : [button('Start')]);

for (const [what, code] of [
  ['a watch kept and awaited after a press', 'const w = watch("turn?", { ms: 3000 }); await press("Start"); return (await w) ? "seen" : "no"'],
  ['a name given the watch later', 'let w; w = watch("turn?", { ms: 3000 }); await press("Start"); return (await w) ? "seen" : "no"'],
  ['a watch beside a press in Promise.all', 'const [w] = await Promise.all([watch("turn?", { ms: 3000 }), press("Start")]); return w ? "seen" : "no"'],
  ['a kept watch in Promise.all', 'const w = watch("turn?", { ms: 3000 }); const [hit] = await Promise.all([w, press("Start")]); return hit ? "seen" : "no"'],
] as const) {
  test('kept for later: ' + what, async () => {
    const r = await play(code, turned, { shown: [button('Start')], judge: YES_ });
    assert.deepEqual([r.got.result, r.of('press').length], ['seen', 1]);
  });
}

test('kept for later: choose and judge awaited after an act', async () => {
  const r = await play('const c = choose("which?", ["a", "b"], "x"), j = judge("q?", "x"); await scroll(100); await c; return String(await j)', () => [button('x')], { judge: YES_ });
  assert.deepEqual([r.got.ended, r.got.result], ['done', 'true']);
});

test('kept for later: a name that is also tested bare still never presses on a no', async () => {
  for (const code of [
    'const ok = watch("turn?", { ms: 500 }); if (ok) await press("Start"); await ok; return "end"',
    'const ok = judge("turn?", "x"); if (ok) await press("Start"); return String(await ok)',
    'const ok = judge("turn?", "x"); const same = ok; if (same) await press("Start"); await ok; return "end"',
    'let p; for (let i = 0; i < 2; i++) { if (p) await press("Start"); p = judge("turn?", "x"); } await p; return "end"',
  ]) {
    const r = await play(code, turned, { shown: [button('Start')], judge: NO_ });
    assert.deepEqual([r.got.ended, r.of('press')], ['done', []], code + ' ' + r.got.result);
  }
});

test('an own async function used in a condition without await is refused', async () => {
  for (const code of [
    'const may = async () => judge("send?", "no"); const ok = may(); await sleep(50); if (ok) await press("Start"); return "end"',
    'async function may() { return judge("send?", "no") }\nconst ok = may(); await sleep(50); ok && await press("Start"); return "end"',
  ]) {
    const r = await play(code, () => [button('Start')], { judge: NO_ });
    assert.deepEqual([r.got.ended, r.of('press')], ['error', []], code);
    assert.match(String(r.got.result), /ok holds what may\(\.\.\.\) gives, a promise; write await may/);
  }
  const fine = await play('const may = async () => judge("send?", "no"); const ok = may(); if (await ok) await press("Start"); return "end"', () => [button('Start')], { judge: NO_ });
  assert.deepEqual([fine.got.result, fine.of('press')], ['end', []]);
});

// --- the log, the questions at once, the stop

test('unsure is between 0.2 and 0.8, and leaves room in the log', async () => {
  const r = await play('for (const s of ["0.8", "0.2"]) await judge("q?", s); for (let i = 0; i < 15; i++) await judge("q?", "0.5"); log("end"); return 1', () => [],
    { judge: (c) => ({ yes: Number(c) >= 0.8, sure: Number(c) }) });
  const lines: string[] = r.got.log.map((l: string) => l.replace(/^[\d.]+s /, ''));
  assert.deepEqual(lines, [...Array(10).fill('unsure (0.50): 0.5'), 'end']);
});

test('two judges overlap, and watch has at most 6 questions out', async () => {
  let out = 0, most = 0;
  const slow = () => { most = Math.max(most, ++out); return new Promise<{ yes: boolean; sure: number }>((yes) => setTimeout(() => { out--; yes(NO()); }, 100)); };
  await play('await Promise.all([judge("a?", "1"), judge("b?", "2")]); return 1', () => [], { judge: slow });
  assert.equal(most, 2);
  most = 0;
  const many = [...HEAD, ...Array.from({ length: 14 }, (_, i) => textRow('row ' + word(i)))];
  const r = await play(WATCH.replace('3000', '600'), () => many, { shown: HEAD, judge: slow });
  assert.deepEqual([r.of('judge').length, most], [14, 6]);
});

test('a stopped program runs no further in the engine process itself', async () => {
  const { engineCommand } = await import('../live-engine.js');
  const { command, args, cwd } = engineCommand();
  const child = spawn(command, args, { cwd, env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
  const got: any[] = [];
  createInterface({ input: child.stdout! }).on('line', (line) => got.push(JSON.parse(line)));
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const logged = () => got.filter((m) => typeof m.log === 'string' || m.call !== undefined).length;
  try {
    child.stdin!.write(JSON.stringify({ run: 1, program: 'for (;;) { log("round"); await sleep(30) }', values: {}, lacks: [] }) + '\n');
    for (let i = 0; i < 200 && logged() < 3; i++) await pause(25);
    assert.ok(logged() >= 3);
    child.stdin!.write(JSON.stringify({ stop: 1 }) + '\n');
    await pause(100);
    const before = logged();
    await pause(300);
    assert.equal(logged(), before);
  } finally { child.kill('SIGKILL'); }
});
