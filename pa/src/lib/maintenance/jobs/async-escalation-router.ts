/**
 * async-escalation-router — deliver a free-stack lane's escalation to the
 * operator as a real delivery instead of a line in a lane log
 * (async-work-visibility WP-4, SPEC §5).
 *
 * THE PROBLEM (§5.1). `lane.sh` writes
 * `ESCALATE <brief> — free stack exhausted …; orchestrator: fall back to the
 * global waterfall` into `$LANE_LOG_DIR/lane.status` and moves on. A lane is a
 * shell loop: it cannot send a bus message, mint a card, or page anyone.
 * Today's escalations are scattered across a dozen `LANE_LOG_DIR`s and no
 * single watcher sees them all. This job is that watcher.
 *
 * THE ROUTER (§5.2). Every minute: read the async-work registry
 * (`readLiveAsyncWork`, the ONE queryable view of live lane work — WP-1),
 * select the escalated rows, dedup one delivery per escalation, and hand the
 * message to `deliverOperatorOutput` — the single delivery door. No new
 * transport, no second store, no third path to the operator.
 *
 * WHAT COUNTS AS AN ESCALATION. Two row states, one signal:
 *  - `state === 'failed'` — the per-brief terminal token. §5.2's filter. The
 *    lane's `async_emit failed` fires for BOTH the ESCALATE and the HALT
 *    insertion points (§2.2), so the sub-token in `note` decides: the second
 *    colon-separated token is `escalate` (route) or `halt` (do NOT route —
 *    §5.2: a HALT is a FAIL/BLOCKED verdict the operator reviews, not an
 *    escalation).
 *  - `state === 'escalated'` — the LANE-terminal token (§1.4): written at
 *    `QUEUE DONE` when at least one brief escalated this run. This one is
 *    load-bearing, not a bonus: the registry aggregates ONE row per lane with
 *    the NEWEST state token (§1.4), and a lane moves straight from `ESCALATE
 *    <brief N>` to `START <brief N+1>` — so a 60 s-cadence router would miss
 *    the transient `failed` token for every brief but the last. The terminal
 *    `escalated` row is the copy that SURVIVES the run.
 *
 * THE SPEC AMBIGUITY, NAMED (§5.2 vs §2.1/§2.2/§8.4). §5.2 says "filter to rows
 * where `state === 'failed'` AND `note` contains ESCALATE", and §8.4 says the
 * note is written `failed:escalate:…` / `failed:halt:…`. §2.1's `async_emit`
 * helper produces `failed:<taskId>:<brief>` instead — there is no sub-token in
 * the writer as specified. This job therefore reads the discriminator where it
 * can and stays FAIL-OPEN where it cannot:
 *  - second token `escalate`  → route
 *  - second token `halt`      → skip
 *  - anything else / no note  → route (the state token said `failed`, and a
 *    MISSED escalation is the failure this whole job exists to prevent; the
 *    24 h dedup bounds the noise). A WP-3 lane writer that emits the sub-token
 *    gets the strict §5.2 behaviour for free.
 *
 * DEDUP (§5.4). `~/.pa/async-escalation-router-state.json`, one entry per
 * delivery ATTEMPT, pruned past 24 h by this job itself (state module:
 * ./async-escalation-router-state.ts). Attempt, not success: §5.2 step 5 — the
 * router never retries a delivery, because `deliverOperatorOutput` already
 * lands transient failures in the delivery DLQ and the bot's `queue-drain`
 * `pwa-dlq` source replays them. Recording only successes would re-attempt
 * every minute and turn one outage into a DLQ flood.
 *
 * LOCKED-UP AGGREGATION. A `failed` row is keyed `${laneId}:${brief}`; the
 * lane-terminal `escalated` row is keyed `${laneId}`. Either suppresses the
 * other, so the two copies of one escalation can never produce two cards: a
 * per-brief row is suppressed by the lane key too, and the lane-terminal row
 * is suppressed by ANY `${laneId}:*` entry. The result is exactly one card per
 * escalation, and one per brief when a lane escalates more than one.
 *
 * NOT REGISTERED HERE. `MAINTENANCE_JOBS` is this WP's file too, but the entry
 * lives in `../registry.ts` (import + array row), never as a side effect of
 * importing this module.
 *
 * WP-I — THE UNBOUND-RUN ARM + ADOPTION (2026-11-05, uniform-lane-lines WP-I;
 * silent bookkeeper since 2026-11-11). The operator directive: not a single
 * execution may be unobservable. A lane launched WITHOUT a task binding
 * (`LANE_TASK_ID` unset — no `tt-`/`vi-` id anywhere in its registry note) has
 * no conversation to report into. A row in state `started`/`running` whose note
 * carries no task id is UNBOUND. This pass RECORDS each unbound run ONCE per
 * run in `~/.pa/lane-adoption.jsonl` — with an EMPTY task id and NO operator
 * delivery of any kind (no card, no attention record): the System surface
 * already observes every lane run (its Activity feed lists all lanes, its
 * Attention feed lists failures). The entry (a) dedups per run and (b)
 * supersedes any stale card-era vi- binding, so lane.sh/lane-v2.sh's
 * `adopted_task_id` never routes a relaunched run's progress into a dead
 * pre-fix turn; legacy-era entries carrying a real vi- id keep their routing
 * semantics (the escalation arm's adopted-turn originTask, below).
 * "Once per run" is keyed on the run identity: laneId + the registry's newest
 * `started`-token ts (`lastStartedAt`, WP-I's readLiveAsyncWork witness). A
 * crashed-then-relaunched run writes a newer started token — strictly newer
 * witness ⇒ a NEW run ⇒ it is recorded again; the same run's later passes are
 * suppressed.
 *
 * 2026-11-11: the operator rejected the arm's original delivery — it minted a
 * machine-turn card titled "A background job has no conversation to report
 * into" into the inbox conversation 0_0 (live instances vi-d8e294f45607,
 * vi-72e43f22cf1a, vi-200acd6d8217, vi-a4e6215ffff3): machine-speak in the
 * inbox, and redundant — the System surface already observes every lane run
 * (Activity lists all runs, Attention lists failures — the no-junk-threads
 * ruling of 2026-10-29). The card was also born `done`, so the lane's later
 * progress posts into it were rejected (live STEPFAIL evidence) — the
 * mint-a-turn mechanism never worked. The arm now only appends the
 * adoption-store entry (taskId ''), which (a) dedups per run and (b)
 * supersedes stale card-era vi- bindings so lane.sh/lane-v2.sh
 * `adopted_task_id` never routes a relaunched run's progress into a dead
 * pre-fix turn.
 *
 * 2026-12-17 (operator directive, intent vi-b0cef5174361 — "Ask the assistant
 * to fix these" on seven Attention rows, none of them still open): ROWS CLEAR
 * THEMSELVES. Every pass now judges each escalation candidate AND each stored
 * escalation row against `lane-launches.json`, the lanes' status files and the
 * voice-inbox task ledger: RESOLVED BY A LATER RUN (a record launched after
 * the alert's lane, same `briefs` dir, whose status slice ENDs every failed
 * brief with no later HALT — or a same-label relaunch that ENDs it after the
 * last ESCALATE), RESOLVED BY ITS OWNER (the row's vi- task is done/cancelled)
 * or HELD (the owner is alive: running, queued, routed, awaiting input — the
 * conversation that owns the work is handling it, so nothing is shown).
 * Resolved/held candidates write no row; resolved/held rows are REMOVED, and
 * a resolved one leaves no dedup entry (it is judged again every pass). A
 * held alert is remembered in the dedup file under a
 * `held|<lane>|<brief>|<task>` key because the registry forgets it after 2 h;
 * with no live candidate left it is rebuilt from that key and judged again,
 * so it comes back the moment its owner fails. Held keys are exempt from the
 * 24 h age prune (every pass judges and ends them) and their owners are read
 * with the candidates'; a held owner MISSING from the ledger answer (an empty
 * map IS a read failure) keeps the alert held, stamp untouched, for 2 h, then
 * the row is written so a broken ledger cannot hide it forever. A lane's
 * per-brief and lane-terminal held copies share one row. Every other read
 * failure = "not resolved": the row stays. The lane's status is read from its record's
 * `initialLines` on, plus the whole file when that slice carries no ESCALATE
 * AND the status file is lane-private (its directory name equals the label —
 * a first life's launch record can be overwritten by a same-label relaunch);
 * a shared log dir (dirname ≠ label) yields the slice only, and its END lines
 * never count as evidence. A row's own brief gates the later-run rule: when
 * it is not among the lane's failed briefs, another brief's END proves
 * nothing. A `done` owner turn that `orchestration-turn-close` closed is not
 * handled either — the machine closed it because the work died.
 *
 * 2026-11-17 (operator directive, feedback vi-3eff01c82e5a): escalations NEVER
 * mint an inbox card — BOUND or UNBOUND. An escalation is orchestrator-facing
 * machine-speak ("orchestrator: fall back to the global waterfall"); the
 * conversation-bound arm still delivered it AS a card via
 * `deliverOperatorOutput` with `originTask` (live card to the operator at
 * 08:02 local: "Background lane task-logs escalated: demo-build …"). Every
 * escalation now takes the attention path: the SAME record on the System
 * surface's Attention feed (`~/.pa/infra-alerts.json`) the unbound path
 * writes, with the task/conversation pointer in the record's `taskId` as the
 * trace. The orchestrating session does not need a card either — it is woken
 * by its own completion watch on the lane (live proof: yesterday's wake turn
 * read the lane report). The delivery seam is RETIRED: this module no longer
 * imports any delivery door, and no `deliver` dep survives. This note
 * supersedes every card-era sentence above.
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { log } from '../../log.js';
import { voiceInboxTaskStates } from '../../voice-inbox-ledger.js';
import { paHome } from '../../../paths.js';
import {
  escalationStatePath,
  readEscalationDedup,
  pruneEscalationDedup,
  writeEscalationDedup,
  ESCALATION_DEDUP_RETENTION_MS,
} from './async-escalation-router-state.js';
import {
  appendLaneAdoption,
  laneAdoptionStatePath,
  readLaneAdoptions,
  type LaneAdoptionEntry,
} from './lane-adoption-state.js';
import { orchestrationCloseStatePath, readCloseState } from './orchestration-turn-close.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const MODULE = 'async-escalation-router';

/** §5.2: "1 min cadence — the escalation must be timely". */
export const JOB_EVERY_MS = 60_000;

/** WP-I: the adoption-store entry's conversation field — bookkeeping only,
 *  NOT a delivery destination (the arm makes no delivery since 2026-11-11).
 *  The pre-seeded PWA Inbox lane (`pa init` seeds it; `0_0` = reserved inbox),
 *  kept as a FIXED key for continuity with the card-era entries. */
export const ADOPTION_INBOX_CONVERSATION = '0_0';

/** The voice-inbox task-id grammar the card writer's `--origin-task` accepts
 *  (commands/watch.ts). A lane launched with a malformed `LANE_TASK_ID` must
 *  still get its escalation DELIVERED — to the alerts conversation — rather
 *  than have the card transport reject the whole delivery. */
export const ORIGIN_TASK_RE = /^vi-[0-9a-f]{12}$/;

/** The six state tokens of the registry (§1.2). */
export type AsyncWorkState = 'started' | 'running' | 'blocked' | 'done' | 'failed' | 'escalated';

/**
 * The router's view of one registry row (§1.3's `AsyncWorkRow`). Declared
 * structurally rather than imported so WP-4's build does not depend on WP-1's
 * landing order; `note` is optional because §1.3's published interface does
 * not carry it (the sub-token it may hold is read defensively — see header).
 */
export interface AsyncWorkRowLike {
  laneId: string;
  taskId: string | null;
  brief: string | null;
  state: AsyncWorkState;
  startedAt: string;
  lastTransitionAt: string;
  pid: number | null;
  live: boolean;
  note?: string;
  /** WP-I's relaunch witness (`readLiveAsyncWork` always populates it; typed
   *  optional so consumer fixtures compile untouched). */
  lastStartedAt?: string | null;
  /** First task id any token of the run named (registry `boundTaskId`,
   *  2026-11-08). undefined = the producer does not say (fixtures); null = the
   *  registry looked and NO token of the run ever named a task. */
  boundTaskId?: string | null;
}

export type EscalationVerdict = 'escalate' | 'halt' | 'unknown';

/** The second colon-separated token of a `failed:…` note, when the lane
 *  writer emits the §8.4 sub-token form. */
export function escalationVerdict(row: Pick<AsyncWorkRowLike, 'note'>): EscalationVerdict {
  const note = typeof row.note === 'string' ? row.note : '';
  if (note === '') return 'unknown';
  const parts = note.split(':');
  const sub = (parts[1] ?? '').trim().toLowerCase();
  if (sub === 'escalate') return 'escalate';
  if (sub === 'halt') return 'halt';
  // ESCALATE also matches an UNANCHORED scan (§5.2's own wording is "note
  // contains ESCALATE"): over-routing is bounded by the dedup, so it is the
  // safe direction.
  if (/escalat/i.test(note)) return 'escalate';
  // HALT is deliberately NOT scanned unanchored. A brief legitimately named
  // `halt-on-error-…` sits at exactly the position a substring scan would
  // read, and silently suppressing a real escalation is the one failure this
  // job exists to prevent. Only an exact colon-delimited token counts.
  if (parts.some((p) => p.trim().toLowerCase() === 'halt')) return 'halt';
  return 'unknown';
}

export interface EscalationCandidate {
  laneId: string;
  /** '' for the lane-terminal `escalated` row (§2.2 emits `QUEUE DONE` with no
   *  brief — the escalation is lane-level, and the per-brief rows that carry
   *  the brief names were routed on their own pass). */
  brief: string;
  taskId: string | null;
  state: 'failed' | 'escalated';
  lastTransitionAt: string;
  live: boolean;
}

/** The dedup key (§5.2 step 3 + the lane-terminal rule in the header). */
export function dedupKeyFor(c: EscalationCandidate): string {
  return c.brief === '' ? c.laneId : `${c.laneId}:${c.brief}`;
}

/**
 * Select the rows this pass must consider, newest-first, one candidate per
 * dedup key. Pure.
 */
export function selectEscalations(rows: readonly AsyncWorkRowLike[]): EscalationCandidate[] {
  const byKey = new Map<string, EscalationCandidate>();
  for (const row of rows) {
    if (!row || typeof row.laneId !== 'string' || row.laneId === '') continue;
    let state: 'failed' | 'escalated';
    if (row.state === 'escalated') {
      state = 'escalated';
    } else if (row.state === 'failed') {
      if (escalationVerdict(row) === 'halt') continue; // §5.2: HALT is never routed
      state = 'failed';
    } else {
      continue; // started/running/blocked/done — not an escalation
    }
    const candidate: EscalationCandidate = {
      laneId: row.laneId,
      brief: typeof row.brief === 'string' ? row.brief : '',
      // The run's OWN binding wins: the newest token may carry none (lane.sh's
      // `failed:escalate:<task>:<brief>` parses taskId null; terminal tokens
      // are bare), so fall back to the first task id ANY token of the run named.
      taskId:
        typeof row.taskId === 'string' && row.taskId !== ''
          ? row.taskId
          : typeof row.boundTaskId === 'string' && ORIGIN_TASK_RE.test(row.boundTaskId)
            ? row.boundTaskId
            : null,
      state,
      lastTransitionAt: typeof row.lastTransitionAt === 'string' ? row.lastTransitionAt : '',
      live: row.live === true,
    };
    const key = dedupKeyFor(candidate);
    const existing = byKey.get(key);
    // The registry already aggregates one row per lane, so a collision here is
    // a defensive case: keep the most recently transitioned copy.
    if (!existing || Date.parse(candidate.lastTransitionAt) > Date.parse(existing.lastTransitionAt)) {
      byKey.set(key, candidate);
    }
  }
  return [...byKey.values()];
}

/** §5.2 step 3's suppression rule, after the window prune. Held-remembered
 *  keys (`held|…`) are never dedup keys: they suppress nothing. */
export function isSuppressed(
  entries: Record<string, string>,
  c: EscalationCandidate,
): boolean {
  const key = dedupKeyFor(c);
  if (entries[key] !== undefined) return true;
  const normalKeys = Object.keys(entries).filter((k) => !k.startsWith(HELD_KEY_PREFIX));
  // The two copies of one escalation share one card.
  if (c.brief === '') {
    return normalKeys.some((k) => k.startsWith(`${c.laneId}:`));
  }
  return normalKeys.includes(c.laneId);
}

/** The dedup-file prefix of a REMEMBERED HELD alert. A held alert is shown
 *  nowhere, so it leaves no normal dedup entry — but the registry forgets it
 *  after the 2 h awareness window, and an owner that fails later must still
 *  surface it. It is remembered here instead:
 *  `held|<laneId>|<brief>|<taskId>` (the task segment empty when there is
 *  none). A lane id or brief never contains "|", so the key is unambiguous;
 *  a malformed key is dropped by the parser. These keys are never mistaken
 *  for dedup keys (isSuppressed ignores them; no count treats them as an
 *  escalation). */
export const HELD_KEY_PREFIX = 'held|';

/** A held key older than this is re-stamped. The 1 h floor avoids rewriting
 *  the file every minute (the prune exemption, not the stamp, keeps it alive). */
export const HELD_REFRESH_MS = 60 * 60 * 1000;

/** A held key whose owner cannot be read is kept for this long and then
 *  surfaced as a row. `voiceInboxTaskStates` answers an EMPTY map on any read
 *  failure, and a held alert's owner was known when it was held, so a missing
 *  owner means "could not read" — but not forever: a permanently broken
 *  ledger must not hide the alert past this bound. A failed read never
 *  refreshes the key's stamp, so this clock cannot be reset by the failure. */
export const HELD_OWNER_UNREADABLE_MS = 2 * 60 * 60 * 1000;

export interface HeldKey {
  laneId: string;
  brief: string;
  taskId: string | null;
}

/** Build a held key; null when a part would make it ambiguous. */
export function heldKeyFor(laneId: string, brief: string, taskId: string | null): string | null {
  if (laneId === '' || laneId.includes('|') || brief.includes('|')) return null;
  if (taskId !== null && taskId.includes('|')) return null;
  return `${HELD_KEY_PREFIX}${laneId}|${brief}|${taskId ?? ''}`;
}

/** Parse a held key; null for anything malformed (never guessed). */
export function parseHeldKey(key: string): HeldKey | null {
  if (!key.startsWith(HELD_KEY_PREFIX)) return null;
  const parts = key.slice(HELD_KEY_PREFIX.length).split('|');
  if (parts.length !== 3) return null;
  const [laneId, brief, task] = parts as [string, string, string];
  if (laneId === '') return null;
  return { laneId, brief, taskId: task === '' ? null : task };
}

/**
 * §5.2's ref id. The SPEC spells it `s-async-<laneId>-<brief>`; that is not the
 * repo's ref grammar (`_Ref: s-<12 hex>_`, the shape `pa ref`, the alert
 * census's strip rule and sendToTelegram's trailer-reuse regex all assume), so
 * the escalation's identity is HASHED into a conforming 12-hex ref instead:
 * deterministic per (lane, brief) — the same escalation recurring past the
 * 24 h window is traceable as one thing — and shaped like every other ref.
 */
export function escalationRefId(c: EscalationCandidate): string {
  const digest = createHash('sha1').update(`${c.laneId}:${c.brief}`).digest('hex').slice(0, 12);
  return `s-${digest}`;
}

// ---------------------------------------------------------------------------
// WP-I (2026-11-05): the unbound-run predicate, selection, identity and surface
// ---------------------------------------------------------------------------

/** The task-binding grammar in a registry note: `tt-`/`vi-` + hex. The same
 *  predicate as today's audit grep ("no tt-/vi- id in the note"). Anchored on
 *  a non-alphanumeric left neighbour so a brief legitimately containing
 *  `activ-abc123` never reads as a binding. */
export const TASK_BINDING_RE = /(?:^|[^A-Za-z0-9])(?:tt|vi)-[0-9a-f]+/i;

/** Binding grace window (2026-11-08, adoption-race fix). A lane's task binding
 *  rides its first `running:<vi-…>:<brief>` line, which can land MINUTES after
 *  the binding-less `started` token (admit / file-lock waits happen between
 *  them; live instance: started 10:54:37, running:vi-… 10:59:58). A run whose
 *  only evidence is `started` is therefore not unbound until this much time has
 *  passed since that token. Env `PA_ADOPTION_BINDING_GRACE_MS` (positive int,
 *  default 10 min; junk falls back to the default). */
export const ADOPTION_BINDING_GRACE_DEFAULT_MS = 600_000;
export function adoptionBindingGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PA_ADOPTION_BINDING_GRACE_MS);
  return Number.isInteger(n) && n > 0 ? n : ADOPTION_BINDING_GRACE_DEFAULT_MS;
}

/** A row whose newest token carries no binding. `running`/`started` rows, plus
 *  terminal `done`/`failed`/`escalated` rows (WP-5 clause b) ONLY when the
 *  registry positively says no token of the run ever named a task
 *  (`boundTaskId === null`) — lane.sh's terminal tokens carry no binding even
 *  on a bound lane, so the newest token alone proves nothing there. The parsed
 *  `taskId` alone is NOT enough — the note grammar's strict form reads only
 *  `vi-` ids, so a bound `tt-` lane parses as taskId null; the note is the
 *  witness. Any token naming a task (`boundTaskId`) means bound. Pure. */
export function isUnboundRunRow(
  row: Pick<AsyncWorkRowLike, 'state' | 'note' | 'taskId'> & { boundTaskId?: string | null },
): boolean {
  const live = row.state === 'running' || row.state === 'started';
  const terminal = row.state === 'done' || row.state === 'failed' || row.state === 'escalated';
  if (!live && !(terminal && row.boundTaskId === null)) return false;
  if (typeof row.taskId === 'string' && row.taskId !== '') return false;
  if (typeof row.boundTaskId === 'string' && row.boundTaskId !== '') return false;
  const note = typeof row.note === 'string' ? row.note : '';
  return !TASK_BINDING_RE.test(note);
}

/** One unbound run to surface. */
export interface UnboundRunCandidate {
  laneId: string;
  state: 'started' | 'running' | 'done' | 'failed' | 'escalated';
  /** The run identity witness: the registry's newest started-token ts. */
  lastStartedAt: string | null;
  lastTransitionAt: string;
}

/** Newest-transition-wins selection, one candidate per lane (the registry
 *  already aggregates one row per lane; collisions are defensive). Pure. */
export function selectUnboundRuns(
  rows: readonly AsyncWorkRowLike[],
  nowMs: number = Date.now(),
  graceMs: number = adoptionBindingGraceMs(),
): UnboundRunCandidate[] {
  const byLane = new Map<string, UnboundRunCandidate>();
  for (const row of rows) {
    if (!row || typeof row.laneId !== 'string' || row.laneId === '') continue;
    if (!isUnboundRunRow(row)) continue;
    if (row.state === 'started') {
      // started-only evidence: the binding may still be on its way (see
      // adoptionBindingGraceMs). Adopt only once the grace has elapsed.
      const witness = Date.parse(row.lastStartedAt ?? row.startedAt);
      if (!Number.isFinite(witness) || nowMs - witness < graceMs) continue;
    }
    const candidate: UnboundRunCandidate = {
      laneId: row.laneId,
      state: row.state as UnboundRunCandidate['state'],
      lastStartedAt: typeof row.lastStartedAt === 'string' && row.lastStartedAt !== '' ? row.lastStartedAt : null,
      lastTransitionAt: typeof row.lastTransitionAt === 'string' ? row.lastTransitionAt : '',
    };
    const existing = byLane.get(candidate.laneId);
    if (!existing || Date.parse(candidate.lastTransitionAt) > Date.parse(existing.lastTransitionAt)) {
      byLane.set(candidate.laneId, candidate);
    }
  }
  return [...byLane.values()];
}

/** The relaunch rule: only a STRICTLY newer started-token witness than the
 *  stored adoption's is a new run. Missing witnesses on either side never
 *  manufacture a new run (a re-surface is the defect, silence is safe — the
 *  escalation arms still route the outcome). Pure. */
export function isNewRunForAdoption(storedStartedAt: string, current: string | null): boolean {
  if (storedStartedAt === '' || current === null || current === '') return false;
  const a = Date.parse(storedStartedAt);
  const b = Date.parse(current);
  return Number.isFinite(a) && Number.isFinite(b) && b > a;
}

/** WP-I's ref: deterministic per run identity (lane + started token), hashed
 *  into the repo's ref grammar — same rule as `escalationRefId`. */
export function adoptionRefId(c: UnboundRunCandidate): string {
  const digest = createHash('sha1')
    .update(`adopt:${c.laneId}:${c.lastStartedAt ?? ''}`)
    .digest('hex')
    .slice(0, 12);
  return `s-${digest}`;
}

// ---------------------------------------------------------------------------
// The 2026-12-17 clearance machinery + message text
// ---------------------------------------------------------------------------

/** The launch record fields the clearing arms read. Declared structurally:
 *  the canonical type lives in `lane-silence-watchdog.ts`, which already
 *  imports THIS module — importing it back would make an import cycle, so the
 *  launches path is resolved here too (never borrowed from the watchdog). */
export interface LaneLaunchRecordLike {
  label: string;
  briefs: string;
  queue: string;
  statusFile: string;
  initialLines: number;
  launchedAt: string;
  relaunchCount: number;
  state: string;
}

/** `~/.pa/lane-launches.json`, resolved at call time (PA_HOME overrides). */
export function routerLaneLaunchesPath(): string {
  return join(paHome(), 'lane-launches.json');
}

/** A status line with its optional `HH:MM:SS` lane-log prefix stripped. */
const STATUS_TS_RE = /^\d{1,2}:\d{2}:\d{2}\s+/;
function statusBare(line: string): string {
  return line.replace(STATUS_TS_RE, '');
}

/** Match `ESCALATE|END|HALT <brief>` (`END` allows the runner's several
 *  spaces; every token requires whitespace after the word so a brief named
 *  e.g. `endgame` never matches). Returns the brief, or null. */
export function statusTokenBrief(line: string, tokens: readonly string[]): string | null {
  const bare = statusBare(line);
  for (const token of tokens) {
    if (!bare.startsWith(`${token} `)) continue;
    const rest = bare.slice(token.length).trimStart();
    return rest.split(/\s+/)[0] ?? null;
  }
  return null;
}

/** `SKIP <brief> (<cli> <model>) …` → the distinct-helper key `cli model`,
 *  or null. Requires the model token to end inside the parentheses so prose
 *  SKIP lines like `(z.ai: weekday quiet window 11:30-15:30)` never count as
 *  helpers. */
export function statusSkipHelper(line: string): string | null {
  const bare = statusBare(line);
  if (!bare.startsWith('SKIP ')) return null;
  const rest = bare.slice('SKIP '.length).trimStart();
  const m = /^(\S+)\s*\((\S+)\s+(\S+)\)/.exec(rest);
  if (!m) return null;
  return `${m[2]} ${m[3]}`;
}

/** One lane's own status evidence: the authoritative line set (slice, or the
 *  whole file when the lane owns the log dir and the slice lost its first
 *  life to a same-label relaunch) and the brief names it ESCALATEd. */
export interface LaneStatusInfo {
  lines: string[] | null;
  failedBriefs: string[];
}

/** Read a lane's status file through the injectable `readStatusText`.
 *  `null` text = unreadable = "not resolved" upstream. The slice starts at
 *  the record's `initialLines` (the ps1's Count semantics: file lines 1..N,
 *  the slice is `initialLines`-indexed onward). A lane-private file
 *  (`dirname(statusFile)` basename === label) with NO ESCALATE in the slice
 *  falls back to the whole file: the record was rewritten by a same-label
 *  relaunch, so the first life only survives in the file itself. A shared
 *  dir (basename ≠ label, e.g. `urb-logs/lane.status`) yields the slice
 *  only — other lanes' lives must never be read as this lane's. */
export function laneStatusSlice(
  rec: LaneLaunchRecordLike,
  readStatusText: (path: string) => string | null,
): LaneStatusInfo {
  const statusFile = typeof rec.statusFile === 'string' ? rec.statusFile : '';
  if (statusFile === '') return { lines: null, failedBriefs: [] };
  const text = readStatusText(statusFile);
  if (text === null) return { lines: null, failedBriefs: [] };
  const all = text.split(/\r?\n/);
  const initialLines =
    typeof rec.initialLines === 'number' && Number.isFinite(rec.initialLines) && rec.initialLines > 0
      ? Math.floor(rec.initialLines)
      : 0;
  const slice = all.slice(initialLines);
  const briefsInSlice = slice
    .map((l) => statusTokenBrief(l, ['ESCALATE']))
    .filter((b): b is string => b !== null);
  const private_ = basename(dirname(statusFile)) === rec.label;
  const lines = briefsInSlice.length === 0 && private_ ? all : slice;
  const failedBriefs =
    briefsInSlice.length > 0 || !private_
      ? briefsInSlice
      : all
          .map((l) => statusTokenBrief(l, ['ESCALATE']))
          .filter((b): b is string => b !== null);
  return { lines, failedBriefs };
}

/** The last index of an `END <brief>` and a `HALT <brief>` in `lines`
 *  (-1 = absent). END beats HALT only when it comes strictly later. */
export function endWithoutLaterHalt(lines: readonly string[], brief: string): boolean {
  const endIdx = lines.reduce((acc, l, i) => (statusTokenBrief(l, ['END']) === brief ? i : acc), -1);
  if (endIdx === -1) return false;
  const haltIdx = lines.reduce((acc, l, i) => (statusTokenBrief(l, ['HALT']) === brief ? i : acc), -1);
  return haltIdx === -1 || haltIdx < endIdx;
}

/** `briefs` dir compare: case-insensitive, `/` and `\` equal, trailing
 *  separators stripped. Both empty = unknown = not equal (never resolved). */
export function sameBriefsDir(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const na = norm(a);
  const nb = norm(b);
  return na !== '' && na === nb;
}

/** Tolerant lane-launches.json reader shared by the default dep. Missing or
 *  empty = `{}`; corrupt/unparseable/non-object = `null` (a read failure —
 *  everything downstream must treat it as "not resolved"). Never throws. */
export function defaultReadLaunches(
  path: string = routerLaneLaunchesPath(),
): Record<string, LaneLaunchRecordLike> | null {
  try {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return {};
    }
    if (text.trim() === '') return {};
    const parsed: unknown = JSON.parse(text.replace(/^﻿/, ''));
    if (!isPlainRecord(parsed)) return null;
    return parsed as Record<string, LaneLaunchRecordLike>;
  } catch {
    return null;
  }
}

/** A lane's status file is PRIVATE when its log directory is named after the
 *  lane label. Only then does an END line prove which queue finished: a shared
 *  dir (e.g. `urb-logs/lane.status`) is written by several lanes. */
export function isPrivateStatusFile(rec: Pick<LaneLaunchRecordLike, 'label' | 'statusFile'>): boolean {
  const label = typeof rec.label === 'string' ? rec.label : '';
  const statusFile = typeof rec.statusFile === 'string' ? rec.statusFile : '';
  return label !== '' && statusFile !== '' && basename(dirname(statusFile)) === label;
}

/** RESOLVED BY A LATER RUN (2026-12-17): every failed brief of the alert's
 *  lane has a launch record that started later than the alert's lane
 *  (launchedAt later — or the same label relaunched, judged inside the lane's
 *  own status file: an END after the last ESCALATE) with the SAME `briefs`
 *  dir, whose own status slice has `END <brief>` with no later `HALT <brief>`.
 *  END evidence counts only from a PRIVATE status file (its directory is
 *  named after the record's label): a shared log dir is written by several
 *  lanes, so its END lines prove nothing about which queue finished.
 *  No known briefs / no usable anchor launch time / a missing record /
 *  unreadable status = not resolved. */
export function resolvedByLaterRun(
  laneId: string,
  info: LaneStatusInfo,
  launches: Record<string, LaneLaunchRecordLike> | null,
  readStatusText: (path: string) => string | null,
): boolean {
  if (info.lines === null || info.failedBriefs.length === 0 || launches === null) return false;
  const own = launches[laneId];
  if (!own || typeof own !== 'object') return false;
  const ownLaunchedMs = Date.parse(String(own.launchedAt ?? ''));
  if (!Number.isFinite(ownLaunchedMs)) return false;
  const ownBriefs = typeof own.briefs === 'string' ? own.briefs : '';
  if (ownBriefs === '') return false;
  for (const brief of info.failedBriefs) {
    let resolved = false;
    for (const rec of Object.values(launches)) {
      if (!rec || typeof rec !== 'object') continue;
      const recLabel = typeof rec.label === 'string' ? rec.label : '';
      const lines = recLabel === laneId ? info.lines : laneStatusSlice(rec, readStatusText).lines;
      if (lines === null) continue;
      if (recLabel === laneId) {
        // Same label relaunched: END after the last ESCALATE <brief> in the
        // lane's own file (with no later HALT) resolves it. A shared log dir
        // is not the lane's own evidence.
        if (!isPrivateStatusFile(rec)) continue;
        const escIdx = lines.reduce(
          (acc, l, i) => (statusTokenBrief(l, ['ESCALATE']) === brief ? i : acc),
          -1,
        );
        const endIdx = lines.reduce(
          (acc, l, i) => (statusTokenBrief(l, ['END']) === brief ? i : acc),
          -1,
        );
        const haltIdx = lines.reduce(
          (acc, l, i) => (statusTokenBrief(l, ['HALT']) === brief ? i : acc),
          -1,
        );
        if (escIdx >= 0 && endIdx > escIdx && (haltIdx === -1 || haltIdx < endIdx)) {
          resolved = true;
          break;
        }
        continue;
      }
      const recLaunchedMs = Date.parse(String(rec.launchedAt ?? ''));
      if (!Number.isFinite(recLaunchedMs) || recLaunchedMs <= ownLaunchedMs) continue;
      if (!sameBriefsDir(typeof rec.briefs === 'string' ? rec.briefs : '', ownBriefs)) continue;
      if (!isPrivateStatusFile(rec)) continue;
      if (endWithoutLaterHalt(lines, brief)) {
        resolved = true;
        break;
      }
    }
    if (!resolved) return false;
  }
  return true;
}

/** What the owner (the vi- task the alert points at) says. 'resolved' =
 *  done/cancelled; 'held' = alive and handling it (running, queued, routed,
 *  awaiting input, or any other non-failed state); 'none' = failed owner,
 *  unknown owner, no owner, or a `done` turn the machine closed
 *  (orchestration-turn-close) — the alert must be judged on the other rules
 *  only. `taskStates === null` is a read failure = 'none'. */
export function ownerClearance(
  taskId: string | null,
  taskStates: ReadonlyMap<string, { state: string }> | null,
  machineClosed?: ReadonlySet<string>,
): 'resolved' | 'held' | 'none' {
  if (taskId === null || taskId === '' || !ORIGIN_TASK_RE.test(taskId)) return 'none';
  const state = taskStates?.get(taskId)?.state;
  if (state === undefined || state === '') return 'none';
  // A turn closed by the machine (the background work died) is not handled:
  // the row stays unless a later run finished the work.
  if (state === 'done' && machineClosed?.has(taskId) === true) return 'none';
  if (state === 'done' || state === 'cancelled') return 'resolved';
  if (state === 'failed' || state === 'transcribe_failed') return 'none';
  return 'held';
}

/** What the alert's own status evidence says about WHY the helpers could not
 *  finish — the inputs to the operator-facing sentences. */
export interface EscalationReason {
  /** The failed brief names, display-cleaned (leading number off, hyphens
   *  as spaces). Empty when no name is known. */
  names: string[];
  /** At least one INCOMPLETE line among the failed briefs' lines. */
  incomplete: boolean;
  /** Distinct `cli model` helpers in the failed briefs' SKIP lines. */
  skipHelpers: number;
}

/** The plain-language reason context, read from the same status slice the
 *  clearance rules used. `briefs` restricts the line scan to the brief(s)
 *  the row is about; empty = every known failed brief of the lane. */
export function escalationReason(info: LaneStatusInfo, briefs: readonly string[]): EscalationReason {
  const wanted = briefs.length > 0 ? briefs : info.failedBriefs;
  const names = wanted
    .map((b) => {
      // Display name: the last path part, no ".md", THEN the lane's number rule
      // (a brief is sometimes written as a full path).
      const last = b.split(/[\\/]/).pop() ?? b;
      return last
        .replace(/\.md$/i, '')
        .replace(/^[0-9]+[-_]/, '')
        .replace(/[-_]+/g, ' ')
        .trim();
    })
    .filter((n) => n !== '');
  const lines = info.lines ?? [];
  const briefSet = new Set(wanted);
  let incomplete = false;
  const helpers = new Set<string>();
  for (const line of lines) {
    const incBrief = statusTokenBrief(line, ['INCOMPLETE']);
    if (incBrief !== null && briefSet.has(incBrief)) incomplete = true;
    const skipBrief = statusTokenBrief(line, ['SKIP']);
    if (skipBrief !== null && briefSet.has(skipBrief)) {
      const helper = statusSkipHelper(line);
      if (helper !== null) helpers.add(helper);
    }
  }
  return { names, incomplete, skipHelpers: helpers.size };
}

/** The message (§5.2 step 4; rewritten 2026-12-17, operator directive
 *  vi-b0cef5174361): plain English about what really happened — the lane id
 *  lives only in the trailing `Reference:` pointer, and no machinery words
 *  ("free stack", "waterfall", "escalated", "brief", "QUEUE") anywhere. The
 *  app shows the title plus the first ~200 chars of the body, so both must
 *  stand alone in that space. `reason` comes from the same status slice the
 *  clearance rules read; absent it, nothing is invented. */
export function buildEscalationDelivery(
  c: EscalationCandidate,
  reason?: EscalationReason,
): { subject: string; body: string } {
  const names = reason?.names ?? [];
  const subject =
    names.length > 0
      ? `Background job stopped without finishing: ${names.join(', ')}`
      : 'A background job stopped without finishing';
  const sentences: string[] = [];
  if (reason?.incomplete) {
    sentences.push('A helper started the work but stopped before giving a final result.');
  }
  if ((reason?.skipHelpers ?? 0) > 0) {
    sentences.push(
      reason!.skipHelpers === 1
        ? 'The one helper it tried could not take the work: it had reached its limit or did not answer.'
        : `None of the ${reason!.skipHelpers} helpers it tried could take the work: they had reached their limits or did not answer.`,
    );
  }
  if (sentences.length === 0) sentences.push('The reason was not recorded.');
  const body = [
    sentences.join(' '),
    '',
    'No later run has finished it, and no open conversation is working on it.',
    '',
    `Reference: ${c.laneId}`,
  ].join('\n');
  return { subject, body };
}

// ---------------------------------------------------------------------------
// The attention path (no-junk-threads, 2026-10-29): infrastructure alerts
// without an operator conversation NEVER mint a thread. Since 2026-11-17
// EVERY escalation lands here — the former conversation-bound arm (and its
// `isConversationBound` predicate) is gone; a valid vi- `taskId` rides the
// record as the trace pointer, never a delivery destination.
// ---------------------------------------------------------------------------

/** Same window as the dedup (§5.4): the alert ages out with the escalation
 *  that produced it. The surface applies the same bound on read. */
export const INFRA_ALERTS_RETENTION_MS = ESCALATION_DEDUP_RETENTION_MS;

/** Size bound on the store — escalations are rare; 40 covers any real day. */
export const INFRA_ALERTS_CAP = 40;

/** One durable infra alert: the SAME plain-language text the thread would
 *  have carried, plus the pointers (ref id / task id) to investigate it. */
export interface InfraAlertRecord {
  key: string;
  subject: string;
  body: string;
  refId: string;
  laneId: string;
  brief: string;
  taskId: string | null;
  at: string;
}

/** Resolved at CALL time — PA_HOME is a per-test/per-process override. */
export function infraAlertsPath(): string {
  return join(paHome(), 'infra-alerts.json');
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Tolerant read of `~/.pa/infra-alerts.json` (flat map, dedup key → record).
 *  Never throws: missing/corrupt reads as empty — a lost alert store costs at
 *  most one silent 24 h window, while a throwing one kills the whole routing
 *  pass. Malformed records are dropped, never guessed. */
export function readInfraAlerts(path: string): Record<string, InfraAlertRecord> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return {};
  }
  if (text.trim() === '') return {};
  const body = text.replace(/^﻿/, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {};
  }
  if (!isPlainRecord(parsed)) return {};
  const entries: Record<string, InfraAlertRecord> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === '' || !isPlainRecord(value)) continue;
    const subject = typeof value.subject === 'string' ? value.subject : '';
    const bodyText = typeof value.body === 'string' ? value.body : '';
    const at = typeof value.at === 'string' ? value.at : '';
    if (!subject || !bodyText || !Number.isFinite(Date.parse(at))) continue;
    entries[key] = {
      key,
      subject,
      body: bodyText,
      refId: typeof value.refId === 'string' ? value.refId : '',
      laneId: typeof value.laneId === 'string' ? value.laneId : '',
      brief: typeof value.brief === 'string' ? value.brief : '',
      taskId: typeof value.taskId === 'string' && value.taskId !== '' ? value.taskId : null,
      at,
    };
  }
  return entries;
}

/** Drop alerts past the window, then keep only the newest `cap`. Pure. */
export function pruneInfraAlerts(
  entries: Record<string, InfraAlertRecord>,
  now: number,
  retentionMs: number = INFRA_ALERTS_RETENTION_MS,
  cap: number = INFRA_ALERTS_CAP,
): { entries: Record<string, InfraAlertRecord>; pruned: string[] } {
  const kept: Record<string, InfraAlertRecord> = {};
  const pruned: string[] = [];
  for (const [key, value] of Object.entries(entries)) {
    const at = Date.parse(value.at);
    if (!Number.isFinite(at) || now - at > retentionMs) {
      pruned.push(key);
      continue;
    }
    kept[key] = value;
  }
  const overflow = Object.keys(kept).length - cap;
  if (overflow > 0) {
    const oldest = Object.entries(kept)
      .sort((a, b) => Date.parse(a[1].at) - Date.parse(b[1].at))
      .slice(0, overflow);
    for (const [key] of oldest) {
      delete kept[key];
      pruned.push(key);
    }
  }
  return { entries: kept, pruned };
}

/** Atomic whole-file write (unique tmp sibling + rename) — the dedup store's
 *  idiom. Throws on failure; the caller logs and leaves the previous file. */
export function writeInfraAlerts(path: string, entries: Record<string, InfraAlertRecord>): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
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
// The reader seam (WP-1's `readLiveAsyncWork`)
// ---------------------------------------------------------------------------

export type ReadLiveAsyncWorkFn = (now?: number) => Promise<AsyncWorkRowLike[]>;

let warnedMissingReader = false;

/**
 * Default reader: `readLiveAsyncWork` from the observation store (WP-1, §1.3).
 *
 * Imported DYNAMICALLY and read through a shape guard on purpose: the reader
 * lands in a different work package, and a static import would make this
 * module — and every test that imports it — uncompilable until that package
 * lands. Until it does, the job is inert (a warn-once, no rows, no delivery)
 * rather than crashing the maintenance pass. The guard is also the runtime
 * truth: an absent export is an absent export however it got that way.
 */
export async function defaultReadLiveAsyncWork(now: number): Promise<AsyncWorkRowLike[]> {
  const mod = (await import('../../observations.js')) as unknown as {
    readLiveAsyncWork?: (now?: number, opts?: unknown) => Promise<unknown>;
  };
  if (typeof mod.readLiveAsyncWork !== 'function') {
    if (!warnedMissingReader) {
      warnedMissingReader = true;
      log('warn', MODULE, 'observations.readLiveAsyncWork is absent in this build — no async-work registry to route (warn-once per process)', {});
    }
    return [];
  }
  const rows = await mod.readLiveAsyncWork(now);
  return Array.isArray(rows) ? (rows as AsyncWorkRowLike[]) : [];
}

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

export interface AsyncEscalationRouterDeps {
  /** The registry read (§1.3). Default: the real `readLiveAsyncWork`. */
  readLiveAsyncWork?: ReadLiveAsyncWorkFn;
  /** Dedup store path. Resolved at call time. */
  statePath?: () => string;
  /** Attention store path (unbound escalations). Resolved at call time. */
  alertsPath?: () => string;
  /** WP-I adoption store path. Resolved at call time. */
  adoptPath?: () => string;
  /** Dedup + alert window. Default 24 h (§5.4). */
  retentionMs?: number;
  /** lane-launches.json path (the clearing arms). Default `~/.pa/lane-launches.json`. */
  launchesPath?: () => string;
  /** The launches map read. Default: real file, null on corrupt. */
  readLaunches?: (path: string) => Record<string, LaneLaunchRecordLike> | null;
  /** Status-file text; null when missing/unreadable — never throws.
 *  Default: real readFileSync. */
  readStatusText?: (path: string) => string | null;
  /** Voice-inbox task states for the owner-clearance arm. null = read
 *  failure: "not resolved" for a row, but a held alert whose owner is
 *  missing stays held for up to 2 h (HELD_OWNER_UNREADABLE_MS).
 *  Default: `voiceInboxTaskStates`. */
  taskStates?: (taskIds: readonly string[]) => ReadonlyMap<string, { state: string }> | null;
  /** Task ids whose owner turn `orchestration-turn-close` closed because the
   *  background work died: a `done` turn in this set is NOT handled. Default:
   *  the `closed` ids of `~/.pa/orchestration-turn-close-state.json` (read
   *  tolerantly; a read failure is an empty set). */
  machineClosed?: () => ReadonlySet<string>;
}

export async function runAsyncEscalationRouter(
  nowMs: number,
  deps: AsyncEscalationRouterDeps = {},
): Promise<MaintenanceJobResult> {
  const statePath = deps.statePath?.() ?? escalationStatePath();
  const alertsPath = deps.alertsPath?.() ?? infraAlertsPath();
  const adoptPath = deps.adoptPath?.() ?? laneAdoptionStatePath();
  const retentionMs = deps.retentionMs ?? ESCALATION_DEDUP_RETENTION_MS;
  const read = deps.readLiveAsyncWork ?? defaultReadLiveAsyncWork;
  const launchesPath = deps.launchesPath?.() ?? routerLaneLaunchesPath();
  const readLaunchesFn = deps.readLaunches ?? ((p: string) => defaultReadLaunches(p));
  const readStatusText =
    deps.readStatusText ??
    ((path: string): string | null => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return null;
      }
    });
  const taskStatesFn =
    deps.taskStates ??
    ((ids: readonly string[]): ReadonlyMap<string, { state: string }> | null => {
      try {
        return voiceInboxTaskStates(ids) as ReadonlyMap<string, { state: string }>;
      } catch {
        return null;
      }
    });

  // --- step 1: the dedup store, pruned (§5.4) ------------------------------
  const stored = readEscalationDedup(statePath);
  // Held keys are exempt from the age prune: every pass judges and ends them
  // (kept, refreshed, or turned into a row), so age alone must never forget
  // an alert the registry can no longer rebuild.
  const { entries, pruned } = pruneEscalationDedup(
    stored.entries,
    nowMs,
    retentionMs,
    (key) => key.startsWith(HELD_KEY_PREFIX),
  );
  // A corrupt store is rewritten from the pruned map: it holds routing
  // timestamps only, so the cost of losing it is one duplicate attention row.
  let dirty = stored.corrupt || pruned.length > 0;

  // --- step 1a: the adoption store (WP-I) ----------------------------------
  // Latest line per laneId wins; the map doubles as the unbound arm's dedup
  // AND the escalation arm's adopted-turn binding. Tolerant read, never throws.
  let adoptions: Map<string, LaneAdoptionEntry>;
  try {
    adoptions = readLaneAdoptions(adoptPath);
  } catch {
    adoptions = new Map();
  }

  // --- step 1b: the attention store, pruned (no-junk-threads) --------------
  const storedAlerts = readInfraAlerts(alertsPath);
  const prunedAlerts = pruneInfraAlerts(storedAlerts, nowMs, retentionMs);
  const alerts = prunedAlerts.entries;
  let alertsDirty = prunedAlerts.pruned.length > 0;

  // --- step 2: the registry (§5.2 step 1) ---------------------------------
  let rows: AsyncWorkRowLike[];
  try {
    rows = await read(nowMs);
  } catch (err) {
    log('warn', MODULE, 'async-work registry read failed; nothing routed this pass', {
      error: err instanceof Error ? err.message : String(err),
    });
    rows = [];
    if (dirty) persist(statePath, entries);
    return { touched: 0, detail: { error: 'registry-unreadable', stateFile: statePath } };
  }

  // --- step 3: select + dedup + record (§5.2 steps 2–4; 2026-11-17: every
  // candidate is RECORDED on the attention feed — none is delivered) ---------
  const candidates = selectEscalations(rows);
  const attentionKeys: string[] = [];
  const suppressedKeys: string[] = [];
  const resolvedKeys: string[] = [];
  const heldKeys: string[] = [];
  const clearedKeys: string[] = [];

  // The 2026-12-17 clearing inputs, read ONCE per pass. Every read failure
  // = "not resolved" — a row never disappears on a blind pass. `launches`
  // is null on corrupt; `taskStates` is null on any ledger failure (never
  // 'held' on a blind read either — an owner only ever HELDS on real state).
  let launches: Record<string, LaneLaunchRecordLike> | null = null;
  try {
    launches = readLaunchesFn(launchesPath);
  } catch {
    launches = null;
  }
  const statusCache = new Map<string, LaneStatusInfo>();
  const laneInfo = (laneId: string): LaneStatusInfo => {
    const cached = statusCache.get(laneId);
    if (cached !== undefined) return cached;
    const rec = launches?.[laneId];
    const info =
      rec !== undefined && rec !== null && typeof rec === 'object'
        ? laneStatusSlice(rec, readStatusText)
        : { lines: null, failedBriefs: [] };
    statusCache.set(laneId, info);
    return info;
  };

  const ownerIds = new Set<string>();
  for (const c of candidates) {
    // Adopted-turn binding is resolved before the owner read (same order the
    // old code filled candidate.taskId before the row build).
    if (!c.taskId) {
      const adopted = adoptions.get(c.laneId);
      if (adopted !== undefined && ORIGIN_TASK_RE.test(adopted.taskId)) {
        c.taskId = adopted.taskId;
      }
    }
    if (c.taskId) ownerIds.add(c.taskId);
  }
  for (const a of Object.values(alerts)) {
    if (a.taskId) ownerIds.add(a.taskId);
  }
  // A held alert's owner was known when it was held and the key is the only
  // memory left once the registry forgets the run: read it with the rest.
  for (const key of Object.keys(entries)) {
    const held = parseHeldKey(key);
    if (held !== null && held.taskId !== null) ownerIds.add(held.taskId);
  }
  let taskStates: ReadonlyMap<string, { state: string }> | null = null;
  try {
    taskStates = taskStatesFn([...ownerIds]);
  } catch {
    taskStates = null;
  }

  // Machine-closed owner turns: a `done` turn orchestration-turn-close closed is
  // NOT handled (the background work died). Read once, tolerantly.
  const machineClosedFn =
    deps.machineClosed ??
    ((): ReadonlySet<string> => {
      try {
        return new Set(Object.keys(readCloseState(orchestrationCloseStatePath()).closed));
      } catch {
        return new Set<string>();
      }
    });
  let machineClosed: ReadonlySet<string>;
  try {
    machineClosed = machineClosedFn();
  } catch {
    machineClosed = new Set();
  }

  // The held-alert memory helpers: one `held|…` key per lane+brief in the
  // dedup file, re-stamped only past HELD_REFRESH_MS (see HELD_KEY_PREFIX).
  const heldKeysFor = (laneId: string, brief: string): string[] =>
    Object.keys(entries).filter((k) => {
      const held = parseHeldKey(k);
      return held !== null && held.laneId === laneId && held.brief === brief;
    });
  const rememberHeld = (laneId: string, brief: string, taskId: string | null): void => {
    const key = heldKeyFor(laneId, brief, taskId);
    if (key === null) return;
    for (const other of heldKeysFor(laneId, brief)) {
      if (other === key) continue;
      delete entries[other];
      dirty = true;
    }
    const prevMs = Date.parse(entries[key] ?? '');
    if (!Number.isFinite(prevMs) || nowMs - prevMs >= HELD_REFRESH_MS) {
      entries[key] = new Date(nowMs).toISOString();
      dirty = true;
    }
  };
  const forgetHeld = (laneId: string, brief: string): void => {
    for (const key of heldKeysFor(laneId, brief)) {
      delete entries[key];
      dirty = true;
    }
  };
  /** The newest held memory for lane+brief: its stamp and the owner it named. */
  const heldMemoryOf = (
    laneId: string,
    brief: string,
  ): { ms: number; taskId: string | null } | null => {
    let newest: { ms: number; taskId: string | null } | null = null;
    for (const key of heldKeysFor(laneId, brief)) {
      const ms = Date.parse(entries[key] ?? '');
      if (!Number.isFinite(ms)) continue;
      if (newest === null || ms > newest.ms) {
        newest = { ms, taskId: parseHeldKey(key)?.taskId ?? null };
      }
    }
    return newest;
  };
  /** Every known owner id is absent from the ledger answer (or there is no
   *  answer): for a held alert that means the read failed, never that the
   *  owner is gone. */
  const ownerUnreadable = (...taskIds: Array<string | null>): boolean => {
    const ids = taskIds.filter((id): id is string => id !== null && id !== '');
    if (ids.length === 0) return false;
    return ids.every((id) => taskStates === null || !taskStates.has(id));
  };

  /** One alert's clearance: 'resolved' (a later run ended the row's own failed
   *  brief, or its owner task finished), 'held' (a live owner is handling it
   *  — shown nowhere, remembered under a held key) or 'none' (still open).
   *  Identical for a live candidate and a stored row. The later-run rule only
   *  judges the row's OWN brief: when it is non-empty and not among the
   *  lane's failed briefs, another brief's END proves nothing. */
  const clearanceOf = (
    laneId: string,
    brief: string,
    taskId: string | null,
  ): 'resolved' | 'held' | 'none' => {
    const info = laneInfo(laneId);
    if (brief === '' || info.failedBriefs.includes(brief)) {
      if (resolvedByLaterRun(laneId, info, launches, readStatusText)) return 'resolved';
    }
    return ownerClearance(taskId, taskStates, machineClosed);
  };

  // Stored escalation rows clear themselves FIRST (the watchdog's own
  // `lane-watchdog:*` family is never judged here — it owns its rows).
  for (const key of Object.keys(alerts)) {
    if (key.startsWith('lane-watchdog:')) continue;
    const rec = alerts[key]!;
    const laneId = rec.laneId !== '' ? rec.laneId : (key.split(':')[0] ?? key);
    const clearance = clearanceOf(laneId, rec.brief, rec.taskId);
    if (clearance === 'none') continue;
    delete alerts[key];
    alertsDirty = true;
    clearedKeys.push(key);
    if (clearance === 'held') {
      heldKeys.push(key);
      // Out of sight but not forgotten: the registry drops it after 2 h.
      rememberHeld(laneId, rec.brief, rec.taskId);
    } else {
      resolvedKeys.push(key);
    }
    // Either way the dedup entry goes: a held alert must come back when its
    // owner fails, and a resolved one is judged again every pass.
    if (entries[key] !== undefined) {
      delete entries[key];
      dirty = true;
    }
  }

  /** Write one attention row for a judged-open escalation + its dedup entry. */
  const recordAttention = (candidate: EscalationCandidate): void => {
    const key = dedupKeyFor(candidate);
    // No-junk-threads (2026-10-29) + the 2026-11-17 operator directive: an
    // escalation is orchestrator-facing machine-speak and NEVER mints an
    // inbox card — bound or unbound. Every candidate writes the SAME
    // attention-store record (the System surface's Attention feed; the
    // client's notification diff keeps failures loud) carrying the SAME
    // plain-language text, plus the ref/task pointers. A malformed task id
    // rides the record as the investigate pointer. The orchestrating session
    // is woken by its own completion watch on the lane, not by a card.
    const info = laneInfo(candidate.laneId);
    const built = buildEscalationDelivery(
      candidate,
      escalationReason(info, candidate.brief !== '' ? [candidate.brief] : []),
    );
    alerts[key] = {
      key,
      subject: built.subject,
      body: built.body,
      refId: escalationRefId(candidate),
      laneId: candidate.laneId,
      brief: candidate.brief,
      taskId: candidate.taskId,
      at: new Date(nowMs).toISOString(),
    };
    alertsDirty = true;
    // Recorded, not delivered (§5.2 step 5's spirit): one entry per escalation.
    entries[key] = new Date(nowMs).toISOString();
    dirty = true;
    attentionKeys.push(key);
  };

  for (const candidate of candidates) {
    // WP-I: an ADOPTED run's terminal outcome carries the adopted turn as its
    // trace pointer — the candidate itself has no task id (an unbound lane's
    // failed note), but the adoption store names its turn, and that vi- id
    // lands in the attention record's `taskId`. The escalation dedup keying
    // is untouched. The candidate's OWN binding always wins: a lane adopted
    // in an earlier unbound run that relaunched BOUND keeps its new turn,
    // never the stale adopted one. (Filled above already for the owner read.)
    const key = dedupKeyFor(candidate);
    const clearance = clearanceOf(candidate.laneId, candidate.brief, candidate.taskId);
    if (clearance === 'held') {
      // Shown nowhere, but remembered: if the owner fails later, the alert
      // must come back.
      if (!heldKeys.includes(key)) heldKeys.push(key);
      rememberHeld(candidate.laneId, candidate.brief, candidate.taskId);
      if (entries[key] !== undefined) {
        delete entries[key];
        dirty = true;
      }
      continue;
    }
    // Owner missing from the ledger answer: for a candidate that has a held
    // memory this is a READ FAILURE, not a failed owner. Keep it held (no row,
    // key kept, stamp NOT refreshed) until the 2 h bound; then judge it.
    if (clearance === 'none') {
      const remembered = heldMemoryOf(candidate.laneId, candidate.brief);
      if (
        remembered !== null &&
        nowMs - remembered.ms < HELD_OWNER_UNREADABLE_MS &&
        ownerUnreadable(candidate.taskId, remembered.taskId)
      ) {
        if (!heldKeys.includes(key)) heldKeys.push(key);
        continue;
      }
    }
    // Judged not held: any remembered held alert for this lane+brief is done.
    forgetHeld(candidate.laneId, candidate.brief);
    if (clearance === 'resolved') {
      // No dedup entry: resolution is judged again on every pass, and a stale
      // entry would suppress the next real escalation of the same brief.
      if (!resolvedKeys.includes(key)) resolvedKeys.push(key);
      if (entries[key] !== undefined) {
        delete entries[key];
        dirty = true;
      }
      continue;
    }
    if (isSuppressed(entries, candidate)) {
      suppressedKeys.push(key);
      continue;
    }
    recordAttention(candidate);
  }

  // --- step 3a: remembered held alerts (no live candidate left) ------------
  // The registry forgets a run after 2 h; a held key outlives it. Rebuild
  // each remembered alert with no live candidate this pass and judge it like
  // any other: still held -> keep; resolved -> drop the key, no row; none ->
  // write the row + the normal dedup entry, drop the key.
  const livePairs = new Set(candidates.map((c) => `${c.laneId}|${c.brief}`));
  const judgedPairs = new Set<string>();
  const heldRebuilt: string[] = [];
  for (const key of Object.keys(entries)) {
    const held = parseHeldKey(key);
    if (held === null) continue;
    const pair = `${held.laneId}|${held.brief}`;
    if (livePairs.has(pair) || judgedPairs.has(pair)) continue;
    judgedPairs.add(pair);
    const rebuilt: EscalationCandidate = {
      laneId: held.laneId,
      brief: held.brief,
      taskId: held.taskId,
      state: 'escalated',
      lastTransitionAt: '',
      live: false,
    };
    const clearance = clearanceOf(rebuilt.laneId, rebuilt.brief, rebuilt.taskId);
    if (clearance === 'held') {
      rememberHeld(rebuilt.laneId, rebuilt.brief, rebuilt.taskId);
      continue;
    }
    // Same read-failure rule as the live loop: a missing owner keeps the key
    // (stamp untouched) up to 2 h, then the row is written so a broken ledger
    // cannot hide the alert forever.
    const heldMs = Date.parse(entries[key] ?? '');
    if (
      clearance === 'none' &&
      ownerUnreadable(rebuilt.taskId) &&
      Number.isFinite(heldMs) &&
      nowMs - heldMs < HELD_OWNER_UNREADABLE_MS
    ) {
      continue;
    }
    delete entries[key];
    dirty = true;
    heldRebuilt.push(key);
    // The same suppression as the live loop: a lane's per-brief and
    // lane-terminal copies share one row, whatever the key order.
    if (clearance === 'none' && !isSuppressed(entries, rebuilt)) recordAttention(rebuilt);
  }

  // --- step 3b: the unbound-run adoption arm (WP-I; silent bookkeeper,
  // 2026-11-11) -------------------------------------------------------------
  // Record once per RUN (laneId + started-token witness) in the adoption store
  // with an EMPTY task id. NO delivery of any kind: the System surface's
  // Activity feed already observes every lane run and the Attention feed
  // carries failures — the minted card was machine-speak in the inbox, and
  // born `done`, it rejected the lane's own progress posts.
  const unboundRuns = selectUnboundRuns(rows, nowMs);
  const adoptedKeys: string[] = [];
  const adoptSuppressed: string[] = [];
  for (const unbound of unboundRuns) {
    const prev = adoptions.get(unbound.laneId);
    if (prev !== undefined) {
      if (!isNewRunForAdoption(prev.startedAt, unbound.lastStartedAt)) {
        adoptSuppressed.push(unbound.laneId);
        continue;
      }
    }
    const entry: LaneAdoptionEntry = {
      laneId: unbound.laneId,
      taskId: '',
      conversation: ADOPTION_INBOX_CONVERSATION,
      startedAt: unbound.lastStartedAt ?? '',
      adoptedAt: new Date(nowMs).toISOString(),
      refId: adoptionRefId(unbound),
    };
    try {
      appendLaneAdoption(adoptPath, entry);
    } catch (err) {
      log('warn', MODULE, 'failed to append the adoption store', {
        laneId: unbound.laneId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    adoptions.set(unbound.laneId, entry);
    log('info', MODULE, 'unbound run recorded — no inbox card (System surface observes it)', {
      laneId: unbound.laneId,
      refId: entry.refId,
    });
    adoptedKeys.push(unbound.laneId);
  }

  // --- step 4: persist ----------------------------------------------------
  const stateWritten = dirty ? persist(statePath, entries) : false;
  const alertsWritten = alertsDirty ? persistAlerts(alertsPath, alerts) : false;

  return {
    // "Touched" counts what the pass ACTED on: rows recorded and rows cleared.
    touched: attentionKeys.length + clearedKeys.length,
    detail: {
      lanes: rows.length,
      candidates: candidates.length,
      attentionDelivered: attentionKeys,
      suppressed: suppressedKeys,
      resolved: resolvedKeys.length,
      resolvedKeys,
      held: heldKeys.length,
      heldKeys,
      heldRebuilt,
      cleared: clearedKeys,
      pruned,
      stateFile: statePath,
      stateWritten,
      corruptState: stored.corrupt,
      alertsFile: alertsPath,
      alertsWritten,
      alertsPruned: prunedAlerts.pruned,
      ...(adoptedKeys.length > 0 ? { adopted: adoptedKeys } : {}),
      ...(adoptSuppressed.length > 0 ? { adoptSuppressed } : {}),
      adoptFile: adoptPath,
      launchesFile: launchesPath,
    },
  };
}

/** Best-effort persist of the attention store — mirrors `persist`'s contract:
 *  a write failure is logged, never thrown into the maintenance runner. */
function persistAlerts(alertsPath: string, entries: Record<string, InfraAlertRecord>): boolean {
  try {
    writeInfraAlerts(alertsPath, entries);
    return true;
  } catch (err) {
    log('warn', MODULE, 'failed to write the infra-alerts store', {
      path: alertsPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** Best-effort persist — a write failure is logged, never thrown into the
 *  maintenance runner (the next pass re-reads the old file and re-records at
 *  worst one attention row). */
function persist(statePath: string, entries: Record<string, string>): boolean {
  try {
    writeEscalationDedup(statePath, entries);
    return true;
  } catch (err) {
    log('warn', MODULE, 'failed to write the dedup state file', {
      path: statePath,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export const asyncEscalationRouterJob: MaintenanceJob = {
  name: 'async-escalation-router',
  host: 'pa',
  everyMs: JOB_EVERY_MS,
  description:
    'Escalation router for detached free-stack lanes (async-work-visibility WP-4, SPEC §5): every minute, read the ' +
    'async-work registry (readLiveAsyncWork over ~/.pa/observations/*.jsonl) and turn each escalated lane into a ' +
    'REAL delivery — the lane is a shell loop and can only write ESCALATE to its own lane.status, so nothing else ' +
    'would ever surface it. Routes state:failed rows (the lane sub-token in note decides: escalate routes, halt does ' +
    'not) and the lane-terminal state:escalated row written at QUEUE DONE after any ESCALATE — the terminal copy is ' +
    'the one that survives the run, since the registry aggregates one row per lane with its newest state token. ' +
    'Dedup is ~/.pa/async-escalation-router-state.json, one entry per (lane, brief) routing ATTEMPT pruned past 24 h ' +
    'by this job; a re-escalation inside the window is a no-op and past it is a new routing. EVERY escalation — ' +
    'bound or unbound — lands on the System surface attention feed via ~/.pa/infra-alerts.json, with the ' +
    'task/conversation pointer in the record (no-junk-threads 2026-10-29; operator directive 2026-11-17, ' +
    'vi-3eff01c82e5a: escalations are orchestrator-facing machine-speak and NEVER mint an inbox card — the ' +
    'orchestrating session is woken by its own completion watch on the lane, not by a card). It never delivers ' +
    'anywhere and never writes the ledger. WP-I (2026-11-05; silent since ' +
    '2026-11-11) adds the unbound-run arm: a started/running registry row whose note carries no tt-/vi- task id ' +
    'is recorded ONCE per run (dedup keyed laneId + the newest started-token witness; a strictly newer witness is ' +
    'a relaunched run) in ~/.pa/lane-adoption.jsonl with an EMPTY task id and makes NO operator delivery — the ' +
    "System surface's Activity feed already observes every lane run and its Attention feed carries failures; the " +
    'append keeps the per-run dedup and supersedes stale turn bindings from the 2026-11-05..10 card era, so ' +
    'lane.sh/lane-v2.sh never route progress into a dead turn. Observability only: the run is never killed or blocked. ' +
    '2026-12-17 (operator directive, intent vi-b0cef5174361): escalation rows clear themselves — every pass each ' +
    'candidate AND stored escalation row is judged against lane-launches.json + the lanes’ status files + the ' +
    'vi ledger: resolved by a later run (same briefs dir, END from a private log dir with no later HALT), resolved ' +
    'by its owner (done/cancelled; a machine-closed turn is not handled), or held by a live owner (shown nowhere, ' +
    'remembered past the 2 h registry window in the dedup file and exempt from the 24 h prune, so it returns if ' +
    'the owner fails; a held owner missing from the ledger answer keeps it held for 2 h, then the row is ' +
    'written). Every other read failure = not resolved: the row stays. Text is plain English; the lane id rides ' +
    'a Reference line. ' +
    'Non-destructive, sheddable.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runAsyncEscalationRouter(ctx.now, {});
  },
};
