import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTempConfig, createTempPaHome, createTempSecrets, cleanup, killPids, pidGone } from './helpers.js';
import { runWithFailover } from '../src/workers.js';
import { _setOrphanSweepDepsForTest, _setResultLingerGraceMsForTest } from '../src/worker-exec.js';
import { listWorkerPids, isProcessAlive } from '../src/worker-pids.js';
import { followReattachedRun, listReattachableRuns } from '../src/lib/lane-engine/executor.js';
import { _setStallTimingForTest, STUCK_STOP_ERROR } from '../src/lib/stall-watch.js';
import { flushLog } from '../src/lib/log.js';
import type { FailoverNotifyPayload, RunOptions } from '../src/types.js';

// PA-25: the stop of a stuck helper, driven through the real runWithFailover
// with real stub processes. With the times below a helper with no sign of work
// is stopped 6 to 9 s after its start; every "kept" stub answers at 14 s.

const RESOURCE = 'pwa-0_5-th1';
const DIST_SRC = join(__dirname, '..', 'src');
const WIN = process.platform === 'win32';

const STUB = String.raw`"use strict";
const fs = require('fs'), cp = require('child_process');
const home = process.env.PA_HOME, [, , mode, who] = process.argv;
let prompt = fs.readFileSync(0, 'utf8');
try { prompt = JSON.parse(prompt).message.content; } catch { /* stdin-text worker: the prompt as it is */ }
fs.appendFileSync(home + '/starts.log', who + ' ' + process.pid + '\n');
const n = fs.readFileSync(home + '/starts.log', 'utf8').trim().split('\n').length;
fs.writeFileSync(home + '/prompt-' + n + '.txt', prompt);
const say = (o) => fs.writeSync(1, JSON.stringify(o) + '\n');
const block = (type, b) => say({ type, message: { content: [b] } });
const text = (t) => block('assistant', { type: 'text', text: t });
const answer = () => { say({ type: 'result', subtype: 'success', is_error: false, session_id: 's-' + n, result: 'answer from ' + who }); process.exit(0); };
const plainAnswer = () => { fs.writeSync(1, 'answer from ' + who + '\n'); process.exit(0); };
const forever = () => setInterval(() => {}, 1000);
const later = (fn) => { forever(); setTimeout(fn, 14000); };
const pids = [process.pid];
const child = (args) => {
  const c = cp.spawn(process.execPath, args, { stdio: 'ignore' });
  pids.push(c.pid);
  fs.writeFileSync(home + '/pids.json', JSON.stringify(pids));
  c.unref();
};
const IDLE = 'setInterval(() => {}, 1000)';

const modes = {
  answer() {
    let first = [];
    try { first = JSON.parse(fs.readFileSync(home + '/pids.json', 'utf8')); } catch { /* none recorded */ }
    const alive = first.filter((p) => { try { process.kill(p, 0); return true; } catch { return false; } });
    fs.writeFileSync(home + '/alive.json', JSON.stringify(alive));
    answer();
  },
  stuck() {
    process.on('SIGTERM', () => {});
    text('Starting on it.');
    block('assistant', { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: 'notes.txt' } });
    block('user', { type: 'tool_result', tool_use_id: 't1', content: 'done' });
    fs.writeFileSync(home + '/pa.js', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);");
    child([home + '/pa.js', 'mcp', 'serve']);
    forever();
    setTimeout(() => process.exit(1), 60000); // safety: without the stop this run would not end
  },
  hung() {
    text('working');
    block('assistant', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'wait' } });
    child(['-e', IDLE]);
    setInterval(() => say({ type: 'tool_progress' }), 1000);
    setTimeout(() => process.exit(1), 60000); // safety: without the stop this run would not end
  },
  'hung-busy'() {
    text('working');
    block('assistant', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'make' } });
    child(['-e', 'const end = Date.now() + 20000; while (Date.now() < end) {}']);
    setInterval(() => say({ type: 'tool_progress' }), 1000);
    later(answer);
  },
  never() {
    child(['-e', IDLE]);
    setTimeout(() => child(['-e', IDLE]), 2500);
    forever();
    setTimeout(() => process.exit(1), 60000); // safety: without the stop this run would not end
  },
  'never-state'() {
    fs.writeFileSync(home + '/state/new.jsonl', '{}\n');
    later(plainAnswer);
  },
  'never-keep'() { later(plainAnswer); },
  k1() {
    text('working');
    const t = setInterval(() => text('working'), 750);
    setTimeout(() => { clearInterval(t); child(['-e', 'setTimeout(()=>{},20000)']); }, 3000);
    setTimeout(answer, 14000);
  },
  k2() {
    text('working');
    block('assistant', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'make' } });
    later(() => { block('user', { type: 'tool_result', tool_use_id: 't1', content: 'ok' }); answer(); });
  },
  k3() {
    text('working');
    block('assistant', { type: 'tool_use', id: 't1', name: 'Task', input: {} });
    say({ type: 'system', subtype: 'task_started', task_id: 'bg1' });
    block('user', { type: 'tool_result', tool_use_id: 't1', content: 'launched' });
    later(() => { say({ type: 'system', subtype: 'task_notification', task_id: 'bg1', status: 'completed' }); answer(); });
  },
  k4() {
    text('working');
    const end = Date.now() + 14000;
    while (Date.now() < end) { /* busy */ }
    answer();
  },
  k5() {
    text('working');
    setInterval(() => fs.writeFileSync(home + '/note', String(Date.now())), 1000);
    setTimeout(answer, 14000);
  },
  k6() {
    text('working');
    setInterval(() => text('still here'), 1000);
    setTimeout(answer, 14000);
  },
  finished() {
    text('The report is sent.');
    fs.writeFileSync(home + '/other-server.js', IDLE);
    child([home + '/other-server.js']); // the linger kill reads this one as work and waits
    say({ type: 'result', subtype: 'success', is_error: false, session_id: 's-' + n, result: 'answer from ' + who });
    forever();
    setTimeout(() => process.exit(1), 60000);
  },
  silent() { text('working'); later(answer); },
  restart() {
    say({ type: 'system', subtype: 'init', session_id: 'sess-r1' });
    text('working');
    if (who === 'open') block('assistant', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'make' } });
    setInterval(() => { if (fs.existsSync(home + '/finish')) answer(); }, 500);
  },
};
modes[mode]();
`;

let home: string;
let stub: string;

const stream = (name: string, mode: string, who: string, priority = 1): Record<string, unknown> => ({
  name, command: 'node', args: [stub, mode, who], check: 'echo ok', check_timeout: 5, rate_limit_patterns: [],
  priority, input_mode: 'stdin-json', output_format: 'stream-json',
});
const plain = (mode: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'plain-helper', command: 'node', args: [stub, mode, 'first'], check: 'echo ok', check_timeout: 5,
  rate_limit_patterns: [], priority: 1, input_mode: 'stdin-text', ...extra,
});
const backup = (): Record<string, unknown> => stream('backup', 'answer', 'backup', 2);

async function setup(): Promise<void> {
  home = await createTempPaHome();
  await createTempSecrets(home, '');
  stub = join(home, 'helper.js');
  await writeFile(stub, STUB);
  _setStallTimingForTest({ limitMs: 3_000, startUpMs: 2_000 });
}

const read = (name: string): string => readFileSync(join(home, name), 'utf8');
const starts = (): string[] => (existsSync(join(home, 'starts.log')) ? read('starts.log').trim().split('\n') : []);
const recordedPids = (): number[] => [
  ...starts().map((l) => Number(l.split(' ')[1])),
  ...(existsSync(join(home, 'pids.json')) ? (JSON.parse(read('pids.json')) as number[]) : []),
];

async function teardown(): Promise<void> {
  _setStallTimingForTest(null);
  _setOrphanSweepDepsForTest(null);
  killPids(recordedPids());
  await cleanup(home);
}

async function logLines(message: string): Promise<Array<Record<string, unknown>>> {
  await flushLog();
  return read('app.log.jsonl').split('\n').filter((l) => l.includes(message)).map((l) => JSON.parse(l) as Record<string, unknown>);
}

function dispatchOptions(switches: FailoverNotifyPayload[], over: Partial<RunOptions> = {}): RunOptions {
  return {
    timeout: 120, idleTimeout: 60, resource: RESOURCE, contextId: 'ctx-1',
    stallStop: { heartbeatFile: join(home, 'note'), hold: async () => undefined },
    _bgTaskHooks: { heartbeatIntervalMs: 1_000 },
    onWorkerSwitch: async (p) => { switches.push(p); },
    ...over,
  };
}

async function dispatch(over: Partial<RunOptions> = {}) {
  const switches: FailoverNotifyPayload[] = [];
  const run = await runWithFailover('the question', dispatchOptions(switches, over));
  return { ...run, switches };
}

/** Kept = the first helper's own answer arrived and nothing else was started. */
async function assertKept(over: Partial<RunOptions> = {}): Promise<void> {
  const { result } = await dispatch(over);
  assert.ok((result.output || JSON.stringify(result)).includes('answer from first'), JSON.stringify(result));
  assert.equal(starts().length, 1, starts().join(' | '));
  assert.equal((await logLines('stuck helper stopped')).length, 0);
}

const sameJson = async (message: string, sign: string): Promise<void> => {
  const lines = await logLines(message);
  assert.ok(lines.some((l) => JSON.stringify(l).includes(JSON.stringify(sign))),
    'expected "' + message + '" with ' + sign + ', got ' + JSON.stringify(lines));
};

describe('a stuck helper is stopped and replaced (PA-25)', () => {
  beforeEach(setup);
  afterEach(teardown);

  async function assertReplaced(arm: 'quiet' | 'never-started' | 'hung-tool'): Promise<void> {
    const { result, worker, switches } = await dispatch();
    assert.equal(worker, 'backup', JSON.stringify(result));
    assert.ok(result.output.includes('answer from backup'), JSON.stringify(result));
    assert.deepEqual(JSON.parse(read('alive.json')), [], 'the first family was dead when the replacement started');
    assert.equal(recordedPids().length >= 3, true);
    for (const pid of JSON.parse(read('pids.json')) as number[]) assert.ok(await pidGone(pid, 1_000), 'pid ' + pid + ' alive');
    assert.ok(switches[0]?.reasonText.startsWith('exit:-1 — ' + STUCK_STOP_ERROR), switches[0]?.reasonText);
    const stopped = await logLines('stuck helper stopped');
    assert.equal(stopped.length, 1);
    assert.ok(JSON.stringify(stopped[0]).includes(JSON.stringify(arm)), JSON.stringify(stopped[0]));
  }

  it('S1: a helper that goes quiet with an idle tool server', async () => {
    await createTempConfig(home, [stream('aclaude', 'stuck', 'first'), backup()]);
    await assertReplaced('quiet');
  });

  it('S4: a tool that never comes back, with only its progress lines printing', async () => {
    _setStallTimingForTest({ limitMs: 3_000, startUpMs: 2_000, hungToolMs: 3_000 });
    await createTempConfig(home, [stream('aclaude', 'hung', 'first'), backup()]);
    await assertReplaced('hung-tool');
  });

  it('S3: a finished helper whose process stays keeps its answer; nobody repeats the work', async () => {
    await createTempConfig(home, [stream('aclaude', 'finished', 'first'), backup()]);
    _setResultLingerGraceMsForTest(500);
    try {
      const { result, switches } = await dispatch();
      assert.equal(result.success, true, JSON.stringify(result));
      assert.equal(result.output, 'answer from first');
      assert.equal(starts().length, 1, starts().join(' | '));
      assert.deepEqual(switches, []);
      assert.equal((await logLines('quiet helper ended: its answer was complete')).length, 1);
    } finally {
      _setResultLingerGraceMsForTest(null);
    }
  });

  it('S2: a plain-text helper that never started, with live idle children', async () => {
    await mkdir(join(home, 'state'), { recursive: true });
    const old = join(home, 'state', 'old.jsonl');
    await writeFile(old, '{}\n');
    const hourAgo = new Date(Date.now() - 3_600_000);
    await utimes(old, hourAgo, hourAgo);
    await createTempConfig(home, [plain('never', { state_dir: join(home, 'state') }), backup()]);
    await assertReplaced('never-started');
  });
});

describe('a working helper is kept (PA-25)', () => {
  beforeEach(setup);
  afterEach(teardown);

  const aclaude = (mode: string): Promise<void> => createTempConfig(home, [stream('aclaude', mode, 'first'), backup()]);

  for (const [name, mode, sign] of [
    ['K1: a child process started after the first seconds', 'k1', 'child process'],
    ['K2: an open tool call', 'k2', 'open tool call'],
    ['K3: an open background task', 'k3', 'open background task'],
    ['K4: CPU use', 'k4', 'cpu'],
  ] as const) {
    it(name, async () => {
      await aclaude(mode);
      await assertKept();
      await sameJson('quiet helper kept', sign);
    });
  }

  it('K4b: a long tool that keeps using CPU', async () => {
    _setStallTimingForTest({ limitMs: 3_000, startUpMs: 2_000, hungToolMs: 3_000 });
    await aclaude('hung-busy');
    await assertKept();
  });

  it('K5: progress notes only', async () => {
    await aclaude('k5');
    await assertKept();
    await sameJson('quiet helper kept: it still shows work', 'progress note');
  });

  it('K6: text every second', async () => {
    await aclaude('k6');
    await assertKept();
  });

  it('K7: an unreadable process list', async () => {
    await aclaude('silent');
    _setOrphanSweepDepsForTest({ getProcessSnapshot: async () => new Map() });
    await assertKept();
    await sameJson('quiet helper kept', 'process list unreadable');
  });

  it('K8: a stream helper that is not Claude-served', async () => {
    await createTempConfig(home, [stream('other-helper', 'silent', 'first'), backup()]);
    await assertKept();
  });

  it('K9: a plain-text helper that wrote a session file since its start', async () => {
    await mkdir(join(home, 'state'), { recursive: true });
    await createTempConfig(home, [plain('never-state', { state_dir: join(home, 'state') }), backup()]);
    await assertKept();
    await sameJson('quiet helper kept: the last look found a reason', 'session file written since the start');
  });

  it('K9: a plain-text helper with no session folder to look at', async () => {
    await createTempConfig(home, [plain('never-keep'), backup()]);
    await assertKept();
    await sameJson('quiet helper kept: the last look found a reason', 'no session folder to look at');
  });

  it('K10: the last look returns a reason', async () => {
    await aclaude('silent');
    await assertKept({ stallStop: { hold: async () => 'busy elsewhere' } });
    await sameJson('quiet helper kept: the last look found a reason', 'busy elsewhere');
  });

  it('K10: the last look throws', async () => {
    await aclaude('silent');
    await assertKept({ stallStop: { hold: async () => { throw new Error('no ledger'); } } });
    await sameJson('quiet helper kept: the last look found a reason', 'the last look failed: no ledger');
  });

  it('K11: a run whose caller did not ask for the stop', async () => {
    await aclaude('silent');
    await assertKept({ stallStop: undefined });
  });
});

/** Kill a process the way its machine's service manager would, all of it. */
function killAll(pid: number): void {
  if (WIN) spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true });
  else { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } }
}

async function until<T>(what: string, probe: () => T | Promise<T>, ms = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('a picked-up run is watched too (PA-25)', () => {
  let hosts: ChildProcess[];

  beforeEach(async () => {
    await setup();
    hosts = [];
    await writeFile(join(home, 'host.js'), [
      "const { loadConfig } = require(process.env.DIST_SRC + '/config.js');",
      "const { executeWorker } = require(process.env.DIST_SRC + '/worker-exec.js');",
      "(async () => {",
      "  const worker = (await loadConfig()).workers[0];",
      "  await executeWorker(worker, 'the question', { outliveHost: true, resource: '" + RESOURCE + "', agentName: worker.name, contextId: 'ctx-1', timeout: 120, idleTimeout: 60 });",
      "})();",
    ].join('\n'));
  });

  afterEach(async () => {
    await writeFile(join(home, 'finish'), '');
    for (const h of hosts) killAll(h.pid!);
    for (const e of await listWorkerPids()) killAll(e.pid);
    await teardown();
  });

  /** Start a host, wait for the helper to speak, kill the host, follow the run. */
  async function followLeftRun(who: 'open' | 'quiet') {
    await createTempConfig(home, [stream('aclaude', 'restart', who)]);
    const host = spawn(process.execPath, [join(home, 'host.js')], {
      detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, PA_HOME: home, DIST_SRC },
    });
    hosts.push(host);
    const entry = await until('the run to be registered', async () => (await listWorkerPids()).find((e) => e.spawnedBy === host.pid));
    const marker = who === 'open' ? 'tool_use' : 'working';
    await until('the helper to speak', () => existsSync(entry.durable!.stdoutPath) && readFileSync(entry.durable!.stdoutPath, 'utf8').includes(marker));
    killAll(host.pid!);
    await until('the host to die', () => !isProcessAlive(host.pid!));
    const [run] = await listReattachableRuns();
    assert.ok(run, 'the run is there to pick up');
    const state = { settled: false };
    const followed = followReattachedRun(run, {
      resource: RESOURCE,
      stallStop: { hold: async () => undefined },
      _bgTaskHooks: { heartbeatIntervalMs: 1_000 },
    }).finally(() => { state.settled = true; });
    return { followed, state, pid: run.pid };
  }

  it('R1: a tool call opened before the restart keeps it until it finishes', async () => {
    const { followed, state, pid } = await followLeftRun('open');
    await new Promise((r) => setTimeout(r, 12_000));
    assert.equal(state.settled, false, 'still running');
    assert.ok(isProcessAlive(pid));
    await writeFile(join(home, 'finish'), '');
    const { result } = await followed;
    assert.equal(result.success, true, JSON.stringify(result));
    assert.ok(result.output.includes('answer from open'), result.output);
  });

  it('R1: a quiet run with nothing open is stopped', async () => {
    const { followed } = await followLeftRun('quiet');
    const timer = setTimeout(() => { void writeFile(join(home, 'finish'), ''); }, 20_000);
    const { result } = await followed.finally(() => clearTimeout(timer));
    assert.equal(result.success, false, JSON.stringify(result));
    assert.ok(result.error?.startsWith(STUCK_STOP_ERROR), result.error);
  });
});
