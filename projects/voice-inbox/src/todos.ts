/**
 * Tenant-scoped personal to-do store (schema v27, 2026-11-25; v33 adds a note
 * and a conversation link, 2026-12-16). A to-do carries at most ONE of the two:
 * a tap opens the linked conversation, or else the to-do with its note.
 *
 * Sole TS reader and writer of the `todos` table; receives the ledger
 * database handle from routes (never opens SQLite directly). Every query
 * scopes by `tenant_id` so cross-tenant reads or mutations never leak rows.
 */

import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { deletedConversationSql } from './ledger.js';

export const TODO_TEXT_MAX = 500;
export const TODO_MAX = 200;
/** What fits on two lines of a phone row. A limit only where an assistant
 *  writes (twin: scripts/todos.py TODO_SHORT_MAX); in the app it is guidance. */
export const TODO_SHORT_MAX = 50;
export const TODO_NOTE_MAX = 2000;

export interface TodoItem {
  id: string;
  text: string;
  done: boolean;
  createdAt: string;
  updatedAt: string;
  /** v33: longer detail, shown when the to-do is opened; null = none. */
  note: string | null;
  /** v37: calendar day YYYY-MM-DD or null. */
  dueDate: string | null;
  /** v38: the operator's own sort key for an undated row; null = created order. */
  position: number | null;
  /** v38: an undated row kept at the end of the open list. */
  lowPriority: boolean;
  /** v33: the conversation a tap opens; null = an ordinary to-do. */
  conversationId: string | null;
  /** That conversation's current title, shown small under the to-do. */
  conversationTitle: string | null;
}

export class TodoError extends Error {
  constructor(
    public readonly status: 400 | 404,
    message: string,
  ) {
    super(message);
    this.name = 'TodoError';
  }
}

interface TodoRow {
  id: string;
  text: string;
  done: number;
  created_at: string;
  updated_at: string;
  due_date: string | null;
  position: number | null;
  low_priority: number;
  note: string | null;
  conversation_id: string | null;
  conversation_title: string | null;
}

const TODO_COLUMNS = `id, text, done, created_at, updated_at, due_date, position, low_priority, note, conversation_id,
  (SELECT m.title FROM conversation_meta m WHERE m.conversation_id = todos.conversation_id AND m.tenant_id = todos.tenant_id) AS conversation_title`;

function toTodoItem(row: TodoRow): TodoItem {
  return {
    id: row.id,
    text: row.text,
    done: Boolean(row.done),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    note: row.note ?? null,
    dueDate: row.due_date ?? null,
    position: row.position ?? null,
    lowPriority: Boolean(row.low_priority),
    conversationId: row.conversation_id ?? null,
    conversationTitle: row.conversation_title ?? null,
  };
}

/** Trimmed note, or null for an absent/blank one. */
function validateTodoNote(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new TodoError(400, 'note must be a string');
  const trimmed = raw.trim();
  if (trimmed.length > TODO_NOTE_MAX) {
    throw new TodoError(400, `note must be at most ${TODO_NOTE_MAX} characters`);
  }
  return trimmed || null;
}

/** A real calendar day as YYYY-MM-DD; null and "" mean no date. The one check
 *  for create and update (twin: scripts/todos.py _parse_due_date). */
function validateDueDate(raw: unknown): string | null {
  if (raw === null || raw === '') return null;
  if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) && !raw.startsWith('0000')) {
    const day = new Date(`${raw}T00:00:00Z`);
    // 2027-02-30 either fails to parse or rolls over into March.
    if (!Number.isNaN(day.getTime()) && day.toISOString().startsWith(raw)) return raw;
  }
  throw new TodoError(400, 'due_date must be a real calendar day as YYYY-MM-DD, or null');
}

function validateTodoText(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new TodoError(400, 'text must be a string');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new TodoError(400, 'text must not be empty');
  }
  if (trimmed.length > TODO_TEXT_MAX) {
    throw new TodoError(400, `text must be at most ${TODO_TEXT_MAX} characters`);
  }
  return trimmed;
}

/** Lists all to-dos belonging to `tenantId`, oldest first. One linked to a
 *  deleted conversation (v34) is left out and returns with it. */
export function listTodos(db: Database.Database, tenantId: string): TodoItem[] {
  const rows = db
    .prepare(
      `SELECT ${TODO_COLUMNS} FROM todos WHERE tenant_id = ? AND NOT ${deletedConversationSql('todos')} ORDER BY created_at ASC, rowid ASC`,
    )
    .all(tenantId) as TodoRow[];
  return rows.map(toTodoItem);
}

/** Conversation id -> epoch-ms of its OPEN linked to-do (the newest). While one
 *  stands, the ask it was made from is parked on the to-do list, so the
 *  conversation reads Waiting instead of Needs You (ledger.ts). */
export function openTodoTimes(db: Database.Database, tenantId: string): Map<string, number> {
  const rows = db
    .prepare(
      'SELECT conversation_id, MAX(created_at) AS at FROM todos WHERE tenant_id = ? AND done = 0 AND conversation_id IS NOT NULL GROUP BY conversation_id',
    )
    .all(tenantId) as Array<{ conversation_id: string; at: string }>;
  return new Map(rows.map((r) => [r.conversation_id, Date.parse(r.at)]));
}

export interface LinkedTodoChange {
  change: 'updated' | 'removed';
  /** The new words, or the words of the to-do that went. */
  text: string;
}

/**
 * The operator read a newer answer in a conversation that stands on their
 * to-do list: the open to-do takes the step that answer leaves, or goes when it
 * leaves none. Only a turn asked AFTER the to-do was made counts, so a to-do
 * the assistant adds during a turn survives that turn's own answer. Re-dating
 * the to-do is what puts the conversation back behind it (openTodoTimes).
 * Returns null when there is nothing to change. Runs in the caller's transaction.
 */
export function followLinkedTodo(
  db: Database.Database,
  tenantId: string,
  conversationId: string,
  askedAt: string,
  nextStep: string | null,
  now: Date,
): LinkedTodoChange | null {
  const open = db
    .prepare(
      'SELECT id, text, created_at FROM todos WHERE tenant_id = ? AND conversation_id = ? AND done = 0 ORDER BY created_at DESC LIMIT 1',
    )
    .get(tenantId, conversationId) as { id: string; text: string; created_at: string } | undefined;
  if (!open || Date.parse(askedAt) <= Date.parse(open.created_at)) return null;
  if (nextStep === null) {
    deleteTodo(db, tenantId, open.id);
    return { change: 'removed', text: open.text };
  }
  const text = nextStep.trim().replace(/\s+/g, ' ');
  const iso = now.toISOString();
  db.prepare('UPDATE todos SET text = ?, created_at = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
    .run(text, iso, iso, tenantId, open.id);
  return text === open.text ? null : { change: 'updated', text };
}

/** What a worker is told about the conversation's open to-do, so a step that
 *  still stands is named again instead of lost. Python twin: route_task.py
 *  read_linked_todo_note. '' = no open to-do. */
export function linkedTodoPromptNote(db: Database.Database, tenantId: string, conversationId: string): string {
  let row: { text: string } | undefined;
  try {
    row = db
      .prepare(
        'SELECT text FROM todos WHERE tenant_id = ? AND conversation_id = ? AND done = 0 ORDER BY created_at DESC LIMIT 1',
      )
      .get(tenantId, conversationId) as { text: string } | undefined;
  } catch {
    return ''; // a prompt is never lost to an unreadable to-do list
  }
  if (!row) return '';
  return `\n## Linked to-do\nThis conversation is on the operator's to-do list as "${row.text}". When they open your answer, the to-do changes to your --next step, or goes away if you give none. If it is still theirs to do, pass it again as --next, in ${TODO_SHORT_MAX} characters or fewer.\n`;
}

/**
 * Creates one to-do item for `tenantId` and enforces the per-tenant cap.
 * With `conversationId` the to-do links to that conversation; one OPEN linked
 * to-do per conversation, so making another re-words and re-dates the first.
 * A replacement that says nothing about the date keeps the old one.
 */
export function createTodo(
  db: Database.Database,
  tenantId: string,
  text: unknown,
  extra: { note?: unknown; conversationId?: unknown; dueDate?: unknown } = {},
): TodoItem {
  const validText = validateTodoText(text);
  const note = validateTodoNote(extra.note);
  const conversationId = extra.conversationId ?? null;
  const dueDate = extra.dueDate === undefined ? undefined : validateDueDate(extra.dueDate);
  if (conversationId !== null) {
    if (typeof conversationId !== 'string' || !conversationId) {
      throw new TodoError(400, 'conversation_id must be a string');
    }
    if (note !== null) throw new TodoError(400, 'a to-do holds a note or a conversation, not both');
    const known = db
      .prepare('SELECT 1 FROM tasks WHERE tenant_id = ? AND conversation_id = ? LIMIT 1')
      .get(tenantId, conversationId);
    if (!known) throw new TodoError(404, 'conversation not found');
  }
  const id = `td-${randomBytes(6).toString('hex')}`;
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    let due = dueDate ?? null;
    let kept: { position: number | null; low_priority: number } | undefined;
    if (conversationId !== null) {
      // A replacement stays where the operator put the old one.
      kept = db
        .prepare('SELECT position, low_priority FROM todos WHERE tenant_id = ? AND conversation_id = ? AND done = 0 ORDER BY created_at DESC LIMIT 1')
        .get(tenantId, conversationId) as typeof kept;
      if (dueDate === undefined) {
        const old = db
          .prepare('SELECT due_date FROM todos WHERE tenant_id = ? AND conversation_id = ? AND done = 0 ORDER BY created_at DESC LIMIT 1')
          .get(tenantId, conversationId) as { due_date: string | null } | undefined;
        due = old?.due_date ?? null;
      }
      db.prepare('DELETE FROM todos WHERE tenant_id = ? AND conversation_id = ? AND done = 0').run(tenantId, conversationId);
    }
    db.prepare(
      'INSERT INTO todos (id, tenant_id, text, done, created_at, updated_at, due_date, note, conversation_id) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)',
    ).run(id, tenantId, validText, now, now, due, note, conversationId);
    if (kept) {
      db.prepare('UPDATE todos SET position = ?, low_priority = ? WHERE tenant_id = ? AND id = ?')
        .run(kept.position, kept.low_priority, tenantId, id);
    }
    db.prepare(
      'DELETE FROM todos WHERE tenant_id = ? AND id NOT IN (SELECT id FROM todos WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)',
    ).run(tenantId, tenantId, TODO_MAX);
  });
  tx.immediate();
  return getTodo(db, tenantId, id) as TodoItem;
}

/** Updates `done`, `text`, `due_date` and/or `note` on a tenant-owned to-do; throws 404 if missing. */
export function setTodo(
  db: Database.Database,
  tenantId: string,
  id: string,
  patch: { done?: unknown; text?: unknown; due_date?: unknown; note?: unknown; position?: unknown; low_priority?: unknown },
): TodoItem {
  const sets: string[] = [];
  const params: unknown[] = [];

  if (patch.done !== undefined) {
    if (typeof patch.done !== 'boolean') {
      throw new TodoError(400, 'done must be a boolean');
    }
    sets.push('done = ?');
    params.push(patch.done ? 1 : 0);
  }
  if (patch.text !== undefined) {
    const validText = validateTodoText(patch.text);
    sets.push('text = ?');
    params.push(validText);
  }
  if (patch.due_date !== undefined) {
    sets.push('due_date = ?');
    params.push(validateDueDate(patch.due_date));
  }
  if (patch.position !== undefined) {
    if (patch.position !== null && !Number.isFinite(patch.position)) {
      throw new TodoError(400, 'position must be a number or null');
    }
    sets.push('position = ?');
    params.push(patch.position);
  }
  if (patch.low_priority !== undefined) {
    if (typeof patch.low_priority !== 'boolean') throw new TodoError(400, 'low_priority must be a boolean');
    sets.push('low_priority = ?');
    params.push(patch.low_priority ? 1 : 0);
  }
  if (patch.note !== undefined) {
    const note = validateTodoNote(patch.note);
    if (note !== null && getTodo(db, tenantId, id)?.conversationId) {
      throw new TodoError(400, 'a to-do holds a note or a conversation, not both');
    }
    sets.push('note = ?');
    params.push(note);
  }
  if (sets.length === 0) {
    throw new TodoError(400, 'nothing to update');
  }

  const now = new Date().toISOString();
  sets.push('updated_at = ?');
  params.push(now, tenantId, id);

  const info = db
    .prepare(`UPDATE todos SET ${sets.join(', ')} WHERE tenant_id = ? AND id = ?`)
    .run(...params);
  if (info.changes === 0) {
    throw new TodoError(404, 'not found');
  }
  const item = getTodo(db, tenantId, id);
  if (!item) {
    throw new TodoError(404, 'not found');
  }
  return item;
}

function getTodo(db: Database.Database, tenantId: string, id: string): TodoItem | undefined {
  const row = db
    .prepare(`SELECT ${TODO_COLUMNS} FROM todos WHERE tenant_id = ? AND id = ?`)
    .get(tenantId, id) as TodoRow | undefined;
  return row ? toTodoItem(row) : undefined;
}

/** Deletes a single to-do owned by `tenantId`; returns true if a row went. */
export function deleteTodo(db: Database.Database, tenantId: string, id: string): boolean {
  const info = db
    .prepare('DELETE FROM todos WHERE tenant_id = ? AND id = ?')
    .run(tenantId, id);
  return info.changes > 0;
}

/** Removes all completed to-dos owned by `tenantId`; returns the removed count. */
export function clearDoneTodos(db: Database.Database, tenantId: string): number {
  const info = db
    .prepare('DELETE FROM todos WHERE tenant_id = ? AND done = 1')
    .run(tenantId);
  return info.changes;
}
