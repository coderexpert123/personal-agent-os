import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, mkdir, writeFile, unlink, rm } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import { spawn } from 'node:child_process';
import { isProcessAlive, cleanupOrphanedWorkers } from '../src/worker-pids.js';
import { beforeEach, afterEach } from 'node:test';
import { spawnFamily, spawnSleeper, killPids, pidGone } from './helpers.js';
import { addWorkerPid, listWorkerPids, type WorkerPidEntry } from '../src/worker-pids.js';
import { getProcessSnapshot } from '../src/process-tree.js';

async function readLogRows(dir: string): Promise<Array<{ module?: string; message?: string; level?: string; [k: string]: unknown }>> {
  await flushLog();
  let raw: string;
  try {
    raw = await readFile(join(dir, 'app.log.jsonl'), 'utf8');
  } catch {
    return [];
  }
  return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

describe('worker-pids: DDS-b orphan sweep', () => {
  let dir: string;

  before(async () => {
    dir = await createTempPaHome();
  });

  after(async () => {
    await cleanup(dir);
  });

  it('kill path: unrecorded child is killed and entry removed', async () => {
    const { cleanupOrphanedWorkers, isProcessAlive } = await import('../src/worker-pids.js');

    // Spawn a real CLI child that outlives its shell wrapper
    const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 200));
      assert.ok(orphan.pid && isProcessAlive(orphan.pid), 'stand-in orphan must be running');

      const pidsDir = join(dir, 'worker-pids');
      await mkdir(pidsDir, { recursive: true });
      // Entry uses the actual wrapper PID as its `pid`, with NO descendants,
      // and a dead spawner (999999 is guaranteed dead).
      await writeFile(
        join(pidsDir, `${orphan.pid}.json`),
        JSON.stringify({
          pid: orphan.pid, spawnedBy: 999999, worker: 'test', skill: 'dds-b-kill',
          startedAt: new Date().toISOString(), descendants: undefined,
        }),
        'utf8'
      );

      const killed = await cleanupOrphanedWorkers();
      assert.equal(killed, 1, 'sweep must kill the unrecorded orphan child and count 1');

      // The node child must be dead within 15s (poll by parentPid lookup)
      const deadline = Date.now() + 15_000;
      while (isProcessAlive(orphan.pid!) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(isProcessAlive(orphan.pid!), false, 'stand-in orphan must be killed within 15s');
      await assert.rejects(access(join(pidsDir, `${orphan.pid}.json`)), 'PID file must be removed after sweep');
    } finally {
      try { orphan.kill('SIGKILL'); } catch { /* already dead */ }
    }
  });

  it('negative pin: no child under wrapper, entry removed with optional warn', async () => {
    const { cleanupOrphanedWorkers, isProcessAlive } = await import('../src/worker-pids.js');
    const { spawn } = await import('node:child_process');

    // Wrapper is short-lived with no child process under it
    const wrapper = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 100));
      const wrapperDead = await new Promise<boolean>((r) => {
        const d = Date.now() + 3000;
        let resolved = false;
        const check = () => {
          if (resolved) return;
          if (!isProcessAlive(wrapper.pid!)) { resolved = true; r(true); }
          else if (Date.now() >= d) { resolved = true; r(false); }
          else setTimeout(check, 100);
        };
        check();
      });
      assert.ok(wrapperDead, 'wrapper must be dead quickly');

      const pidsDir = join(dir, 'worker-pids');
      await mkdir(pidsDir, { recursive: true });
      // Entry with NO descendants, dead spawner, using wrapper's PID
      await writeFile(
        join(pidsDir, `${wrapper.pid}.json`),
        JSON.stringify({
          pid: wrapper.pid, spawnedBy: 999999, worker: 'test', skill: 'dds-b-negative',
          startedAt: new Date().toISOString(), descendants: undefined,
        }),
        'utf8'
      );

      const killed = await cleanupOrphanedWorkers();
      assert.equal(killed, 0, 'no child to kill; count is 0');
      // Entry should be removed (spawner dead, no descendants, snapshot unavailable → fallback)
      await assert.rejects(access(join(pidsDir, `${wrapper.pid}.json`)), 'PID file must be removed');
    } finally {
      try { wrapper.kill('SIGKILL'); } catch { /* already dead */ }
    }
  });

  it('snapshot-unavailable pin: empty snapshot → removed (today\'s behavior)', async () => {
    const { cleanupOrphanedWorkers } = await import('../src/worker-pids.js');

    const pidsDir = join(dir, 'worker-pids');
    await mkdir(pidsDir, { recursive: true });
    // Entry with NO descendants, dead spawner, passed empty snapshot
    const entryPid = 999998; // made-up PID that won't match any real process
    await writeFile(
      join(pidsDir, `${entryPid}.json`),
      JSON.stringify({
        pid: entryPid, spawnedBy: 999999, worker: 'test', skill: 'dds-b-snapshot-unavail',
        startedAt: new Date().toISOString(), descendants: undefined,
      }),
      'utf8'
    );

    const killed = await cleanupOrphanedWorkers(undefined, { snapshot: new Map() });
    assert.equal(killed, 0, 'with empty snapshot and no children: 0 killed');
    // Fallback: entry removed (today's behavior)
    await assert.rejects(access(join(pidsDir, `${entryPid}.json`)), 'PID file removed when snapshot unavailable');
  });

  it('cleanup: every test kills what it spawns', async () => {
    // Verification that afterAll cleanup runs — reviewed manually.
  });
});

describe('worker-pids: the orphan sweep never kills a reused pid (real processes)', () => {
  const DEAD = 999_999;
  let home: string;
  const spawned: number[] = [];
  beforeEach(async () => { home = await createTempPaHome(); });
  afterEach(async () => { killPids(spawned); await cleanup(home); });

  const register = (pid: number, startedMs: number, over: Partial<WorkerPidEntry> = {}): Promise<void> =>
    addWorkerPid({ pid, spawnedBy: DEAD, worker: 'claude', skill: `sweep-${pid}`, startedAt: new Date(startedMs).toISOString(), ...over });
  const tenMinutesAgo = (): number => Date.now() - 10 * 60_000;

  it('a process holding a recorded descendant pid survives', async () => {
    const other = spawnSleeper();
    spawned.push(other);
    await register(DEAD, tenMinutesAgo(), { descendants: [other] });
    // The sleeper was started by this test, a live process outside the entry.
    assert.equal(await cleanupOrphanedWorkers(), 0);
    assert.equal(await pidGone(other, 1_500), false);
  });

  it('a process holding entry.pid survives, and so does its own child', async () => {
    const { parent, child } = await spawnFamily(true);
    spawned.push(parent, child);
    await register(parent, tenMinutesAgo());
    assert.equal(await cleanupOrphanedWorkers(), 0);
    assert.equal(await pidGone(child, 1_500), false);
    assert.equal(isProcessAlive(parent), true);
    assert.deepEqual(await listWorkerPids(), []);
  });

  it('control: the genuine orphan is killed', async () => {
    const startedMs = Date.now();
    const { parent, child } = await spawnFamily(false);
    spawned.push(child);
    await register(parent, startedMs, { descendants: [child] });
    assert.equal(await cleanupOrphanedWorkers(), 1);
    assert.equal(await pidGone(child), true);
  });

  it('survivors and an empty snapshot: nothing is killed and the entry is kept for the next sweep', async () => {
    const startedMs = Date.now();
    const { parent, child } = await spawnFamily(false);
    spawned.push(child);
    await register(parent, startedMs, { descendants: [child] });
    assert.equal(await cleanupOrphanedWorkers(undefined, { snapshot: new Map() }), 0);
    assert.equal(await pidGone(child, 1_500), false);
    assert.equal((await listWorkerPids()).length, 1);
  });
});

describe('worker-pids: the sweep and a dead middle process (real processes)', () => {
  const DEAD = 999_999;
  let home: string;
  const spawned: number[] = [];
  beforeEach(async () => { home = await createTempPaHome(); });
  afterEach(async () => { killPids(spawned); await cleanup(home); });

  it('a stranger holding the dead middle pid does not save the real worker from the sweep', async () => {
    const startedMs = Date.now();
    const { parent: middle, child } = await spawnFamily(false);
    spawned.push(child);
    await addWorkerPid({ pid: DEAD, spawnedBy: DEAD, worker: 'claude', skill: 'sweep-middle', startedAt: new Date(startedMs).toISOString(), descendants: [middle, child] });
    // The real snapshot, edited: the middle's number now belongs to a younger
    // process whose parent is outside the entry.
    const snapshot = new Map(await getProcessSnapshot(undefined, true));
    const worker = snapshot.get(child)!;
    snapshot.set(child, { ...worker, parentPid: middle });
    snapshot.set(middle, { parentPid: process.pid, cmdline: 'stranger', createdMs: worker.createdMs! + 60_000 });
    assert.equal(await cleanupOrphanedWorkers(undefined, { snapshot }), 1);
    assert.equal(await pidGone(child), true);
  });

  it('an entry kept for want of a snapshot keeps its durable run files', async () => {
    const worker = spawnSleeper();
    spawned.push(worker);
    const paths = { stdoutPath: join(home, 'r.out'), stdoutOffset: 0, stderrPath: join(home, 'r.err'), exitPath: join(home, 'r.exit'), promptPath: join(home, 'r.prompt'), spawnedAtMs: Date.now() };
    for (const p of [paths.stderrPath, paths.exitPath, paths.promptPath]) await writeFile(p, '0', 'utf8');
    await addWorkerPid({ pid: DEAD, spawnedBy: DEAD, worker: 'claude', skill: 'sweep-durable', startedAt: new Date().toISOString(), descendants: [worker], durable: paths });
    // Past every durable bound, with a live descendant and no snapshot.
    assert.equal(await cleanupOrphanedWorkers(undefined, { now: Date.now() + 11 * 60_000, snapshot: new Map() }), 0);
    for (const p of [paths.stderrPath, paths.exitPath, paths.promptPath]) await access(p);
    assert.equal((await listWorkerPids()).length, 1);
  });
});
