/**
 * A flag on one answer (operator, 2026-12-23, vi-839cd72465a9): was its model
 * and thinking level too heavy, about right or too light, and how the answer
 * should have been. Saving one starts no work, unlike the feedback turn. One JSON
 * line per save in PA_HOME/answer-flags.jsonl; the newest line of a task counts
 * and an empty one takes the flag back. The routing brain reads the file
 * (pa/src/lib/model-router/answer-flags.ts owns the reader and the shape).
 */

import { appendFileSync, readFileSync } from 'node:fs';
import type { TaskRow } from './ledger.js';

export const FLAG_NOTE_MAX = 2000;
const ASKED_MAX = 1000;
const FITS = ['heavy', 'right', 'light'];

export interface FlagView { fit: string | null; note: string }

/** The request body, or what is wrong with it. */
export function parseFlag(body: Record<string, unknown>): FlagView | string {
  const fit = body['fit'] ?? null;
  const note = body['note'] ?? '';
  if (fit !== null && (typeof fit !== 'string' || !FITS.includes(fit))) return 'fit must be heavy, right, light or null';
  if (typeof note !== 'string' || note.length > FLAG_NOTE_MAX) return `note must be text of at most ${FLAG_NOTE_MAX} characters`;
  return { fit: fit as string | null, note: note.trim() };
}

export function readFlag(path: string, taskId: string): FlagView {
  try {
    for (const line of readFileSync(path, 'utf8').split('\n').reverse()) {
      if (!line.includes(taskId)) continue;
      try {
        const f = JSON.parse(line) as { task?: string; fit?: string; note?: string };
        if (f.task === taskId) return { fit: f.fit ?? null, note: f.note ?? '' };
      } catch { /* torn line */ }
    }
  } catch { /* nothing flagged yet */ }
  return { fit: null, note: '' };
}

export function saveFlag(path: string, task: TaskRow, flag: FlagView): void {
  appendFileSync(path, JSON.stringify({
    at: new Date().toISOString(), task: task.task_id, conversation: task.conversation_id, asked_at: task.created_at,
    asked: task.request_text.slice(0, ASKED_MAX),
    ...(task.worker_cli ? { cli: task.worker_cli } : {}),
    ...(task.worker_model ? { model: task.worker_model } : {}),
    ...(task.worker_effort ? { effort: task.worker_effort } : {}),
    ...(flag.fit !== null ? { fit: flag.fit } : {}),
    ...(flag.note !== '' ? { note: flag.note } : {}),
  }) + '\n', { encoding: 'utf8', mode: 0o600 });
}
