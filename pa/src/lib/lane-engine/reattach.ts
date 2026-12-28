/**
 * Picking up the lane runs an earlier host left (operator, 2026-12-18,
 * vi-ab2c861c7748): a restart of the app server does not stop a conversation's
 * worker (lib/durable-run.ts). The next server finds the run here, by the lane
 * resource and the dispatch id on its record, and follows it to its end through
 * the executor's `reattach` argument, so settling, delivery and queued input are
 * the same code as without a restart.
 */
import { getProcessSnapshot, type ProcessRecord } from '../../process-tree.js';
import { isPlausibleWorkerWrapperPid, isProcessAlive, listWorkerPids, removeWorkerPid, verifiedEntryDescendants, type WorkerPidEntry } from '../../worker-pids.js';
import { keepSurvivorsOnRow, killEntryPids } from '../worker-stop-core.js';
import { logger } from '../log.js';
import { readDurableExit, removeDurableRunFiles, type DurableRun } from '../durable-run.js';
import { loadConfig } from '../../config.js';
import { loadSecrets } from '../../secrets.js';
import { filterSecretsForWorker } from '../../workers.js';
import { readFile } from 'fs/promises';
import type { LaneDispatchRun } from './executor.js';
import type { RunOptions } from '../../types.js';

export type ReattachableRun = WorkerPidEntry & { durable: DurableRun };

/** How far before its record's last phase a lane's run may have started. */
const CREATED_BEFORE_MS = 5_000;

/** Is the run's own process still there? An unreadable process list, or one
 *  without start times, falls back to the plain pid check. */
function isRunProcessAlive(entry: WorkerPidEntry, snapshot: ReadonlyMap<number, ProcessRecord> | null): boolean {
  return isProcessAlive(entry.pid) && isPlausibleWorkerWrapperPid(entry, snapshot?.get(entry.pid));
}

/** The lane runs whose host is gone: still working, or finished with their
 *  answer waiting on disk. Read once per startup. */
export async function listReattachableRuns(): Promise<ReattachableRun[]> {
  const left = (await listWorkerPids()).filter((e): e is ReattachableRun =>
    e.durable !== undefined && e.skill.startsWith('pwa-') && !isProcessAlive(e.spawnedBy));
  if (left.length === 0) return [];
  const snapshot = await getProcessSnapshot().catch(() => null);
  return left.filter((e) => readDurableExit(e.durable) !== undefined || isRunProcessAlive(e, snapshot));
}

/** The run that belongs to one record. The dispatch id on the record decides;
 *  when the host died before it could write the newest one, the lane's newest
 *  run started since the record's last phase is it. */
export function pickReattachableRun(
  runs: readonly ReattachableRun[],
  resource: string,
  runState: { dispatchId?: string; since: string } | undefined,
): ReattachableRun | undefined {
  const own = runs.filter((r) => r.skill === resource);
  const exact = own.find((r) => r.dispatchId !== undefined && r.dispatchId === runState?.dispatchId);
  if (exact !== undefined) return exact;
  const since = Date.parse(runState?.since ?? '');
  return own
    .filter((r) => !Number.isFinite(since) || Date.parse(r.startedAt) >= since - CREATED_BEFORE_MS)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
}

/** Follow a run to its end. The same result shape as a fresh dispatch. */
export async function followReattachedRun(run: ReattachableRun, opts: RunOptions): Promise<LaneDispatchRun> {
  const config = await loadConfig();
  const worker = config.workers.find((w) => w.name === run.worker);
  if (worker === undefined) {
    // The worker left the config while it ran: nothing can read its output.
    await stopReattachableRun(run);
    return { worker: run.worker, result: { success: false, output: '', error: `worker ${run.worker} is no longer configured`, exitCode: null } };
  }
  const prompt = await readFile(run.durable.promptPath, 'utf8').catch(() => '');
  // A member run never sees the operator's secrets (docs/pa-member-fence.md).
  const env = run.tenantRole === 'member' ? {} : filterSecretsForWorker(await loadSecrets(), worker);
  const { executeWorker } = await import('../../worker-exec.js');
  const { cwd, contextId, timeout, idleTimeout } = run.durable;
  const result = await executeWorker(worker, prompt, {
    ...opts,
    env,
    agentName: worker.name,
    bgTasksConfig: config.bg_tasks,
    // A run that ends without an answer is resumed by the caller, not paged.
    suppressExitAlert: true,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(contextId !== undefined ? { contextId } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(idleTimeout !== undefined ? { idleTimeout } : {}),
    reattach: run,
  });
  return { worker: worker.name, result };
}

/** Stop a run nobody will pick up (its conversation was stopped or re-sent while
 *  no host was running) and remove what it left. */
export async function stopReattachableRun(run: ReattachableRun): Promise<void> {
  // A finished run's pid may already belong to something else.
  if (readDurableExit(run.durable) === undefined) {
    // Nor is it the run's when another process holds it now. A dead pid still
    // gets the kill: off Windows that reaches what is left of its group.
    // Fresh: the cached list can predate the process that holds the pid now.
    const snapshot = await getProcessSnapshot(undefined, true).catch(() => null);
    const wrapper = isPlausibleWorkerWrapperPid(run, snapshot?.get(run.pid)) ? [run.pid] : [];
    const below = snapshot === null ? [] : verifiedEntryDescendants(run, (run.descendants ?? []).filter(isProcessAlive), snapshot);
    const { left } = await killEntryPids(run, [...wrapper, ...below], snapshot ?? undefined);
    if (left.length > 0) {
      // Row and run files stay: the next start or the orphan sweep tries again.
      await keepSurvivorsOnRow(run.pid, left);
      logger.error('worker-stop', 'worker survived its stop — registry row kept', { resource: run.skill, pid: run.pid, survivors: left });
      return;
    }
  }
  await removeWorkerPid(run.pid);
  removeDurableRunFiles(run.durable);
}
