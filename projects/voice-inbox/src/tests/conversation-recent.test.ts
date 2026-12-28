/**
 * Latest-first conversation detail (2026-12-27): GET /api/v1/conversations/:id
 * accepts optional ?recent=N and ?from=<task_id>, returns only the latest
 * turns (keeping live/pending/unviewed turns and version chains), adds
 * omitted_count, and leaves the no-parameter response exactly as before.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendEvent,
  createTask,
  openLedger,
  setConversationViewed,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import { createFollowup } from '../followups.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-conversation-recent';

const T = 't-424242';

interface Fixture {
  db: ReturnType<typeof openLedger>;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  auth: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-conversation-recent-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(join(dir, 'telegram-topic-names.json'), JSON.stringify({}), 'utf8');
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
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
  const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
  const { token } = createSession(db, tenant.tenant_id, 168);
  return {
    db,
    deps,
    handle: createRouter(deps),
    auth: `Bearer ${token}`,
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

function makeReq(method: string, path: string, auth: string): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers: { authorization: auth },
    body: Buffer.alloc(0),
  };
}

/** Deterministic monotonically increasing timestamps: turn n at minute n. */
function time(n: number): string {
  return `2026-01-01T00:${String(n).padStart(2, '0')}:00.000Z`;
}

function setTimes(f: Fixture, taskId: string, n: number): void {
  f.db.prepare('UPDATE tasks SET created_at = ?, updated_at = ? WHERE task_id = ?').run(time(n), time(n), taskId);
}

function finishTurn(f: Fixture, taskId: string, n: number): void {
  transitionTask(f.db, T, taskId, 'routed', { eventKind: 'task.routed', at: time(n) });
  transitionTask(f.db, T, taskId, 'running', { eventKind: 'task.progress', at: time(n) });
  transitionTask(f.db, T, taskId, 'done', { eventKind: 'task.completed', at: time(n), resultSummary: `answer ${n}` });
  setTimes(f, taskId, n);
}

function seedDoneTurns(f: Fixture, count: number): { conversationId: string; tasks: string[] } {
  const root = createTask(f.db, T, { source: 'text', requestText: 'turn 1' });
  finishTurn(f, root.task_id, 1);
  const ids = [root.task_id];
  for (let n = 2; n <= count; n += 1) {
    const t = createTask(f.db, T, { source: 'text', requestText: `turn ${n}`, conversationId: root.task_id });
    finishTurn(f, t.task_id, n);
    ids.push(t.task_id);
  }
  return { conversationId: root.task_id, tasks: ids };
}

async function getDetail(f: Fixture, conversationId: string, query = ''): Promise<Record<string, unknown>> {
  const res = await f.handle(makeReq('GET', `/api/v1/conversations/${conversationId}${query}`, f.auth));
  assert.equal(res.status, 200);
  const body = res.body as { conversation: Record<string, unknown> };
  return body.conversation;
}

describe('conversation detail latest-first slicing', () => {
  it('no params: full turn list, no omitted_count key, summary fields over all turns', async () => {
    const f = makeFixture();
    try {
      const { conversationId, tasks } = seedDoneTurns(f, 10);
      const conv = await getDetail(f, conversationId);
      assert.equal(Object.prototype.hasOwnProperty.call(conv, 'omitted_count'), false);
      assert.deepEqual((conv.tasks as Array<{ task_id: string }>).map((t) => t.task_id), tasks);
      assert.equal(conv.task_count, 10);
      assert.equal(conv.latest_task_id, tasks[9]);
    } finally {
      f.cleanup();
    }
  });

  it('recent=N keeps only the latest N terminal turns and reports omitted_count', async () => {
    const f = makeFixture();
    try {
      const { conversationId, tasks } = seedDoneTurns(f, 10);
      const conv = await getDetail(f, conversationId, '?recent=3');
      assert.deepEqual((conv.tasks as Array<{ task_id: string }>).map((t) => t.task_id), tasks.slice(7));
      assert.equal(conv.omitted_count, 7);
      assert.equal(conv.task_count, 10, 'task_count stays over ALL turns');
      assert.equal(conv.latest_task_id, tasks[9]);
      assert.equal(conv.request_text, 'turn 1');
    } finally {
      f.cleanup();
    }
  });

  it('recent=N keeps a non-terminal (running) turn and everything after it', async () => {
    const f = makeFixture();
    try {
      // Turn 4 is still running; turns 5..10 finished after it.
      const root = createTask(f.db, T, { source: 'text', requestText: 'turn 1' });
      finishTurn(f, root.task_id, 1);
      const ids = [root.task_id];
      for (let n = 2; n <= 10; n += 1) {
        const t = createTask(f.db, T, { source: 'text', requestText: `turn ${n}`, conversationId: root.task_id });
        if (n === 4) {
          transitionTask(f.db, T, t.task_id, 'routed', { eventKind: 'task.routed', at: time(n) });
          transitionTask(f.db, T, t.task_id, 'running', { eventKind: 'task.progress', at: time(n) });
          setTimes(f, t.task_id, n);
        } else {
          finishTurn(f, t.task_id, n);
        }
        ids.push(t.task_id);
      }
      const conv = await getDetail(f, root.task_id, '?recent=2');
      assert.deepEqual((conv.tasks as Array<{ task_id: string }>).map((t) => t.task_id), ids.slice(3));
      assert.equal(conv.omitted_count, 3);
    } finally {
      f.cleanup();
    }
  });

  it('recent=N keeps the first turn with a pending input request even when that turn is terminal', async () => {
    const f = makeFixture();
    try {
      const { conversationId, tasks } = seedDoneTurns(f, 10);
      // Turn 4 carries a pending input request while its task stays done.
      f.db.prepare(
        `INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)
         VALUES (?, ?, ?, 'text', 'Need the code', '{}', 'pending', ?)`
      ).run('ir-000000000004', tasks[3], T, time(4));
      const conv = await getDetail(f, conversationId, '?recent=2');
      assert.deepEqual((conv.tasks as Array<{ task_id: string }>).map((t) => t.task_id), tasks.slice(3));
      assert.equal(conv.omitted_count, 3);
    } finally {
      f.cleanup();
    }
  });

  it('recent=N keeps the first turn with a pending follow-up', async () => {
    const f = makeFixture();
    try {
      const { conversationId, tasks } = seedDoneTurns(f, 10);
      // Enable the follow-ups shape on the router, then give turn 4 a still-open follow-up.
      f.deps.followups = {} as NonNullable<RouteDeps['followups']>;
      createFollowup(f.db, { tenantId: T, taskId: tasks[3], conversationId, requested: 'queue', at: time(4) });
      const conv = await getDetail(f, conversationId, '?recent=2');
      assert.deepEqual((conv.tasks as Array<{ task_id: string }>).map((t) => t.task_id), tasks.slice(3));
      assert.equal(conv.omitted_count, 3);
    } finally {
      f.cleanup();
    }
  });

  it('recent=N keeps the first turn updated after viewed_at (never viewed keeps other rules only)', async () => {
    const f = makeFixture();
    try {
      const first = seedDoneTurns(f, 10);
      setConversationViewed(f.db, T, first.conversationId, { now: new Date(time(5)) });
      const conv = await getDetail(f, first.conversationId, '?recent=3');
      // Turn 5 updated at 00:05 is not after viewed_at; turn 6 is.
      assert.deepEqual((conv.tasks as Array<{ task_id: string }>).map((t) => t.task_id), first.tasks.slice(5));
      assert.equal(conv.omitted_count, 5);

      // Never viewed: no viewed_at rule, so recent=3 cuts to the last 3 only.
      const second = seedDoneTurns(f, 10);
      const never = await getDetail(f, second.conversationId, '?recent=3');
      assert.deepEqual((never.tasks as Array<{ task_id: string }>).map((t) => t.task_id), second.tasks.slice(7));
      assert.equal(never.omitted_count, 7);
    } finally {
      f.cleanup();
    }
  });

  it('recent=N widens the cut until no answer-version chain is split', async () => {
    const f = makeFixture();
    try {
      const { conversationId, tasks } = seedDoneTurns(f, 10);
      // Chain: turn 6 revises turn 3; turn 10 revises turn 6.
      appendEvent(f.db, T, tasks[5], 'task.progress', { payload: { revises: { task_id: tasks[2], kind: 'tweak', by: 'operator' } } });
      appendEvent(f.db, T, tasks[9], 'task.progress', { payload: { revises: { task_id: tasks[5], kind: 'edit', by: 'operator' } } });
      const conv = await getDetail(f, conversationId, '?recent=2');
      assert.deepEqual((conv.tasks as Array<{ task_id: string }>).map((t) => t.task_id), tasks.slice(2));
      assert.equal(conv.omitted_count, 2);
    } finally {
      f.cleanup();
    }
  });

  it('a sliced payload carries revision_count over ALL turns (omitted revisions included)', async () => {
    const f = makeFixture();
    try {
      const { conversationId, tasks } = seedDoneTurns(f, 10);
      // Turn 4 revises turn 2; both land in the omitted older slice for recent=2.
      appendEvent(f.db, T, tasks[3], 'task.progress', { payload: { revises: { task_id: tasks[1], kind: 'edit', by: 'operator' } } });
      const conv = await getDetail(f, conversationId, '?recent=2');
      assert.deepEqual((conv.tasks as Array<{ task_id: string }>).map((t) => t.task_id), tasks.slice(8));
      assert.equal(conv.omitted_count, 8);
      assert.equal(conv.revision_count, 1, 'the omitted revised answer still subtracts from the message count');
      // A no-params payload keeps its old shape (no revision_count key).
      const full = await getDetail(f, conversationId);
      assert.equal(Object.prototype.hasOwnProperty.call(full, 'revision_count'), false);
    } finally {
      f.cleanup();
    }
  });

  it('from=<task_id> starts at that turn (with the same version-chain widening)', async () => {
    const f = makeFixture();
    try {
      const { conversationId, tasks } = seedDoneTurns(f, 10);
      const plain = await getDetail(f, conversationId, `?from=${tasks[3]}`);
      assert.deepEqual((plain.tasks as Array<{ task_id: string }>).map((t) => t.task_id), tasks.slice(3));
      assert.equal(plain.omitted_count, 3);

      // from turn 4, which revises turn 2: turn 2 must come along too.
      appendEvent(f.db, T, tasks[3], 'task.progress', { payload: { revises: { task_id: tasks[1], kind: 'edit', by: 'operator' } } });
      const widened = await getDetail(f, conversationId, `?from=${tasks[3]}`);
      assert.deepEqual((widened.tasks as Array<{ task_id: string }>).map((t) => t.task_id), tasks.slice(1));
      assert.equal(widened.omitted_count, 1);
    } finally {
      f.cleanup();
    }
  });

  it('unknown from=<task_id> falls back to recent=8 rules', async () => {
    const f = makeFixture();
    try {
      const { conversationId, tasks } = seedDoneTurns(f, 10);
      const conv = await getDetail(f, conversationId, '?from=vi-ffffffffffff');
      assert.deepEqual((conv.tasks as Array<{ task_id: string }>).map((t) => t.task_id), tasks.slice(2));
      assert.equal(conv.omitted_count, 2);
    } finally {
      f.cleanup();
    }
  });
});
