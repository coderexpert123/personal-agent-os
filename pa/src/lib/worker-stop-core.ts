/**
 * worker-stop-core (channel wave W2, 2026-09-26) — the pa-side home of
 * `stopWorkerByResource`, extracted verbatim from the telegram bot's
 * `worker-stop.ts:115-151` (+ its `StopDeps`). Any process that dispatches
 * pa workers on `skill`-keyed resources (the bot, the voice-inbox channel
 * engine's pwa lanes) needs the same kill-by-resource primitive; the marker
 * bookkeeping (`markTopicStopped`/`STOP_MARKER_TTL_MS`), `stopTopicWorkers`,
 * `stopThreadWorker` and /stop|/steer command parsing stay bot-side — the
 * bot's `worker-stop.ts` re-exports this core.
 *
 * AI-328 fix (2026-10-23, wp-risk4 R2): before killing, pids are verified
 * against the process snapshot using `verifiedEntryPids` so a reused pid is
 * never killed.
 */
import { listWorkerPids, removeWorkerPid, isProcessAlive, verifiedEntryPids, updateWorkerPidDescendants } from '../worker-pids.js';
import { killProcessTreeAndConfirm, getProcessSnapshot, snapshotWithin } from '../process-tree.js';
import { logger } from './log.js';
import type { WorkerPidEntry } from '../worker-pids.js';
import type { ConfirmedKillOptions, KillSurvivor, ProcessRecord } from '../process-tree.js';

export interface StopDeps {
  list: typeof listWorkerPids;
  alive: (pid: number) => boolean;
  kill: (pid: number, opts?: ConfirmedKillOptions) => Promise<KillSurvivor[]>;
  removeEntry: (pid: number) => Promise<void>;
  /** AI-328 verification source. The default deps use the shared process
   *  snapshot. A caller-built deps object WITHOUT this field skips the
   *  membership verification (legacy alive-filter kill) — injected test deps
   *  carry fake pids that a real OS snapshot can never contain. Every
   *  production caller passes the default deps. */
  snapshot?: () => Promise<ReadonlyMap<number, ProcessRecord>>;
  /** Asked once when `snapshot` comes back empty or throws. */
  freshSnapshot?: () => Promise<ReadonlyMap<number, ProcessRecord>>;
}

const defaultDeps: StopDeps = {
  list: listWorkerPids,
  alive: isProcessAlive,
  kill: killProcessTreeAndConfirm,
  removeEntry: removeWorkerPid,
  // Fresh: the cached list can predate the process that holds the pid now.
  snapshot: () => getProcessSnapshot(undefined, true),
  freshSnapshot: () => getProcessSnapshot(undefined, true),
};

/** Kill each pid as its own tree root and wait until it is dead. One root per
 *  pid: an orphan re-parented to pid 1 is rejected as a tracked member.
 *  `stopped` counts the pids proven dead, `left` is what is still alive. */
export async function killEntryPids(
  entry: WorkerPidEntry,
  pids: readonly number[],
  snapshot: ReadonlyMap<number, ProcessRecord> | undefined,
  kill: StopDeps['kill'] = killProcessTreeAndConfirm,
): Promise<{ stopped: number; left: KillSurvivor[] }> {
  let list = snapshot;
  let own = pids;
  // The kill trusts the numbers it is given. A caller without a process list
  // could not check whose they are now, so check here before the first signal.
  // A stand-in kill has made-up numbers that no real list contains.
  if (pids.length > 0 && (list === undefined || list.size === 0) && kill === killProcessTreeAndConfirm) {
    list = await snapshotWithin(() => getProcessSnapshot(undefined, true));
    if (list.size > 0) own = verifiedEntryPids(entry, pids, list);
  }
  const startedMs = Date.parse(entry.startedAt);
  const results = await Promise.all(own.map((pid) => kill(pid, {
    ...(Number.isNaN(startedMs) ? {} : { notBeforeMs: startedMs - 5_000 }),
    ...(list !== undefined && list.size > 0 ? { snapshot: list } : {}),
  }).catch((): KillSurvivor[] => [{ pid }])));
  const left = [...new Map(results.flat().map((s) => [s.pid, s])).values()];
  return { stopped: own.filter((pid) => !left.some((s) => s.pid === pid)).length, left };
}

/** Keep the registry row of a run with survivors, listing them, so the
 *  duplicate guard and the orphan sweep still find them. */
export async function keepSurvivorsOnRow(wrapperPid: number, survivors: readonly KillSurvivor[]): Promise<void> {
  const below = survivors.filter((s) => s.pid !== wrapperPid);
  await updateWorkerPidDescendants(wrapperPid, below.map((s) => s.pid), Object.fromEntries(
    below.flatMap((s) => s.createdMs === undefined ? [] : [[String(s.pid), s.createdMs]])));
}

/**
 * Kill every live worker (wrapper + descendants) registered under EXACTLY this
 * worker-pids `skill` key. Exact equality, never a prefix: `topic-<key>`,
 * `topic-<key>-th<n>`, `pwa-<key>-th<n>`, task-lane resources and every
 * unrelated dispatch are structurally unreachable from one another. Returns
 * the number of PIDs proven dead; 0 means none was. A run with a survivor
 * keeps its registry row.
 *
 * `expectedDispatchId`, when given, additionally requires the registered
 * entry's `dispatchId` to match (WP-5 D12): a `skill` names a LANE, and a bare
 * topic resource is reused by every message in that topic, so a caller that
 * knows WHICH dispatch it meant must be able to prove the registry still
 * holds that exact dispatch before this kills anything. Omitting it keeps
 * today's behaviour (a thread resource is already one-per-dispatch).
 *
 * Before killing, each pid is verified via `verifiedEntryPids` to prevent
 * pid-reuse mis-attribution (AI-328).
 */
export async function stopWorkerByResource(
  resource: string,
  deps: StopDeps = defaultDeps,
  expectedDispatchId?: string,
): Promise<number> {
  if (resource === '') return 0;
  let killed = 0;
  let entries: WorkerPidEntry[];
  try {
    entries = await deps.list();
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.skill !== resource) continue;
    // WP-5 D12. `skill` names a LANE. A bare topic resource is reused by every
    // message in that topic, so a caller that recorded WHICH dispatch it meant
    // must be able to prove the registry still holds that dispatch — otherwise
    // this kill lands on a stranger's worker. A caller that passes no id keeps
    // today's behaviour (a thread resource is already one-per-dispatch).
    if (expectedDispatchId !== undefined && entry.dispatchId !== expectedDispatchId) continue;
    const pids = [entry.pid, ...(entry.descendants ?? [])];
    // AI-328: verify pids against the process snapshot before killing.
    // A process created before the worker's startedAt cannot be its descendant.
    // The snapshot is fetched once per resource if needed.
    let snapshot: ReadonlyMap<number, ProcessRecord> | undefined;
    const alivePids = pids.filter(deps.alive);
    if (alivePids.length > 0 && deps.snapshot !== undefined) {
      try {
        snapshot = await deps.snapshot();
      } catch {
        snapshot = undefined;
      }
      if ((snapshot === undefined || snapshot.size === 0) && deps.freshSnapshot !== undefined) {
        snapshot = await deps.freshSnapshot().catch(() => undefined);
      }
    }
    let killable = alivePids;
    if (snapshot !== undefined && snapshot.size > 0 && alivePids.length > 0) {
      const verified = verifiedEntryPids(entry, alivePids, snapshot);
      killable = verified;
      if (verified.length < alivePids.length) {
        logger.warn('worker-stop', 'Skipping pids that are not this worker in stopWorkerByResource', {
          resource,
          entryPid: entry.pid,
          worker: entry.worker,
          skill: entry.skill,
          alive: alivePids,
          verified,
        });
      }
    }
    const { stopped, left } = await killEntryPids(entry, killable, snapshot, deps.kill);
    killed += stopped;
    if (left.length === 0) {
      await deps.removeEntry(entry.pid).catch(() => {});
    } else {
      await keepSurvivorsOnRow(entry.pid, left);
      logger.error('worker-stop', 'worker survived its stop — registry row kept', { resource, pid: entry.pid, survivors: left });
    }
  }
  if (killed > 0) {
    logger.info('worker-stop', `killed ${killed} pid(s) for ${resource}`, { resource });
  }
  return killed;
}
