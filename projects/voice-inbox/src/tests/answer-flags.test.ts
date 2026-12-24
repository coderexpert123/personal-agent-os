/** Flags on answers (2026-12-23): /tasks/:id/flag. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, openLedger, upsertTenant } from '../ledger.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-answer-flags';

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
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-answer-flags-'));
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
    answerFlagsPath: join(dir, 'answer-flags.jsonl'),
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

describe('/tasks/:id/flag', () => {
  it('saves what ran and what the person said, returns it, and takes it back', async () => {
    const f = makeFixture();
    try {
      const t = createTask(f.db, f.opTenantId, { source: 'text', requestText: 'rename the button' });
      f.db.prepare("UPDATE tasks SET worker_model = 'claude-opus-5-6', worker_effort = 'max', worker_cli = 'claude' WHERE task_id = ?").run(t.task_id);
      const path = `/api/v1/tasks/${t.task_id}/flag`;
      assert.deepEqual((await f.handle(req('GET', path, undefined, f.opAuth))).body, { ok: true, flag: { fit: null, note: '' } });
      const before = (f.db.prepare('SELECT count(*) n FROM tasks').get() as { n: number }).n;
      assert.equal((await f.handle(req('PUT', path, { fit: 'heavy', note: ' a small edit ' }, f.opAuth))).status, 200);
      assert.equal((f.db.prepare('SELECT count(*) n FROM tasks').get() as { n: number }).n, before, 'a flag starts no work');
      assert.deepEqual((await f.handle(req('GET', path, undefined, f.opAuth))).body, { ok: true, flag: { fit: 'heavy', note: 'a small edit' } });
      const row = JSON.parse(readFileSync(join(f.dir, 'answer-flags.jsonl'), 'utf8').trim());
      assert.equal(row.model, 'claude-opus-5-6'); assert.equal(row.effort, 'max'); assert.equal(row.asked, 'rename the button');
      await f.handle(req('PUT', path, { fit: null }, f.opAuth));
      assert.deepEqual((await f.handle(req('GET', path, undefined, f.opAuth))).body, { ok: true, flag: { fit: null, note: '' } });
    } finally { f.cleanup(); }
  });
  it('refuses a wrong value, another person\'s task and a member', async () => {
    const f = makeFixture();
    try {
      const mine = createTask(f.db, f.opTenantId, { source: 'text', requestText: 'x' }).task_id;
      const theirs = createTask(f.db, f.memberTenantId, { source: 'text', requestText: 'y' }).task_id;
      assert.equal((await f.handle(req('PUT', `/api/v1/tasks/${mine}/flag`, { fit: 'huge' }, f.opAuth))).status, 400);
      assert.equal((await f.handle(req('PUT', `/api/v1/tasks/${theirs}/flag`, { fit: 'light' }, f.opAuth))).status, 404);
      assert.equal((await f.handle(req('PUT', `/api/v1/tasks/${theirs}/flag`, { fit: 'light' }, f.memberAuth))).status, 403);
    } finally { f.cleanup(); }
  });
});
