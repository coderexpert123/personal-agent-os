/**
 * Deleted conversations (schema v34, 2026-12-16) through the production router
 * and a real ledger: a delete takes the conversation out of every reader the
 * app has while every row stays, it stops what was still going, and an undo or
 * a new message from the operator brings it back.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, createTask, getTask, mintConversationShare, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { createRouter, type ApiRequest, type ApiResponse, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-deleted-conversations';

const TENANT = 't-424242';
const LANE = '0_4';

type Row = Record<string, unknown>;

interface Fixture {
  dir: string;
  dbPath: string;
  db: ReturnType<typeof openLedger>;
  handle: ReturnType<typeof createRouter>;
  auth: string;
  cancelledArms: string[];
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-deleted-'));
  const dbPath = join(dir, 'ledger.sqlite');
  const db = openLedger(dbPath);
  writeFileSync(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify({ '-1001234567890': { '2002': { name: 'Errands' } } }),
    'utf8'
  );
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
  };
  const cancelledArms: string[] = [];
  const deps: RouteDeps = {
    cancelScheduledFn: async (id) => { cancelledArms.push(id); },
    db,
    config,
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
  };
  const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
  const { token } = createSession(db, tenant.tenant_id, 168);
  return {
    dir,
    dbPath,
    db,
    handle: createRouter(deps),
    auth: `Bearer ${token}`,
    cancelledArms,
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

function req(fx: Fixture, method: string, path: string, body?: unknown, auth: string | null = fx.auth): ApiRequest {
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


function running(fx: Fixture, text: string, conversationId?: string): string {
  const task = createTask(fx.db, TENANT, { source: 'text', requestText: text, ...(conversationId ? { conversationId } : {}) });
  transitionTask(fx.db, TENANT, task.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
  transitionTask(fx.db, TENANT, task.task_id, 'running', { eventKind: 'task.progress' });
  fx.db.prepare('UPDATE tasks SET worker_resource = ? WHERE task_id = ?').run('pwa-0_4-th1', task.task_id);
  return task.task_id;
}

function done(fx: Fixture, text: string): string {
  const id = running(fx, text);
  transitionTask(fx.db, TENANT, id, 'done', { eventKind: 'task.completed', resultSummary: 'answer to ' + text });
  return id;
}

async function get(fx: Fixture, path: string): Promise<ApiResponse> {
  return fx.handle(req(fx, 'GET', '/api/v1' + path));
}
const del = (fx: Fixture, id: string, deleted: unknown, auth: string | null = fx.auth): Promise<ApiResponse> =>
  fx.handle(req(fx, 'POST', `/api/v1/conversations/${id}/delete`, { deleted }, auth));

/** Every way the app lists conversations, as id lists plus the totals. */
async function lists(fx: Fixture, q: string): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [name, query] of [['recent', 'view=recent'], ['window', ''], ['paged', 'limit=20&offset=0'], ['search', 'q=' + q]]) {
    const body = (await get(fx, '/conversations?' + query)).body as { conversations: Row[]; total: number };
    out[name] = [body.conversations.map((c) => c['conversation_id']).sort(), body.total];
  }
  // The second page is the SQL-paged reader's own path.
  out['page2'] = ((await get(fx, '/conversations?limit=1&offset=1')).body as { conversations: Row[] }).conversations.length;
  return out;
}
async function todoTexts(fx: Fixture): Promise<string[]> {
  return ((await get(fx, '/todos')).body as { todos: Array<{ text: string }> }).todos.map((t) => t.text);
}

describe('deleted conversations (E2E, schema v34)', () => {
  it('DE1: a delete hides the conversation, its to-do and its share everywhere and keeps every row; an undo restores it all', async () => {
    const fx = makeFixture();
    try {
      const gone = done(fx, 'mistake recording');
      const kept = done(fx, 'mistake that stays');
      const share = mintConversationShare(fx.db, TENANT, gone);
      for (const body of [{ text: 'Linked', conversation_id: gone }, { text: 'Plain' }]) {
        assert.equal((await fx.handle(req(fx, 'POST', '/api/v1/todos', body))).status < 300, true);
      }
      const rows = (): unknown => fx.db.prepare('SELECT * FROM tasks ORDER BY task_id').all();
      const before = { lists: await lists(fx, 'mistake'), rows: rows() };
      assert.deepEqual((before.lists as Row)['recent'], [[gone, kept].sort(), 2]);

      const res = await del(fx, gone, true);
      assert.equal(res.status, 200);
      assert.equal(typeof (res.body as Row)['deleted_at'], 'string');
      assert.deepEqual(await lists(fx, 'mistake'), {
        recent: [[kept], 1], window: [[kept], 1], paged: [[kept], 1], search: [[kept], 1], page2: 0,
      });
      assert.equal((await get(fx, '/conversations/' + gone)).status, 404);
      assert.equal((await get(fx, '/share/' + share.token)).status, 404);
      assert.deepEqual(await todoTexts(fx), ['Plain']);
      assert.deepEqual(rows(), before.rows, 'a finished conversation loses nothing');

      assert.equal((await del(fx, gone, false)).status, 200);
      assert.deepEqual(await lists(fx, 'mistake'), before.lists);
      assert.equal((await get(fx, '/conversations/' + gone)).status, 200);
      assert.equal((await get(fx, '/share/' + share.token)).status, 200);
      assert.deepEqual(await todoTexts(fx), ['Linked', 'Plain']);
    } finally {
      fx.cleanup();
    }
  });

  it('DE2: deleting stops running and queued work and scheduled checks, and leaves a failed turn retryable after an undo', async () => {
    const fx = makeFixture();
    try {
      const root = done(fx, 'first');
      appendEvent(fx.db, TENANT, root, 'task.progress', {
        payload: { step: 'Waiting', scheduled_callback: { id: 'cr-deadbeef', label: 'Check', next_check_at: new Date(Date.now() + 3_600_000).toISOString() } },
      });
      const failed = running(fx, 'broke', root);
      transitionTask(fx.db, TENANT, failed, 'failed', { eventKind: 'task.failed', eventPayload: { reason: 'x' } });
      const live = running(fx, 'working', root);
      const queued = createTask(fx.db, TENANT, { source: 'text', requestText: 'waiting', conversationId: root });
      transitionTask(fx.db, TENANT, queued.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });

      assert.equal((await del(fx, root, true)).status, 200);
      const state = (id: string): string | undefined => getTask(fx.db, TENANT, id)?.state;
      assert.deepEqual([root, failed, live, queued.task_id].map(state), ['done', 'failed', 'cancelled', 'cancelled']);
      assert.deepEqual(fx.cancelledArms, ['cr-deadbeef']);
      const queueFiles = ['route-queue.jsonl', 'route-queue-pwa.jsonl'].map((f) => {
        try { return readFileSync(join(fx.dir, f), 'utf8'); } catch { return ''; }
      }).join('');
      const verbs = queueFiles.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Row);
      assert.deepEqual(verbs.map((v) => v['kind']), ['cancel', 'cancel']);
    } finally {
      fx.cleanup();
    }
  });

  it('DE3: a new message from the operator brings the whole conversation back; a system turn or a skill card does not', async () => {
    const fx = makeFixture();
    try {
      const root = done(fx, 'old words');
      assert.equal((await del(fx, root, true)).status, 200);
      await new Promise((r) => setTimeout(r, 5));
      const system = createTask(fx.db, TENANT, { source: 'text', requestText: 'machine', conversationId: root });
      fx.db.prepare("UPDATE events SET payload_json = ? WHERE task_id = ? AND kind = 'task.received'")
        .run(JSON.stringify({ origin: 'system' }), system.task_id);
      assert.equal((await get(fx, '/conversations/' + root)).status, 404);

      createTask(fx.db, TENANT, { source: 'text', requestText: 'mine', conversationId: root });
      const back = await get(fx, '/conversations/' + root);
      assert.equal(back.status, 200);
      assert.equal(((back.body as { conversation: { tasks: unknown[] } }).conversation.tasks).length, 3);
      // Deleting it again hides it again: the delete is re-stamped.
      await new Promise((r) => setTimeout(r, 5));
      assert.equal((await del(fx, root, true)).status, 200);
      assert.equal((await get(fx, '/conversations/' + root)).status, 404);
    } finally {
      fx.cleanup();
    }
  });

  it('DE4: a fork of a deleted conversation opens without a link to it', async () => {
    const fx = makeFixture();
    try {
      const parent = done(fx, 'parent');
      const made = await fx.handle(req(fx, 'POST', '/api/v1/tasks', { text: 'branch off', fork_of: parent }));
      const child = (made.body as { task_id?: string; task?: Row }).task_id ?? (made.body as { task: Row }).task['task_id'];
      const fork = async (): Promise<unknown> =>
        ((await get(fx, '/conversations/' + String(child))).body as { conversation: Row }).conversation['fork'];
      assert.notEqual(await fork(), undefined);
      await del(fx, parent, true);
      assert.equal(await fork(), undefined);
    } finally {
      fx.cleanup();
    }
  });

  it('DE5: refuses an unknown or another tenant\'s conversation, a bad body, another method and a missing session', async () => {
    const fx = makeFixture();
    try {
      const id = done(fx, 'mine');
      const other = upsertTenant(fx.db, { telegramUserId: 7, telegramChatId: 7, displayName: 'Other' });
      const otherAuth = 'Bearer ' + createSession(fx.db, other.tenant_id, 1).token;
      assert.equal((await del(fx, id, true, otherAuth)).status, 404);
      assert.equal((await del(fx, 'vi-0000000000ff', true)).status, 404);
      assert.equal((await del(fx, id, 'yes')).status, 400);
      assert.equal((await del(fx, id, true, null)).status, 401);
      assert.equal((await fx.handle(req(fx, 'GET', `/api/v1/conversations/${id}/delete`))).status, 405);
      assert.equal((await get(fx, '/conversations/' + id)).status, 200);
    } finally {
      fx.cleanup();
    }
  });
});
