import './test-env-guard.js';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { findActiveWorkerEntry, WORKER_ALREADY_ACTIVE_ERROR } from '../src/worker-exec.js';
import type { WorkerPidEntry } from '../src/worker-pids.js';
import { getProcessSnapshot, type ProcessRecord } from '../src/process-tree.js';
import * as processTree from '../src/process-tree.js';
import { executeWorker } from '../src/worker-exec.js';
import * as identity from '../src/worker-pids.js';
import { stopWorkerByResource } from '../src/lib/worker-stop-core.js';
import { pidGone } from './helpers.js';
import { createTempPaHome, createTempSecrets, cleanup, killPids, spawnSleeper } from './helpers.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// 2026-11-11 dispatch-self-adoption incident (plans/2026-11-11-dispatch-self-adoption-fix-briefs/WL-2.md):
// findActiveWorkerEntry is the DDS-C gate — it refuses a dispatch when an entry
// for the resource still looks active. The old descendant check was UNTYPED
// (`some(isProcessAlive)`): after a bot restart, Windows pid recycling put the
// NEW bot's pid inside the stale entry's `descendants`, the entry stayed
// "active" for as long as it was supervised, and the resource refused every
// follow-up dispatch for ~50 minutes. Root rule pinned here: a dead wrapper's
// entry stays active ONLY on a snapshot-verified worker descendant —
// supervisors, the executor itself, junk system images and unrecorded pids
// never keep a resource locked, and with no snapshot at all the pid-based
// exclusions still apply.
describe('worker-exec: findActiveWorkerEntry refuses only on verified live workers', () => {
  const MIN = 60_000;
  const RESOURCE = 'topic--100_5-th2';
  const spawned: number[] = [];

  afterEach(async () => {
    for (const pid of spawned.splice(0)) {
      try { process.kill(pid); } catch { /* gone */ }
    }
  });

  function spawnDummy(): number {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
    spawned.push(child.pid!);
    return child.pid!;
  }
  async function deadPid(): Promise<number> {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
    const pid = child.pid!;
    await new Promise((r) => child.once('exit', r));
    return pid;
  }

  /** Synthetic snapshot record. `parentPid` defaults to 1 (a pid outside every
   *  entry family) — descendant cases that must VERIFY as family members have to
   *  pass realistic parentage explicitly: the wrapper (`entry.pid`) for a direct
   *  child, or a dead pid recorded in the entry's own descendants for a
   *  grandchild whose intermediate exited (2026-12-24 descendant-identity fix).
   *  Off Windows, pid 1 is also how a recorded orphan looks, and it counts. */
  const rec = (cmdline: string, createdMs?: number, parentPid = 1): ProcessRecord => ({
    parentPid,
    cmdline,
    ...(createdMs !== undefined ? { createdMs } : {}),
  });

  /** Supervision windows hold: fresh heartbeat, live-ish recent start. The
   *  windows are UNCHANGED by the fix — every case here pins liveness-ness,
   *  not supervised-ness, so they all sit inside a valid supervision window
   *  (except case 9, which is the window control). */
  function entry(over: Partial<WorkerPidEntry> & { pid: number }): WorkerPidEntry {
    const now = Date.now();
    return {
      spawnedBy: 4_000_000_001, // nonexistent pid: dead spawner unless overridden
      worker: 'claude',
      skill: RESOURCE,
      startedAt: new Date(now - 10 * MIN).toISOString(),
      heartbeatAt: now, // inside the 2 h window
      ...over,
    };
  }

  it('control: a live wrapper keeps the entry active (unchanged shortcut)', () => {
    const wrapper = spawnDummy();
    const active = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper })], Date.now());
    assert.ok(active, 'alive wrapper = active, exactly as today');
  });

  /** A live wrapper pid, registered 10 min ago, as the snapshot describes it:
   *  `createdOffsetMs` is its creation time relative to `startedAt`. */
  function wrapperCase(createdOffsetMs: number | undefined): WorkerPidEntry | null {
    const wrapper = spawnDummy();
    const startedMs = Date.now() - 10 * MIN;
    const created = createdOffsetMs === undefined ? undefined : startedMs + createdOffsetMs;
    return findActiveWorkerEntry(
      RESOURCE,
      [entry({ pid: wrapper, startedAt: new Date(startedMs).toISOString() })],
      Date.now(),
      { snapshot: new Map([[wrapper, rec('cmd.exe /d /s /c claude', created)]]) },
    );
  }

  it('wrapper created inside the registration window keeps the entry active', () => {
    assert.ok(wrapperCase(-1_000), 'created just before registration');
    assert.ok(wrapperCase(1 * MIN), 'inside the late slack');
  });

  it('wrapper pid recycled: created well after startedAt never keeps the entry active', () => {
    assert.equal(wrapperCase(5 * MIN), null, 'a process created after registration is not the wrapper');
  });

  it('wrapper pid created before the worker start window never keeps the entry active', () => {
    assert.equal(wrapperCase(-5 * MIN), null, 'a process older than the run is not the wrapper');
  });

  it('a wrapper born 30 s before startedAt is still the worker, for the gate and for stop', async () => {
    assert.ok(wrapperCase(-30_000), 'the gate');
    const home = await createTempPaHome();
    try {
      const wrapper = spawnDummy();
      // A stalled event loop between the spawn and the startedAt stamp.
      await identity.addWorkerPid(entry({ pid: wrapper, startedAt: new Date(Date.now() + 30_000).toISOString() }));
      processTree._resetSnapshotCacheForTest();
      assert.equal(await stopWorkerByResource(RESOURCE), 1);
      assert.equal(await pidGone(wrapper), true);
    } finally {
      await cleanup(home);
    }
  });

  it('live wrapper with no createdMs, or no snapshot record, stays active (no evidence = fail open)', () => {
    assert.ok(wrapperCase(undefined), 'record without createdMs');
    const wrapper = spawnDummy();
    const snapshot = new Map([[process.pid, rec('node.exe')]]);
    assert.ok(findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper })], Date.now(), { snapshot }), 'no record');
  });

  it('recycled wrapper pid + a live verified-worker descendant still stays active', () => {
    const wrapper = spawnDummy();
    const worker = spawnDummy();
    const startedMs = Date.now() - 10 * MIN;
    const snapshot = new Map([
      [wrapper, rec('nvcontainer.exe', startedMs + 5 * MIN)],
      // Direct child of the wrapper: the parent chain reaches entry.pid, so the
      // descendant verifies as a family member even though the wrapper pid
      // itself is proven recycled.
      [worker, rec('claude.exe --session x', startedMs + 1_000, wrapper)],
    ]);
    const active = findActiveWorkerEntry(
      RESOURCE,
      [entry({ pid: wrapper, descendants: [worker], startedAt: new Date(startedMs).toISOString() })],
      Date.now(),
      { snapshot },
    );
    assert.ok(active, 'the real worker still holds the resource');
  });

  // 2026-12-24 descendant-identity incident (real-incident-proof.log): stale
  // entry 12952's wrapper pid was correctly proven recycled (NVIDIA), but its
  // recorded descendant 24700 had ALSO been reused — by an unrelated
  // `node.exe ... npx -y @upstash/context7-mcp@latest` hanging off a foreign
  // live process. isVerifiedWorkerCmdline is true for ANY node process, so the
  // cmdline rule alone still adopted the impostor and the lane stayed locked.
  // The three cases below pin the partitionVerifiedTreeMembers rule: family
  // membership is decided by the LIVE parent chain, not by the cmdline.
  it('regression 2026-12-24: worker-shaped descendant hanging off a FOREIGN live process never keeps a recycled-wrapper entry active', () => {
    const wrapper = spawnDummy();
    const reused = spawnDummy();  // the pid-reuse victim: live and node-shaped, but foreign-parented
    const foreign = spawnDummy(); // the unrelated live process it now hangs off
    const startedMs = Date.now() - 10 * MIN;
    const snapshot = new Map([
      // Wrapper pid proven recycled (created after the registration window) —
      // exactly the NVIDIA shape the 01-wrapper-identity fix already rejects.
      [wrapper, rec('nvcontainer.exe', startedMs + 5 * MIN)],
      // createdMs inside the run window, so the phantom check does NOT fire:
      // only the foreign live parent chain may refuse this pid.
      [reused, rec('node.exe" "npx -y @upstash/context7-mcp@latest', startedMs + 1_000, foreign)],
      [foreign, rec('node.exe" "D:/example/unrelated/server.js', startedMs + 30_000, 1)],
    ]);
    const active = findActiveWorkerEntry(
      RESOURCE,
      [entry({ pid: wrapper, descendants: [reused], startedAt: new Date(startedMs).toISOString() })],
      Date.now(),
      { snapshot },
    );
    assert.equal(active, null, 'a reused descendant pid hanging off a foreign live process is not evidence of a live worker');
  });

  it('a worker-shaped orphan re-parented to pid 1 counts off Windows only', async () => {
    const wrapper = await deadPid();
    const worker = spawnDummy();
    const snapshot = new Map([[worker, rec('claude.exe --session x', undefined, 1)]]);
    const active = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper, descendants: [worker] })], Date.now(), { snapshot });
    assert.equal(active !== null, process.platform !== 'win32');
  });

  it('the SAME worker-shaped descendant keeps the entry active when parented directly to the wrapper pid', () => {
    const wrapper = spawnDummy();
    const worker = spawnDummy();
    const startedMs = Date.now() - 10 * MIN;
    const snapshot = new Map([
      [wrapper, rec('nvcontainer.exe', startedMs + 5 * MIN)],
      // Byte-identical cmdline to the regression case — what flips the verdict
      // is the parent chain reaching entry.pid, nothing else. (A real worker
      // legitimately spawns `npx`-shaped MCP children under its wrapper.)
      [worker, rec('node.exe" "npx -y @upstash/context7-mcp@latest', startedMs + 1_000, wrapper)],
    ]);
    const active = findActiveWorkerEntry(
      RESOURCE,
      [entry({ pid: wrapper, descendants: [worker], startedAt: new Date(startedMs).toISOString() })],
      Date.now(),
      { snapshot },
    );
    assert.ok(active, 'a verified in-family descendant IS evidence — the worker-outlived-wrapper shape');
  });

  it('a worker-shaped descendant whose parent is a DEAD in-family intermediate still keeps the entry active', async () => {
    const wrapper = await deadPid();
    const intermediate = await deadPid(); // recorded descendant, already exited — absent from the snapshot
    const worker = spawnDummy();
    // The grandchild's chain terminates at a dead ancestor that is itself in
    // the entry's recorded descendants — the orphan shape a live worker tree
    // degenerates into as intermediate shells exit.
    const snapshot = new Map([[worker, rec('claude.exe --session x', undefined, intermediate)]]);
    const active = findActiveWorkerEntry(
      RESOURCE,
      [entry({ pid: wrapper, descendants: [intermediate, worker] })],
      Date.now(),
      { snapshot },
    );
    assert.ok(active, 'chain ending at a dead in-family ancestor is still the worker');
  });

  it('real OS snapshot: a process created long after startedAt does not hold the resource', async () => {
    const wrapper = spawnDummy();
    const snapshot = await getProcessSnapshot(undefined, true);
    assert.notEqual(snapshot.get(wrapper)?.createdMs, undefined, 'the producer supplies createdMs');
    const at = (ageMs: number) => findActiveWorkerEntry(
      RESOURCE,
      [entry({ pid: wrapper, startedAt: new Date(snapshot.get(wrapper)!.createdMs! - ageMs).toISOString() })],
      Date.now(),
      { snapshot },
    );
    assert.ok(at(-1_000), 'registered just after the spawn');
    assert.equal(at(10 * MIN), null, 'registered 10 min before this process existed');
  });

  it('wrapper dead + a live verified-worker descendant (claude) stays active (the real worker-outlived-wrapper case)', async () => {
    const wrapper = await deadPid();
    const worker = spawnDummy();
    // Windows never rewrites ParentProcessId: the survivor's chain still
    // reaches the dead wrapper's pid value, which IS the family root.
    const snapshot = new Map([[worker, rec('claude.exe --session x', undefined, wrapper)]]);
    const active = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper, descendants: [worker] })], Date.now(), { snapshot });
    assert.ok(active, 'a genuine live worker still holds the resource');
  });

  it('incident shape: a supervisor-shaped descendant (the restarted telegram bot) never keeps the entry active', async () => {
    const wrapper = await deadPid();
    const snapshot = new Map([
      [process.pid, rec('node.exe" "C:\\example repo\\projects\\telegram-bot\\dist\\main.js')],
    ]);
    const active = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper, descendants: [process.pid] })], Date.now(), { snapshot });
    assert.equal(active, null, 'a supervisor is never a live worker of its own resource');
  });

  it('a descendant that IS the executor (selfPids) is never counted, even with a verified-worker cmdline', async () => {
    const wrapper = await deadPid();
    const snapshot = new Map([[process.pid, rec('claude.exe --session x')]]);
    const active = findActiveWorkerEntry(
      RESOURCE,
      [entry({ pid: wrapper, descendants: [process.pid] })],
      Date.now(),
      { snapshot, selfPids: [process.pid] },
    );
    assert.equal(active, null, 'the executor itself is never its own live worker');
  });

  it('wrapper dead + only survivor is junk (conhost) never keeps the entry active', async () => {
    const wrapper = await deadPid();
    const junk = spawnDummy();
    // Parented to the wrapper on purpose: the chain VERIFIES as family, so what
    // refuses this pid is the worker-image rule alone, never the parentage rule.
    const snapshot = new Map([[junk, rec('conhost.exe', undefined, wrapper)]]);
    const active = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper, descendants: [junk] })], Date.now(), { snapshot });
    assert.equal(active, null, 'a shell/system-image survivor set is leftover work, not a live worker');
  });

  it('a live descendant with NO snapshot record proves nothing (unrecorded pid does not hold the resource)', async () => {
    const wrapper = await deadPid();
    const unrecorded = spawnDummy();
    // non-empty snapshot that deliberately lacks the descendant's pid
    const snapshot = new Map([[wrapper, rec('claude.exe --session x')]]);
    const active = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper, descendants: [unrecorded] })], Date.now(), { snapshot });
    assert.equal(active, null, 'no record = no proof = resource is FREE');
  });

  it('degraded (snapshot null): an alive descendant still blocks (fail-open blind contract), but pid exclusions still refuse', async () => {
    const wrapper = await deadPid();
    const worker = spawnDummy();
    // Blind: today's behavior — any alive descendant keeps the entry active.
    const blind = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper, descendants: [worker] })], Date.now(), { snapshot: null });
    assert.ok(blind, 'no OS query = fail open to today\'s any-alive-descendant behavior');

    // ...except the pid-excluded shapes, which need no snapshot to refuse:
    const self = findActiveWorkerEntry(
      RESOURCE,
      [entry({ pid: wrapper, descendants: [process.pid] })],
      Date.now(),
      { snapshot: null, selfPids: [process.pid] },
    );
    assert.equal(self, null, 'the executor itself refuses even blind');

    const supervisorSelf = findActiveWorkerEntry(
      RESOURCE,
      [entry({ pid: wrapper, descendants: [process.pid] })],
      Date.now(),
      { snapshot: null }, // default selfPids = [process.pid]
    );
    assert.equal(supervisorSelf, null, 'the restarted bot refuses its own pid even blind (the incident, degraded mode)');
  });

  it('control: wrapper AND descendants all dead → not active (unchanged)', async () => {
    const wrapper = await deadPid();
    const corpse = await deadPid();
    const active = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper, descendants: [corpse] })], Date.now());
    assert.equal(active, null);
  });

  it('control: supervision windows unchanged — stale heartbeat + dead spawner + no harvest + old start → not active', async () => {
    const now = Date.now();
    const wrapper = await deadPid();
    const corpse = await deadPid();
    const spawner = await deadPid();
    const active = findActiveWorkerEntry(
      RESOURCE,
      [entry({
        pid: wrapper,
        descendants: [corpse],
        spawnedBy: spawner,
        heartbeatAt: now - 3 * 60 * MIN, // outside the 2 h window
        startedAt: new Date(now - 2 * 60 * MIN).toISOString(), // outside the 30-min grace
        harvestUntil: undefined,
      })],
      now,
    );
    assert.equal(active, null);
  });
});

describe('worker-exec: the gate sees a worker that outlived its shell wrapper', () => {
  const RESOURCE = 'topic--100_5-th9';
  const MIN = 60_000;
  const spawned: number[] = [];
  let home: string;
  afterEach(async () => {
    killPids(spawned);
    if (home) await cleanup(home);
  });

  it('a blank POSIX command line is read before the worker-image rule judges it (platform injected)', async () => {
    const worker = spawnSleeper();
    spawned.push(worker);
    const deadWrapper = 2 ** 30;
    const startedMs = Date.now() - 10 * MIN;
    const entry = {
      pid: deadWrapper, spawnedBy: deadWrapper, worker: 'claude', skill: RESOURCE, startedAt: new Date(startedMs).toISOString(),
      heartbeatAt: Date.now(), descendants: [worker],
    };
    const blank = new Map([[worker, { parentPid: deadWrapper, cmdline: '', createdMs: startedMs + 1_000 }]]);
    assert.equal(findActiveWorkerEntry(RESOURCE, [entry], Date.now(), { snapshot: blank }), null, 'blank: the image rule rejects it');
    const read = async (): Promise<Map<number, string>> => new Map([[worker, 'node D:/example/worker.js']]);
    const filled = await processTree.withCommandLines(blank, [worker], 'darwin', read);
    assert.ok(findActiveWorkerEntry(RESOURCE, [entry], Date.now(), { snapshot: filled }));
  });

  it('a real worker left by its shell wrapper keeps a second worker from starting', {
    skip: process.platform === 'win32' ? 'Windows snapshots already carry command lines; this is the POSIX blank-cmdline path' : false,
  }, async () => {
    home = await createTempPaHome();
    await createTempSecrets(home, '');
    const startedMs = Date.now();
    const script = `"${process.execPath}" -e "setInterval(() => {}, 1000)" >/dev/null 2>&1 & echo $!`;
    const wrapper = spawn('/bin/sh', ['-c', script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    wrapper.stdout!.on('data', (d) => { out += String(d); });
    await new Promise((r) => wrapper.once('close', r));
    const worker = Number(out.trim());
    spawned.push(worker);
    // With its creation time recorded, as the heartbeat does, so a Linux
    // subreaper parent (not pid 1) does not matter.
    const created = (await processTree.getProcessSnapshot(undefined, true)).get(worker)!.createdMs!;
    await identity.addWorkerPid({
      descendantsCreatedMs: { [String(worker)]: created },
      pid: wrapper.pid!, spawnedBy: 2 ** 30, worker: 'claude', skill: RESOURCE, startedAt: new Date(startedMs).toISOString(),
      harvestUntil: new Date(startedMs + 10 * MIN).toISOString(), descendants: [worker],
    });
    const result = await executeWorker({
      name: 'claude', command: 'node', args: ['-e', '0'], check: 'echo ok', rate_limit_patterns: [], priority: 1, input_mode: 'arg', check_timeout: 5,
    }, '', { timeout: 10, resource: RESOURCE });
    assert.equal(result.error, WORKER_ALREADY_ACTIVE_ERROR);
  });

  it('the heartbeat records creation times that the identity rule then accepts', async () => {
    home = await createTempPaHome();
    await createTempSecrets(home, '');
    const script = join(home, 'tool.js');
    await writeFile(script, "require('child_process').spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 8000)']);", 'utf8');
    const running = executeWorker({
      name: 'claude', command: 'node', args: [script], check: 'echo ok', rate_limit_patterns: [], priority: 1, input_mode: 'arg', check_timeout: 5,
    }, '', { timeout: 40, resource: RESOURCE, _bgTaskHooks: { heartbeatIntervalMs: 250 } });
    let seen: identity.WorkerPidEntry | undefined;
    let accepted: number[] = [];
    const end = Date.now() + 7_000;
    while (!seen && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 200));
      const entry = (await identity.listWorkerPids()).find((e) => e.skill === RESOURCE);
      const times = entry?.descendantsCreatedMs;
      if (entry && times && Object.keys(times).length > 0) {
        seen = entry;
        const snapshot = await processTree.getProcessSnapshot(undefined, true);
        accepted = identity.verifiedEntryDescendants(entry, entry.descendants!, snapshot);
      }
    }
    await running;
    assert.ok(seen, 'the heartbeat stored descendantsCreatedMs');
    assert.ok(accepted.length > 0, 'the real consumer accepts the real producer record');
  });
});
