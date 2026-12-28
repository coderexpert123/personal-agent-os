import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTempConfig, createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import {
  DURABLE_FINISHED_WAIT_MS,
  DURABLE_HOSTLESS_MAX_MS,
  addWorkerPid,
  cleanupOrphanedWorkers,
  isDurableAwaitingHost,
  isPlausibleWorkerWrapperPid,
  isProcessAlive,
  listWorkerPids,
  workerPidsDir,
  type WorkerPidEntry,
} from '../src/worker-pids.js';
import { getProcessSnapshot, type ProcessRecord } from '../src/process-tree.js';
import { findLiveWorkerPid } from '../src/lib/lane-engine/lane-liveness.js';
import {
  executeLaneThread,
  followReattachedRun,
  listReattachableRuns,
  pickReattachableRun,
  stopReattachableRun,
  type LaneThreadAdapter,
  type ReattachableRun,
} from '../src/lib/lane-engine/executor.js';
import { createThread, getThread, queueThreadInput, updateThread } from '../src/lib/lane-engine/thread-store.js';
import { durableRunPaths, startDurableOnWindows } from '../src/lib/durable-run.js';
import { stopWorkerByResource } from '../src/lib/worker-stop-core.js';
import { spawnSleeper, killPids } from './helpers.js';

/**
 * A worker keeps working through a restart of its host (operator, 2026-12-18,
 * vi-ab2c861c7748). Every test here uses real processes: a host in its own
 * process group is killed the way launchd kills a stopped job, group and all. On
 * Windows the host is stopped with `taskkill /T /F`, which closes its job and
 * takes every process its parent links reach.
 */

const RESOURCE = 'pwa-0_9-th1';
const DIST_SRC = join(__dirname, '..', 'src');
const WIN = process.platform === 'win32';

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
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('a run outlives its host', () => {
  let home: string;
  let hosts: ChildProcess[];

  /** The stub worker: one line per start in starts.log, then ticks until the
   *  file `finish` exists, then a normal final result and exit 0. */
  beforeEach(async () => {
    home = await createTempPaHome();
    hosts = [];
    await createTempSecrets(home, '');
    const stub = join(home, 'stub.js');
    await writeFile(stub, [
      "const fs = require('fs'); const home = process.env.PA_HOME;",
      "const prompt = fs.readFileSync(0, 'utf8');",
      "if (fs.existsSync(home + '/stubborn')) process.on('SIGTERM', () => {});",
      "fs.appendFileSync(home + '/starts.log', process.pid + '\\n');",
      "const say = (o) => fs.writeSync(1, JSON.stringify(o) + '\\n');",
      "say({ type: 'system', subtype: 'init', session_id: 'sess-durable-1' });",
      "let n = 0;",
      "const t = setInterval(() => {",
      "  say({ type: 'assistant', message: { content: [{ type: 'text', text: 'tick ' + (++n) }] } });",
      "  if (!fs.existsSync(home + '/finish')) return;",
      "  clearInterval(t);",
      "  say({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-durable-1', result: 'ANSWER for ' + JSON.parse(prompt).message.content });",
      "}, 50);",
    ].join('\n'));
    await createTempConfig(home, [{
      name: 'claude', command: 'node', args: [stub], check: 'echo ok', rate_limit_patterns: [],
      priority: 1, input_mode: 'stdin-json', output_format: 'stream-json', check_timeout: 5,
    }]);
    await writeFile(join(home, 'host.js'), [
      "const { loadConfig } = require(process.env.DIST_SRC + '/config.js');",
      "const { executeWorker } = require(process.env.DIST_SRC + '/worker-exec.js');",
      "const engine = require(process.env.DIST_SRC + '/lib/lane-engine/executor.js');",
      "(async () => {",
      "  if (process.argv[2] === 'start') {",
      "    const worker = (await loadConfig()).workers[0];",
      `    await executeWorker(worker, 'the question', { outliveHost: true, resource: '${RESOURCE}', agentName: 'claude', contextId: 'ctx-1', timeout: 120, idleTimeout: 60 });`,
      "  } else {",
      "    const [run] = await engine.listReattachableRuns();",
      `    await engine.followReattachedRun(run, { resource: '${RESOURCE}' });`,
      "  }",
      "})();",
    ].join('\n'));
  });

  afterEach(async () => {
    await writeFile(join(home, 'finish'), '');
    for (const h of hosts) killAll(h.pid!);
    for (const e of await listWorkerPids()) killAll(e.pid);
    await cleanup(home);
  });

  function startHost(mode: 'start' | 'follow'): ChildProcess {
    const host = spawn(process.execPath, [join(home, 'host.js'), mode], {
      detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, PA_HOME: home, DIST_SRC },
    });
    hosts.push(host);
    return host;
  }
  const entryOf = async (host: ChildProcess): Promise<WorkerPidEntry | undefined> =>
    (await listWorkerPids()).find((e) => e.spawnedBy === host.pid);
  const starts = (): string[] => (existsSync(join(home, 'starts.log')) ? readFileSync(join(home, 'starts.log'), 'utf8').trim().split('\n') : []);
  async function killHost(host: ChildProcess): Promise<void> {
    killAll(host.pid!);
    await until('the host to die', () => !isProcessAlive(host.pid!));
  }
  async function leftRun(): Promise<{ run: ReattachableRun; host: ChildProcess }> {
    const host = startHost('start');
    const entry = await until('the run to be registered', () => entryOf(host));
    await until('the worker to speak', () => starts().length === 1 && readFileSync(entry.durable!.stdoutPath, 'utf8').includes('tick 2'));
    await killHost(host);
    const [run] = await listReattachableRuns();
    assert.ok(run, 'the run is there to pick up');
    return { run, host };
  }

  it('the host is killed mid-run: the same process finishes and its whole answer arrives', async () => {
    const { run } = await leftRun();
    const worker = Number(starts()[0]);
    assert.ok(isProcessAlive(worker), 'the worker did not notice');
    assert.equal(await cleanupOrphanedWorkers(), 0, 'the orphan sweep leaves it for the next host');
    assert.ok(isProcessAlive(worker));

    const sessions: string[] = [];
    const followed = followReattachedRun(run, { resource: RESOURCE, onSessionId: (id) => { sessions.push(id); } });
    await until('the new host to own it', async () => (await listWorkerPids()).some((e) => e.pid === run.pid && e.spawnedBy === process.pid));
    await writeFile(join(home, 'finish'), '');
    const { worker: name, result } = await followed;

    assert.equal(name, 'claude');
    assert.equal(result.success, true, JSON.stringify(result));
    assert.ok(result.output.includes('ANSWER for the question'), result.output);
    assert.equal(result.sessionId, 'sess-durable-1');
    assert.ok(sessions.includes('sess-durable-1'), 'the session is captured from the start of the stream');
    assert.equal(starts().length, 1, 'nothing was started twice');
    assert.deepEqual(await listWorkerPids(), [], 'registry entry removed');
    assert.deepEqual(readdirSync(join(home, 'worker-runs')), [], 'side files removed');
  });

  it('a real registry entry and a real snapshot read a left run as still working', async () => {
    await leftRun();
    const entries = await listWorkerPids();
    assert.equal(entries.length, 1);
    const snapshot = await getProcessSnapshot(undefined, true);
    const rec = snapshot.get(entries[0].pid);
    assert.notEqual(rec?.createdMs, undefined, 'the producer supplies createdMs');
    assert.equal(isPlausibleWorkerWrapperPid(entries[0], rec), true);
    // Past the finished-run bound, so only a wrapper read as still working passes.
    assert.equal(isDurableAwaitingHost(entries[0], Date.now() + DURABLE_FINISHED_WAIT_MS + 60_000, snapshot), true);
    assert.equal(findLiveWorkerPid(RESOURCE, undefined, entries, snapshot), entries[0].pid);
  });

  it('a host that gave up waiting for the runner never gets a late worker', async () => {
    const ids = durableRunPaths('late-1');
    const { stdinPath, ...paths } = ids;
    const run = { ...paths, stdoutPath: join(home, 'late.out'), stdoutOffset: 0, spawnedAtMs: Date.now() };
    await assert.rejects(startDurableOnWindows({
      commandLine: `node "${join(home, 'stub.js')}"`, run, stdinPath, stdinText: '{}', prompt: 'p', cwd: home,
      env: { ...process.env, PA_HOME: home }, entry: { worker: 'claude' }, pidsDir: join(home, 'worker-pids'),
    }, 0), /no worker process/);
    await new Promise((r) => setTimeout(r, WIN ? 5_000 : 1_000));
    assert.equal(starts().length, 0);
    assert.deepEqual(await listWorkerPids(), []);
  });

  it('two restarts in a row change nothing', async () => {
    const { run } = await leftRun();
    const second = startHost('follow');
    await until('the second host to own it', async () => (await entryOf(second))?.pid === run.pid);
    await killHost(second);
    const [again] = await listReattachableRuns();
    assert.equal(again?.dispatchId, run.dispatchId);
    await writeFile(join(home, 'finish'), '');
    const { result } = await followReattachedRun(again, { resource: RESOURCE });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.ok(result.output.includes('ANSWER for the question'));
    assert.equal(starts().length, 1);
  });

  it('a run that finished while no host was up still delivers', async () => {
    const { run } = await leftRun();
    await writeFile(join(home, 'finish'), '');
    await until('the run to end', () => existsSync(run.durable.exitPath) && !isProcessAlive(run.pid));
    assert.equal(await cleanupOrphanedWorkers(), 0, 'its answer is kept');
    const [done] = await listReattachableRuns();
    const { result } = await followReattachedRun(done, { resource: RESOURCE });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.ok(result.output.includes('ANSWER for the question'));
  });

  it('a run that died with no answer is never taken for an answer', async () => {
    const { run } = await leftRun();
    killAll(run.pid);
    await until('the run to die', () => !isProcessAlive(run.pid));
    if (!WIN) {
      assert.deepEqual(await listReattachableRuns(), []);
      return;
    }
    // The Windows runner survives the worker and records how it ended: the run
    // is picked up, fails, and the lane resumes it like any dead run.
    await until('the runner to write the code', () => existsSync(run.durable.exitPath));
    const [dead] = await listReattachableRuns();
    const { result } = await followReattachedRun(dead, { resource: RESOURCE });
    assert.equal(result.success, false);
  });

  it('a stop still stops a picked-up run', async () => {
    const { run } = await leftRun();
    const followed = followReattachedRun(run, { resource: RESOURCE });
    await until('the new host to own it', async () => (await listWorkerPids()).some((e) => e.spawnedBy === process.pid));
    await stopWorkerByResource(RESOURCE, undefined, run.dispatchId);
    const { result } = await followed;
    assert.equal(result.success, false);
    await until('the worker to die', () => !isProcessAlive(Number(starts()[0])));
  });

  it('a run nobody wants is stopped with everything it left', async () => {
    await writeFile(join(home, 'stubborn'), '');
    const { run } = await leftRun();
    await stopReattachableRun(run);
    // Gone when the stop returns, even though it ignores the polite signal.
    assert.equal(isProcessAlive(Number(starts()[0])), false);
    assert.deepEqual(await listWorkerPids(), []);
    assert.deepEqual(readdirSync(join(home, 'worker-runs')), []);
  });

  it('the lane record stays the same run, and a message that waited becomes its next turn', async () => {
    const { run } = await leftRun();
    const created = await createThread('0_9', { title: 't', goal: 'the question', workdir: home, startQueued: false } as never);
    assert.ok(created.ok);
    const rec = created.thread;
    await updateThread('0_9', rec.id, { status: 'running', runSeq: 3, runState: { runSeq: 3, phase: 'worker-started', since: run.startedAt, dispatchId: run.dispatchId } });
    await queueThreadInput('0_9', rec.id, 'and one more thing');
    const calls: string[] = [];
    const adapter = {
      logModule: 'test',
      resourceFor: () => RESOURCE,
      onStart: async () => { calls.push('start'); },
      prepareDispatch: async (i: { drainedText: string; isCancelled: () => boolean }) => ({ prompt: i.drainedText, options: { resource: RESOURCE, isCancelled: i.isCancelled } }),
      parseOutput: (o: string) => ({ cleaned: o.trim(), meta: undefined, premature: false }),
      emptyOutputIsFailure: false,
      onParked: async () => {}, onRetry: async () => { calls.push('retry'); }, onFailed: async () => { calls.push('failed'); },
      captureSession: async () => undefined,
      onDone: async (_r: unknown, i: { cleaned: string }) => { calls.push(`done: ${i.cleaned}`); },
      fire: () => {}, claimOptions: () => ({}), canClaim: () => false, releaseReservationsOnTerminal: false,
    } as unknown as LaneThreadAdapter;
    const thread = (await getThread('0_9', rec.id))!;
    const picked = pickReattachableRun(await listReattachableRuns(), RESOURCE, thread.runState);
    assert.equal(picked?.pid, run.pid);
    await writeFile(join(home, 'finish'), '');
    await executeLaneThread({
      key: '0_9', thread, adapter,
      dispatch: async (prompt) => ({ worker: 'claude', result: { success: true, output: `next turn: ${prompt}`, exitCode: 0 } }),
      reattach: { dispatch: (o) => followReattachedRun(picked!, o), onLost: async () => { calls.push('lost'); } },
    });
    assert.equal(calls.length, 2, calls.join(' | '));
    assert.ok(calls[0].includes('ANSWER for the question'), calls[0]);
    assert.equal(calls[1], 'done: next turn: and one more thing');
    const after = (await getThread('0_9', rec.id))!;
    assert.equal(after.status, 'done');
    assert.equal(after.runSeq, 4, 'the picked-up turn kept its number; only the next one took a new one');
  });

  it('a picked-up run that ends without an answer is handed back, never failed', async () => {
    const created = await createThread('0_9', { title: 't', goal: 'g', workdir: home, startQueued: false } as never);
    assert.ok(created.ok);
    await updateThread('0_9', created.thread.id, { status: 'running', runSeq: 1 });
    const calls: string[] = [];
    const no = async (): Promise<void> => { calls.push('touched'); };
    await executeLaneThread({
      key: '0_9', thread: (await getThread('0_9', created.thread.id))!,
      adapter: {
        logModule: 'test', resourceFor: () => RESOURCE, onStart: no, prepareDispatch: no, parseOutput: (o: string) => ({ cleaned: o, meta: undefined, premature: false }),
        emptyOutputIsFailure: false, onParked: no, onRetry: no, onFailed: no, captureSession: no, onDone: no,
        fire: () => {}, claimOptions: () => ({}), canClaim: () => false, releaseReservationsOnTerminal: false,
      } as unknown as LaneThreadAdapter,
      reattach: {
        dispatch: async () => ({ worker: 'claude', result: { success: false, output: '', error: 'gone', exitCode: null } }),
        onLost: async (r) => { calls.push(`lost ${r.id}`); },
      },
    });
    assert.deepEqual(calls, [`lost ${created.thread.id}`]);
  });
});

describe('a run between two hosts is left alone for a bounded time', () => {
  const now = Date.now();
  const durable = { stdoutPath: '', stdoutOffset: 0, stderrPath: '', exitPath: '', promptPath: '', spawnedAtMs: now };
  const entry = (over: Partial<WorkerPidEntry>): WorkerPidEntry =>
    ({ pid: process.pid, spawnedBy: 999_999, worker: 'claude', skill: RESOURCE, startedAt: new Date(now).toISOString(), heartbeatAt: now, durable, ...over });

  it('working: the long bound; finished: the short one; a live host or a plain run: never', () => {
    assert.equal(isDurableAwaitingHost(entry({}), now + DURABLE_HOSTLESS_MAX_MS - 1), true);
    assert.equal(isDurableAwaitingHost(entry({}), now + DURABLE_HOSTLESS_MAX_MS + 1), false);
    assert.equal(isDurableAwaitingHost(entry({ pid: 999_998 }), now + DURABLE_FINISHED_WAIT_MS - 1), true);
    assert.equal(isDurableAwaitingHost(entry({ pid: 999_998 }), now + DURABLE_FINISHED_WAIT_MS + 1), false);
    assert.equal(isDurableAwaitingHost(entry({ spawnedBy: process.pid }), now), false);
    assert.equal(isDurableAwaitingHost(entry({ durable: undefined }), now), false);
  });

  const snap = (createdMs?: number): Map<number, ProcessRecord> =>
    new Map([[process.pid, { parentPid: 1, cmdline: 'node.exe D:/example/worker.js', createdMs }]]);

  it('with a snapshot, a recycled wrapper pid gets only the finished-run bound', () => {
    const recycled = snap(now + 5 * 60_000);
    assert.equal(isDurableAwaitingHost(entry({}), now + DURABLE_FINISHED_WAIT_MS - 1, recycled), true);
    assert.equal(isDurableAwaitingHost(entry({}), now + DURABLE_FINISHED_WAIT_MS + 1, recycled), false);
    assert.equal(isDurableAwaitingHost(entry({}), now + DURABLE_FINISHED_WAIT_MS + 1), true, 'no snapshot: pid alive is enough');
  });

  it('with a snapshot that does not disprove the wrapper, the long bound holds', () => {
    for (const snapshot of [snap(now - 1_000), snap(undefined), new Map<number, ProcessRecord>()]) {
      assert.equal(isDurableAwaitingHost(entry({}), now + DURABLE_HOSTLESS_MAX_MS - 1, snapshot), true);
      assert.equal(isDurableAwaitingHost(entry({}), now + DURABLE_HOSTLESS_MAX_MS + 1, snapshot), false);
    }
  });

  it('the orphan sweep drops a finished run whose wrapper pid was recycled, without killing the new owner', async () => {
    const home = await createTempPaHome();
    const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    try {
      const startedMs = Date.now() - 30 * 60_000;
      await addWorkerPid(entry({ pid: owner.pid!, startedAt: new Date(startedMs).toISOString() }));
      const stale = new Date(Date.now() - DURABLE_FINISHED_WAIT_MS - 60_000);
      await utimes(join(workerPidsDir(), `${owner.pid}.json`), stale, stale);
      const snapshot = new Map([[owner.pid!, { parentPid: 1, cmdline: 'node.exe', createdMs: startedMs + 5 * 60_000 }]]);
      await cleanupOrphanedWorkers(undefined, { snapshot });
      assert.deepEqual(await listWorkerPids(), []);
      assert.equal(isProcessAlive(owner.pid!), true);
    } finally {
      owner.kill();
      await cleanup(home);
    }
  });

  it('the record\'s dispatch decides which run is its own; an older run of the lane is not taken', () => {
    const at = (ms: number): string => new Date(now + ms).toISOString();
    const a = entry({ dispatchId: 'a', startedAt: at(-600_000) }) as ReattachableRun;
    const b = entry({ dispatchId: 'b', startedAt: at(0) }) as ReattachableRun;
    assert.equal(pickReattachableRun([a, b], RESOURCE, { dispatchId: 'a', since: at(-600_000) }), a);
    assert.equal(pickReattachableRun([a, b], RESOURCE, { since: at(-1_000) }), b);
    assert.equal(pickReattachableRun([a], RESOURCE, { dispatchId: 'zz', since: at(-1_000) }), undefined);
    assert.equal(pickReattachableRun([b], 'pwa-0_9-th2', { dispatchId: 'b', since: at(0) }), undefined);
  });
});

describe('a left run whose pid was reused (production call shape, real processes)', () => {
  let home: string;
  const spawned: number[] = [];
  beforeEach(async () => { home = await createTempPaHome(); });
  afterEach(async () => { killPids(spawned); await cleanup(home); });

  async function left(startedMs: number): Promise<ReattachableRun> {
    const pid = spawnSleeper();
    spawned.push(pid);
    const paths = { stdoutPath: join(home, `${pid}.out`), stdoutOffset: 0, stderrPath: join(home, `${pid}.err`), exitPath: join(home, `${pid}.exit`), promptPath: join(home, `${pid}.prompt`), spawnedAtMs: startedMs };
    const run: ReattachableRun = { pid, spawnedBy: 999_999, worker: 'claude', skill: RESOURCE, startedAt: new Date(startedMs).toISOString(), durable: paths };
    await addWorkerPid(run);
    return run;
  }

  it('the orphan sweep drops the recycled entry past 10 minutes and keeps the genuine one', async () => {
    const recycled = await left(Date.now() - 30 * 60_000);
    const genuine = await left(Date.now());
    await cleanupOrphanedWorkers(undefined, { now: Date.now() + DURABLE_FINISHED_WAIT_MS + 60_000 });
    assert.deepEqual((await listWorkerPids()).map((e) => e.pid), [genuine.pid]);
    assert.equal(isProcessAlive(recycled.pid), true, 'the new owner of the number is left alone');
    assert.equal(isProcessAlive(genuine.pid), true);
  });

  it('stopping a left run never kills the process that took its pid', async () => {
    const recycled = await left(Date.now() - 30 * 60_000);
    await stopReattachableRun(recycled);
    await new Promise((r) => setTimeout(r, 1_500));
    assert.equal(isProcessAlive(recycled.pid), true);
    assert.deepEqual(await listWorkerPids(), []);
  });
});
