/**
 * Notes in the conversation search: GET /api/v1/conversations?q= through the real router also matches
 * the text of a conversation's active notes. Notes have no separate search.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'vi-thread-notes-search-'));
process.env.PA_HOME = HOME;
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-thread-notes-search';

import { createTask, openLedger, setConversationMeta, transitionTask, upsertTenant } from '../ledger.js';
import { createRouter, type ApiRequest, type ApiResponse, type RouteDeps } from '../routes.js';
import { loadConfig, type VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';
import { createThreadNotesEngine } from '../thread-notes-engine.js';
import { addNote, editNote } from '../thread-notes-store.js';

after(() => rmSync(HOME, { recursive: true, force: true }));
void loadConfig;

function req(method: string, path: string, auth: string | null): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (auth !== null) headers['authorization'] = auth;
  return { method, pathname: url.pathname, query: url.searchParams, headers, body: Buffer.alloc(0) };
}

const found = (r: ApiResponse): string[] =>
  (r.body as { conversations: { conversation_id: string }[] }).conversations.map((c) => c.conversation_id).sort();

function fixture(withEngine = true) {
  const dir = mkdtempSync(join(tmpdir(), 'vi-thread-notes-search-fx-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = { port: 8787, inboxTopic: '0_0', sessionTtlHours: 168, pairingTtlMinutes: 10 };
  const engine = createThreadNotesEngine({
    db,
    answerThread: async () => ({ ok: true, answer: 'x', by: 'model', notFound: false }),
    refreshNotes: async () => ({ ok: true, ops: [], by: 'model' }),
    spokenSave: true, historyMaxChars: 800000, quietMs: 45000, answerBudgetMs: 30000, refreshBudgetMs: 60000, dailyCap: 400,
    log: () => undefined,
  });
  const deps: RouteDeps = {
    db, config, repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'), routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'), answersDir: join(dir, 'answers'), filesDir: join(dir, 'files'),
    ...(withEngine ? { notesEngine: engine } : {}),
  };
  const a = upsertTenant(db, { telegramUserId: 7001, telegramChatId: 7001, displayName: 'A' }).tenant_id;
  const b = upsertTenant(db, { telegramUserId: 7002, telegramChatId: 7002, displayName: 'B' }).tenant_id;
  db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(b);
  const conv = (tenant: string, text: string, title: string | null): string => {
    const t = createTask(db, tenant, { source: 'text', requestText: text });
    transitionTask(db, tenant, t.task_id, 'running', { eventKind: 'task.progress' });
    transitionTask(db, tenant, t.task_id, 'done', { eventKind: 'task.completed', resultSummary: 'ok' });
    if (title !== null) setConversationMeta(db, tenant, t.conversation_id, { title }, '2026-12-02T08:00:00.000Z');
    return t.conversation_id;
  };
  const c1 = conv(a, 'plan one', 'Trip planning');
  const c2 = conv(a, 'plan two', 'Taxes');
  const c3 = conv(a, 'plan three', null);
  const cb = conv(b, 'b work', 'B private');
  const at = (m: number) => new Date(Date.UTC(2026, 11, 2, 9, m, 0));
  const add = (t: string, c: string, text: string, m: number) => addNote(db, t, c, { text }, at(m));
  add(a, c1, 'Budget for March is 3000', 1);
  const pinned = add(a, c1, 'BUDGET march review notes', 2);
  editNote(db, a, c1, pinned.id, { version: pinned.version, pinned: true }, at(3));
  add(a, c2, 'Budget only, no month here', 4);
  add(a, c2, '**Deadlines**\n- march 31 filing\n- budget sign-off', 5);
  add(a, c3, 'Discount is 50% off', 6);
  add(a, c3, 'Use key a_b for the lookup', 7);
  add(a, c1, 'Flight is on Friday', 8);
  const gone = add(a, c3, 'budget march dismissed idea', 9);
  db.prepare(`UPDATE conversation_notes SET status = 'dismissed' WHERE note_id = ?`).run(gone.id);
  add(b, cb, 'Budget march secret of tenant B', 10);
  return {
    db, a, b, c1, c2, c3, cb, handle: createRouter(deps),
    authA: `Bearer ${createSession(db, a, 168).token}`, authB: `Bearer ${createSession(db, b, 168).token}`,
    cleanup: () => { try { db.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); },
  };
}

describe('conversation search reads notes', () => {
  const search = (f: ReturnType<typeof fixture>, q: string, auth = f.authA) =>
    f.handle(req('GET', '/api/v1/conversations?q=' + encodeURIComponent(q), auth));

  it('NS1 a word only in a note finds its conversation; multi-term AND, tenant-fenced, total agrees', async () => {
    const f = fixture();
    try {
      const r = await search(f, 'budget MARCH');
      assert.deepEqual(found(r), [f.c1, f.c2].sort());
      assert.equal((r.body as { total: number }).total, 2);
      assert.deepEqual(found(await search(f, 'budget march', f.authB)), [f.cb]);
      // One term from the title, one from a note.
      assert.deepEqual(found(await search(f, 'trip flight')), [f.c1]);
    } finally { f.cleanup(); }
  });

  it('NS2 dismissed notes never match; wildcards and hostile text stay literal', async () => {
    const f = fixture();
    try {
      assert.deepEqual(found(await search(f, 'dismissed')), []);
      assert.deepEqual(found(await search(f, '50%')), [f.c3]);
      assert.deepEqual(found(await search(f, 'a_b')), [f.c3]);
      assert.deepEqual(found(await search(f, "' OR 1=1 --")), []);
      assert.deepEqual(found(await search(f, '%', f.authB)), []);
    } finally { f.cleanup(); }
  });

  it('NS3 the separate notes search endpoint is gone', async () => {
    const f = fixture();
    try {
      assert.equal((await f.handle(req('GET', '/api/v1/notes?q=budget', f.authA))).status, 404);
    } finally { f.cleanup(); }
  });
});
