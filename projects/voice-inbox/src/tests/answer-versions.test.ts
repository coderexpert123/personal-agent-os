/** Answer versions: an edited message, or one that only changes the last answer, replaces it in place (2026-12-25). */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEvent, createTask, listEvents, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import { closedTurns } from '../conversation-context.js';
import { currentTurns, revisionLinkOf } from '../answer-versions.js';
import { listVisibleConversationTasks } from '../ledger.js';
import { createSession } from '../identity.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-answer-versions';

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-answer-versions-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const filesDir = join(dir, 'files');
  const deps: RouteDeps = {
    db,
    config: { port: 8787, inboxTopic: '0_0', sessionTtlHours: 168, pairingTtlMinutes: 10 },
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir,
    answerRewriteDir: join(dir, 'answer-rewrites'),
  };
  const handle = createRouter(deps);
  const T = upsertTenant(db, { telegramUserId: 1001, telegramChatId: 1001, displayName: 'Operator' }).tenant_id;
  const auth = `Bearer ${createSession(db, T, 168).token}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const url = new URL('/api/v1' + path, 'http://127.0.0.1');
    const req: ApiRequest = {
      method, pathname: url.pathname, query: url.searchParams,
      headers: { authorization: auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8'),
    };
    return handle(req);
  };
  const finish = (id: string, answer: string, payload: Record<string, unknown> = {}) => {
    transitionTask(db, T, id, 'routed', { eventKind: 'task.routed', routedTo: '0_5' });
    transitionTask(db, T, id, 'running', { eventKind: 'task.progress', eventPayload: { step: 'started' } });
    transitionTask(db, T, id, 'done', { eventKind: 'task.completed', eventPayload: payload, resultSummary: answer });
  };
  const send = async (body: Record<string, unknown>) => {
    const r = await call('POST', '/tasks', body);
    return { status: r.status, id: (r.body as { task_id?: string }).task_id ?? '' };
  };
  const link = (id: string) => revisionLinkOf(listEvents(db, T, id));
  return { db, T, filesDir, call, finish, send, link, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

describe('answer versions', () => {
  it('an edit is linked to the message it replaces, keeps its files, and the record shows one turn', async () => {
    const f = makeFixture();
    try {
      const first = createTask(f.db, f.T, { source: 'text', requestText: 'plan a trip to Mumbai' }).task_id;
      mkdirSync(join(f.filesDir, first), { recursive: true });
      writeFileSync(join(f.filesDir, first, 'map.txt'), 'map');
      writeFileSync(join(f.filesDir, first, 'result-old.txt'), 'made by the worker');
      f.finish(first, 'Mumbai plan');
      const edit = await f.send({ text: 'plan a trip to Pune', continues: first, revises: first, revise_kind: 'edit' });
      assert.equal(edit.status, 200);
      assert.deepEqual(f.link(edit.id), { task_id: first, kind: 'edit', by: 'operator' });
      assert.equal(readFileSync(join(f.filesDir, edit.id, 'map.txt'), 'utf8'), 'map');
      assert.equal(existsSync(join(f.filesDir, edit.id, 'result-old.txt')), false);
      const all = () => listVisibleConversationTasks(f.db, f.T, first);
      assert.deepEqual(currentTurns(f.db, f.T, all()).tasks.map((t) => t.task_id), [first], 'the old answer stands until the new one lands');
      f.finish(edit.id, 'Pune plan');
      const shorter = await f.send({ text: 'make it shorter', continues: first, revises: 'last' });
      assert.deepEqual(f.link(shorter.id), { task_id: edit.id, kind: 'tweak', by: 'operator' });
      f.finish(shorter.id, 'Pune, short');
      const turns = closedTurns(f.db, f.T, first);
      assert.deepEqual(turns.map((t) => [t.request, t.answer]), [['plan a trip to Pune\n\nUpdate: make it shorter', 'Pune, short']]);
      const again = await f.send({ text: 'plan a trip to Goa', continues: first, revises: shorter.id, revise_kind: 'edit' });
      assert.equal(existsSync(join(f.filesDir, again.id, 'map.txt')), true, 'files follow a changed answer back to the message it changed');
      const detail = (await f.call('GET', '/conversations/' + first)).body as { conversation: { answer_versions: boolean; tasks: Array<{ task_id: string; revises?: { task_id: string } }> } };
      assert.equal(detail.conversation.answer_versions, true);
      assert.deepEqual(detail.conversation.tasks.map((t) => t.revises?.task_id ?? null), [null, first, edit.id, shorter.id]);
    } finally { f.cleanup(); }
  });

  it('New message is recorded, and a bad or busy target is refused with nothing created', async () => {
    const f = makeFixture();
    try {
      const first = createTask(f.db, f.T, { source: 'text', requestText: 'a' }).task_id;
      f.finish(first, 'A');
      const other = createTask(f.db, f.T, { source: 'text', requestText: 'b' }).task_id;
      f.finish(other, 'B');
      assert.equal((await f.send({ text: 'x', continues: first, revises: other })).status, 404);
      const own = await f.send({ text: 'make it shorter', continues: first, revises: 'none' });
      assert.equal(f.link(own.id), null);
      assert.match(listEvents(f.db, f.T, own.id)[0]!.payload_json, /"revises":\{"task_id":null/);
      const before = listVisibleConversationTasks(f.db, f.T, first).length;
      assert.equal((await f.send({ text: 'x', continues: first, revises: first })).status, 409, 'work is running');
      assert.equal(listVisibleConversationTasks(f.db, f.T, first).length, before);
    } finally { f.cleanup(); }
  });

  it('an automatic change can be made its own message, once, and leaves no step in the work log', async () => {
    const f = makeFixture();
    try {
      const first = createTask(f.db, f.T, { source: 'text', requestText: 'a' }).task_id;
      f.finish(first, 'A');
      const tweak = createTask(f.db, f.T, { source: 'text', requestText: 'shorter', conversationId: first }).task_id;
      appendEvent(f.db, f.T, tweak, 'task.routed', { payload: { revises: { task_id: first, kind: 'tweak', by: 'brain' } } });
      assert.equal(f.link(tweak)?.by, 'brain');
      f.finish(tweak, 'A-');
      assert.equal((await f.call('POST', `/tasks/${tweak}/detach`)).status, 200);
      assert.equal(f.link(tweak), null);
      assert.equal((await f.call('POST', `/tasks/${tweak}/detach`)).status, 409);
      const detail = (await f.call('GET', '/conversations/' + first)).body as { conversation: { tasks: Array<{ revises?: unknown; events: Array<{ payload: Record<string, unknown> }> }> } };
      assert.equal(detail.conversation.tasks[1]!.revises, undefined);
      assert.equal(detail.conversation.tasks[1]!.events.filter((e) => 'revises' in e.payload && !('routed_to' in e.payload) && e.payload['revises'] !== null
        && (e.payload['revises'] as { task_id: unknown }).task_id === null).length, 0);
    } finally { f.cleanup(); }
  });
});

describe('answer versions on screen', () => {
  const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'app.js'), 'utf8');
  const start = app.indexOf('/** The turn this one is a new version of');
  const src = app.slice(start, app.indexOf('/** "‹ Version 2 of 3 ›"'));
  type Turn = { task_id: string; state?: string; turn_requests?: Array<{ task_id: string }>; versions?: { at: number; of: number } };
  const picks = new Map<string, { at: number; of: number }>();
  const fold = new Function('state', src + '; return foldAnswerVersions;')({ answerVersions: picks }) as (c: { tasks: unknown[] }) => { tasks: Turn[] };
  const t = (n: number, over: Record<string, unknown> = {}) => ({ task_id: 't' + n, state: 'done', result_summary: 'r' + n, created_at: new Date(n * 1000).toISOString(), events: [], ...over });
  const to = (n: number, kind = 'tweak') => ({ revises: { task_id: 't' + n, kind } });

  it('shows the newest version in the first turn\'s place, and the arrows\' pick until a newer one lands', () => {
    picks.clear();
    const conv = { tasks: [t(1), t(2), t(3, to(1)), t(4, to(3, 'edit'))] };
    assert.deepEqual(fold(conv).tasks.map((x) => x.task_id), ['t4', 't2']);
    assert.deepEqual(fold(conv).tasks[0]!.turn_requests!.map((r) => r.task_id), ['t4'], 'an edit shows its own words');
    picks.set('t1', { at: 1, of: 3 });
    const mid = fold(conv).tasks[0]!;
    assert.equal(mid.task_id, 't3');
    assert.deepEqual(mid.turn_requests!.map((r) => r.task_id), ['t1', 't3'], 'a change shows under the words it changed');
    assert.equal(fold({ tasks: [...conv.tasks, t(5, to(4))] }).tasks[0]!.task_id, 't5');
  });

  it('an update keeps the messages as sent and lists every update so far, numbered in the order sent', () => {
    picks.clear();
    const both = t(1, { turn_requests: [t(1), t(2)] });
    const shown = fold({ tasks: [both, t(3, to(1)), t(4, to(3))] }).tasks[0]!;
    assert.deepEqual((shown.turn_requests as Array<{ task_id: string; version_change?: number }>).map((r) => [r.task_id, r.version_change ?? 0]),
      [['t1', 0], ['t2', 0], ['t3', 1], ['t4', 2]]);
    assert.ok(!app.includes('Edit this message'), 'a sent message has no pencil');
  });

  it('a stopped version that never answered gives way; no versions leaves the conversation alone', () => {
    picks.clear();
    const kept = fold({ tasks: [t(1), t(2, { ...to(1), state: 'cancelled', result_summary: null })] }).tasks;
    assert.deepEqual(kept.map((x) => [x.task_id, x.versions]), [['t1', undefined]]);
    const plain = { tasks: [t(1), t(2)] };
    assert.equal(fold(plain), plain);
  });
});
