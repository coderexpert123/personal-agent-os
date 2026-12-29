/**
 * The quick hands engine, end to end: scripts/live-engine/check.mjs runs the compiled Engine and its real child process
 * against a made-up app (the helpers of a program, every way out of the sandbox, every way a run ends).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HANDS } from '../live-hands-types.js';

const dist = join(dirname(fileURLToPath(import.meta.url)), '..');
const folder = join(dist, '..', 'scripts', 'live-engine');
const check = (...args: string[]) => execFileSync(process.execPath, [join(folder, 'check.mjs'), '--dist', basename(dist), ...args], { encoding: 'utf8', timeout: 90_000 });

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
