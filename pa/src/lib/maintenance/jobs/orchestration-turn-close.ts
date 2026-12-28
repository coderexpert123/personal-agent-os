/**
 * orchestration-turn-close — close the OPERATOR turn a detached free stack
 * waterfall run serves when the run dies (async-work-visibility SPEC
 * 2026-10-28 §2.5; REATTACHED 2026-10-28).
 *
 * THE PROBLEM. A free stack waterfall run is an internal construct of the
 * operator turn it serves (the user sees ONE turn; the run's progress posts
 * into that turn's task id via LANE_TASK_ID). The run closes nothing: it is
 * detached, and it dies by escalation, by `Stop-Process`, by machine shutdown
 * and by parent-shell teardown — in every one of those it writes no terminal
 * token. A turn left open behind a dead run would show "working" forever —
 * the original defect in a new costume.
 *
 * THE ANSWER (§2.5, §3.2). The close trigger is the REGISTRY's `live` flag,
 * never the executor's own say-so. Every pass this job reads
 * `readLiveAsyncWork` (WP-1's reader — the same one the escalation router
 * uses), and closes the turn each dead row names (row.taskId = LANE_TASK_ID =
 * the operator turn this run belongs to). `live` is `ownerIsLive` Rule 1 over
 * the synthetic lane owner: the run's dispatch file must be fresh (<6 h) and
 * its pid alive, so a killed run's row reads `live: false`. A turn the
 * registry does not name is never touched, and a turn already terminal in the
 * ledger is skipped too (the orchestrating worker's own answer is history the
 * job must not overwrite) — a turn this job already closed is remembered in
 * the state file, because the registry row outlives the close by up to the
 * awareness window and a second `task_complete.py` on a `done` row is a
 * refusal, not a no-op.
 *
 * THE GRACE WINDOW (§2.5). The row must read `live: false` on two consecutive
 * passes at least 5 minutes apart. This is not defensive padding:
 * `lane-silence-watchdog` KILLS AND RELAUNCHES a silent lane, and a relaunch
 * writes new lines with a new pid. Closing on a single dead reading would
 * close a turn whose run is about to come back. The first dead reading is
 * recorded in the state file below; a row that reads live again clears it.
 *
 * The window belongs to ONE run. A pass in which a task takes no dead reading
 * drops its stamp, and a stamp older than the newest transition across the
 * task's rows restarts the window.
 *
 * THE TURN'S OWN WORKER. A turn whose own worker is still running (ledger
 * `worker_dispatch_id` in the worker-pids registry) is never closed by this
 * job, whatever the run's row reads: that worker still owes the real answer.
 *
 * THE CANCEL BINDING (§2.5). `recordFooter`'s stop control POSTs
 * `/tasks/<conv.latest_task_id>/cancel`, and when the served turn is still
 * open that id IS the served turn. Cancelling it must actually stop the run:
 * a turn whose ledger state is already `cancelled` is treated as a STOP
 * REQUEST, and this job kills the row's pid before doing anything else.
 * Without that the app answers "Nothing was running to stop" while a run
 * builds — the exact lie this job exists to prevent. The kill is gated on the
 * registry's own `live` flag: a cancelled turn whose run is already dead has
 * nothing to stop. `live` does not prove who holds the pid, so a holder born
 * after the row's newest record is left alone.
 *
 * WHAT IT WRITES. The ledger, through `task_complete.py --task` — the same
 * spawn `decision-card.ts`'s `completeDecisionTask` uses, generalized into
 * `completeVoiceTask` rather than copied. Nothing else: no route-queue line,
 * no new store, no second transport.
 *
 * NOT REGISTERED HERE. `MAINTENANCE_JOBS` is this WP's file too, but the entry
 * lives in `../registry.ts` (import + array row), never as a side effect of
 * importing this module.
 *
 * SPEC GAPS, NAMED (both decisions below are the builder's, recorded here so a
 * reader does not have to infer them):
 *  1. §2.5's close-text list names `done`, `escalated` and
 *     `started|running|blocked`-with-a-dead-run. A `failed` row is the
 *     missing case, and it is a REAL one: `lane.sh`'s HALT path writes
 *     `failed:halt:<brief>` and `exit 3`s immediately, so a HALTed run's last
 *     token is `failed` with the run dead. It takes the stopped-before-it-
 *     finished sentence — the honest reading for both ESCALATE and HALT, and
 *     it adds no new copy.
 *  2. The dedup/grace state is IN this module rather than a sibling
 *     `-state.ts` (WP-4's shape): WP-2's file list names exactly one new file,
 *     and the store is a two-map JSON read/write/prune cycle small enough to
 *     keep beside the only code that understands it.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';
import { log } from '../../log.js';
import { paHome } from '../../../paths.js';
import { killProcessTree } from '../../../process-tree.js';
import { durableRunAwaitsHost, isProcessAlive, listWorkerPids, type WorkerPidEntry } from '../../../worker-pids.js';
import { getProcessSnapshot, type ProcessRecord } from '../../../process-tree.js';
import { collectDispatchAliveTargets, freshestSupervisionAgeMs } from './voice-inbox-fallback.js';
import { voiceInboxLedgerPath, VOICE_INBOX_TERMINAL_STATES } from '../../voice-inbox-ledger.js';
import { openReadonly } from '../../voice-inbox-transcribe.js';
import { completeVoiceTask } from '../../decision-card.js';
import { readLiveAsyncWork, type AsyncWorkRow } from '../../observations.js';
import { readCompletionDedup, pruneCompletionDedup, writeCompletionDedup, completionStatePath, COMPLETION_DEDUP_RETENTION_MS } from './orchestration-turn-complete-state.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const MODULE = 'orchestration-turn-close';

/** §2.5's grace window: the two dead readings must be at least this far apart,
 *  and the cadence that makes "two consecutive passes" mean it. */
export const DEAD_GRACE_MS = 5 * 60 * 1000;
export const JOB_EVERY_MS = DEAD_GRACE_MS;
/** How long a closed turn is remembered. The registry row itself disappears
 *  within the awareness window (2 h) of the lane's last write, so 24 h is
 *  comfortably past the point where a remembered close could matter. */
export const CLOSED_RETENTION_MS = 24 * 60 * 60 * 1000;

/** How much later than a run's newest record its process may read as created. */
const KILL_BORN_AFTER_SLACK_MS = 5_000;

/** The served turn's worker counts as running only while its executor heartbeat
 *  is younger than this, so lingering children of a finished worker never hold
 *  a turn open forever. */
export const WORKER_SUPERVISION_MAX_AGE_MS = 10 * 60 * 1000;

/** The voice-inbox task-id grammar. A run launched without a resolvable
 *  `LANE_TASK_ID` names no turn — there is nothing to close. */
export const VOICE_TASK_ID_RE = /^vi-[0-9a-f]{12}$/;

/** States that signal a lane has finished its work (terminal for the run). */
export const LANE_TERMINAL_STATES = ['done', 'failed', 'escalated'] as const;
export type LaneTerminalState = (typeof LANE_TERMINAL_STATES)[number];

/** Ledger states that mean the served turn is still open and can receive the
 *  verification turn in place. */
export const OPEN_TURN_STATES = ['running', 'awaiting_input'] as const;
export type OpenTurnState = (typeof OPEN_TURN_STATES)[number];

// ---------------------------------------------------------------------------
// The close text (§2.5) — derived from the ROW ALONE, never lane internals
// ---------------------------------------------------------------------------

/** The lane's own display-name rule (lane.sh's
 *  `sed -E 's/^[0-9]+[-_]//; s/[-_]/ /g'`). Two languages, one
 *  rule; neither can call the other at runtime. */
export function laneBriefDisplayName(brief: string): string {
  return brief
    .trim()
    .replace(/^[0-9]+[-_]/, '')
    .replace(/[-_]/g, ' ')
    .trim();
}

export interface CloseText {
  summary: string;
  short: string;
}

/**
 * The close text for one dead row (§2.5). One or two plain sentences, in the
 * answer register: no ids, no lane internals, no jargon. `summary` and `short`
 * are the same string — the whole message IS the short one.
 */
export function deriveCloseText(row: Pick<AsyncWorkRow, 'state' | 'brief'>): CloseText {
  if (row.state === 'done') {
    const text = 'The background work finished.';
    return { summary: text, short: text };
  }
  if (row.state === 'escalated') {
    // WP-4's escalation card already landed in the same conversation; this is
    // the turn's own closing line, not a second escalation report.
    const text = 'The background work finished, but some of it was escalated.';
    return { summary: text, short: text };
  }
  // started / running / blocked / failed with a dead lane (gap 1 in the
  // module header: `failed` is the HALT-or-ESCALATE tail).
  const brief = typeof row.brief === 'string' ? row.brief.trim() : '';
  const name = brief === '' ? '' : laneBriefDisplayName(brief);
  const text =
    name === ''
      ? 'The background work stopped before it finished.'
      : `The background work stopped before it finished. It was working on ${name}.`;
  return { summary: text, short: text };
}

// ---------------------------------------------------------------------------
// The ledger read — the served turns' states, ONE query
// ---------------------------------------------------------------------------

/** The ledger state of one served turn. */
export interface ServedTurnInfo {
  state: string;
  /** The turn's own worker dispatch; null when the ledger records none. */
  dispatchId: string | null;
}

/**
 * State for the given task ids. Read-only and fail-open, exactly like
 * `selectRunningWithoutDispatch` in the sibling fallback job: a sqlite hiccup
 * must never turn a missing answer into a wrong action, so an unreadable
 * ledger yields an empty map and the caller does nothing at all.
 */
export function readTurnStates(
  taskIds: readonly string[],
  dbPath: string
): Map<string, ServedTurnInfo> {
  const ids = taskIds.filter((id) => VOICE_TASK_ID_RE.test(id));
  if (ids.length === 0 || !existsSync(dbPath)) return new Map();
  let db: Database.Database | undefined;
  try {
    db = openReadonly(dbPath);
    const placeholders = ids.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT task_id, state, worker_dispatch_id FROM tasks WHERE task_id IN (${placeholders})`
      )
      .all(...ids) as Array<{ task_id: string; state: string; worker_dispatch_id: string | null }>;
    const out = new Map<string, ServedTurnInfo>();
    for (const row of rows) {
      out.set(row.task_id, { state: row.state, dispatchId: row.worker_dispatch_id || null });
    }
    return out;
  } catch (err) {
    log('warn', MODULE, 'failed to read the served turns; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Map();
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
}

// ---------------------------------------------------------------------------
// The served turn's own worker
// ---------------------------------------------------------------------------

export interface ServedWorkerLiveDeps {
  areProcessesAliveFn?: (pids: number[]) => Promise<Map<number, boolean>>;
  /** Read only for a left run past the finished-run bound. */
  getSnapshot?: () => Promise<ReadonlyMap<number, ProcessRecord>>;
}

/** Signal 0 per pid. Not `areProcessesAlive`: its Windows process query reads
 *  every pid as dead when it fails under load, and a failed query must never
 *  read as a dead worker. Heartbeat freshness covers recycled pids. */
async function signalZeroAlive(pids: number[]): Promise<Map<number, boolean>> {
  return new Map(pids.map((pid) => [pid, isProcessAlive(pid)]));
}

/** True while the turn's own worker is running: a durable run waiting for its
 *  next host, or a tracked pid alive under a fresh executor heartbeat. No
 *  command-line scan: the registry entry is the only evidence. */
export async function servedWorkerIsLive(
  dispatchId: string | null,
  entries: WorkerPidEntry[],
  now: number,
  deps: ServedWorkerLiveDeps = {}
): Promise<boolean> {
  if (!dispatchId) return false;
  const own = entries.filter((entry) => entry.dispatchId === dispatchId);
  if (own.length === 0) return false;
  for (const entry of own) {
    if (await durableRunAwaitsHost(entry, now, deps.getSnapshot ?? getProcessSnapshot)) return true;
  }
  const alive = await collectDispatchAliveTargets(
    dispatchId,
    own,
    deps.areProcessesAliveFn ?? signalZeroAlive,
    async () => []
  );
  if (alive.size === 0) return false;
  const age = freshestSupervisionAgeMs(dispatchId, own, now);
  return age !== undefined && age < WORKER_SUPERVISION_MAX_AGE_MS;
}

async function defaultIsServedWorkerLive(dispatchId: string | null, now: number): Promise<boolean> {
  if (!dispatchId) return false;
  return servedWorkerIsLive(dispatchId, await listWorkerPids(), now);
}

// ---------------------------------------------------------------------------
// The state file — the grace window + the already-closed memory
// ---------------------------------------------------------------------------

export interface CloseState {
  /** taskId -> ISO instant of the FIRST pass that read `live: false`. */
  deadSince: Record<string, string>;
  /** taskId -> ISO instant this job closed the turn. */
  closed: Record<string, string>;
}

/** Resolved at CALL time, never import time — PA_HOME is a per-test override. */
export function orchestrationCloseStatePath(): string {
  return join(paHome(), 'orchestration-turn-close-state.json');
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function readStampMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isPlainRecord(value)) return out;
  for (const [key, stamp] of Object.entries(value)) {
    // An unparseable stamp is DROPPED, never kept: `now - NaN >= grace` is
    // false, so keeping it would leave a row stuck in the grace window forever.
    if (key === '' || typeof stamp !== 'string' || !Number.isFinite(Date.parse(stamp))) continue;
    out[key] = stamp;
  }
  return out;
}

/** Tolerant read. A missing file is the first run; a corrupt file reads as
 *  empty, which costs at most one extra grace pass, never a wrong close. */
export function readCloseState(path: string): CloseState {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { deadSince: {}, closed: {} };
  }
  if (text.trim() === '') return { deadSince: {}, closed: {} };
  let parsed: unknown;
  try {
    // A BOM (hand-edited / PowerShell-written) would read as corrupt and cost
    // an extra grace pass on a file that is actually fine.
    parsed = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    return { deadSince: {}, closed: {} };
  }
  if (!isPlainRecord(parsed)) return { deadSince: {}, closed: {} };
  return { deadSince: readStampMap(parsed['deadSince']), closed: readStampMap(parsed['closed']) };
}

/** Drop `closed` entries past the retention. Pure. */
export function pruneCloseState(state: CloseState, now: number, retentionMs: number = CLOSED_RETENTION_MS): {
  state: CloseState;
  pruned: string[];
} {
  const closed: Record<string, string> = {};
  const pruned: string[] = [];
  for (const [taskId, stamp] of Object.entries(state.closed)) {
    const at = Date.parse(stamp);
    if (!Number.isFinite(at) || now - at > retentionMs) {
      pruned.push(taskId);
      continue;
    }
    closed[taskId] = stamp;
  }
  return { state: { deadSince: { ...state.deadSince }, closed }, pruned };
}

/** Atomic whole-file write (unique tmp sibling + rename). Throws on failure —
 *  the caller logs and leaves the previous file in place. */
export function writeCloseState(path: string, state: CloseState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* the tmp never existed, or is already gone */
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

export type ReadLiveAsyncWorkFn = (now?: number) => Promise<AsyncWorkRow[]>;
export type CloseTaskFn = (taskId: string, text: CloseText) => Promise<boolean>;
export type KillTreeFn = (pid: number) => void;

export interface OrchestrationTurnCloseDeps {
  /** The registry read (§1.3). Default: the real `readLiveAsyncWork`. */
  readLiveAsyncWork?: ReadLiveAsyncWorkFn;
  /** §2.5's close. Default: `completeVoiceTask` — the ONE spawn. */
  closeTask?: CloseTaskFn;
  /** Is the served turn's own worker running? Default: `servedWorkerIsLive`
   *  over the real worker-pids registry. */
  isServedWorkerLive?: (dispatchId: string | null, now: number) => Promise<boolean>;
  /** The stop-request kill. Default: `killProcessTree`. */
  killTree?: KillTreeFn;
  /** Read before the stop-request kill. Default: a fresh process snapshot. */
  getKillSnapshot?: () => Promise<ReadonlyMap<number, ProcessRecord>>;
  /** State file path for the close arm. Resolved at call time. */
  statePath?: () => string;
  /** State file path for the completion arm. Resolved at call time. */
  completionStatePath?: () => string;
  /** Ledger path. Resolved at call time. */
  ledgerPath?: () => string;
  /** Grace window. Default 5 min (§2.5). */
  graceMs?: number;
  /** Closed-entry retention. Default 24 h. */
  closedRetentionMs?: number;
  /** Completion dedup retention. Default 24 h. */
  completionRetentionMs?: number;
  /** Queue a verification turn for the given task. Default: calls
   *  `create_conversation_task.py` via spawn. */
  queueVerificationTurn?: (taskId: string, prompt: string, origin: 'system' | 'operator') => Promise<boolean>;
}

export async function runOrchestrationTurnClose(
  nowMs: number,
  deps: OrchestrationTurnCloseDeps = {}
): Promise<MaintenanceJobResult> {
  const statePath = deps.statePath?.() ?? orchestrationCloseStatePath();
  const completionStatePathResolved = deps.completionStatePath?.() ?? completionStatePath();
  const ledgerPath = deps.ledgerPath?.() ?? voiceInboxLedgerPath();
  const graceMs = deps.graceMs ?? DEAD_GRACE_MS;
  const retentionMs = deps.closedRetentionMs ?? CLOSED_RETENTION_MS;
  const completionRetentionMs = deps.completionRetentionMs ?? COMPLETION_DEDUP_RETENTION_MS;
  const read = deps.readLiveAsyncWork ?? readLiveAsyncWork;
  const closeTask = deps.closeTask ?? defaultCloseTask;
  const killTree = deps.killTree ?? killProcessTree;
  const getKillSnapshot = deps.getKillSnapshot ?? (() => getProcessSnapshot(undefined, true));
  const isServedWorkerLive = deps.isServedWorkerLive ?? defaultIsServedWorkerLive;
  const queueVerificationTurn = deps.queueVerificationTurn ?? defaultQueueVerificationTurn;

  const stored = readCloseState(statePath);
  const { state, pruned } = pruneCloseState(stored, nowMs, retentionMs);
  let dirty = pruned.length > 0;

  // --- Completion dedup ---
  const completionStored = readCompletionDedup(completionStatePathResolved);
  let completionEntries = completionStored.entries;
  if (completionStored.corrupt) {
    log('warn', MODULE, 'completion dedup file corrupt; will rewrite on next stamp', {
      path: completionStatePathResolved,
    });
  }
  const { entries: completionPruned, pruned: completionPrunedKeys } = pruneCompletionDedup(
    completionEntries,
    nowMs,
    completionRetentionMs
  );
  if (completionPrunedKeys.length > 0) {
    completionEntries = completionPruned;
    // Will be written after stamping new entries
  }

  let rows: AsyncWorkRow[];
  try {
    rows = await read(nowMs);
  } catch (err) {
    log('warn', MODULE, 'async-work registry read failed; nothing closed this pass', {
      error: err instanceof Error ? err.message : String(err),
    });
    if (dirty) persist(statePath, state);
    return { touched: 0, detail: { error: 'registry-unreadable', stateFile: statePath } };
  }

  const turnIds = rows
    .map((row) => (typeof row.taskId === 'string' ? row.taskId : ''))
    .filter((id) => VOICE_TASK_ID_RE.test(id));
  const turns = readTurnStates(turnIds, ledgerPath);

  const closedIds: string[] = [];
  const killedPids: number[] = [];
  const waitingIds: string[] = [];
  const skippedIds: string[] = [];
  const queuedCompletionIds: string[] = [];
  const completionSkippedIds: string[] = [];
  const workerLiveIds: string[] = [];
  // Any live row for a task means the task is not dead, whatever its other rows read.
  const liveTaskIds = new Set(rows.filter((row) => row.live === true).map((row) => row.taskId));
  // Tasks that took or kept a dead reading this pass; every other stamp is dropped.
  const deadThisPass = new Set<string>();
  // Newest parseable transition across a task's rows, so row order never matters.
  const newestTransition = new Map<string, number>();
  for (const row of rows) {
    const at = Date.parse(row.lastTransitionAt);
    if (at > (newestTransition.get(row.taskId ?? '') ?? -Infinity)) newestTransition.set(row.taskId ?? '', at);
  }

  for (const row of rows) {
    const taskId = typeof row.taskId === 'string' ? row.taskId : '';
    if (!VOICE_TASK_ID_RE.test(taskId)) {
      skippedIds.push(`${row.laneId}=no-task`);
      continue;
    }
    const turn = turns.get(taskId);
    if (!turn) {
      // The ledger does not know this task (or it could not be read). Doing
      // nothing is the only safe answer, and an earlier stamp is kept.
      deadThisPass.add(taskId);
      skippedIds.push(`${row.laneId}=unknown-task`);
      continue;
    }

    if (turn.state === 'cancelled') {
      // §2.5's cancel binding: the stop control POSTs the cancel, so a
      // cancelled served turn IS a stop request. Kill before anything
      // else, and only on a live row. `live` says no more than that the pid is
      // alive, so the holder is checked: the run wrote its newest record
      // (`lastTransitionAt`, the one `pid` comes from) while alive, and a
      // process born after that is somebody else.
      if (row.live === true && typeof row.pid === 'number' && row.pid > 0) {
        const createdMs = (await getKillSnapshot().catch(() => undefined))?.get(row.pid)?.createdMs;
        if (createdMs !== undefined && createdMs > Date.parse(row.lastTransitionAt) + KILL_BORN_AFTER_SLACK_MS) {
          log('warn', MODULE, 'not stopping a pid that another process holds now', {
            taskId,
            pid: row.pid,
            lastTransitionAt: row.lastTransitionAt,
          });
        } else {
          try {
            killTree(row.pid);
            killedPids.push(row.pid);
          } catch (err) {
            log('warn', MODULE, 'failed to stop the run behind a cancelled served turn', {
              taskId,
              pid: row.pid,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
      if (state.deadSince[taskId] !== undefined) {
        delete state.deadSince[taskId];
        dirty = true;
      }
      continue;
    }

    // --- Completion arm (WP-2) ---
    // Trigger on lane-terminal rows (done/failed; escalated is handled by the escalation router).
    // Mutual exclusion with the dead-run close: placement BEFORE the dead-run logic,
    // and a queued completion skips the dead-run close for this row this pass.
    if (row.state === 'done' || row.state === 'failed') {
      // 1. Dedup: skip if already processed.
      if (completionEntries[taskId] !== undefined) {
        completionSkippedIds.push(taskId);
        continue;
      }

      // 2. Turn state decides the prompt.
      let prompt: string;
      const reportPath = typeof row.brief === 'string' && row.brief.trim() !== ''
        ? row.brief.trim()
        : '';
      if (OPEN_TURN_STATES.includes(turn.state as OpenTurnState)) {
        // running / awaiting_input → verification turn fills result in place.
        prompt =
          'The background work you started has finished. Read the lane\'s REPORT file and verify the real result yourself, then post what you found here as the answer.' +
          (reportPath ? ` Report: ${reportPath}` : '');
      } else if (VOICE_INBOX_TERMINAL_STATES.has(turn.state) && turn.state !== 'cancelled') {
        // already terminal (done/failed) → wake turn (holding-note repair).
        prompt =
          'Your earlier reply on this task was a holding note. The background work has finished — the verified outcome below is the real answer.' +
          (reportPath ? ` Report: ${reportPath}` : '');
      } else {
        // cancelled is already handled above; any other state -> skip completion arm.
        completionSkippedIds.push(taskId);
        continue;
      }

      // 3. Queue once.
      let queued = false;
      try {
        queued = await queueVerificationTurn(taskId, prompt, 'system');
      } catch (err) {
        log('warn', MODULE, 'queueVerificationTurn threw', {
          taskId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (queued) {
        completionEntries[taskId] = new Date(nowMs).toISOString();
        dirty = true;
        queuedCompletionIds.push(taskId);
        // Skip the dead-run close for this row this pass — the verification turn owns the close.
        continue;
      }
      // On false or throw: do NOT stamp, let the dead-run close stand as backstop.
      log('warn', MODULE, 'queueVerificationTurn returned false; falling back to dead-run close', { taskId });
    }

    if (VOICE_INBOX_TERMINAL_STATES.has(turn.state) || state.closed[taskId] !== undefined) {
      // Already finished, or already closed by an earlier pass. The registry
      // row outlives the close (the lane's observation file is reaped later),
      // so this branch is the common case on every pass after a close.
      continue;
    }

    if (liveTaskIds.has(taskId)) {
      // The lane is alive: a relaunch or a slow brief. Clear any earlier dead
      // reading — the grace window restarts from scratch (§2.5).
      if (state.deadSince[taskId] !== undefined) {
        delete state.deadSince[taskId];
        dirty = true;
      }
      continue;
    }

    let workerIsLive: boolean;
    try {
      workerIsLive = await isServedWorkerLive(turn.dispatchId, nowMs);
    } catch (err) {
      log('warn', MODULE, 'the served worker liveness check threw; not closing this pass', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
      deadThisPass.add(taskId);
      waitingIds.push(taskId);
      continue;
    }
    if (workerIsLive) {
      if (state.deadSince[taskId] !== undefined) {
        delete state.deadSince[taskId];
        dirty = true;
      }
      workerLiveIds.push(taskId);
      continue;
    }

    deadThisPass.add(taskId);
    const deadSince = state.deadSince[taskId];
    // A stamp older than the task's newest transition belongs to an earlier state.
    if (deadSince === undefined || (newestTransition.get(taskId) ?? -Infinity) > Date.parse(deadSince)) {
      state.deadSince[taskId] = new Date(nowMs).toISOString();
      dirty = true;
      waitingIds.push(taskId);
      continue;
    }
    if (nowMs - Date.parse(deadSince) < graceMs) {
      waitingIds.push(taskId);
      continue;
    }

    const text = deriveCloseText(row);
    let ok = false;
    try {
      ok = await closeTask(taskId, text);
    } catch (err) {
      log('warn', MODULE, 'the task-close seam threw', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (!ok) {
      // Not remembered: a transient ledger lock must not park the turn
      // forever. The next pass retries, still inside the dead window.
      log('warn', MODULE, 'closing a served turn failed; will retry next pass', { taskId });
      waitingIds.push(taskId);
      continue;
    }
    state.closed[taskId] = new Date(nowMs).toISOString();
    delete state.deadSince[taskId];
    dirty = true;
    closedIds.push(taskId);
  }

  for (const taskId of Object.keys(state.deadSince)) {
    if (deadThisPass.has(taskId)) continue;
    delete state.deadSince[taskId];
    dirty = true;
  }

  const stateWritten = dirty ? persist(statePath, state) : false;
  // Write completion dedup if we stamped any new entries (or pruned).
  let completionStateWritten = false;
  if (dirty && (queuedCompletionIds.length > 0 || completionPrunedKeys.length > 0)) {
    try {
      writeCompletionDedup(completionStatePathResolved, completionEntries);
      completionStateWritten = true;
    } catch (err) {
      log('warn', MODULE, 'failed to write the completion dedup file', {
        path: completionStatePathResolved,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    touched: closedIds.length + killedPids.length + queuedCompletionIds.length,
    detail: {
      lanes: rows.length,
      closed: closedIds,
      killed: killedPids,
      waiting: waitingIds,
      workerLive: workerLiveIds,
      skipped: skippedIds,
      pruned,
      stateFile: statePath,
      stateWritten,
      queued: queuedCompletionIds,
      completionSkipped: completionSkippedIds,
      completionStateFile: completionStatePathResolved,
      completionStateWritten,
    },
  };
}

/** The default close: `task_complete.py --task` through the ONE shared spawn.
 *  No tenant override — `--task` mode resolves the tenant from the row (§2.5). */
async function defaultCloseTask(taskId: string, text: CloseText): Promise<boolean> {
  // leaveBatchOpen: the turn may anchor a batched turn; this closer never covers its members.
  return completeVoiceTask({ taskId, leaveBatchOpen: true }, text.summary, text.short);
}

/** Default queueVerificationTurn: resolves the task's conversation_id from the
 *  voice-inbox ledger (same DB/read discipline as readTurnStates), then spawns
 *  `create_conversation_task.py --conversation-id <id> --text <prompt> --origin system`
 *  following the same spawn conventions as `completeVoiceTask` in `../../decision-card.ts`.
 *  Returns true on spawn success (exit 0), false on failure. */
async function defaultQueueVerificationTurn(
  taskId: string,
  prompt: string,
  origin: 'system' | 'operator'
): Promise<boolean> {
  const { spawn } = await import('node:child_process');
  const { voiceInboxLedgerPath } = await import('../../voice-inbox-ledger.js');
  const { openReadonly } = await import('../../voice-inbox-transcribe.js');
  const dbPath = voiceInboxLedgerPath();
  let conversationId: string | undefined;
  let db: Awaited<ReturnType<typeof openReadonly>> | undefined;
  try {
    db = openReadonly(dbPath);
    const row = db
      .prepare('SELECT conversation_id FROM tasks WHERE task_id = ?')
      .get(taskId) as { conversation_id: string } | undefined;
    conversationId = row?.conversation_id;
  } catch {
    // fail open: ledger unreadable -> cannot queue
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
  if (!conversationId) return false;

  return new Promise((resolve) => {
    const python = process.env.PYTHON ?? 'python';
    const script = 'projects/voice-inbox/scripts/create_conversation_task.py';
    // WP-L readable triggers (2026-11-06): the verification turn's user-
    // readable trigger is this fixed human sentence — never the machine
    // prompt. Only the system origin carries one (the writer refuses a
    // trigger on an operator turn).
    const TRIGGER_CHECKING_BACKGROUND_WORK = 'Automatic follow-up - checking whether the background work finished';
    const child = spawn(python, [
      script,
      '--conversation-id', conversationId,
      '--text', prompt,
      '--origin', origin,
      ...(origin === 'system' ? ['--trigger-summary', TRIGGER_CHECKING_BACKGROUND_WORK] : []),
    ], {
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', () => resolve(false));
    child.on('close', (code) => {
      if (code !== 0) {
        log('warn', MODULE, 'create_conversation_task.py exited non-zero', {
          taskId,
          conversationId,
          code,
          stderr: stderr.slice(-500),
        });
        resolve(false);
      } else {
        resolve(true);
      }
    });
  });
}

/** Best-effort persist — a write failure is logged, never thrown into the
 *  maintenance runner (the next pass re-reads the old file, which costs at
 *  most one extra grace pass). */
function persist(statePath: string, state: CloseState): boolean {
  try {
    writeCloseState(statePath, state);
    return true;
  } catch (err) {
    log('warn', MODULE, 'failed to write the close state file', {
      path: statePath,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export const orchestrationTurnCloseJob: MaintenanceJob = {
  name: 'orchestration-turn-close',
  host: 'pa',
  everyMs: JOB_EVERY_MS,
  description:
    'Closes the OPERATOR turn a detached free stack waterfall run serves when the run DIED (async-work-visibility WP-2, SPEC §2.5; reattached 2026-10-28 when the dedicated orchestration turn retired). A waterfall run is an internal construct of the operator turn: its progress posts into that turn\'s task id (LANE_TASK_ID) and it closes nothing itself — a turn left open behind a dead run would show "working" forever. Every 5 minutes this job reads the async-work registry (readLiveAsyncWork over ~/.pa/observations/*.jsonl) and closes the turn every dead row names (row.taskId = LANE_TASK_ID = the operator turn the run belongs to) — the registry proves liveness from the run dispatch file\'s freshness and its pid, never from the executor\'s own say-so. The row must read dead on TWO consecutive passes at least 5 minutes apart (~/.pa/orchestration-turn-close-state.json), because lane-silence-watchdog kills and RELAUNCHES a silent lane and a relaunch writes a new pid; a row that reads live again clears the window. A turn whose ledger state is already cancelled is the app\'s stop control (recordFooter POSTs /tasks/<id>/cancel), so the job kills the row\'s pid before anything else — on a live row, and never a process born after the row\'s newest record (the number has been reused). A turn whose own worker is still running (worker_dispatch_id in the worker-pids registry) is never closed, and the dead-reading window belongs to one run. A turn already terminal is skipped (the orchestrating worker\'s own answer is history), and a closed turn is remembered for 24 h so a registry row outliving its close is not re-closed. The close text comes from the row alone (finished / finished-but-escalated / stopped before it finished, plus the last brief\'s display name) and is written through task_complete.py --task, the same spawn decision-card.ts uses (completeVoiceTask); task mode resolves the tenant from the row. Non-destructive (it writes the ledger, deletes no data), sheddable.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runOrchestrationTurnClose(ctx.now, {});
  },
};
