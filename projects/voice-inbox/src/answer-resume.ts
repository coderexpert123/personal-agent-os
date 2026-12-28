/**
 * Answer-and-resume core (AI-220 auth broker Phase A, C2/C6 of the build
 * spec): the ONE place that records an answer to an input request AND
 * resumes the worker waiting on it. Before this module, `answerHandler`
 * (routes.ts) wrote the answer straight through `answerInputRequest` with no
 * resume signal — the AI-221 bug. Every caller that resolves an input
 * request (the JSON answer handler, `pollOauthResolutions`, the auth
 * callback, and `pa auth answer`) must call `answerAndResume` instead of
 * `answerInputRequest` directly, or the bug reappears on that path.
 *
 * The resume signal is a `kind:"steer"` route-queue entry (no new key, no
 * new verb — C8): it fires only when the task has somewhere to steer (D4) —
 * a parseable `routed_to` topic. WP-2 (2026-09-22): `worker_resource` is NOT
 * part of the gate — `steerIntoWork` needs only `routed_to` +
 * `steer_conversation` (it re-resolves the lane from the ledger and injects
 * queue-mode immediately), so the old `worker_resource`-empty skip was a
 * total answer loss whenever the resource had been cleared. A standing
 * auth task (no routed_to) still queues nothing; `pa auth wait` is its
 * consumer instead.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { answerInputRequest, getInputRequest, TERMINAL_TASK_STATES, type InputRequestRow, type TaskRow } from './ledger.js';
import { answerPointerRequestIds, appendRouteEntry, buildAnswerPointerText } from './bridge-writer.js';
import { INPUT_LIMITS } from './contracts.js';
import { openSqliteDb } from './sqlite-driver.js';
import { splitTopicKey, voiceInboxDir } from './config.js';

// pa/dist is required lazily, as in bridge-writer.ts.
const paRequire = createRequire(import.meta.url);

/** pa's app log, so every caller of the resume is covered and `pa ref` can see it. */
function logResumeLost(taskId: string, requestId: string, cause: string): void {
  try {
    const { log } = paRequire('../../../pa/dist/src/lib/log.js') as typeof import('../../../pa/dist/src/lib/log.js');
    log('warn', 'auth-broker', 'answer recorded but the waiting task was not resumed',
      { requestId, taskId, reason: 'append-failed', cause });
  } catch {
    console.error(`[answer-resume] answer recorded but the resume was not queued: task ${taskId} request ${requestId} (${cause})`);
  }
}

/** Answer turns (operator, 2026-12-09): each answer and each question is
 *  clipped to this many chars before it reaches the routing ask. */
export const ANSWER_ROUTING_TEXT_MAX = INPUT_LIMITS.PROMPT_MAX;
/** At most this many pointers of one turn are read. */
export const ANSWER_TURN_MAX_REQUESTS = 3;
/** What the routing ask reads for a file answer — never its path or bytes. */
export const UPLOADED_FILE_WORDS = 'the operator uploaded a file';

export type AnswerTurn =
  | { kind: 'auth'; requestIds: string[] }
  | { kind: 'answer'; requestIds: string[]; leadText: string };

export function answerTurnPaths(dir: string = voiceInboxDir()): { ledgerPath: string; answersDir: string } {
  return { ledgerPath: join(dir, 'ledger.sqlite'), answersDir: join(dir, 'answers') };
}

const clipForRouting = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, ANSWER_ROUTING_TEXT_MAX);

interface AnswerTurnRow {
  request_id: string;
  task_id: string;
  tenant_id: string;
  kind: string;
  prompt: string;
  status: string;
  answer_pointer: string | null;
}

/** What the routing ask reads for one answered request, or undefined to skip the row. */
function answerWords(row: AnswerTurnRow, answersDir: string): string | undefined {
  if (row.kind === 'file') return UPLOADED_FILE_WORDS;
  const pointer = row.answer_pointer;
  if (typeof pointer !== 'string' || pointer === '') return undefined;
  if (!resolve(pointer).startsWith(resolve(answersDir) + sep)) return undefined;
  const raw = readFileSync(pointer, 'utf8');
  let words: string;
  if (row.kind === 'confirm') {
    const v = raw.trim();
    if (v === 'true') words = 'yes';
    else if (v === 'false') words = 'no';
    else return undefined;
  } else if (row.kind === 'form') {
    const parsed = JSON.parse(raw) as { steps?: unknown; files?: unknown };
    const parts: string[] = [];
    const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
    if (isObj(parsed.steps)) {
      for (const [id, v] of Object.entries(parsed.steps)) parts.push(`${id}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    }
    if (isObj(parsed.files) && Object.keys(parsed.files).length > 0) parts.push(UPLOADED_FILE_WORDS);
    words = parts.join('; ');
  } else {
    words = raw;
  }
  const clipped = clipForRouting(words);
  return clipped === '' ? undefined : clipped;
}

/** Reads the answers this turn's own text points at (§1). Never throws. */
export function readAnswerTurn(
  turnText: string,
  heldTaskIds: readonly string[],
  paths: { ledgerPath: string; answersDir: string },
): AnswerTurn | undefined {
  let db: Database.Database | undefined;
  try {
    const ids = answerPointerRequestIds(turnText, ANSWER_TURN_MAX_REQUESTS);
    if (ids.length === 0) return undefined;
    const held = new Set(heldTaskIds);
    db = openSqliteDb(paths.ledgerPath, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    const valid: AnswerTurnRow[] = [];
    for (const id of ids) {
      const row = db.prepare(
        'SELECT request_id, task_id, tenant_id, kind, prompt, status, answer_pointer FROM input_requests WHERE request_id = ?',
      ).get(id) as AnswerTurnRow | undefined;
      if (row === undefined || row.status !== 'answered' || !held.has(row.task_id)) continue;
      const newest = db.prepare(
        'SELECT request_id FROM input_requests WHERE task_id = ? AND tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      ).get(row.task_id, row.tenant_id) as { request_id: string } | undefined;
      if (newest?.request_id !== row.request_id) continue;
      const task = db.prepare('SELECT state FROM tasks WHERE task_id = ? AND tenant_id = ?').get(row.task_id, row.tenant_id) as
        | { state: string }
        | undefined;
      if (task === undefined || TERMINAL_TASK_STATES.has(task.state) || task.state === 'awaiting_input') continue;
      valid.push(row);
    }
    if (valid.length === 0) return undefined;
    if (valid.some((r) => r.kind === 'secret' || r.kind === 'oauth')) {
      return { kind: 'auth', requestIds: valid.map((r) => r.request_id) };
    }
    const kept: Array<{ id: string; answer: string; question: string }> = [];
    for (const row of valid) {
      let answer: string | undefined;
      try {
        answer = answerWords(row, paths.answersDir);
      } catch {
        answer = undefined; // an unreadable or unparseable answer skips its row
      }
      if (answer === undefined) continue;
      kept.push({ id: row.request_id, answer, question: clipForRouting(row.prompt) });
    }
    if (kept.length === 0) return undefined;
    return {
      kind: 'answer',
      requestIds: kept.map((k) => k.id),
      leadText:
        kept.map((k) => `The operator answered: ${k.answer}\nThe question was: ${k.question}`).join('\n') +
        '\nThe original request follows.',
    };
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
}

/** The value either arrived inline (a JSON/text answer) or already lives at
 * a pointer path (a file upload, or a non-secret oauth completion marker). */
export type AnswerInput = { kind: 'value'; value: string } | { kind: 'pointer'; pointer: string };

/** Try-again wave (2026-11-08): the labels of pa-core's CLOSE_RESUME_EXHAUSTED_OPTIONS and the two instruction
 *  notes that ride the steer text for them. VERBATIM twins of pa/src/lib/lane-engine/close-resume.ts (this module
 *  stays pa-free at import time; pin: answer-resume-exhausted.test.ts compares them to the pa constants). The
 *  Try-again note is also the executor's signal to re-dispatch on a different hop. */
export const EXHAUSTED_TRY_AGAIN_LABEL = 'Try again';
export const EXHAUSTED_ANSWER_NOW_LABEL = 'Answer with what you have';
export const TRY_AGAIN_NOTE =
  'The operator chose "Try again": that is an instruction to retry the work, not the answer to the task. Do the work again and finish with task_complete.py. Never report "Try again" as the result. A different helper may be picking this up, so rely on the task text and the work log.';
export const ANSWER_NOW_NOTE =
  'The operator chose "Answer with what you have": that is an instruction, not the answer to the task. Write the best answer you can from what has been found so far, say plainly what is missing, and close with task_complete.py. Never report "Answer with what you have" as the result.';

/** The instruction note for an answered exhausted-ask (a choice ask offering both labels), else ''. */
export function exhaustedAnswerNote(request: InputRequestRow, answer: AnswerInput): string {
  if (request.kind !== 'choice' || answer.kind !== 'value') return '';
  try {
    const options = (JSON.parse(request.params_json) as { options?: unknown }).options;
    if (!Array.isArray(options)) return '';
    if (!options.includes(EXHAUSTED_TRY_AGAIN_LABEL) || !options.includes(EXHAUSTED_ANSWER_NOW_LABEL)) return '';
  } catch {
    return '';
  }
  const v = answer.value.trim();
  if (v === EXHAUSTED_TRY_AGAIN_LABEL) return TRY_AGAIN_NOTE;
  if (v === EXHAUSTED_ANSWER_NOW_LABEL) return ANSWER_NOW_NOTE;
  return '';
}

/** Audit-fix wave AF-06 (race 11): the wait before answerAndResume's ONE
 *  retry of a steer append that lost the route-queue lock to another process
 *  (route_task.py holding it on a starved disk). */
export const ANSWER_RESUME_RETRY_DELAY_MS = 2_000;

/** proper-lockfile's refusal after its own retry budget: the lock was never
 *  taken, so nothing was appended and a retry cannot duplicate the resume. */
function isRouteQueueLockBusy(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ELOCKED';
}

export interface AnswerResumeDeps {
  routeQueuePath: string;
  answersDir: string;
  /** Optional structural dep (AI-246 v2 WP-J): when it reports the operator
   *  has driven the live page, the steer text warns the resuming worker to
   *  re-check real page state before acting on the blocker it asked about. */
  inputStore?: { lastInputAt(taskId: string): number | null };
  /** Record the answer but leave the resume to the caller (voice-answer.ts
   *  queues it once a recording's words are in the answer file). */
  holdResume?: boolean;
}

export interface AnswerResumeResult {
  request: InputRequestRow;
  task: TaskRow;
  steer_queued: boolean;
  steer_skipped_reason?: 'no-routed-to' | 'append-failed' | 'held';
}

/**
 * Answer an input request and, when the task has a live worker to resume,
 * queue exactly one steer route-queue entry carrying the answer pointer
 * (§3.6 of the build spec). Never throws on the steer append — a failure
 * there degrades to `steer_skipped_reason: 'append-failed'` because the
 * answer itself must still land even if the resume signal cannot.
 * A lock-busy append is retried once after ANSWER_RESUME_RETRY_DELAY_MS; a
 * failure that remains is written to pa's app log (audit-fix wave AF-06).
 */
export async function answerAndResume(
  db: Database.Database,
  tenantId: string,
  taskId: string,
  requestId: string,
  answer: AnswerInput,
  deps: AnswerResumeDeps
): Promise<AnswerResumeResult> {
  let answerPointer: string;
  if (answer.kind === 'value') {
    const dir = join(deps.answersDir, taskId);
    answerPointer = join(dir, `${requestId}.txt`);
    // A closed question gets no file (a late code must not stay on disk);
    // answerInputRequest below refuses it.
    if (getInputRequest(db, tenantId, taskId, requestId)?.status === 'pending') {
      mkdirSync(dir, { recursive: true });
      // The value lives ONLY here; the ledger stores the pointer (§4).
      writeFileSync(answerPointer, answer.value, { encoding: 'utf8', mode: 0o600 });
    }
  } else {
    answerPointer = answer.pointer;
  }

  const { request, task } = answerInputRequest(db, tenantId, taskId, requestId, { answerPointer });

  if (deps.holdResume === true) return { request, task, steer_queued: false, steer_skipped_reason: 'held' };
  return queueAnswerResume(request, task, answerPointer, exhaustedAnswerNote(request, answer), deps);
}

/** The lane a pwa worker runs in, from its resource ("pwa-0_0-th908" -> "0_0"), else undefined. */
export function laneOfPwaResource(resource: string | null | undefined): string | undefined {
  const m = typeof resource === 'string' ? /^pwa-(-?\d+_\d+)(?:-th\d+)?$/.exec(resource) : null;
  return m ? m[1] : undefined;
}

/** Queue the one steer entry that resumes the worker on a recorded answer. Never throws. */
export async function queueAnswerResume(
  request: InputRequestRow,
  task: TaskRow,
  answerPointer: string,
  exhaustedNote: string,
  deps: AnswerResumeDeps
): Promise<AnswerResumeResult> {
  const { request_id: requestId, task_id: taskId } = request;
  let steer_queued = false;
  let steer_skipped_reason: AnswerResumeResult['steer_skipped_reason'];

  // A follow-up folded into a running turn (redirect) never gets a routed_to of its own,
  // only the worker it joined: its card's answer resumes that worker's lane. Without
  // this an answer was recorded and nothing woke (operator, 18 Dec 2026, 5 minutes stuck).
  const lane = task.routed_to || laneOfPwaResource(task.worker_resource);
  const topic = lane ? splitTopicKey(lane) : undefined;
  if (!topic) {
    steer_skipped_reason = 'no-routed-to';
    console.warn(`[answer-resume] answer recorded with no lane to resume: task ${task.task_id} request ${requestId}`);
  } else {
    try {
      const operatorInputAt = deps.inputStore?.lastInputAt(taskId);
      const takeoverNote =
        operatorInputAt !== null && operatorInputAt !== undefined
          ? ` The operator took over the live page at ${new Date(operatorInputAt).toISOString()} — re-check the actual page state before continuing; they may have already acted on the blocker.`
          : '';
      const entry = {
        taskId: task.task_id,
        tenantId: task.tenant_id,
        chatId: topic.chatId,
        threadId: topic.threadId,
        text:
          `[Voice inbox task ${task.task_id}] ` +
          `${buildAnswerPointerText({ requestId, answerPointer })} ` +
          (exhaustedNote !== '' ? `${exhaustedNote} ` : '') +
          `Continue the task from where it paused, then finish with task_complete.py.` +
          // The run that waited in its own turn (`pa auth wait`) has this answer already; a code works once.
          (request.kind === 'secret'
            ? ' If a pa auth wait already gave you this answer, it is used: do not enter it again and do not ask for another one.'
            : '') +
          takeoverNote,
        kind: 'steer' as const,
        // Phase B (B-D13): an answer is its own mode — the drain never folds,
        // redirects or records an outcome for it. Both steer realizers still
        // deliver every non-'interrupt' mode exactly as 'queue'.
        steerMode: 'answer' as const,
        steerConversation: task.conversation_id,
      };
      try {
        await appendRouteEntry(deps.routeQueuePath, entry);
      } catch (err) {
        if (!isRouteQueueLockBusy(err)) throw err;
        await new Promise((resolve) => setTimeout(resolve, ANSWER_RESUME_RETRY_DELAY_MS));
        await appendRouteEntry(deps.routeQueuePath, entry);
      }
      steer_queued = true;
    } catch (err) {
      steer_skipped_reason = 'append-failed';
      // The answer is recorded, but nothing resumes the worker until the
      // fallback replays the task (20 to 25 minutes): say so at error level.
      const cause =
        typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : err instanceof Error ? err.message : String(err);
      logResumeLost(task.task_id, requestId, cause);
    }
  }

  return { request, task, steer_queued, steer_skipped_reason };
}
