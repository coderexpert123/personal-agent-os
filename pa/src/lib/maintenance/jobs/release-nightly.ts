import type { FlowContext } from '../../flow/run-git.js';
import { loadFlowContext } from '../../../commands/flow.js';
import { loadState, saveState } from '../../flow/detector-state.js';
import { applyLadder, clearAlarms, FLOW_SUBJECTS, inFlight, liveRunner, localDate, readJournals, spawnCadence, windowOf } from '../../flow/detectors.js';
import { appendNight, HUMAN_REASONS, readNights, type NightRow } from '../../flow/nights.js';
import { flowNow } from '../../flow/run-git.js';
import { diskBelowFloor } from '../../flow/watch.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

/**
 * release-nightly (branch-merge-flow WP-17, build-spec 2.9): the dispatcher's
 * scheduled arm. When local time is inside the `flow.nightly` window
 * [start, deadline) and `<PA_HOME>/flow/nights.jsonl` has no `dispatched` row
 * for that night: disk floor first, then the detached
 * `push-cadence.mjs --repo framework --flow release` dispatch, then the
 * `dispatched` row (so a second pass in the same window never double-dispatches).
 *
 * The window is evaluated with the SAME `windowOf` the detector uses, but the
 * dispatcher takes [start, deadline) verbatim — the detector's 30-minute tail
 * exists so a late cycle still judges a run; a late dispatch would start a NEW
 * one. A window that crosses midnight is matched through the previous day's
 * night (the same two-candidate walk `currentWindow` does).
 *
 * The dispatch passes `--force` to the wrapper: the nights.jsonl `dispatched` row is the
 * once-per-night guard, and the wrapper's per-calendar-day check would otherwise let a
 * same-day morning recovery run swallow the 23:00 dispatch (incident 11 Dec).
 *
 * The rest of the day the job finishes what the night started: `finishNight` starts
 * the release again while its last run ended STOPPED or DEFERRED.
 *
 * Every guard return is a skip record, never a throw (the end-of-day arm's
 * shape): a dispatch that cannot start is recorded, not raised.
 */
export interface ReleaseNightlyDeps {
  /** Production reads the live config (role, nightly window, machine, disk floor). */
  flowContextFn?: () => Promise<FlowContext> | FlowContext;
  /** The detached wrapper dispatch — production `spawnCadence(ctx, ['--force'])`, i.e. exactly
   *  `push-cadence.mjs --repo framework --flow release --force` with the flow's env. `--force`
   *  because the nights.jsonl dispatched row is the once-per-night guard; the wrapper's
   *  per-calendar-day check would otherwise let a same-day morning recovery run swallow the
   *  23:00 dispatch (incident 11 Dec). */
  spawnCadenceFn?: (ctx: FlowContext, extra: string[]) => boolean;
}

/** The night whose [start, deadline) window contains `now`, or null. Candidates
 *  are tonight and last night (a window may start yesterday and cross midnight). */
export function releaseWindowAt(
  flow: FlowContext,
  now: Date,
): { night: string; startMs: number; deadlineMs: number } | null {
  const today = localDate(now);
  const yesterday = localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  for (const night of [today, yesterday]) {
    const w = windowOf(flow, night);
    if (w && now.getTime() >= w.startMs && now.getTime() < w.deadlineMs) return w;
  }
  return null;
}

const MIN = 60_000;
/** Minutes to wait after the n-th failed run of a night before the next one; the last entry repeats. */
const RETRY_WAIT_MIN = [15, 30, 60, 120, 240];
/** No retry starts this close to the next nightly window: that night's own run follows. */
const NEXT_WINDOW_GUARD_MIN = 180;
/** Failed runs in a row, across nights, that page the operator. */
const PAGE_AFTER = 3;
/** Runs of one night that may end with the repair loop spent; each one costs up to two model-written repairs. */
const REPAIR_RUNS_MAX = 3;
const REPAIR_SPENT: readonly string[] = ['red-after-fixes', 'verifier-rejected-all', 'protected-path'];
/** A dispatch that left no journal and no terminal row for this long never became a run. */
const LOST_RUN_MIN = 45;
const RETRY_DETAIL = 'release-nightly-retry';

/** A run that spent its repairs, or that crashed because its repair gate died without a verdict. */
const repairSpent = (r: NightRow): boolean =>
  REPAIR_SPENT.includes(r.reason ?? '') || (r.reason === 'crashed' && (r.detail ?? '').startsWith('fixgate died'));

const failedRow = (r: NightRow): boolean => r.event === 'terminal' && r.class !== 'ok' && r.class !== 'quiet';

/** The next window start after `now`, or null. */
function nextWindowStart(flow: FlowContext, now: Date): number | null {
  for (const days of [0, 1]) {
    const w = windowOf(flow, localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days)));
    if (w && w.startMs > now.getTime()) return w.startMs;
  }
  return null;
}

/** One page per failing night through the detector ladder (it remembers that it paged); `null` forgets the streak. */
function pageFailing(flow: FlowContext, now: Date, failing: { night: string; count: number; last: NightRow } | null): void {
  const st = loadState(flow.paHome);
  const known = Object.keys(st.alarms).some((k) => k.startsWith('release-nightly:'));
  if (!failing && !known) return;
  const reason = failing ? `failing:${failing.night}` : '';
  if (failing) {
    applyLadder(flow, st, now, {
      detector: 'release-nightly', reason, night: failing.night, major: true,
      subject: FLOW_SUBJECTS.failing(failing.count, failing.last.reason ?? 'unknown'), dedupKey: `flow:failing:${failing.night}`,
      note: `last run: ${failing.last.result ?? 'none'} ${failing.last.reason ?? 'unknown'}${failing.last.detail ? ` (${failing.last.detail})` : ''}`,
    });
  }
  clearAlarms(st, 'release-nightly', failing ? [reason] : []);
  saveState(flow.paHome, st);
}

/** The retry supervisor: judges the last run after the last dispatch and starts the release again until it is PROMOTED
 *  or QUIET. Every retry is a fresh run, never a resumed journal: an ended journal is closed, a published repair has moved
 *  the merge tip under its pinned commit, and the work that costs time is kept per commit outside the journal (green test
 *  files, judged pieces of the privacy read, CI runs). The clock bounds it: with these waits at most eight retries fit
 *  between two nights. `idle` is the skip key when there is nothing to judge. */
function finishNight(flow: FlowContext, now: Date, idle: string, spawnFn: (ctx: FlowContext, extra: string[]) => boolean): MaintenanceJobResult {
  const nowMs = now.getTime();
  const skip = (skipped: string, more: Record<string, unknown> = {}): MaintenanceJobResult => ({ touched: 0, detail: { skipped, ...more } });
  const rows = readNights(flow.paHome);
  const at = rows.map((r) => r.event).lastIndexOf('dispatched');
  if (at < 0) return skip(idle);
  const night = rows[at].night;
  let last = rows.slice(at + 1).filter((r) => r.event === 'terminal').pop();
  if (!last) {
    const sentMs = new Date(rows[at].at).getTime();
    // An unfinished journal belongs to push-flow-resume, which starts it again.
    const started = readJournals(flow).some((j) => inFlight(j.doc) && (j.doc.startedAtMs ?? 0) >= sentMs - MIN);
    if (started || nowMs - sentMs < LOST_RUN_MIN * MIN) return skip(idle, { night });
    last = { v: 1, night, event: 'terminal', at: now.toISOString(), runId: rows[at].runId, result: 'STOPPED', class: 'major', reason: 'run-lost', detail: null };
    appendNight(flow.paHome, last);
    rows.push(last);
  }
  if (!failedRow(last)) { pageFailing(flow, now, null); return skip('released', { night }); }
  const reason = last.reason ?? 'unknown';
  if (HUMAN_REASONS.includes(reason)) {
    // The runner pages this stop too, under the same dedup key; its page can fail or never be sent.
    const st = loadState(flow.paHome);
    applyLadder(flow, st, now, {
      detector: 'release-nightly', reason: `stopped:${night}`, night, major: true,
      subject: FLOW_SUBJECTS.stopped(reason), dedupKey: `flow:stopped:${night}`,
    });
    saveState(flow.paHome, st);
    return skip('human-needed', { night, reason });
  }

  const ends = rows.filter((r) => r.event === 'terminal');
  const lastGood = ends.map(failedRow).lastIndexOf(false);
  const inRow = ends.length - 1 - lastGood;
  if (inRow >= PAGE_AFTER) pageFailing(flow, now, { night, count: inRow, last });

  // This night's own attempts: everything since its first dispatch.
  const first = rows.map((r) => r.event === 'dispatched' && r.detail !== RETRY_DETAIL).lastIndexOf(true);
  const failures = rows.slice(Math.max(first, 0)).filter(failedRow);
  if (repairSpent(last) && failures.filter(repairSpent).length >= REPAIR_RUNS_MAX) {
    return skip('repair-limit', { night, reason });
  }
  const next = nextWindowStart(flow, now);
  if (next !== null && next - nowMs < NEXT_WINDOW_GUARD_MIN * MIN) return skip('near-next-window', { night, reason });
  const waitMin = RETRY_WAIT_MIN[Math.min(failures.length, RETRY_WAIT_MIN.length) - 1];
  if (nowMs - new Date(last.at).getTime() < waitMin * MIN) return skip('backoff', { night, reason, waitMin });
  if (diskBelowFloor(flow).below) return skip('disk-floor');
  if (!spawnFn(flow, ['--force'])) return { touched: 0, detail: { dispatchFailed: true } };
  appendNight(flow.paHome, {
    v: 1, night, event: 'dispatched', at: now.toISOString(), runId: `release-nightly-${now.toISOString()}`,
    result: null, class: null, reason: null, detail: RETRY_DETAIL,
  });
  return { touched: 1, detail: { dispatched: true, night, retry: failures.length, after: reason } };
}

export async function runReleaseNightly(
  ctx: MaintenanceJobContext,
  deps?: ReleaseNightlyDeps,
): Promise<MaintenanceJobResult> {
  const flow = await (deps?.flowContextFn ?? loadFlowContext)();
  const spawnCadenceDep = deps?.spawnCadenceFn ?? spawnCadence;
  const now = process.env.PA_FLOW_NOW ? flowNow() : new Date(ctx.now); // PA_FLOW_NOW is the flow's clock seam

  if (!flow.flow.role) return { touched: 0, detail: { skipped: 'no-role' } };
  if (flow.flow.role !== 'publisher') return { touched: 0, detail: { skipped: 'not-publisher' } };
  if (!flow.flow.nightly) return { touched: 0, detail: { skipped: 'no-nightly' } };

  // A run that is still working (a long one may reach into the next window) is never doubled.
  if (liveRunner(flow, now)) return { touched: 0, detail: { skipped: 'runner-live' } };
  const w = releaseWindowAt(flow, now);
  if (!w) return finishNight(flow, now, 'outside-window', spawnCadenceDep);
  if (readNights(flow.paHome).some((r) => r.event === 'dispatched' && r.night === w.night)) {
    return finishNight(flow, now, 'already-dispatched', spawnCadenceDep);
  }
  if (diskBelowFloor(flow).below) return { touched: 0, detail: { skipped: 'disk-floor' } };

  if (!spawnCadenceDep(flow, ['--force'])) return { touched: 0, detail: { dispatchFailed: true } };
  appendNight(flow.paHome, {
    v: 1,
    night: w.night,
    event: 'dispatched',
    at: now.toISOString(),
    runId: `release-nightly-${now.toISOString()}`,
    result: null,
    class: null,
    reason: null,
    detail: 'release-nightly-dispatch',
  });
  return { touched: 1, detail: { dispatched: true, night: w.night } };
}

export const releaseNightlyJob: MaintenanceJob = {
  name: 'release-nightly',
  host: 'pa',
  everyMs: 300_000, // 5 min: the window opens at flow.nightly.start on the minute
  description:
    'Dispatches the nightly release once per night from the publisher host: inside the flow.nightly ' +
    '[start, deadline) window with no dispatched row for that night in <PA_HOME>/flow/nights.jsonl — disk ' +
    'floor first (below it the job pages the flow disk alarm and does nothing else), then the detached ' +
    'push-cadence.mjs --repo framework --flow release wrapper, then the dispatched row that makes a second ' +
    'pass in the same window a no-op. When the last run ended STOPPED or DEFERRED it starts the release again after ' +
    '15, 30, 60, 120, then every 240 minutes, up to 3 h before the next window, except for stops only a person can ' +
    'clear; three failed runs in a row page once per night. Role publisher with flow.nightly set; peers and role-less configs skip.',
  destructive: false,
  // The pa host has no DEGRADED signal (runner.ts): this value never sheds a pa
  // job today. Declared false — a release dispatch is flow work, gated by the
  // flow's own checks (role, window, ledger, disk), never by a host state.
  shedWhenDegraded: false,
  targets: [], // dispatches a detached child; the wrapper owns every write
  runWhen: 'always',
  run: runReleaseNightly,
};
