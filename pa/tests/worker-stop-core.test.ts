import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { stopWorkerByResource, type StopDeps } from '../src/lib/worker-stop-core.js';
import type { WorkerPidEntry } from '../src/worker-pids.js';
import type { ProcessRecord } from '../src/process-tree.js';
import { createTempPaHome, cleanup, spawnFamily, spawnSleeper, killPids, pidGone } from './helpers.js';
import { addWorkerPid, listWorkerPids, isProcessAlive, removeWorkerPid } from '../src/worker-pids.js';
import { spawn } from 'child_process';
import { getProcessSnapshot, killProcessTreeAndConfirm } from '../src/process-tree.js';
import { processTableStdout } from './helpers.js';
import { _setRawExecForTest, _resetSnapshotCacheForTest } from '../src/process-tree.js';

function makeDeps(entries: WorkerPidEntry[], opts: { alivePids?: Set<number> } = {}) {
  const killed: number[] = [];
  const removed: number[] = [];
  const alive = opts.alivePids ?? new Set(entries.flatMap((e) => [e.pid, ...(e.descendants ?? [])]));
  const deps: StopDeps = {
    list: async () => entries,
    alive: (pid) => alive.has(pid),
    kill: async (pid) => { killed.push(pid); return []; },
    removeEntry: async (pid) => { removed.push(pid); },
  };
  return { deps, killed, removed };
}

function makeDepsWithSnapshot(
  entries: WorkerPidEntry[],
  snapshot: ReadonlyMap<number, ProcessRecord>,
  opts: { alivePids?: Set<number> } = {},
) {
  const base = makeDeps(entries, opts);
  base.deps.snapshot = async () => snapshot;
  return base;
}

function rec(over: Partial<WorkerPidEntry>): WorkerPidEntry {
  return { pid: 1, spawnedBy: 0, worker: 'claude', skill: '', startedAt: new Date().toISOString(), ...over };
}

describe('stopWorkerByResource', () => {
  it('empty resource returns 0 without touching the registry', async () => {
    let listed = false;
    const killed = await stopWorkerByResource('', {
      list: async () => { listed = true; return []; },
      alive: () => true,
      kill: async () => [],
      removeEntry: async () => {},
    });
    assert.equal(killed, 0);
    assert.equal(listed, false);
  });

  it('kills exactly the registered wrapper + descendants of an exact skill match', async () => {
    const entries = [
      rec({ pid: 10, skill: 'topic--100_5', descendants: [11, 12] }),
      rec({ pid: 20, skill: 'topic--100_5-th1' }),           // prefix-similar, must NOT die
      rec({ pid: 30, skill: 'pwa-0_5-th2', descendants: [31] }), // unrelated lane, must NOT die
    ];
    const { deps, killed, removed } = makeDeps(entries);
    const n = await stopWorkerByResource('topic--100_5', deps);
    assert.equal(n, 3);
    assert.deepEqual(killed.sort((a, b) => a - b), [10, 11, 12]);
    assert.deepEqual(removed, [10]); // only the matched entry is deregistered
  });

  it('a dead registered pid is deregistered but not counted as killed', async () => {
    const entries = [rec({ pid: 10, skill: 'pwa-0_5-th2', descendants: [11] })];
    const { deps, killed, removed } = makeDeps(entries, { alivePids: new Set() });
    const n = await stopWorkerByResource('pwa-0_5-th2', deps);
    assert.equal(n, 0);
    assert.deepEqual(killed, []);
    assert.deepEqual(removed, [10]);
  });

  it('expectedDispatchId gates the kill: a mismatched id kills nothing and keeps the entry', async () => {
    const entries = [rec({ pid: 10, skill: 'topic--100_5', dispatchId: 'dispatch-B' })];
    const { deps, killed, removed } = makeDeps(entries);
    const n = await stopWorkerByResource('topic--100_5', deps, 'dispatch-A');
    assert.equal(n, 0);
    assert.deepEqual(killed, []);
    assert.deepEqual(removed, []);
  });

  it('expectedDispatchId match kills; omitted id on the entry never matches', async () => {
    const entries = [
      rec({ pid: 10, skill: 'r', dispatchId: 'd-1' }),
      rec({ pid: 20, skill: 'r' /* no dispatchId */ }),
    ];
    const { deps, killed, removed } = makeDeps(entries);
    const n = await stopWorkerByResource('r', deps, 'd-1');
    assert.equal(n, 1);
    assert.deepEqual(killed, [10]);
    assert.deepEqual(removed, [10]); // the id-less entry was skipped entirely
  });

  it('no expectedDispatchId keeps the lane kill working for one-per-dispatch resources', async () => {
    const entries = [rec({ pid: 10, skill: 'pwa-0_7-th3' })];
    const { deps, killed } = makeDeps(entries);
    const n = await stopWorkerByResource('pwa-0_7-th3', deps);
    assert.equal(n, 1);
    assert.deepEqual(killed, [10]);
  });

  it('a failing registry list returns 0 (never throws)', async () => {
    const n = await stopWorkerByResource('topic--100_5', {
      list: async () => { throw new Error('registry gone'); },
      alive: () => true,
      kill: async () => [],
      removeEntry: async () => {},
    });
    assert.equal(n, 0);
  });

  it('R2: a descendant pid reused by a process created before the worker started is NOT killed (AI-328)', async () => {
    const now = Date.now();
    const startedAt = new Date(now - 60_000).toISOString();
    const entries = [rec({ pid: 100, skill: 'pwa-0_0-th5', descendants: [101, 102], startedAt })];
    const snapshot = new Map<number, ProcessRecord>([
      [100, { parentPid: 50, cmdline: 'cmd', createdMs: now - 60_000 }],
      [101, { parentPid: 100, cmdline: 'claude', createdMs: now - 59_000 }],      // real child
      [102, { parentPid: 4, cmdline: 'svchost', createdMs: now - 600_000 }],      // reused pid, predates the run
    ]);
    const { deps, killed, removed } = makeDepsWithSnapshot(entries, snapshot);
    const n = await stopWorkerByResource('pwa-0_0-th5', deps);
    assert.deepEqual(killed.sort((a, b) => a - b), [100, 101], 'the reused pid 102 must survive');
    assert.equal(n, 2);
    assert.deepEqual(removed, [100]);
  });

  it('R2: a live grandchild under a DEAD intermediate parent is still killed (orphan case)', async () => {
    const now = Date.now();
    const startedAt = new Date(now - 60_000).toISOString();
    // 100 cmd wrapper (alive) -> 101 tee (exited) -> 102 claude (alive, orphaned)
    const entries = [rec({ pid: 100, skill: 'pwa-0_0-th6', descendants: [101, 102], startedAt })];
    const alivePids = new Set([100, 102]);
    const snapshot = new Map<number, ProcessRecord>([
      [100, { parentPid: 50, cmdline: 'cmd', createdMs: now - 60_000 }],
      [102, { parentPid: 101, cmdline: 'claude', createdMs: now - 58_000 }],
    ]);
    const { deps, killed } = makeDepsWithSnapshot(entries, snapshot, { alivePids });
    const n = await stopWorkerByResource('pwa-0_0-th6', deps);
    assert.deepEqual(killed.sort((a, b) => a - b), [100, 102], 'the orphaned grandchild 102 must be killed');
    assert.equal(n, 2);
  });

  it('R2: an empty snapshot falls back to the alive-filter kill (never kills nothing on a blind read)', async () => {
    const entries = [rec({ pid: 100, skill: 'pwa-0_0-th7', descendants: [101] })];
    const { deps, killed } = makeDepsWithSnapshot(entries, new Map());
    const n = await stopWorkerByResource('pwa-0_0-th7', deps);
    assert.equal(n, 2);
    assert.deepEqual(killed.sort((a, b) => a - b), [100, 101]);
  });
});

describe('stopWorkerByResource: a reused pid is never killed (real processes, default deps)', () => {
  const RESOURCE = 'pwa-0_0-th8';
  const DEAD = 999_999;
  let home: string;
  const spawned: number[] = [];
  beforeEach(async () => { home = await createTempPaHome(); });
  afterEach(async () => { killPids(spawned); await cleanup(home); });

  const register = (pid: number, startedMs: number, over: Partial<WorkerPidEntry> = {}): Promise<void> =>
    addWorkerPid(rec({ pid, spawnedBy: DEAD, skill: RESOURCE, startedAt: new Date(startedMs).toISOString(), ...over }));
  const tenMinutesAgo = (): number => Date.now() - 10 * 60_000;

  it('an unrelated process holding entry.pid survives, and the entry is removed', async () => {
    const other = spawnSleeper();
    spawned.push(other);
    await register(other, tenMinutesAgo());
    assert.equal(await stopWorkerByResource(RESOURCE), 0);
    assert.equal(await pidGone(other, 1_500), false);
    assert.deepEqual(await listWorkerPids(), []);
  });

  it('the child of a process that took entry.pid survives with it', async () => {
    const { parent, child } = await spawnFamily(true);
    spawned.push(parent, child);
    await register(parent, tenMinutesAgo(), { descendants: [child] });
    assert.equal(await stopWorkerByResource(RESOURCE), 0);
    assert.equal(await pidGone(child, 1_500), false);
    assert.equal(isProcessAlive(parent), true);
  });

  it('an unrelated process holding a recorded descendant pid survives', async () => {
    const other = spawnSleeper();
    spawned.push(other);
    await register(DEAD, tenMinutesAgo(), { descendants: [other] });
    assert.equal(await stopWorkerByResource(RESOURCE), 0);
    assert.equal(await pidGone(other, 1_500), false);
  });

  it('control: a genuine freshly registered process tree is killed', async () => {
    const startedMs = Date.now();
    const { parent, child } = await spawnFamily(true);
    spawned.push(parent, child);
    const created = (await getProcessSnapshot(undefined, true)).get(child)?.createdMs;
    await register(parent, startedMs, { descendants: [child], descendantsCreatedMs: { [child]: created! } } as Partial<WorkerPidEntry>);
    assert.equal(await stopWorkerByResource(RESOURCE), 2);
    assert.equal(await pidGone(parent), true);
    assert.equal(await pidGone(child), true);
  });

  it('an empty first snapshot is asked again with a fresh query before anything is killed', async () => {
    const startedAt = new Date(tenMinutesAgo()).toISOString();
    const { deps, killed } = makeDepsWithSnapshot([rec({ pid: 100, skill: RESOURCE, startedAt })], new Map());
    Object.assign(deps, { freshSnapshot: async () => new Map([[100, { parentPid: 1, cmdline: 'x', createdMs: Date.now() }]]) });
    assert.equal(await stopWorkerByResource(RESOURCE, deps), 0);
    assert.deepEqual(killed, []);
  });
});

describe('stopWorkerByResource: default deps read the process list as it is now', () => {
  const RESOURCE = 'pwa-0_0-th9';
  let home: string;
  const spawned: number[] = [];
  beforeEach(async () => { home = await createTempPaHome(); _resetSnapshotCacheForTest(); });
  afterEach(async () => {
    _setRawExecForTest(null);
    _resetSnapshotCacheForTest();
    killPids(spawned);
    await cleanup(home);
  });

  /** A sleeper registered as started 10 minutes ago, i.e. its pid was reused.
   *  The stubbed query answers `first` once, then lists the sleeper. */
  async function reused(first: string): Promise<{ pid: number; queries: () => number }> {
    const pid = spawnSleeper();
    spawned.push(pid);
    await addWorkerPid(rec({ pid, spawnedBy: 999_999, skill: RESOURCE, startedAt: new Date(Date.now() - 10 * 60_000).toISOString() }));
    let queries = 0;
    _setRawExecForTest(async () => ({
      stdout: queries++ === 0 ? first : processTableStdout([{ pid, parentPid: 1, createdMs: Date.now() }]),
      stderr: '',
    }));
    return { pid, queries: () => queries };
  }

  it('a cached list that predates the new holder of the pid is not used', async (t) => {
    const { pid } = await reused(processTableStdout([{ pid: 1, parentPid: 0, createdMs: 1 }]));
    const frozen = Date.now();
    t.mock.method(Date, 'now', () => frozen); // the cached list never expires
    await getProcessSnapshot();
    assert.equal(await stopWorkerByResource(RESOURCE), 0);
    assert.equal(isProcessAlive(pid), true);
  });

  it('an empty first answer is asked again before anything is killed', async () => {
    const { pid, queries } = await reused('');
    assert.equal(await stopWorkerByResource(RESOURCE), 0);
    assert.equal(queries(), 2);
    assert.equal(await pidGone(pid, 1_500), false);
  });
});

// A stop returns only once the helper is proven gone; what survives stays on record.
describe('stopWorkerByResource: the stop is confirmed', () => {
  const RESOURCE = 'pwa-0_0-th10';
  const DEAD = 999_999;
  const STUBBORN = "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setTimeout(() => {}, 30000)";
  let home: string;
  const spawned: number[] = [];
  beforeEach(async () => { home = await createTempPaHome(); });
  afterEach(async () => { killPids(spawned); await cleanup(home); });

  it('a helper that ignores the polite signal is dead, and its row gone, when the stop returns', { skip: process.platform === 'win32' }, async () => {
    const helper = spawn(process.execPath, ['-e', STUBBORN], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    spawned.push(helper.pid!);
    await new Promise((r) => helper.stdout!.once('data', r));
    await addWorkerPid(rec({ pid: helper.pid!, spawnedBy: DEAD, skill: RESOURCE }));
    assert.equal(await stopWorkerByResource(RESOURCE), 1);
    assert.equal(isProcessAlive(helper.pid!), false);
    assert.deepEqual(await listWorkerPids(), []);
  });

  it('two recorded descendants whose wrapper is gone are both dead', { skip: process.platform === 'win32' }, async () => {
    // A launcher that starts both and exits, so they belong to pid 1.
    const launcher = spawn(process.execPath, ['-e',
      "const { spawn } = require('child_process');"
      + "const pids = [0, 1].map(() => { const c = spawn(process.execPath, ['-e', " + JSON.stringify("process.on('SIGTERM', () => {}); setTimeout(() => {}, 30000)") + "], { stdio: 'ignore', detached: true }); c.unref(); return c.pid; });"
      + "setTimeout(() => process.stdout.write(JSON.stringify(pids)), 500);",
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    launcher.stdout!.on('data', (d) => { out += d; });
    await new Promise((r) => launcher.once('close', r));
    const pids = JSON.parse(out) as number[];
    spawned.push(...pids);
    const snap = await getProcessSnapshot(undefined, true);
    await addWorkerPid(rec({
      pid: DEAD, spawnedBy: DEAD, skill: RESOURCE, startedAt: new Date(Date.now() - 2_000).toISOString(), descendants: pids,
      descendantsCreatedMs: Object.fromEntries(pids.map((p) => [String(p), snap.get(p)!.createdMs!])),
    }));
    assert.equal(await stopWorkerByResource(RESOURCE), 2);
    assert.deepEqual(pids.map(isProcessAlive), [false, false]);
  });

  it('leaves another process alone when only the kill itself could read the process list', async () => {
    const strangers = [spawnSleeper(), spawnSleeper()];
    spawned.push(...strangers);
    const hourAgo = Date.now() - 3_600_000;
    await addWorkerPid(rec({
      pid: strangers[0], spawnedBy: DEAD, skill: RESOURCE, startedAt: new Date(hourAgo).toISOString(),
      descendants: [strangers[1]], descendantsCreatedMs: { [String(strangers[1])]: hourAgo + 60_000 },
    }));
    const unreadable = async () => new Map<number, ProcessRecord>();
    assert.equal(await stopWorkerByResource(RESOURCE, {
      list: listWorkerPids, alive: isProcessAlive, kill: killProcessTreeAndConfirm, removeEntry: removeWorkerPid,
      snapshot: unreadable, freshSnapshot: unreadable,
    }), 0);
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(strangers.map(isProcessAlive), [true, true]);
  });

  it('a survivor keeps the row, listed, and is not counted as stopped', async () => {
    await addWorkerPid(rec({ pid: 10, spawnedBy: DEAD, skill: RESOURCE, descendants: [11] }));
    const n = await stopWorkerByResource(RESOURCE, {
      list: listWorkerPids,
      alive: () => true,
      kill: async (pid) => (pid === 11 ? [{ pid: 11, createdMs: 123 }] : []),
      removeEntry: removeWorkerPid,
    });
    assert.equal(n, 1);
    const [row] = await listWorkerPids();
    assert.equal(row?.pid, 10);
    assert.deepEqual(row?.descendants, [11]);
  });
});
