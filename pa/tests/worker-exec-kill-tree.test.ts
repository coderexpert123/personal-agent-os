import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import { writeFile, mkdir, readFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, createTempConfig, cleanup } from './helpers.js';
import { executeWorker, runWithFailover, clearRateLimitCache, selectKillTargets, _setOrphanSweepDepsForTest, WORKER_ALREADY_ACTIVE_ERROR } from '../src/workers.js';
import { _setLadderLivenessForTest } from '../src/worker-exec.js';
import { isProcessAlive, listWorkerPids } from '../src/worker-pids.js';
import { getProcessSnapshot } from '../src/process-tree.js';
import { flushLog } from '../src/lib/log.js';
import type { WorkerConfig } from '../src/types.js';

describe('selectKillTargets (pure)', () => {
  it('root alive + descendants alive: all returned, root-first', () => {
    const alive = (pid: number) => [1, 2, 3].includes(pid);
    assert.deepEqual(selectKillTargets(1, [2, 3], alive), [1, 2, 3]);
  });

  it('root dead, descendant alive: descendant still returned (the actual AI-112 bug)', () => {
    const alive = (pid: number) => pid === 2;
    assert.deepEqual(selectKillTargets(1, [2], alive), [2]);
  });

  it('all dead: empty array', () => {
    const alive = () => false;
    assert.deepEqual(selectKillTargets(1, [2, 3], alive), []);
  });

  it('undefined root: empty array regardless of descendants', () => {
    const alive = () => true;
    assert.deepEqual(selectKillTargets(undefined, [2, 3], alive), []);
  });

  it('dedupes root/descendant overlap', () => {
    const alive = () => true;
    assert.deepEqual(selectKillTargets(1, [1, 2, 2], alive), [1, 2]);
  });
});

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-kill-tree-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
  const { rm } = await import('fs/promises');
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

async function writeScript(name: string, code: string): Promise<string> {
  const path = join(scriptDir, name);
  await writeFile(path, code, 'utf8');
  return path;
}

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'kill-tree-worker',
    command: 'node',
    args: ['{prompt}'],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

describe('AI-112: kill reaches tracked descendants, not just the wrapper', { concurrency: false }, () => {
  it('idle-timeout kill terminates a real detached "CLI child" the wrapper never directly owns', async () => {
    // Stand-in for the real CLI child that outlived its wrapper (2026-07-04
    // failure mode this whole registry exists for): a genuinely separate OS
    // process, not a child of the worker wrapper we're about to spawn.
    const standIn = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 200));
      assert.ok(standIn.pid && isProcessAlive(standIn.pid), 'stand-in must be running before the dispatch starts');

      // The wrapper itself: a real node process that produces no output and
      // has no real OS children, so it hits the idle-timeout kill path
      // deterministically (no stateDir → only the process-tree check runs,
      // and this process has none) rather than needing the evaluator.
      const script = await writeScript('hang.js', 'setInterval(() => {}, 1000);');
      const worker = makeWorker({ args: [script] });

      // AI-328: killWorkerTree now verifies ancestry before taskkill. The
      // stand-in's REAL parent is this test runner — under a real snapshot it
      // correctly classifies as foreign and would be skipped. Inject the
      // snapshot that simulates the production case: the stand-in as a
      // verified member of the worker family (rooted ancestry, created now).
      _setOrphanSweepDepsForTest({
        getProcessSnapshot: async () => new Map([[standIn.pid!, { parentPid: 0, cmdline: 'stand-in', createdMs: Date.now() }]]),
      });

      const result = await executeWorker(worker, '', {
        timeout: 10,
        idleTimeout: 0.5, // 500ms
        resource: `kill-tree-${process.pid}`,
        _bgTaskHooks: {
          heartbeatIntervalMs: 50, // several ticks land before the 500ms idle timeout
          getDescendantPids: async () => (standIn.pid ? [{ pid: standIn.pid, parentPid: 0 }] : []),
          getCommandLines: async (pids) => new Map(pids.map((p) => [p, 'stand-in'])),
          areProcessesAlive: async (pids) => new Map(pids.map((p) => [p, false])),
          notifyUser: async () => ({ sent: true, suppressed: false }),
        },
      });

      assert.equal(result.success, false, 'idle-timeout kill must report failure');
      assert.match(result.error ?? '', /idle timeout/);

      // killProcessTree is fire-and-forget — poll until the stand-in actually dies.
      // On pre-fix code this poll exhausts the deadline: the kill helpers only
      // ever touched child.pid (the wrapper), never bgTaskMap's tracked pids.
      const deadline = Date.now() + 5000;
      while (isProcessAlive(standIn.pid!) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(isProcessAlive(standIn.pid!), false, 'tracked descendant must be killed, not just the wrapper');
    } finally {
      _setOrphanSweepDepsForTest(null);
      try { standIn.kill('SIGKILL'); } catch { /* already dead — expected */ }
    }
  });
});

/** A real worker that ignores SIGTERM (or not) and a child of it that always
 *  ignores SIGTERM. The child holds none of the worker's pipes, so nothing but
 *  a kill ends it. The worker prints 'ready' (restarting its idle timer) only
 *  once the child is up, and writes both pids for the test to read. */
async function writeFamily(name: string, onTerm: 'ignore' | 'die'): Promise<{ script: string; pids: () => Promise<number[]> }> {
  const pidFile = join(scriptDir, `${name}.pids`);
  const child = await writeScript(`${name}-child.js`, `
process.on('SIGTERM', () => {});
require('fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.ppid, process.pid]));
setInterval(() => {}, 1000);
`);
  const script = await writeScript(`${name}.js`, `
${onTerm === 'ignore' ? "process.on('SIGTERM', () => {});" : ''}
require('child_process').spawn(process.execPath, [${JSON.stringify(child)}], { stdio: 'ignore' });
const t = setInterval(() => {
  if (!require('fs').existsSync(${JSON.stringify(pidFile)})) return;
  clearInterval(t);
  process.stdout.write('ready');
}, 20);
setInterval(() => {}, 1000);
`);
  return { script, pids: async () => JSON.parse(await readFile(pidFile, 'utf8')) as number[] };
}

const sigkill = (pid: number): void => { try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ } };

describe('PA-10: a timed-out worker is dead before its replacement starts', { concurrency: false, skip: process.platform === 'win32' && 'POSIX signals' }, () => {
  let family: { script: string; pids: () => Promise<number[]> } | undefined;

  beforeEach(() => {
    clearRateLimitCache();
    // A worker with a live child is extended for ever; these are stuck ones.
    _setLadderLivenessForTest({ hasChildProcesses: async () => false });
  });
  afterEach(async () => {
    _setLadderLivenessForTest(null);
    _setOrphanSweepDepsForTest(null);
    for (const pid of await family?.pids().catch(() => []) ?? []) sigkill(pid);
    family = undefined;
  });

  /** Times out the family through the real failover; the second worker records
   *  which of the first one's pids it finds alive as its first act. */
  async function aliveWhenReplacementStarts(input: 'arg' | 'stdin-text', onTerm: 'ignore' | 'die'): Promise<unknown> {
    family = await writeFamily('first', onTerm);
    const seen = join(scriptDir, 'seen.json');
    const second = await writeScript('second.js', `
const fs = require('fs');
const alive = JSON.parse(fs.readFileSync(${JSON.stringify(join(scriptDir, 'first.pids'))}, 'utf8')).filter((p) => {
  try { process.kill(p, 0); return true; } catch { return false; }
});
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(alive));
process.stdout.write('replacement answer');
`);
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [family.script], check: 'echo ok', priority: 1, input_mode: input },
      { name: 'w2', command: 'node', args: [second], check: 'echo ok', priority: 2 },
    ]);
    const { result, worker } = await runWithFailover('unused', {
      timeout: 60, idleTimeout: 2, resource: `pa10-${input}-${process.pid}`,
    });
    assert.equal(worker, 'w2', `the replacement must have answered, got ${JSON.stringify(result)}`);
    assert.ok(result.output.includes('replacement answer'));
    return JSON.parse(await readFile(seen, 'utf8'));
  }

  it('a worker and a child that both ignore SIGTERM', async () => {
    assert.deepEqual(await aliveWhenReplacementStarts('arg', 'ignore'), [], 'pids of the first worker still alive when the second started');
  });

  it('a stdin worker (no process group) whose child outlives it', async () => {
    assert.deepEqual(await aliveWhenReplacementStarts('stdin-text', 'die'), [], 'pids of the first worker still alive when the second started');
  });

  it('the same with a process list that takes 1.5 s: the child is still found', async () => {
    _setOrphanSweepDepsForTest({ getProcessSnapshot: async (fresh) => {
      await new Promise((r) => setTimeout(r, 1_500));
      return getProcessSnapshot(undefined, fresh);
    } });
    assert.deepEqual(await aliveWhenReplacementStarts('stdin-text', 'die'), [], 'pids of the first worker still alive when the second started');
  });

  it('a polite exit during the wait: reported at once, dead, and still a failure', async () => {
    const pidFile = join(scriptDir, 'polite.pid');
    const script = await writeScript('polite.js', `
process.on('SIGTERM', () => setTimeout(() => { process.stdout.write('late answer', () => process.exit(0)); }, 400));
require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdout.write('ready');
setInterval(() => {}, 1000);
`);
    let last = 0;
    _setLadderLivenessForTest({ hasChildProcesses: async () => { last = Date.now(); return false; } }); // asked right before the kill
    const result = await executeWorker(makeWorker({ args: [script] }), '', { timeout: 30, idleTimeout: 1.5, resource: `pa10-polite-${process.pid}` });
    const waitedMs = Date.now() - last;
    assert.equal(isProcessAlive(Number(await readFile(pidFile, 'utf8'))), false, 'the worker must be dead when its result arrives');
    assert.ok(waitedMs < 2500, `a polite exit must not cost the whole grace, waited ${waitedMs}ms`);
    assert.equal(result.success, false, 'exit code 0 after the kill does not make it a success');
    assert.match(result.error ?? '', /idle timeout/);
    assert.equal(result.output, 'ready');
  });

  it('a survivor keeps the registry row, is logged, and blocks a second worker on the same resource', async () => {
    family = await writeFamily('survivor', 'ignore');
    let childPid = 0;
    // Everything but the child really dies: the wrapper is gone, its child is not.
    _setOrphanSweepDepsForTest({ killProcessTree: (pid: number) => { if (pid !== childPid) sigkill(pid); } });
    _setLadderLivenessForTest({ hasChildProcesses: async () => { childPid = (await family!.pids())[1]; return false; } });
    const resource = `pa10-survivor-${process.pid}`;
    const worker = makeWorker({ args: [family.script] });

    const result = await executeWorker(worker, '', { timeout: 30, idleTimeout: 1.5, resource });
    assert.equal(result.success, false);
    assert.equal(isProcessAlive(childPid), true, 'precondition: the child survived');

    const row = (await listWorkerPids()).find((e) => e.skill === resource);
    assert.ok(row, 'the row must stay while something of the worker is alive');
    await flushLog();
    const errors = (await readFile(join(tempDir, 'app.log.jsonl'), 'utf8')).split('\n').filter(Boolean)
      .map((l) => JSON.parse(l)).filter((e) => e.module === 'worker-exec' && e.level === 'error');
    assert.deepEqual(errors.map((e) => e.survivors), [[childPid]]);

    // The duplicate guard reads the same row.
    const again = await executeWorker(worker, '', { timeout: 30, idleTimeout: 1.5, resource });
    assert.equal(again.error, WORKER_ALREADY_ACTIVE_ERROR);
  });

  it('a process snapshot that never answers delays the result by a bounded time', async () => {
    family = await writeFamily('blind', 'ignore');
    let last = 0;
    _setLadderLivenessForTest({ hasChildProcesses: async () => { last = Date.now(); return false; } });
    _setOrphanSweepDepsForTest({ getProcessSnapshot: () => new Promise(() => {}) });
    const resource = `pa10-blind-${process.pid}`;
    const result = await executeWorker(makeWorker({ args: [family.script] }), '', { timeout: 30, idleTimeout: 1.5, resource });
    const waitedMs = Date.now() - last;
    assert.equal(result.success, false);
    assert.ok(waitedMs < 7000, `bounded at about 6s, waited ${waitedMs}ms`);
    assert.ok((await listWorkerPids()).some((e) => e.skill === resource), 'unconfirmed: the row stays');
  });
});
