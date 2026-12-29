/** Each model call is counted once, from real processes' lines, and becomes one line of the live log. */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UseMeter, WarmModel, onModelUse, type ModelUse } from '../live-warm.js';
import { Conversation } from '../live-master.js';
import { defaultLiveDeps } from '../live-mode-route.js';

const home = mkdtempSync(join(tmpdir(), 'live-use-'));
after(() => {
  onModelUse(undefined);
  rmSync(home, { recursive: true, force: true });
});

const MODEL = 'model-id-1';
const WORDS = 'open the garden shed';
/** Answers every input line as the CLI does: message_start, two deltas, then the result, its cost adding up. */
const script = (mode: 'answers' | 'stops' | 'quiet'): string => `
  let n = 0, rest = '';
  const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  process.stdin.on('data', (part) => {
    rest += part;
    for (let at = rest.indexOf('\\n'); at >= 0; at = rest.indexOf('\\n')) {
      rest = rest.slice(at + 1);
      if (${mode === 'quiet'}) continue;
      n++;
      send({ type: 'stream_event', event: { type: 'message_start', message: { model: '${MODEL}', usage: { input_tokens: 10, cache_read_input_tokens: 3, output_tokens: 1, cache_creation: { a: 1 } } } } });
      send({ type: 'stream_event', event: { delta: { text: 'ye' } } });
      if (${mode === 'stops'}) continue;
      send({ type: 'stream_event', event: { delta: { text: 's' } } });
      send({ type: 'result', result: 'yes', total_cost_usd: n === 1 ? 0.00065819 : 0.00070587, usage: { input_tokens: 10 * n, output_tokens: 5, server_tool_use: { x: 1 } } });
    }
  });
`;
const start = (mode: 'answers' | 'stops' | 'quiet') => spawn(process.execPath, ['-e', script(mode)], { stdio: ['pipe', 'pipe', 'ignore'] });
/** The uses of one process: one started ahead in an earlier test may still report. */
const heard = (by: string): ModelUse[] => {
  const uses: ModelUse[] = [];
  onModelUse((use) => { if (use.by === by) uses.push(use); });
  return uses;
};
const LIMIT = { quiet: 5_000, most: 5_000 };
const two = (uses: ModelUse[], by: string): void => {
  assert.equal(uses.length, 2);
  assert.deepEqual(uses.map((u) => [u.by, u.model, u.usage, u.cut]), [
    [by, MODEL, { input_tokens: 10, output_tokens: 5 }, undefined],
    [by, MODEL, { input_tokens: 20, output_tokens: 5 }, undefined],
  ]);
  assert.ok(Math.abs(uses[0]!.cost! - 0.00065819) < 1e-12);
  assert.ok(Math.abs(uses[1]!.cost! - 0.00004768) < 1e-12, 'the difference to the result before it');
};
const cut = { by: 'slow', model: MODEL, usage: { input_tokens: 10, cache_read_input_tokens: 3, output_tokens: 1 }, cut: true };

describe('what each model call used', () => {
  it('a conversation: two answers, two uses, the second cost is the difference', async () => {
    const uses = heard('talker');
    const child = start('answers');
    const talk = new Conversation(child, 'claude', undefined, undefined, 'talker');
    assert.equal(await talk.say(WORDS, LIMIT), 'yes');
    assert.equal(await talk.say(WORDS, LIMIT), 'yes');
    const closed = once(child, 'close');
    talk.close();
    await closed;
    two(uses, 'talker');
  });

  it('a conversation killed in the middle of an answer: one cut use', async () => {
    const uses = heard('slow');
    const child = start('stops');
    const talk = new Conversation(child, 'claude', undefined, undefined, 'slow');
    const closed = once(child, 'close');
    assert.equal(await talk.say(WORDS, LIMIT, () => talk.close()), null);
    await closed;
    assert.deepEqual(uses, [cut]);
  });

  it('a quiet process that is closed, asked or not: none', async () => {
    const uses = heard('quiet');
    for (const ask of [false, true]) {
      const child = start('quiet');
      const talk = new Conversation(child, 'claude', undefined, undefined, 'quiet');
      const closed = once(child, 'close');
      if (ask) void talk.say(WORDS, LIMIT);
      talk.close();
      await closed;
    }
    assert.deepEqual(uses, []);
  });

  const warm = (mode: 'answers' | 'stops', name: string, primer?: string) =>
    new WarmModel(async () => ({ command: process.execPath, args: ['-e', script(mode)], env: process.env, cwd: tmpdir(), name, primer }), undefined, undefined, false, 1);
  const until = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  };

  it('a process started ahead: its warm-up turn counts, and so does the answer', async () => {
    const uses = heard('warm');
    const model = warm('answers', 'warm', 'ready?');
    await model.start();
    assert.equal(uses.length, 1, 'the warm-up is a call');
    assert.equal((await model.ask(WORDS, LIMIT))?.text, 'yes');
    model.end();
    // The one started to take its place may have had its warm-up too.
    two(uses.slice(0, 2), 'warm');
    assert.equal(uses.filter((u) => u.cut).length, 0, 'no answer was cut off');
  });

  it('a warm model given up in the middle of an answer: one cut use', async () => {
    const uses = heard('slow');
    const model = warm('stops', 'slow');
    assert.equal(await model.ask(WORDS, { quiet: 5_000, most: 1_000 }), null);
    model.end();
    await until(() => uses.length > 0);
    assert.deepEqual(uses, [cut]);
  });

  it('a listener that throws harms no answer', async () => {
    onModelUse(() => { throw new Error('no'); });
    const child = start('answers');
    const talk = new Conversation(child);
    assert.equal(await talk.say(WORDS, LIMIT), 'yes');
    talk.close();
  });

  it('lines without numbers are no call, and Antigravity says its own numbers with no cost', () => {
    const uses = heard('lines');
    const meter = new UseMeter('lines');
    meter.line(JSON.stringify({ type: 'result', result: 'ok' }));
    meter.end();
    assert.deepEqual(uses, []);
    const agy = new UseMeter('lines');
    agy.line(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok', usage: { input_tokens: 4, output_tokens: 2 } } }), 'agy');
    assert.deepEqual(uses, [{ by: 'lines', usage: { input_tokens: 4, output_tokens: 2 } }]);
  });

  it('an interrupted answer, told with zeros and a grown total: the numbers of its start, then the next one on its own', () => {
    const uses = heard('interrupted');
    const meter = new UseMeter('interrupted');
    const none = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
    const began = { input_tokens: 2, cache_creation_input_tokens: 5000, cache_read_input_tokens: 100, output_tokens: 1 };
    const full = { input_tokens: 3, output_tokens: 40 };
    const startLine = () => meter.line(JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: { model: MODEL, usage: began } } }));
    const result = (usage: Record<string, number>, total: number) => meter.line(JSON.stringify({ type: 'result', usage, total_cost_usd: total }));
    startLine();
    result(full, 0.001);
    startLine();
    result(none, 0.0279);
    startLine();
    result(full, 0.0289);
    result(none, 0.0289);
    meter.end();
    assert.deepEqual(uses.map((u) => [u.model, u.usage, u.cut]), [[MODEL, full, undefined], [MODEL, began, undefined], [MODEL, full, undefined]]);
    assert.ok(Math.abs(uses[1]!.cost! - 0.0269) < 1e-9);
    assert.ok(Math.abs(uses[2]!.cost! - 0.001) < 1e-9);
  });

  it('the live log gets one line of kind use for each answer, with no words in it', async () => {
    onModelUse(undefined);
    const dir = join(home, 'live-mode');
    defaultLiveDeps(dir, { toAssistant: async () => false, cancel: async () => false, outcome: async () => null }, fetch, { start: async () => undefined, end: () => undefined, ask: async () => null });
    const child = start('answers');
    const talk = new Conversation(child, 'claude', undefined, undefined, 'talker');
    await talk.say(WORDS, LIMIT);
    await talk.say(WORDS, LIMIT);
    talk.close();
    const text = readFileSync(join(dir, 'log.jsonl'), 'utf8');
    const lines = text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.by === 'talker');
    assert.deepEqual(lines.map((l) => Object.keys(l)), Array(2).fill(['at', 'kind', 'by', 'model', 'usage', 'cost']));
    assert.deepEqual(lines.map((l) => l.kind), ['use', 'use']);
    assert.ok(!text.includes(WORDS) && !text.includes('yes'));
  });
});
