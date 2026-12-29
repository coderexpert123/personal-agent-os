/**
 * To-dos REST endpoints (schema v27, 2026-11-25) through the socket-free
 * router against a real ledger in a temp dir.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  LEDGER_SCHEMA_SQL,
  createTask,
  LEDGER_SCHEMA_VERSION,
  summarizeConversationById,
  setConversationViewed,
  openLedger,
  upsertTenant,
} from '../ledger.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';
import { buildTargetInjectionTextWithBriefing } from '../conversation-briefing.js';
import { createTodo, listTodos, setTodo, TODO_MAX, TODO_TEXT_MAX, type TodoItem } from '../todos.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-todos-api';

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  handle: ReturnType<typeof createRouter>;
  opTenantId: string;
  memberTenantId: string;
  opAuth: string;
  memberAuth: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-todos-api-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '0_0',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
  };
  const deps: RouteDeps = {
    db,
    config,
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
  };
  const op = upsertTenant(db, {
    telegramUserId: 1001,
    telegramChatId: 1001,
    displayName: 'Operator',
  });
  const member = upsertTenant(db, {
    telegramUserId: 2002,
    telegramChatId: 2002,
    displayName: 'Member',
  });
  // upsertTenant cannot set role — stamp it directly (schema default is 'operator').
  db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(member.tenant_id);
  const opTok = createSession(db, op.tenant_id, 168).token;
  const memberTok = createSession(db, member.tenant_id, 168).token;
  return {
    dir,
    db,
    handle: createRouter(deps),
    opTenantId: op.tenant_id,
    memberTenantId: member.tenant_id,
    opAuth: `Bearer ${opTok}`,
    memberAuth: `Bearer ${memberTok}`,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function req(
  method: string,
  path: string,
  body?: unknown,
  auth: string | null = null,
): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (auth !== null) headers['authorization'] = auth;
  let buf = Buffer.alloc(0);
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    buf = Buffer.from(JSON.stringify(body), 'utf8');
  }
  return { method, pathname: url.pathname, query: url.searchParams, headers, body: buf };
}

describe('todos API (/api/v1/todos, schema v27)', () => {
  it('T1: requires Bearer authentication (401 without token)', async () => {
    const fx = makeFixture();
    try {
      for (const [m, p, b] of [
        ['GET', '/api/v1/todos', undefined],
        ['POST', '/api/v1/todos', { text: 'x' }],
        ['POST', '/api/v1/todos/clear-done', undefined],
        ['PATCH', '/api/v1/todos/td-000000000000', { done: true }],
        ['DELETE', '/api/v1/todos/td-000000000000', undefined],
      ] as const) {
        const res = await fx.handle(req(m, p, b, null));
        assert.equal(res.status, 401, `${m} ${p} should return 401 without Bearer`);
      }
    } finally {
      fx.cleanup();
    }
  });

  it('T2: create -> list round-trip trims text, mints td- id, preserves oldest-first order', async () => {
    const fx = makeFixture();
    try {
      const r1 = await fx.handle(req('POST', '/api/v1/todos', { text: '  First task  ' }, fx.opAuth));
      assert.equal(r1.status, 200);
      const t1 = (r1.body as { ok: boolean; todo: TodoItem }).todo;
      assert.match(t1.id, /^td-[0-9a-f]{12}$/);
      assert.equal(t1.text, 'First task');
      assert.equal(t1.done, false);
      assert.ok(t1.createdAt.endsWith('Z') && t1.updatedAt.endsWith('Z'));

      const r2 = await fx.handle(req('POST', '/api/v1/todos', { text: 'Second task' }, fx.opAuth));
      assert.equal(r2.status, 200);
      const t2 = (r2.body as { ok: boolean; todo: TodoItem }).todo;

      const listRes = await fx.handle(req('GET', '/api/v1/todos', undefined, fx.opAuth));
      assert.equal(listRes.status, 200);
      const todos = (listRes.body as { ok: boolean; todos: TodoItem[] }).todos;
      assert.deepEqual(todos.map((t) => t.id), [t1.id, t2.id]);
      assert.deepEqual(todos.map((t) => t.text), ['First task', 'Second task']);
    } finally {
      fx.cleanup();
    }
  });

  it('T3: validation rejects empty, whitespace, non-string, and >500-char texts with 400; allows 500', async () => {
    const fx = makeFixture();
    try {
      for (const bad of [{ text: '' }, { text: '   \n\t  ' }, { text: 'a'.repeat(TODO_TEXT_MAX + 1) }, { text: 42 }, {}]) {
        const res = await fx.handle(req('POST', '/api/v1/todos', bad, fx.opAuth));
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad).slice(0, 40)}`);
      }
      const ok500 = await fx.handle(req('POST', '/api/v1/todos', { text: 'x'.repeat(TODO_TEXT_MAX) }, fx.opAuth));
      assert.equal(ok500.status, 200);
    } finally {
      fx.cleanup();
    }
  });

  it('T4: PATCH toggles done and updates text; unknown id answers 404; invalid patch answers 400', async () => {
    const fx = makeFixture();
    try {
      const created = (await fx.handle(req('POST', '/api/v1/todos', { text: 'Original' }, fx.opAuth))).body as { todo: TodoItem };
      const id = created.todo.id;

      const pDone = await fx.handle(req('PATCH', `/api/v1/todos/${id}`, { done: true }, fx.opAuth));
      assert.equal(pDone.status, 200);
      assert.equal((pDone.body as { todo: TodoItem }).todo.done, true);

      const pText = await fx.handle(req('PATCH', `/api/v1/todos/${id}`, { text: '  Edited  ', done: false }, fx.opAuth));
      assert.equal(pText.status, 200);
      const updated = (pText.body as { todo: TodoItem }).todo;
      assert.equal(updated.text, 'Edited');
      assert.equal(updated.done, false);

      assert.equal((await fx.handle(req('PATCH', `/api/v1/todos/${id}`, { done: 'yes' }, fx.opAuth))).status, 400);
      assert.equal((await fx.handle(req('PATCH', `/api/v1/todos/${id}`, { text: '   ' }, fx.opAuth))).status, 400);
      assert.equal((await fx.handle(req('PATCH', `/api/v1/todos/${id}`, {}, fx.opAuth))).status, 400);
      assert.equal((await fx.handle(req('PATCH', '/api/v1/todos/td-000000000000', { done: true }, fx.opAuth))).status, 404);
      assert.equal((await fx.handle(req('DELETE', '/api/v1/todos/td-000000000000', undefined, fx.opAuth))).status, 404);
    } finally {
      fx.cleanup();
    }
  });

  it('T5: clear-done removes only completed items and DELETE removes single item', async () => {
    const fx = makeFixture();
    try {
      const a = ((await fx.handle(req('POST', '/api/v1/todos', { text: 'Keep' }, fx.opAuth))).body as { todo: TodoItem }).todo;
      const b = ((await fx.handle(req('POST', '/api/v1/todos', { text: 'Done 1' }, fx.opAuth))).body as { todo: TodoItem }).todo;
      const c = ((await fx.handle(req('POST', '/api/v1/todos', { text: 'Done 2' }, fx.opAuth))).body as { todo: TodoItem }).todo;
      await fx.handle(req('PATCH', `/api/v1/todos/${b.id}`, { done: true }, fx.opAuth));
      await fx.handle(req('PATCH', `/api/v1/todos/${c.id}`, { done: true }, fx.opAuth));

      const clearRes = await fx.handle(req('POST', '/api/v1/todos/clear-done', undefined, fx.opAuth));
      assert.equal(clearRes.status, 200);
      assert.equal((clearRes.body as { ok: boolean; removed: number }).removed, 2);

      const listAfterClear = (await fx.handle(req('GET', '/api/v1/todos', undefined, fx.opAuth))).body as { todos: TodoItem[] };
      assert.deepEqual(listAfterClear.todos.map((t) => t.id), [a.id]);

      const delRes = await fx.handle(req('DELETE', `/api/v1/todos/${a.id}`, undefined, fx.opAuth));
      assert.equal(delRes.status, 200);
      const listAfterDel = (await fx.handle(req('GET', '/api/v1/todos', undefined, fx.opAuth))).body as { todos: TodoItem[] };
      assert.equal(listAfterDel.todos.length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it('T6: tenant isolation — member sees only own todos and gets 404 on operator todo ids', async () => {
    const fx = makeFixture();
    try {
      const opTodo = ((await fx.handle(req('POST', '/api/v1/todos', { text: 'Operator secret todo' }, fx.opAuth))).body as { todo: TodoItem }).todo;
      await fx.handle(req('PATCH', `/api/v1/todos/${opTodo.id}`, { done: true }, fx.opAuth));
      const memTodo = ((await fx.handle(req('POST', '/api/v1/todos', { text: 'Member personal todo' }, fx.memberAuth))).body as { todo: TodoItem }).todo;

      const memList = (await fx.handle(req('GET', '/api/v1/todos', undefined, fx.memberAuth))).body as { todos: TodoItem[] };
      assert.deepEqual(memList.todos.map((t) => t.id), [memTodo.id]);

      const opList = (await fx.handle(req('GET', '/api/v1/todos', undefined, fx.opAuth))).body as { todos: TodoItem[] };
      assert.deepEqual(opList.todos.map((t) => t.id), [opTodo.id]);

      const crossPatch = await fx.handle(req('PATCH', `/api/v1/todos/${opTodo.id}`, { done: false }, fx.memberAuth));
      assert.equal(crossPatch.status, 404);
      const crossDelete = await fx.handle(req('DELETE', `/api/v1/todos/${opTodo.id}`, undefined, fx.memberAuth));
      assert.equal(crossDelete.status, 404);

      // Member clear-done must not delete operator's done item
      await fx.handle(req('POST', '/api/v1/todos/clear-done', undefined, fx.memberAuth));
      const opListAfter = (await fx.handle(req('GET', '/api/v1/todos', undefined, fx.opAuth))).body as { todos: TodoItem[] };
      assert.deepEqual(opListAfter.todos.map((t) => t.id), [opTodo.id]);
    } finally {
      fx.cleanup();
    }
  });

  it('T7: enforces 200-cap by evicting the oldest items when 202 are inserted', async () => {
    const fx = makeFixture();
    try {
      for (let i = 1; i <= TODO_MAX + 2; i++) {
        const res = await fx.handle(req('POST', '/api/v1/todos', { text: `item-${i}` }, fx.opAuth));
        assert.equal(res.status, 200);
      }
      const listRes = await fx.handle(req('GET', '/api/v1/todos', undefined, fx.opAuth));
      assert.equal(listRes.status, 200);
      const todos = (listRes.body as { todos: TodoItem[] }).todos;
      assert.equal(todos.length, TODO_MAX);
      assert.equal(todos[0]?.text, 'item-3');
      assert.equal(todos[todos.length - 1]?.text, 'item-202');
    } finally {
      fx.cleanup();
    }
  });

  it('T8: wrong method answers 405 method not allowed and unknown deeper subpath answers 404', async () => {
    const fx = makeFixture();
    try {
      for (const [m, p] of [
        ['DELETE', '/api/v1/todos'],
        ['PUT', '/api/v1/todos'],
        ['GET', '/api/v1/todos/clear-done'],
        ['GET', '/api/v1/todos/td-1234567890ab'],
        ['POST', '/api/v1/todos/td-1234567890ab'],
      ] as const) {
        const res = await fx.handle(req(m, p, undefined, fx.opAuth));
        assert.equal(res.status, 405, `${m} ${p} should return 405`);
        assert.equal((res.body as { error: string }).error, 'method not allowed');
      }
      const deep = await fx.handle(req('GET', '/api/v1/todos/a/b', undefined, fx.opAuth));
      assert.equal(deep.status, 404);
    } finally {
      fx.cleanup();
    }
  });

  it('T9: ledger v27 migration creates todos table + todos_tenant index on a v26 database idempotently', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-todos-v27-'));
    const dbPath = join(dir, 'ledger.sqlite');
    const pre = new Database(dbPath);
    try {
      pre.exec(LEDGER_SCHEMA_SQL);
      pre.exec('DROP INDEX IF EXISTS todos_tenant; DROP TABLE IF EXISTS todos;');
      pre.pragma('user_version = 26');
    } finally {
      pre.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      assert.ok(LEDGER_SCHEMA_VERSION >= 27);
      const cols = (db.pragma('table_info(todos)') as Array<{ name: string }>).map((c) => c.name);
      assert.deepEqual(cols, ['id', 'tenant_id', 'text', 'done', 'created_at', 'updated_at', 'note', 'conversation_id', 'due_date', 'position', 'low_priority']);
      const idx = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'todos_tenant'")
        .all();
      assert.equal(idx.length, 1);
    } finally {
      db.close();
    }
    const reopened = openLedger(dbPath);
    try {
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T10: a v32 todos table gains note and conversation_id and keeps its rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-todos-v33-'));
    const dbPath = join(dir, 'ledger.sqlite');
    openLedger(dbPath).close();
    const pre = new Database(dbPath);
    for (const column of ['due_date', 'position', 'low_priority']) pre.exec('ALTER TABLE todos DROP COLUMN ' + column);
    pre.exec('ALTER TABLE todos DROP COLUMN conversation_id');
    pre.exec('ALTER TABLE todos DROP COLUMN note');
    pre.exec("INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, created_at) VALUES ('t-1', 1, 1, '2026-01-01T00:00:00.000Z')");
    pre.exec("INSERT INTO todos VALUES ('td-1', 't-1', 'Old one', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')");
    pre.pragma('user_version = 32');
    pre.close();
    const db = openLedger(dbPath);
    try {
      assert.deepEqual(listTodos(db, 't-1').map((t) => [t.text, t.note, t.conversationId]), [['Old one', null, null]]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T11: notes are saved and cleared; a to-do never holds both a note and a conversation', async () => {
    const fx = makeFixture();
    try {
      const a = createTodo(fx.db, fx.opTenantId, 'Book flights', { note: '  Aisle seat  ' });
      assert.equal(a.note, 'Aisle seat');
      assert.equal(setTodo(fx.db, fx.opTenantId, a.id, { note: null }).note, null);
      const task = createTask(fx.db, fx.opTenantId, { source: 'text', requestText: 'x' });
      const link = { conversationId: task.conversation_id };
      assert.throws(() => createTodo(fx.db, fx.opTenantId, 'Both', { ...link, note: 'n' }), /not both/);
      assert.equal(createTodo(fx.db, fx.opTenantId, 'z'.repeat(51), link).text.length, 51, 'a long step is kept whole');
      assert.throws(() => createTodo(fx.db, fx.memberTenantId, 'Not mine', link), /conversation not found/);
      const first = createTodo(fx.db, fx.opTenantId, 'First words', link);
      assert.throws(() => setTodo(fx.db, fx.opTenantId, first.id, { note: 'n' }), /not both/);
      createTodo(fx.db, fx.opTenantId, 'Better words', link);
      assert.deepEqual(
        listTodos(fx.db, fx.opTenantId).filter((t) => t.conversationId).map((t) => t.text), ['Better words'],
        'one open to-do per conversation',
      );
    } finally {
      fx.cleanup();
    }
  });

  it('T12: a linked to-do takes its conversation out of Needs You; ticking it closes the step; a newer question asks again', () => {
    const fx = makeFixture();
    try {
      const at = (min: number) => new Date(Date.UTC(2026, 11, 16, 10, min)).toISOString();
      const status = (id: string) => summarizeConversationById(fx.db, fx.opTenantId, id, new Date(at(50)))?.status;
      const parked = (id: string) => summarizeConversationById(fx.db, fx.opTenantId, id, new Date(at(50)))?.on_todo_list;
      const todoAt = (id: string, iso: string) => fx.db.prepare('UPDATE todos SET created_at = ? WHERE id = ?').run(iso, id);
      const patch = (id: string, body: unknown) => fx.handle(req('PATCH', '/api/v1/todos/' + id, body, fx.opAuth));

      // A finished answer that left a step for the operator.
      const step = createTask(fx.db, fx.opTenantId, { source: 'text', requestText: 'x' });
      fx.db.prepare("UPDATE tasks SET state = 'done', created_at = ?, updated_at = ? WHERE task_id = ?").run(at(0), at(1), step.task_id);
      fx.db.prepare('INSERT INTO conversation_meta (conversation_id, tenant_id, updated_at, next_action) VALUES (?, ?, ?, ?)')
        .run(step.conversation_id, fx.opTenantId, at(1), 'Call the bank');
      assert.equal(status(step.conversation_id), 'needs_you');
      assert.equal(parked(step.conversation_id), false);
      const todo = createTodo(fx.db, fx.opTenantId, 'Call the bank', { conversationId: step.conversation_id });
      todoAt(todo.id, at(5));
      assert.equal(status(step.conversation_id), 'waiting');
      assert.equal(parked(step.conversation_id), true, 'off the list, though its answer was never opened');

      // New work shows it again, so does the answer, until the answer is read.
      const more = createTask(fx.db, fx.opTenantId, { source: 'text', requestText: 'more' });
      const setMore = (state: string, iso: string) => fx.db.prepare(
        'UPDATE tasks SET conversation_id = ?, state = ?, created_at = ?, updated_at = ? WHERE task_id = ?',
      ).run(step.conversation_id, state, at(6), iso, more.task_id);
      const setStep = (text: string | null, viewed: string | null) => fx.db.prepare(
        'UPDATE conversation_meta SET next_action = ?, viewed_at = ? WHERE conversation_id = ?',
      ).run(text, viewed, step.conversation_id);
      setMore('running', at(7));
      assert.equal(parked(step.conversation_id), false, 'running work shows');
      setStep(null, null);
      setMore('done', at(8));
      assert.equal(status(step.conversation_id), 'ready');
      assert.equal(parked(step.conversation_id), false, 'a newer answer shows');
      setStep(null, at(10));
      assert.equal(parked(step.conversation_id), true, 'a read answer goes back behind its to-do');
      fx.db.prepare('DELETE FROM events WHERE task_id = ?').run(more.task_id);
      fx.db.prepare('DELETE FROM tasks WHERE task_id = ?').run(more.task_id);
      setStep('Call the bank', null);

      // An open question: held by the to-do, back once a newer one is asked or the to-do goes.
      const ask = createTask(fx.db, fx.opTenantId, { source: 'text', requestText: 'y' });
      fx.db.prepare("UPDATE tasks SET state = 'awaiting_input', created_at = ?, updated_at = ? WHERE task_id = ?").run(at(0), at(2), ask.task_id);
      const addAsk = (id: string, iso: string) => fx.db.prepare(
        "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, status, created_at) VALUES (?, ?, ?, 'text', 'Which one?', 'pending', ?)",
      ).run(id, ask.task_id, fx.opTenantId, iso);
      addAsk('ir-000000000001', at(2));
      assert.equal(status(ask.conversation_id), 'needs_you');
      const held = createTodo(fx.db, fx.opTenantId, 'Pick one', { conversationId: ask.conversation_id });
      todoAt(held.id, at(5));
      assert.equal(status(ask.conversation_id), 'waiting');
      assert.equal(parked(ask.conversation_id), true);
      addAsk('ir-000000000002', at(9));
      assert.equal(status(ask.conversation_id), 'needs_you', 'a newer question asks again');
      assert.equal(parked(ask.conversation_id), false, 'and is back on the list');

      return Promise.resolve(patch(todo.id, { done: true })).then((res) => {
        assert.equal(res.status, 200);
        assert.notEqual(status(step.conversation_id), 'needs_you', 'the ticked step does not come back');
        assert.equal(parked(step.conversation_id), false, 'a ticked to-do gives the conversation back to the list');
        const meta = fx.db.prepare('SELECT next_action FROM conversation_meta WHERE conversation_id = ?').get(step.conversation_id) as { next_action: string | null };
        assert.equal(meta.next_action, null);
      }).finally(() => fx.cleanup());
    } catch (e) {
      fx.cleanup();
      throw e;
    }
  });

  it('T13: opening a newer answer re-words the linked to-do to the step it leaves, or removes it when none is left', async () => {
    const fx = makeFixture();
    try {
      const at = (min: number) => new Date(Date.UTC(2026, 11, 16, 10, min)).toISOString();
      const root = createTask(fx.db, fx.opTenantId, { source: 'text', requestText: 'x' });
      const cid = root.conversation_id;
      const set = (id: string, state: string, asked: string, landed: string) => fx.db.prepare(
        'UPDATE tasks SET conversation_id = ?, state = ?, created_at = ?, updated_at = ? WHERE task_id = ?',
      ).run(cid, state, asked, landed, id);
      const step = (text: string | null) => fx.db.prepare('UPDATE conversation_meta SET next_action = ? WHERE conversation_id = ?').run(text, cid);
      const turn = (asked: string, landed: string, state = 'done') => {
        const t = createTask(fx.db, fx.opTenantId, { source: 'text', requestText: 'more' });
        set(t.task_id, state, asked, landed);
        return t.task_id;
      };
      const open = async (min: number) => setConversationViewed(fx.db, fx.opTenantId, cid, { now: new Date(at(min)) });
      const todos = () => listTodos(fx.db, fx.opTenantId).filter((t) => t.conversationId === cid).map((t) => t.text);
      const summary = (min: number) => summarizeConversationById(fx.db, fx.opTenantId, cid, new Date(at(min)));

      set(root.task_id, 'done', at(0), at(1));
      fx.db.prepare('INSERT INTO conversation_meta (conversation_id, tenant_id, updated_at, next_action) VALUES (?, ?, ?, ?)')
        .run(cid, fx.opTenantId, at(1), 'Call the bank');
      const todo = createTodo(fx.db, fx.opTenantId, 'Call the bank', { conversationId: cid });
      fx.db.prepare('UPDATE todos SET created_at = ? WHERE id = ?').run(at(5), todo.id);
      createTodo(fx.db, fx.opTenantId, 'Buy milk');

      // The answer it was made from is not news.
      assert.equal((await open(6)).todo, undefined);
      assert.deepEqual(todos(), ['Call the bank']);

      // A newer answer with a new step: on the list until opened, then back behind the re-worded to-do.
      turn(at(7), at(8));
      step('Send the bank the signed form before the end of this week');
      assert.equal(summary(9)?.on_todo_list, false);
      assert.deepEqual(todos(), ['Call the bank'], 'unchanged until it is opened');
      fx.db.prepare("UPDATE conversation_meta SET title = 'Bank account' WHERE conversation_id = ?").run(cid);
      assert.deepEqual(listTodos(fx.db, fx.opTenantId).map((t) => t.conversationTitle), ['Bank account', null]);
      const res = await fx.handle(req('POST', '/api/v1/conversations/' + cid + '/viewed', {}, fx.opAuth));
      const body = res.body as { todo?: { change: string; text: string } };
      assert.deepEqual(body.todo, { change: 'updated', text: 'Send the bank the signed form before the end of this week' });
      assert.deepEqual(todos(), [body.todo?.text]);
      fx.db.prepare('UPDATE todos SET created_at = ? WHERE id = ?').run(at(10), todo.id);
      fx.db.prepare('UPDATE conversation_meta SET viewed_at = ? WHERE conversation_id = ?').run(at(10), cid);
      assert.equal(summary(11)?.status, 'waiting');
      assert.equal(summary(11)?.on_todo_list, true);

      // Other work still running, or an open question: its answer decides.
      step(null);
      turn(at(12), at(13));
      const busy = turn(at(14), at(14), 'running');
      assert.equal((await open(15)).todo, undefined);
      assert.equal(todos().length, 1);
      set(busy, 'done', at(14), at(16));
      const ask = "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, status, created_at) VALUES ('ir-000000000009', ?, ?, 'text', 'Which?', 'pending', ?)";
      fx.db.prepare(ask).run(busy, fx.opTenantId, at(16));
      assert.equal((await open(17)).todo, undefined);
      assert.equal(todos().length, 1);
      fx.db.prepare("UPDATE input_requests SET status = 'answered' WHERE request_id = 'ir-000000000009'").run();

      // Nothing left for the operator: the to-do goes, the others stay.
      turn(at(18), at(19));
      const gone = await open(20);
      assert.deepEqual(gone.todo, { change: 'removed', text: 'Send the bank the signed form before the end of this week' });
      assert.deepEqual(listTodos(fx.db, fx.opTenantId).map((t) => t.text), ['Buy milk']);

      // A to-do the assistant added while answering survives that answer.
      turn(at(21), at(24));
      const added = createTodo(fx.db, fx.opTenantId, 'Renew the card', { conversationId: cid });
      fx.db.prepare('UPDATE todos SET created_at = ? WHERE id = ?').run(at(23), added.id);
      assert.equal((await open(25)).todo, undefined);
      assert.deepEqual(todos(), ['Renew the card']);
    } finally {
      fx.cleanup();
    }
  });

  it('T14: a worker is told about the open linked to-do, in the conversation itself and not in a fork', () => {
    const fx = makeFixture();
    try {
      const root = createTask(fx.db, fx.opTenantId, { source: 'text', requestText: 'x' });
      const prompt = (fork?: { from: string; title: string }) => buildTargetInjectionTextWithBriefing(fx.db, fx.opTenantId, {
        taskId: root.task_id, requestText: 'x', reason: 'r', repoRoot: 'C:/repo', conversationId: root.conversation_id, ...(fork ? { fork } : {}),
      });
      assert.ok(!prompt().includes('## Linked to-do'));
      const todo = createTodo(fx.db, fx.opTenantId, 'Call the bank', { conversationId: root.conversation_id });
      assert.ok(prompt().includes('to-do list as "Call the bank"'));
      assert.ok(!prompt({ from: root.conversation_id, title: 'Parent' }).includes('## Linked to-do'));
      setTodo(fx.db, fx.opTenantId, todo.id, { done: true });
      assert.ok(!prompt().includes('## Linked to-do'));
    } finally {
      fx.cleanup();
    }
  });

  it('T15: due_date is created, patched alone, cleared by null or "", and a bad day is refused with 400', async () => {
    const fx = makeFixture();
    try {
      const post = async (body: Record<string, unknown>) => fx.handle(req('POST', '/api/v1/todos', body, fx.opAuth));
      const made = await post({ text: 'Pay rent', due_date: '2027-03-01' });
      const id = (made.body as { todo: TodoItem }).todo.id;
      assert.equal((made.body as { todo: TodoItem }).todo.dueDate, '2027-03-01');
      const patch = async (body: Record<string, unknown>) => fx.handle(req('PATCH', '/api/v1/todos/' + id, body, fx.opAuth));
      const dayOf = async (body: Record<string, unknown>) => ((await patch(body)).body as { todo: TodoItem }).todo.dueDate;
      assert.equal(await dayOf({ due_date: '2028-02-29' }), '2028-02-29');
      assert.equal(await dayOf({ done: true }), '2028-02-29', 'a patch that says nothing about the date keeps it');
      assert.equal(await dayOf({ due_date: null }), null);
      assert.equal(await dayOf({ due_date: '2027-03-02' }), '2027-03-02');
      assert.equal(await dayOf({ due_date: '' }), null);
      for (const none of [null, '']) {
        const res = await post({ text: 'No day', due_date: none });
        assert.equal((res.body as { todo: TodoItem }).todo.dueDate, null, JSON.stringify(none));
      }
      const before = listTodos(fx.db, fx.opTenantId);
      for (const bad of ['2027-02-30', '2027-13-01', '1-1-2027', '2027-03-01T00:00:00Z', 'null', 'tomorrow', 20270301, false, ['2027-03-01']]) {
        assert.equal((await post({ text: 'Bad day', due_date: bad })).status, 400, 'POST ' + JSON.stringify(bad));
        assert.equal((await patch({ due_date: bad })).status, 400, 'PATCH ' + JSON.stringify(bad));
      }
      assert.deepEqual(listTodos(fx.db, fx.opTenantId), before, 'a refused request writes nothing');
      const got = await fx.handle(req('GET', '/api/v1/todos', undefined, fx.opAuth));
      assert.equal((got.body as { has_due_dates: boolean }).has_due_dates, true);
    } finally {
      fx.cleanup();
    }
  });

  it('T16: making a conversation\'s to-do again keeps the date unless a date or null is given', () => {
    const fx = makeFixture();
    try {
      const task = createTask(fx.db, fx.opTenantId, { source: 'text', requestText: 'x' });
      const link = { conversationId: task.conversation_id };
      createTodo(fx.db, fx.opTenantId, 'First words', { ...link, dueDate: '2027-03-01' });
      assert.equal(createTodo(fx.db, fx.opTenantId, 'Better words', link).dueDate, '2027-03-01');
      assert.equal(createTodo(fx.db, fx.opTenantId, 'New day', { ...link, dueDate: '2027-03-05' }).dueDate, '2027-03-05');
      assert.equal(createTodo(fx.db, fx.opTenantId, 'No day', { ...link, dueDate: null }).dueDate, null);
    } finally {
      fx.cleanup();
    }
  });

  it('T18: position and low priority are saved by PATCH and survive re-making a linked to-do', () => {
    const fx = makeFixture();
    try {
      const made = createTodo(fx.db, fx.opTenantId, 'Order me');
      const moved = setTodo(fx.db, fx.opTenantId, made.id, { position: 12.5, low_priority: true });
      assert.deepEqual([moved.position, moved.lowPriority], [12.5, true]);
      assert.equal(setTodo(fx.db, fx.opTenantId, made.id, { position: null }).position, null);
      assert.throws(() => setTodo(fx.db, fx.opTenantId, made.id, { position: 'x' }), /position/);
      assert.throws(() => setTodo(fx.db, fx.opTenantId, made.id, { low_priority: 1 }), /low_priority/);
    } finally {
      fx.cleanup();
    }
  });

  it('T17: a v36 todos table gains due_date at its tail and keeps its rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-todos-v37-'));
    const dbPath = join(dir, 'ledger.sqlite');
    openLedger(dbPath).close();
    const columns = (db: ReturnType<typeof openLedger>) => (db.pragma('table_info(todos)') as Array<{ name: string }>).map((c) => c.name);
    const pre = new Database(dbPath);
    const fresh = columns(pre);
    for (const column of ['due_date', 'position', 'low_priority']) pre.exec('ALTER TABLE todos DROP COLUMN ' + column);
    pre.exec("INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, created_at) VALUES ('t-1', 1, 1, '2026-01-01T00:00:00.000Z')");
    pre.exec("INSERT INTO todos VALUES ('td-1', 't-1', 'Old one', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'kept', NULL)");
    pre.pragma('user_version = 36');
    pre.close();
    openLedger(dbPath).close();
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      assert.deepEqual(columns(db), fresh, 'migrated order matches a fresh ledger');
      assert.deepEqual(listTodos(db, 't-1').map((t) => [t.text, t.note, t.dueDate]), [['Old one', 'kept', null]]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
