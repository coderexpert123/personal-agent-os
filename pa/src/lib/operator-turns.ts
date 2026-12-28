/**
 * What the operator said in the app, for the analyzers that learn from it (`pa learn`, the draft
 * validator, the nightly feedback pass). Read from the voice-inbox ledger; automatic cards, sign-in
 * cards, skill cards and other family members' requests are not the operator speaking.
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { paHome } from '../paths.js';
import { redactSecrets } from './redact.js';
import { openSqliteDb } from './sqlite-driver.js';
import { voiceInboxLedgerPath } from './voice-inbox-ledger.js';

export interface OperatorTurn { role: 'user'; text: string; timestamp: string; message_id: string; thread_id?: number }

/** Nothing said before the first read is ever handed out, so that run does not work through a backlog. */
function startMark(): string {
  const path = join(paHome(), 'operator-turns-start.json');
  try {
    writeFileSync(path, JSON.stringify({ since: new Date().toISOString() }), { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  try {
    const { since } = JSON.parse(readFileSync(path, 'utf8')) as { since: string };
    if (Number.isFinite(Date.parse(since))) return since;
  } catch { /* cut off by a crash, or another run is writing it right now */ }
  // The file is written once, so its own date is the start it was meant to hold.
  return statSync(path).mtime.toISOString();
}

/** Turns strictly after `after` (and after the start mark), oldest first. No ledger reads as none. */
export function readOperatorTurns(after: string): OperatorTurn[] {
  const ledger = voiceInboxLedgerPath();
  if (!existsSync(ledger)) return [];
  const mark = startMark();
  const db = openSqliteDb(ledger, { readonly: true, fileMustExist: true });
  try {
    db.pragma('busy_timeout = 3000');
    const rows = db.prepare(`
      SELECT t.task_id, t.request_text, t.routed_to, t.created_at FROM tasks t
       WHERE t.source IN ('voice','text') AND t.created_at > ?
         AND t.tenant_id IN (SELECT tenant_id FROM tenants WHERE role = 'operator')
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.task_id = t.task_id AND e.kind = 'task.received'
                          AND json_extract(e.payload_json, '$.origin') IS NOT NULL)
         -- 'auth' is the step the sign-in broker writes on the card it makes itself.
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.task_id = t.task_id AND e.kind = 'task.progress'
                          AND json_extract(e.payload_json, '$.step') = 'auth')
       ORDER BY t.created_at, t.task_id
    `).all(after > mark ? after : mark) as Array<{ task_id: string; request_text: string; routed_to: string | null; created_at: string }>;
    return rows.filter((r) => r.request_text.trim() !== '').map((r) => {
      const thread = /_(\d+)$/.exec(r.routed_to ?? '')?.[1];
      return { role: 'user', text: redactSecrets(r.request_text) as string, timestamp: r.created_at, message_id: r.task_id, ...(thread ? { thread_id: Number(thread) } : {}) };
    });
  } finally {
    db.close();
  }
}
