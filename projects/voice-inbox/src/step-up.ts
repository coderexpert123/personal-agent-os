/**
 * In-turn step up (operator, 2026-12-18, vi-63317cb50b8e): the request a
 * running worker leaves with scripts/step_up.py when it judges its turn needs a
 * stronger model or more thinking. One JSON file per task under
 * `<voice-inbox dir>/step-up/<task_id>.json`; the adapter's done arm takes it
 * (reads and deletes) and queues the hand-up as the record's next turn
 * (pa close-resume.ts armStepUp). A request older than STEP_UP_REQUEST_MAX_AGE_MS
 * is dropped unread: it belongs to a run that already ended some other way.
 */

import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export const STEP_UP_DIR = 'step-up';
export const STEP_UP_REQUEST_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export interface StepUpRequest {
  taskId: string;
  reason: string;
  notes?: string;
  from?: string;
  at: string;
}

const TASK_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function parse(raw: string, taskId: string): StepUpRequest | undefined {
  const v = JSON.parse(raw) as Record<string, unknown>;
  if (v === null || typeof v !== 'object') return undefined;
  const reason = typeof v.reason === 'string' ? v.reason.trim() : '';
  const at = typeof v.at === 'string' ? v.at : '';
  if (reason === '' || !Number.isFinite(Date.parse(at))) return undefined;
  return {
    taskId,
    reason,
    at,
    ...(typeof v.notes === 'string' && v.notes.trim() !== '' ? { notes: v.notes } : {}),
    ...(typeof v.from === 'string' && v.from.trim() !== '' ? { from: v.from } : {}),
  };
}

/**
 * Take the newest live request among `taskIds` and delete every request file
 * of those tasks (a taken request never fires twice). Never throws; no request
 * = undefined.
 */
export function takeStepUpRequest(taskIds: readonly string[], voiceInboxDir: string, now: number = Date.now()): StepUpRequest | undefined {
  const dir = join(voiceInboxDir, STEP_UP_DIR);
  let names: Set<string>;
  try {
    names = new Set(readdirSync(dir));
  } catch {
    return undefined;
  }
  let best: StepUpRequest | undefined;
  for (const id of taskIds) {
    if (!TASK_ID_RE.test(id) || !names.has(`${id}.json`)) continue;
    const path = join(dir, `${id}.json`);
    try {
      const req = parse(readFileSync(path, 'utf8'), id);
      const age = req ? now - Date.parse(req.at) : Infinity;
      if (req && age >= -60_000 && age <= STEP_UP_REQUEST_MAX_AGE_MS && (!best || Date.parse(req.at) > Date.parse(best.at))) best = req;
    } catch {
      /* unreadable or torn: dropped below */
    }
    try {
      rmSync(path, { force: true });
    } catch {
      /* best-effort */
    }
  }
  return best;
}
