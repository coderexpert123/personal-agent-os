/**
 * live-mode-review — about two minutes after one of the operator's own live mode
 * sessions ended, start a turn in the day's one review conversation (a new one
 * when that stays busy past BUSY_MOST_MS). The turn
 * follows projects/voice-inbox/docs/live-mode-review.md.
 *
 * The switch is <PA_HOME>/live-mode/review.json ({topic, since}); without it the
 * job does nothing. State: <PA_HOME>/live-mode/review-state.json.
 *
 * Every start is counted against the day in the state BEFORE it is made, so a
 * start that fails, throws after the turn began or is cut off by a crash cannot
 * repeat without end. The runner's failure ladder does not bound that: any
 * 'busy' or 'waiting' pass in between resets it.
 */

import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { paHome } from '../../../paths.js';
import { writeFileAtomic } from '../../atomic-write.js';
import { log } from '../../log.js';
import { deliverFollowUp } from '../../operator-follow-up.js';
import { validateTaskPrompt } from '../../topic-tasks.js';
import { voiceInboxConversationIdle } from '../../voice-inbox-ledger.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const MODULE = 'live-mode-review';
const TAIL_BYTES = 8 * 1024 * 1024;
const QUIET_SESSION_MS = 15 * 60_000;
const SETTLE_MS = 2 * 60_000;
/** Longest wait on a busy day's conversation, from the end of the oldest waiting session. */
const BUSY_MOST_MS = 10 * 60_000;
const MAX_SESSIONS_PER_TURN = 12;
const MAX_TURNS_PER_DAY = 10;
/** After this many failed starts in a row the day's conversation is given up for a new one. */
const MAX_THREAD_FAILURES = 2;
const REVIEWED_KEPT = 200;
const HEARD_NOTHING_MIN_SECONDS = 5;
const TOPIC_RE = /^0_\d+$/;
/** A log value that goes into a prompt: nothing but a plain id is let through. */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CONVERSATION_ID_RE = /^vi-[0-9a-f]{12}$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PROMPT_HEAD =
  'Review live mode conversations. First read projects/voice-inbox/docs/live-mode-review.md in the framework repo and follow it. Sessions: ';

export interface LiveLogRow {
  at?: unknown;
  session?: unknown;
  kind?: unknown;
  mic?: unknown;
  route?: unknown;
  seq?: unknown;
  seconds?: unknown;
  sound?: unknown;
}

export interface LiveSession {
  id: string;
  /** Time of the first and newest row, ms. */
  start: number;
  end: number;
  /** The operator's own: spoken, or live mode heard nothing for a while. */
  operator: boolean;
}

export interface LiveModeReviewDeps {
  followUpFn?: typeof deliverFollowUp;
  idleFn?: (conversationId: string) => boolean;
}

interface ReviewState {
  until: string;
  reviewed: string[];
  day: string;
  conversation: string;
  /** Starts tried that day, failed ones included. */
  turns: number;
  /** Failed starts in a row on `conversation`. */
  failures?: number;
  /** Raised when the next new card must differ from a refused or given-up one: it goes into the prompt, past the card door's duplicate guard. */
  attempt?: number;
  /** The day the daily-limit warning was logged. */
  limitWarnedDay?: string;
}

function groupSessions(rows: LiveLogRow[], now: number): { ended: LiveSession[]; open: number } {
  const groups = new Map<string, Array<{ at: number; row: LiveLogRow }>>();
  for (const row of rows) {
    if (typeof row?.session !== 'string' || !SESSION_ID_RE.test(row.session) || typeof row.at !== 'string') continue;
    const at = Date.parse(row.at);
    if (!Number.isFinite(at)) continue;
    let group = groups.get(row.session);
    if (!group) groups.set(row.session, (group = []));
    group.push({ at, row });
  }
  const ended: LiveSession[] = [];
  let open = 0;
  for (const [id, group] of groups) {
    group.sort((a, b) => a.at - b.at);
    const start = group[0].at;
    const end = group[group.length - 1].at;
    const noise = group.find((g) => g.row.kind === 'noise')?.row;
    if (!noise && now - end <= QUIET_SESSION_MS) {
      open++;
      continue;
    }
    // Rows are stamped when the reply is made, so a slow typed test can be logged after what was
    // said next: the piece heard first (lowest seq) decides.
    const said = group.filter((g) => g.row.kind === 'utterance').map((g) => g.row);
    const first = said.reduce<LiveLogRow | undefined>(
      (a, b) => (a === undefined || (typeof a.seq === 'number' && typeof b.seq === 'number' && b.seq < a.seq) ? b : a),
      undefined);
    // A typed start is also the operator's once they speak a request; room talk and remarks are 'ignore'.
    const spoken = (row: LiveLogRow): boolean => typeof row.mic === 'string' && row.mic !== '';
    const operator = first
      ? spoken(first) || said.some((row) => spoken(row) && typeof row.route === 'string' && row.route !== '' && row.route !== 'ignore')
      : Boolean(noise?.sound) && Number(noise?.seconds) >= HEARD_NOTHING_MIN_SECONDS;
    ended.push({ id, start, end, operator });
  }
  ended.sort((a, b) => a.end - b.end);
  return { ended, open };
}

/** The sessions of these rows that have ended, oldest end first. */
export function endedSessions(rows: LiveLogRow[], now: number): LiveSession[] {
  return groupSessions(rows, now).ended;
}

/** The last TAIL_BYTES of the log as rows; broken lines are skipped. null: no log yet. */
function readLogTail(path: string): LiveLogRow[] | null {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    const size = fstatSync(fd).size;
    const from = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - from);
    const read = readSync(fd, buffer, 0, buffer.length, from);
    const lines = buffer.toString('utf8', 0, read).split('\n');
    if (from > 0) lines.shift();
    const rows: LiveLogRow[] = [];
    for (const line of lines) {
      try {
        const row: unknown = JSON.parse(line);
        if (row && typeof row === 'object') rows.push(row as LiveLogRow);
      } catch {
        /* a half-written or broken line */
      }
    }
    return rows;
  } finally {
    closeSync(fd);
  }
}

function readSwitch(path: string): { topic: string; sinceMs: number } | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { topic?: unknown; since?: unknown };
    const sinceMs = typeof parsed.since === 'string' ? Date.parse(parsed.since) : NaN;
    // Without a readable `since` there is no floor: off, never "review everything".
    if (typeof parsed.topic !== 'string' || !TOPIC_RE.test(parsed.topic) || !Number.isFinite(sinceMs)) return null;
    return { topic: parsed.topic, sinceMs };
  } catch {
    return null;
  }
}

/** undefined: no state yet. null: there is one and it cannot be trusted. */
function readState(path: string): ReviewState | null | undefined {
  try {
    const s = JSON.parse(readFileSync(path, 'utf8')) as ReviewState;
    const ok =
      s !== null && typeof s === 'object' &&
      typeof s.until === 'string' && Number.isFinite(Date.parse(s.until)) &&
      Array.isArray(s.reviewed) && s.reviewed.every((id) => typeof id === 'string') &&
      typeof s.day === 'string' && typeof s.conversation === 'string' && Number.isFinite(s.turns);
    return ok ? s : null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
  }
}

function localDay(ms: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

function localTime(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** One line within the task-prompt limit: the ids when they fit, else the time range. */
function buildPrompt(sessions: LiveSession[], attempt: number): string {
  const tail = attempt > 0 ? ` (try ${attempt + 1})` : '';
  const withIds = `${PROMPT_HEAD}${sessions.map((s) => s.id).join(' ')}.${tail}`;
  if (validateTaskPrompt(withIds).ok) return withIds;
  const from = new Date(Math.min(...sessions.map((s) => s.start))).toISOString();
  const to = new Date(Math.max(...sessions.map((s) => s.end))).toISOString();
  return `${PROMPT_HEAD}all of the operator from ${from} to ${to}.${tail}`;
}

function triggerSummaryFor(sessions: LiveSession[]): string {
  const starts = sessions.map((s) => s.start);
  return sessions.length === 1
    ? `Looking over your live mode conversation at ${localTime(starts[0])}`
    : `Looking over ${sessions.length} live mode conversations, ${localTime(Math.min(...starts))} to ${localTime(Math.max(...starts))}`;
}

export async function runLiveModeReview(
  ctx: MaintenanceJobContext,
  deps: LiveModeReviewDeps = {}
): Promise<MaintenanceJobResult> {
  const now = ctx.now;
  const home = paHome();
  const config = readSwitch(join(home, 'live-mode', 'review.json'));
  if (!config) return { touched: 0, detail: { skipped: 'off' } };

  const statePath = join(home, 'live-mode', 'review-state.json');
  const stored = readState(statePath);
  if (stored === null) {
    log('warn', MODULE, 'state file cannot be read; doing nothing', { path: statePath });
    return { touched: 0, detail: { skipped: 'bad-state' } };
  }
  const state: ReviewState = stored ?? {
    until: new Date(config.sinceMs).toISOString(),
    reviewed: [],
    day: '',
    conversation: '',
    turns: 0,
  };
  const save = (next: ReviewState): Promise<void> => writeFileAtomic(statePath, JSON.stringify(next, null, 2));

  const rows = readLogTail(join(home, 'voice-inbox', 'live-mode', 'log.jsonl'));
  if (!rows) return { touched: 0 };
  const { ended, open } = groupSessions(rows, now);
  // People switch live mode off and on again: wait for the whole stretch to be over.
  const newestEnd = ended.length ? ended[ended.length - 1].end : 0;
  if (open > 0 || now - newestEnd < SETTLE_MS) return { touched: 0, detail: { skipped: 'waiting' } };

  const floor = Math.max(config.sinceMs, Date.parse(state.until));
  const done = new Set(state.reviewed);
  const fresh = ended.filter((s) => s.end > floor && !done.has(s.id));
  const waiting = fresh.filter((s) => s.operator);
  const leftOut = fresh.filter((s) => !s.operator);

  /** `reviewed` gets the handled ids; `until` moves to their end but never past a session still waiting. */
  const handled = (sessions: LiveSession[], stillWaiting: LiveSession[]): ReviewState => {
    const reach = Math.max(...sessions.map((s) => s.end));
    const cap = stillWaiting.length ? Math.min(...stillWaiting.map((s) => s.end)) - 1 : reach;
    return {
      ...state,
      until: new Date(Math.max(Date.parse(state.until), Math.min(reach, cap))).toISOString(),
      reviewed: [...state.reviewed, ...sessions.map((s) => s.id)].slice(-REVIEWED_KEPT),
    };
  };

  if (waiting.length === 0) {
    if (leftOut.length) await save(handled(leftOut, []));
    return { touched: 0 };
  }

  const day = localDay(now);
  const sameDay = state.day === day;
  const turns = sameDay ? state.turns : 0;
  let thread = sameDay && CONVERSATION_ID_RE.test(state.conversation) ? state.conversation : undefined;

  if (turns >= MAX_TURNS_PER_DAY) {
    if (state.limitWarnedDay !== day) {
      log('warn', MODULE, 'daily limit of review turns reached; sessions wait for tomorrow', { limit: MAX_TURNS_PER_DAY });
      await save({ ...state, limitWarnedDay: day });
    }
    return { touched: 0, detail: { skipped: 'daily-limit' } };
  }
  if (thread && !(deps.idleFn ?? voiceInboxConversationIdle)(thread)) {
    if (now - waiting[0].end < BUSY_MOST_MS) return { touched: 0, detail: { skipped: 'busy' } };
    // Busy for hours must not mean no review: start a new conversation, which becomes the day's one.
    thread = undefined;
  }

  const taken = waiting.slice(0, MAX_SESSIONS_PER_TURN);
  const rest = waiting.slice(MAX_SESSIONS_PER_TURN);
  const today = new Date(now);
  const attempt = state.attempt ?? 0;

  // Counted before it is made; no start at all when this cannot be written.
  const reserved: ReviewState = {
    ...state,
    day,
    conversation: thread ?? '',
    turns: turns + 1,
    failures: thread ? state.failures ?? 0 : 0,
  };
  await save(reserved);

  let status = 'threw';
  let conversationId = '';
  try {
    const result = await (deps.followUpFn ?? deliverFollowUp)({
      key: config.topic,
      title: `Live mode improvements, ${today.getDate()} ${MONTHS[today.getMonth()]}`,
      prompt: buildPrompt(taken, attempt),
      createdBy: 'skill:live-mode-review',
      mode: 'run',
      triggerSummary: triggerSummaryFor(taken),
      quiet: true,
      ...(thread ? { originTask: thread } : {}),
    });
    status = result.status;
    if (result.status === 'started' || result.status === 'turn-failed') conversationId = result.conversationId;
    else if (result.status === 'deduped') conversationId = result.delivery.taskId ?? '';
  } catch (err) {
    log('warn', MODULE, 'the follow-up threw', { error: String(err) });
  }

  if (status === 'started') {
    // Taken ids last, so the cap on `reviewed` drops them last.
    const next = handled([...leftOut, ...taken], rest);
    await save({ ...reserved, until: next.until, reviewed: next.reviewed, conversation: conversationId, failures: 0, attempt: 0 });
    return { touched: taken.length, detail: { conversation: conversationId } };
  }

  if (thread) {
    // A conversation that keeps refusing is forgotten; the next attempt makes a new one.
    const failures = (reserved.failures ?? 0) + 1;
    await save(
      failures >= MAX_THREAD_FAILURES
        ? { ...reserved, conversation: '', failures: 0, attempt: attempt + 1 }
        : { ...reserved, failures }
    );
  } else if (status === 'turn-failed' || status === 'deduped') {
    // The card exists: keep its conversation so the retry does not make a second one.
    // Unknown conversation: change the next prompt, or the duplicate guard refuses it all day.
    await save(conversationId ? { ...reserved, conversation: conversationId } : { ...reserved, attempt: attempt + 1 });
  }
  log('warn', MODULE, 'the review turn was not started', { status, conversation: conversationId });
  throw new Error(`live mode review: the turn was not started (${status})`);
}

export const liveModeReviewJob: MaintenanceJob = {
  name: 'live-mode-review',
  host: 'pa',
  everyMs: 60_000,
  description:
    "Starts a turn in the day's review conversation after the operator's live mode session ends (switch: live-mode/review.json under PA home; off without it).",
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runLiveModeReview(ctx);
  },
};
