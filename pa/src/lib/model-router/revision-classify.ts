/**
 * Answer versions (operator, 2026-12-25, vi-05f584e47363): does a message sent
 * after a finished answer ask for THAT answer to be different (it then makes a
 * new version in its place), or is it a turn of its own? One quick choice over
 * the last request, the last answer and the new message. A wrong "revise" hides
 * an answer the operator still wants, so any doubt is a new turn.
 */
import type Database from 'better-sqlite3';
import type { TypeSafeChoiceAnswer, TypeSafeRequest } from '../typesafe-client.js';
import { VOICE_INBOX_TERMINAL_STATES } from '../voice-inbox-ledger.js';
import { quickChoice, type QuickDeps } from './quick-ask.js';

export const REVISION_QUESTION_ID = 'answer_version';
export const REVISION_MIN_CONFIDENCE = 0.75;
/** Placement waits for this answer; past it the message is a new turn. */
export const REVISION_BUDGET_MS = 12_000;
/** A message longer than this is a brief of its own, not a tweak. */
const MESSAGE_MAX = 1_200;

export interface RevisionEvidence { message: string; lastRequest: string; lastAnswer: string }

/** The operator's own say already on the task: a task id, null (its own message), or undefined (no say).
 *  A machine-written turn (task.received carries an `origin`) is always its own message. */
export function operatorRevisionPick(db: Database.Database, taskId: string): string | null | undefined {
  const rows = db.prepare(
    `SELECT payload_json FROM events WHERE task_id = ? AND payload_json LIKE '%"revises"%' ORDER BY event_id DESC`
  ).all(taskId) as Array<{ payload_json: string }>;
  for (const row of rows) {
    try {
      const link = (JSON.parse(row.payload_json) as { revises?: { task_id?: unknown } }).revises;
      if (link && typeof link === 'object') return typeof link.task_id === 'string' ? link.task_id : null;
    } catch { /* not ours */ }
  }
  const received = db.prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.received' ORDER BY event_id DESC LIMIT 1")
    .get(taskId) as { payload_json: string } | undefined;
  return received !== undefined && /"origin"\s*:/.test(received.payload_json) ? null : undefined;
}

/** The finished answer right before this message, or undefined when there is none to change: other work is
 *  live, the last turn did not finish with an answer, or it is a card the operator never asked for. */
export function answerBefore(
  db: Database.Database,
  row: { task_id: string; tenant_id: string; conversation_id: string },
): { taskId: string; request: string; answer: string } | undefined {
  const others = db.prepare(
    `SELECT t.task_id, t.source, t.state, t.request_text, t.result_summary,
            (SELECT e.payload_json FROM events e WHERE e.task_id = t.task_id AND e.kind = 'task.completed' ORDER BY e.event_id DESC LIMIT 1) AS closed
     FROM tasks t WHERE t.tenant_id = ? AND t.conversation_id = ? AND t.task_id != ?
     ORDER BY t.created_at DESC, t.task_id DESC`
  ).all(row.tenant_id, row.conversation_id, row.task_id) as Array<{
    task_id: string; source: string; state: string; request_text: string; result_summary: string | null; closed: string | null;
  }>;
  if (others.some((t) => !VOICE_INBOX_TERMINAL_STATES.has(t.state))) return undefined;
  const closedOf = (t: { closed: string | null }): Record<string, unknown> => {
    try { return JSON.parse(t.closed ?? '{}') as Record<string, unknown>; } catch { return {}; }
  };
  const newest = others.find((t) => closedOf(t)['glance'] !== true);
  if (!newest) return undefined;
  const host = closedOf(newest)['answered_in'];
  const turn = others.find((t) => t.task_id === host) ?? newest;
  const answer = (turn.result_summary ?? '').trim();
  if (turn.state !== 'done' || turn.source === 'skill' || answer === '') return undefined;
  return { taskId: turn.task_id, request: turn.request_text, answer };
}

const cap = (text: string, max: number): string => (text.trim().length <= max ? text.trim() : `${text.trim().slice(0, max - 1)}…`);

export function buildRevisionRequest(ev: RevisionEvidence): TypeSafeRequest {
  return {
    state: {
      last_request: cap(ev.lastRequest, 800),
      last_answer: cap(ev.lastAnswer, 2_000),
      new_message: cap(ev.message, MESSAGE_MAX),
    },
    questions: {
      [REVISION_QUESTION_ID]: {
        type: 'choice',
        instructions:
          'An assistant answered STATE.last_request with STATE.last_answer. The person then sent STATE.new_message. ' +
          'Decide whether the new message wants that same answer written differently, so the new version can take its place on screen, or is a turn of its own. ' +
          'Test: once the new message is dealt with, would the person still want to see the old answer? If yes, or if you are torn, choose new_turn. ' +
          'When the last answer reports work that was done (something built, fixed, changed, sent or booked), a message about that work is new_turn.',
        criteria: {
          revise: {
            what: 'Asks for the last answer itself to be different: shorter, longer, simpler, another format, tone or language, an item added to or taken out of it, a detail of the original request corrected or changed so the same answer must be redone, or simply to try again.',
            not_for: 'A further question about the answer; acting on the answer; anything about work that was carried out.',
            examples: ['make it shorter', 'as a table please', 'I meant Pune, not Mumbai', 'add the prices too', 'less formal', 'assume a budget of 20k instead', 'try again, this missed the point'],
          },
          new_turn: {
            what: 'Anything else: a follow-up question, the next step, an approval, using or sending the answer, a new subject, a problem report, a change to something that was built or done, thanks.',
            not_for: 'A request whose only outcome is another version of the last answer.',
            examples: ['why is that?', 'yes, go ahead', 'send it to Asha', 'what about the second option?', 'the button is still broken', 'move the button to the left', 'also check the other report', 'thanks'],
          },
        },
      },
    },
  };
}

/** True only on a confident "revise". Never throws. */
export async function wantsNewVersion(ev: RevisionEvidence, deps: QuickDeps = {}): Promise<boolean> {
  if (ev.message.trim() === '' || ev.message.trim().length > MESSAGE_MAX) return false;
  try {
    const res = await quickChoice(buildRevisionRequest(ev), { purpose: 'answer-version', budgetMs: REVISION_BUDGET_MS }, deps);
    if (!res.ok) return false;
    const a = res.answers[REVISION_QUESTION_ID] as TypeSafeChoiceAnswer | undefined;
    return a?.type === 'choice' && a.choice === 'revise' && (a.confidence ?? 0) >= REVISION_MIN_CONFIDENCE;
  } catch {
    return false;
  }
}
