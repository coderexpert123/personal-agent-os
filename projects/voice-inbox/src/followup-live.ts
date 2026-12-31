/**
 * Live delivery of a follow-up (2026-12-31): the message goes to the running
 * helper between two of its steps, and the run is stopped only when that did
 * not work. Pure decisions and the text; the mailbox itself is pa's
 * lib/live-inbox.ts, the state changes are followup-engine.ts.
 */

import type { FollowupUrgency } from './followups.js';

/** How long a correction may stay unread before the run is stopped for it. */
export const LIVE_WAIT_MS = 30_000;
/** How long a read one may stay without any work after it. Longer: a healthy
 *  helper is silent for minutes in a long command or while it thinks. */
export const LIVE_READ_WAIT_MS = 180_000;

/** The followups.live_json column. No uuid = the run was already finishing and
 *  took nothing. */
export interface LiveDelivery {
  dispatch: string;
  uuid?: string;
  at: string;
}

export type LiveSendResult = { status: 'sent'; uuid: string; at: string } | { status: 'closed' } | { status: 'unsupported' };

export interface FollowupLiveDeps {
  /** The off-switch, read on every use. */
  enabled: () => boolean;
  /** Whether this run takes a message now. */
  supports: (dispatchId: string) => boolean;
  send: (dispatchId: string, msg: { id: string; text: string }) => LiveSendResult;
  /** pa's oneTurnContract: how the tasks of one turn are closed together. */
  contract: (taskIds: readonly string[]) => string;
}

/** Goes with a sent message: the helper may have written its closing command
 *  already, and task_complete.py refuses a close that does not name it. */
export function liveCloseLine(taskId: string): string {
  return `This arrived while you were working: the command that closes the turn must name it with --covers ${taskId}, also when you wrote that command before.`;
}

export function parseLive(raw: string | null | undefined): LiveDelivery | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<LiveDelivery>;
    if (typeof v.dispatch !== 'string' || typeof v.at !== 'string') return null;
    return { dispatch: v.dispatch, at: v.at, ...(typeof v.uuid === 'string' ? { uuid: v.uuid } : {}) };
  } catch {
    return null;
  }
}

interface LiveItem { takenRunSeq?: number; liveRead?: string; liveActed?: string }

/** Read by the run on the record, and no work since: it may be stuck. */
export function readNotActed(item: LiveItem | undefined, runSeq: number): boolean {
  return item !== undefined && item.takenRunSeq === runSeq && item.liveRead !== undefined && item.liveActed === undefined;
}

/** What a redirect does next on a running record. */
export function liveStep(i: {
  urgency: FollowupUrgency | null;
  item: LiveItem;
  runSeq: number;
  dispatchId: string;
  live: LiveDelivery | null;
  nowMs: number;
}): 'send' | 'wait' | 'delivered' | 'stop' {
  const over = (since: string, limitMs: number): boolean => i.nowMs - Date.parse(since) >= limitMs;
  if (i.item.takenRunSeq !== undefined) {
    if (i.urgency === 'add' || !readNotActed(i.item, i.runSeq)) return 'delivered';
    return over(i.item.liveRead!, LIVE_READ_WAIT_MS) ? 'stop' : 'wait';
  }
  if (i.urgency === 'stop') return 'stop';
  if (i.live === null || i.live.dispatch !== i.dispatchId) return 'send';
  if (i.urgency === 'add') return 'wait'; // the end of the run delivers it
  return over(i.live.at, LIVE_WAIT_MS) ? 'stop' : 'wait';
}
