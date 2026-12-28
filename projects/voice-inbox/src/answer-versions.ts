/**
 * Answer versions (operator, 2026-12-25, vi-05f584e47363): an edited message, or
 * a message that only asks for the last answer to be different, makes a NEW
 * VERSION of that answer instead of a new turn. A version is an ordinary task
 * (same routing, run, stop and retry) linked to the task it replaces, so the
 * link is all there is to store: an event payload key `revises`, the newest one
 * on the task wins.
 *   {task_id, kind: 'edit'|'tweak', by: 'operator'|'brain'}  replaces that task
 *   {task_id: null, by}                                      a message of its own
 * Writers: createTask (the operator's pick), route_task.py --revises (the routing
 * brain's), detachRevision (the operator undoing it). CONTRACTS.md § Answer versions.
 */

import type Database from 'better-sqlite3';
import { appendEvent, listEvents, listVisibleConversationTasks, replaceAnswerText, type TaskRow } from './ledger.js';

export type RevisionKind = 'edit' | 'tweak';
export interface RevisionLink { task_id: string; kind: RevisionKind; by: 'operator' | 'brain' }
export type RevisionPick = { task_id: string; kind: RevisionKind } | { task_id: null };

const TASK_ID = /^vi-[0-9a-f]{12}$/;

function payloadOf(raw: unknown): Record<string, unknown> {
  try {
    const p: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return p !== null && typeof p === 'object' && !Array.isArray(p) ? p as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** The task this one replaces, from its events (oldest first); null = its own message. */
export function revisionLinkOf(events: ReadonlyArray<{ payload_json: string }>): RevisionLink | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const payload = payloadOf(events[i]!.payload_json);
    if (!('revises' in payload)) continue;
    const r = payloadOf(payload['revises']);
    const id = r['task_id'];
    if (typeof id !== 'string' || !TASK_ID.test(id)) return null;
    return { task_id: id, kind: r['kind'] === 'edit' ? 'edit' : 'tweak', by: r['by'] === 'brain' ? 'brain' : 'operator' };
  }
  return null;
}

/** How many of `taskIds` carry a revision link (their newest `revises`
 * marker names a task; a detach marker clears it). One lightweight events
 * query per chunk — just the payloads with a `revises` key — so a sliced
 * conversation detail can report the all-turn message count without reading
 * every event of every omitted turn (latest-first reads, 2026-12-27). */
export function countRevisionTasks(
  db: Database.Database,
  tenantId: string,
  taskIds: readonly string[]
): number {
  let count = 0;
  const CHUNK = 500;
  for (let i = 0; i < taskIds.length; i += CHUNK) {
    const chunk = taskIds.slice(i, i + CHUNK);
    if (chunk.length === 0) continue;
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT task_id, payload_json FROM events
         WHERE tenant_id = ? AND task_id IN (${placeholders})
           AND payload_json LIKE '%"revises"%'
         ORDER BY event_id ASC`
      )
      .all(tenantId, ...chunk) as Array<{ task_id: string; payload_json: string }>;
    const byTask = new Map<string, Array<{ payload_json: string }>>();
    for (const row of rows) {
      const list = byTask.get(row.task_id) ?? [];
      list.push(row);
      byTask.set(row.task_id, list);
    }
    for (const list of byTask.values()) if (revisionLinkOf(list) !== null) count += 1;
  }
  return count;
}

/** An undo marker: bookkeeping, never a step of the work. */
export function isRevisionMarker(e: { kind: string; payload_json: string }): boolean {
  if (e.kind !== 'task.progress') return false;
  const p = payloadOf(e.payload_json);
  return 'revises' in p && !('step' in p);
}

/** The newest answered turn of a conversation: the task whose answer is on screen last. */
export function lastAnsweredTask(db: Database.Database, tenantId: string, conversationId: string): TaskRow | undefined {
  const tasks = listVisibleConversationTasks(db, tenantId, conversationId);
  const newest = [...tasks].reverse().find((t) => t.state === 'done' && (t.result_summary ?? '').trim() !== '');
  if (!newest) return undefined;
  const closed = listEvents(db, tenantId, newest.task_id).filter((e) => e.kind === 'task.completed').pop();
  const host = closed ? payloadOf(closed.payload_json)['answered_in'] : undefined;
  return tasks.find((t) => t.task_id === host) ?? newest;
}

/** Every message whose words and files an edit of `task` starts from: the turn's own messages, and for an
 *  answer changed by a short message, those of the turn it changed. */
export function editedMessages(db: Database.Database, tenantId: string, task: TaskRow): string[] {
  const all = listVisibleConversationTasks(db, tenantId, task.conversation_id);
  const out: string[] = [];
  let at: string | undefined = task.task_id;
  while (at !== undefined && !out.includes(at)) {
    const host: string = at;
    const members = all.filter((t) => t.task_id === host || listEvents(db, tenantId, t.task_id)
      .some((e) => e.kind === 'task.completed' && payloadOf(e.payload_json)['answered_in'] === host)).map((t) => t.task_id);
    out.push(...members);
    const link = members.map((id) => revisionLinkOf(listEvents(db, tenantId, id))).find((l) => l !== null);
    at = link?.kind === 'tweak' ? link.task_id : undefined;
  }
  return out;
}

/**
 * The turns a reader should see as the record: a task whose newer version has an
 * answer is left out, and a version carries the words of what it changed.
 */
export function currentTurns(
  db: Database.Database,
  tenantId: string,
  tasks: readonly TaskRow[]
): { tasks: TaskRow[]; words: Map<string, string> } {
  const byId = new Map(tasks.map((t) => [t.task_id, t]));
  const links = new Map(tasks.map((t) => [t.task_id, revisionLinkOf(listEvents(db, tenantId, t.task_id))]));
  const rootOf = (id: string): string => {
    const seen = new Set<string>();
    let at = id;
    for (;;) {
      const next = links.get(at)?.task_id;
      if (next === undefined || !byId.has(next) || seen.has(at)) return at;
      seen.add(at);
      at = next;
    }
  };
  const shown = new Map<string, TaskRow>();
  for (const t of tasks) {
    const root = rootOf(t.task_id);
    if (!shown.has(root) || t.state === 'done') shown.set(root, t);
  }
  const words = new Map<string, string>();
  for (const t of shown.values()) {
    const parts = [t.request_text];
    const seen = new Set<string>([t.task_id]);
    let link = links.get(t.task_id);
    if (!link || !byId.has(link.task_id)) continue;
    while (link && link.kind === 'tweak' && byId.has(link.task_id) && !seen.has(link.task_id)) {
      seen.add(link.task_id);
      parts.unshift(byId.get(link.task_id)!.request_text);
      link = links.get(link.task_id);
    }
    words.set(t.task_id, parts.join('\n\nUpdate: '));
  }
  return { tasks: tasks.flatMap((t) => (rootOf(t.task_id) === t.task_id ? [shown.get(t.task_id) ?? t] : [])), words };
}

/** "Make it its own message": the turn stops replacing the answer above it. False when it replaced none. */
export function detachRevision(db: Database.Database, tenantId: string, taskId: string): boolean {
  if (revisionLinkOf(listEvents(db, tenantId, taskId)) === null) return false;
  appendEvent(db, tenantId, taskId, 'task.progress', { payload: { revises: { task_id: null, by: 'operator' } } });
  replaceAnswerText(db, tenantId, taskId, null); // stamps the row, so open screens reload it
  return true;
}
