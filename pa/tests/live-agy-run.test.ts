import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MESSAGE, openLiveLane, until, type LiveLane } from './live-lane.js';

/**
 * A message reaches a working agy helper through the real path: lane executor,
 * worker process, agy-pool-router.js, its hooks folder and the hook. Only the
 * CLI is a stand-in: it runs the hooks of every --add-dir folder as agy 1.6.7
 * does (measured 2026-12-31): PreInvocation before each model call, Stop at the
 * end, the hook's folder as working directory, strict JSON back. Its stream shows an
 * `agent_response` step after each model call, before the tools of that call run.
 */
const SCRIPTS = join(__dirname, '..', '..', 'scripts');
const ROUTER = join(SCRIPTS, 'agy-pool-router.js');

/** Steered by files: finish, quota-<pool> (that family's attempt ends in a quota
 *  refusal), subagent (a subagent's model calls come first), mute (the model call
 *  that got a message gives no answer), tool (it answered and a tool runs). */
const FAKE_AGY = [
  '#!/usr/bin/env node',
  "const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');",
  "const home = process.env.PA_HOME, argv = process.argv.slice(2);",
  "const on = (f) => fs.existsSync(home + '/' + f);",
  "const all = (flag) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]] : []));",
  "const pool = all('--model')[0].startsWith('gemini-') ? 'gemini' : '3p';",
  "const log = (o) => fs.appendFileSync(home + '/agy.log', JSON.stringify({ pool, pid: process.pid, ...o }) + '\\n');",
  "const say = (o) => fs.writeSync(1, JSON.stringify(o) + '\\n');",
  "const nap = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);",
  "log({ argv, offered: process.env.PA_WORKER_LIVE ?? 'unset' });",
  "function hook(event, conv, extra) {",
  "  const out = [];",
  "  for (const dir of all('--add-dir')) {",
  "    const cwd = path.join(dir, '.agents'); let hooks;",
  "    try { hooks = JSON.parse(fs.readFileSync(path.join(cwd, 'hooks.json'), 'utf8')); } catch { continue; }",
  "    for (const h of Object.values(hooks).flatMap((x) => x[event] || [])) {",
  "      if (!h.command) throw new Error('command hook must specify command');",
  "      const r = spawnSync('sh', ['-c', h.command], { cwd, encoding: 'utf8', input: JSON.stringify({ hookEventName: event, conversationId: conv, rootConversationId: 'main', ...extra }) });",
  "      if (r.stderr) log({ stderr: r.stderr });",
  "      if (r.stdout.trim()) out.push(JSON.parse(r.stdout));",
  "    }",
  "  }",
  "  return out;",
  "}",
  "const steps = (conv, n) => hook('PreInvocation', conv, { invocationNum: n }).flatMap((o) => o.injectSteps);",
  "say({ event: 'init', conversation_id: 'main' });",
  "if (on('subagent')) for (let i = 0; i < 20; i++) { const s = steps('sub', i); if (s.length) log({ sub: s }); if (i > 2 && on('sent')) break; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); }",
  "const prompt = fs.readFileSync(argv[argv.indexOf('-p') + 1].slice(1), 'utf8');",
  "let n = 0; const heard = [];",
  "for (;;) {",
  "  for (const s of steps('main', n++)) { log(s); if (s.userMessage) heard.push(s.userMessage); }",
  "  while (heard.length && on('mute')) nap();",
  "  say({ event: 'step_update', step_update: { conversation_id: 'main', step_index: n, state: 'DONE', step_type: 'agent_response' } });",
  "  while (heard.length && on('tool')) nap();",
  "  if (on('quota-' + pool)) { process.stderr.write('RESOURCE_EXHAUSTED: quota reached\\n'); process.exit(1); }",
  "  if (on('finish')) {",
  "    if (on('late') && !on('sent')) { fs.writeFileSync(home + '/finishing', ''); while (!on('sent')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }",
  "    const s = hook('Stop', 'main', { terminationReason: 'NO_TOOL_CALL', fullyIdle: true });",
  "    if (s.some((x) => x.decision === 'continue')) { log({ refused: true }); continue; }",
  "    break;",
  "  }",
  "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);",
  "}",
  "say({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'main', response: 'ANSWER[' + pool + ']: ' + [prompt, ...heard].join(' + ') } });",
].join('\n');

interface Row { pool: string; pid: number; argv?: string[]; offered?: string; userMessage?: string; systemMessage?: { systemMessage: string }; refused?: boolean; sub?: unknown; stderr?: string }

describe('a message sent while agy works', { skip: process.platform === 'win32' }, () => {
  let lane: LiveLane;
  const kept = { shim: process.env.AGY_SHIM_PATH, addr: process.env.PA_BUS_ADDRESS };
  const workers = (home: string): object[] => {
    const shim = join(home, 'agy');
    writeFileSync(shim, FAKE_AGY);
    chmodSync(shim, 0o755);
    process.env.AGY_SHIM_PATH = shim;
    writeFileSync(join(home, 'model-catalog.json'), JSON.stringify({ workers: { agy: { live: ['gemini-x', 'other-y'] } } }));
    return [{ name: 'agy', args: [ROUTER, '--model', 'gemini-x', '-p', '{prompt}'] }];
  };
  beforeEach(async () => { lane = await openLiveLane(workers); });
  afterEach(async () => {
    await lane.close();
    for (const [k, v] of [['AGY_SHIM_PATH', kept.shim], ['PA_BUS_ADDRESS', kept.addr]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  const rows = (): Row[] => lane.lines<Row>('agy.log');
  const heard = (pool?: string): Row[] => rows().filter((r) => r.userMessage !== undefined && (pool === undefined || r.pool === pool));
  const working = (pool = 'gemini'): Promise<Row> => until(pool + ' to work', () => rows().find((r) => r.pool === pool));
  const noErrors = (): void => assert.deepEqual(rows().filter((r) => r.stderr !== undefined), []);

  it('G1 it is read before the next model call: one process, one answer', async () => {
    const t = await lane.start();
    await working();
    await t.send();
    await until('the receipts', async () => (await t.rec()).pendingItems?.[0]?.liveActed);
    lane.say('finish');
    await t.done;
    assert.deepEqual(t.answers, ['ANSWER[gemini]: the work + ' + MESSAGE]);
    assert.equal(new Set(rows().map((r) => r.pid)).size, 1, 'nothing was stopped or started again');
    assert.equal(rows()[0].offered, 'unset', 'what agy starts is not offered this mailbox');
    noErrors();
  });

  it('G2 sent while it finishes: it may not stop before it has read it', async () => {
    lane.say('late');
    const t = await lane.start();
    await working();
    lane.say('finish');
    await until('its last step', () => existsSync(join(lane.home, 'finishing')));
    await t.send();
    lane.say('sent');
    await t.done;
    assert.deepEqual(t.answers, ['ANSWER[gemini]: the work + ' + MESSAGE]);
    assert.equal(rows().filter((r) => r.refused).length, 1);
    assert.equal(new Set(rows().map((r) => r.pid)).size, 1);
  });

  it('G3 the first model family runs out after reading it: the second one gets it again', async () => {
    const t = await lane.start();
    await working();
    await t.send();
    await until('the first read', () => heard('gemini').length === 1);
    lane.say('quota-gemini');
    await until('the second read', () => heard('3p').length === 1);
    lane.say('finish');
    await t.done;
    assert.deepEqual(t.answers, ['ANSWER[3p]: the work + ' + MESSAGE]);
    assert.equal((await t.rec()).status, 'done');
  });

  it('G4 a subagent of agy never takes it', async () => {
    lane.say('subagent');
    const t = await lane.start();
    await working();
    await t.send();
    lane.say('sent');
    await until('the main agent to read it', () => heard().length === 1);
    lane.say('finish');
    await t.done;
    assert.deepEqual(rows().filter((r) => r.sub !== undefined), []);
    assert.deepEqual(t.answers, ['ANSWER[gemini]: the work + ' + MESSAGE]);
  });

  it('G7 read, and then no sign of the model: noted as read only, so a correction still stops it; its next tool counts as work while it runs', async () => {
    lane.say('mute');
    lane.say('tool');
    const t = await lane.start();
    await working();
    await t.send();
    const item = async () => (await t.rec()).pendingItems?.[0];
    await until('the read receipt', async () => (await item())?.liveRead);
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal((await item())?.liveActed, undefined);
    rmSync(join(lane.home, 'mute'));
    await until('the work after it', async () => (await item())?.liveActed);
    rmSync(join(lane.home, 'tool'));
    lane.say('finish');
    await t.done;
    assert.deepEqual(t.answers, ['ANSWER[gemini]: the work + ' + MESSAGE]);
  });

  it('G8 its mailbox cannot be locked at the end: with no message waiting it ends', async () => {
    const t = await lane.start();
    await working();
    writeFileSync(join(lane.home, 'worker-runs', await t.dispatchId() + '.inbox.lock'), ''); // a file: never taken, never removed
    lane.say('finish');
    await t.done;
    assert.equal(rows().filter((r) => r.refused).length, 0);
    assert.deepEqual(t.answers, ['ANSWER[gemini]: the work']);
  });

  it('G5 switched off: agy is started exactly as before', async () => {
    await lane.close();
    lane = await openLiveLane(workers, false);
    const t = await lane.start();
    lane.say('finish');
    await t.done;
    const { argv } = rows()[0];
    assert.deepEqual(argv!.map((a) => (a.startsWith('@') ? '@prompt' : a)), ['-p', '@prompt', '--model', 'gemini-x']);
  });

  it('G6 mail waiting for its conversation is announced in the form agy reads', async () => {
    const address = 'conv:vi-0000000000c9';
    process.env.PA_BUS_ADDRESS = address;
    mkdirSync(join(lane.home, 'bus'), { recursive: true });
    mkdirSync(join(lane.home, 'queues'), { recursive: true });
    writeFileSync(join(lane.home, 'bus', 'hooks-dir'), join(SCRIPTS, 'hooks'));
    writeFileSync(join(lane.home, 'queues', address.replace(/:/g, '+') + '.jsonl'), JSON.stringify({ id: 'bus-000000000001', from: 'x', to: address, body: 'SECRET BODY' }) + '\n');
    const t = await lane.start();
    const row = await until('the notice', () => rows().find((r) => r.systemMessage !== undefined));
    assert.match(row.systemMessage!.systemMessage, /^\[pa bus\] 1 pending message\(s\) for conv:vi-0000000000c9\./);
    assert.doesNotMatch(JSON.stringify(rows()), /SECRET BODY/);
    lane.say('finish');
    await t.done;
    noErrors();
  });
});
