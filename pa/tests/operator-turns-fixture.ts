/** A voice-inbox ledger holding operator messages, for the analyzers that read them. NOT a test file. */
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import Database from 'better-sqlite3';

export interface FixtureTurn { role?: string; text: string; timestamp: string; message_id?: string; source?: string; tenant?: string; origin?: string; signInCard?: boolean; }

let seq = 0;

/** Inserts the `user` turns as operator app requests. Writes a start mark in the past unless `mark` is false. */
export function seedOperatorTurns(paHome: string, turns: FixtureTurn[], opts: { mark?: string | false } = {}): void {
  mkdirSync(join(paHome, 'voice-inbox'), { recursive: true });
  const db = new Database(join(paHome, 'voice-inbox', 'ledger.sqlite'));
  db.exec(`CREATE TABLE IF NOT EXISTS tenants (tenant_id TEXT PRIMARY KEY, role TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, source TEXT NOT NULL, request_text TEXT NOT NULL, routed_to TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events (task_id TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL);
    INSERT OR IGNORE INTO tenants VALUES ('default', 'operator'), ('family', 'member');`);
  for (const t of turns) {
    if ((t.role ?? 'user') !== 'user') continue;
    const id = t.message_id ?? `vi-turn${String(seq++).padStart(6, '0')}`;
    db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?)').run(id, t.tenant ?? 'default', t.source ?? 'text', t.text, '0_5', t.timestamp);
    db.prepare("INSERT INTO events VALUES (?, 'task.received', ?)").run(id, JSON.stringify(t.origin ? { origin: t.origin } : {}));
    if (t.signInCard) db.prepare("INSERT INTO events VALUES (?, 'task.progress', ?)").run(id, JSON.stringify({ step: 'auth' }));
  }
  db.close();
  if (opts.mark !== false) writeFileSync(join(paHome, 'operator-turns-start.json'), JSON.stringify({ since: opts.mark ?? '1970-01-01T00:00:00.000Z' }));
}
