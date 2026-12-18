/**
 * Recordings sent inside an answer without waiting for their words (2026-12-17).
 * The answer lands at once; the worker's resume waits until the words are in.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerAndResume } from '../answer-resume.js';
import { createDictation } from '../dictation-store.js';
import { createSession } from '../identity.js';
import { createRouter, type RouteDeps } from '../routes.js';
import { createInputRequest, createTask, getInputRequest, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import {
  VOICE_PENDING_WORDS, VOICE_WAIT_MS, fillVoiceRefs, holdVoiceAnswer, readVoiceRef, resumeHeldVoiceAnswers,
  settleHeldVoiceAnswer, settledVoiceValue, voiceRefs,
} from '../voice-answer.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-voice-answer';

const A = 'dic-00000000000a';
const B = 'dic-00000000000b';
const mark = (id: string) => `[[voice:${id}]]`;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'vi-voice-answer-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const tenantId = upsertTenant(db, { telegramUserId: 42, telegramChatId: -1001, displayName: 'Op' }).tenant_id;
  const deps = { db, filesDir: join(dir, 'files'), routeQueuePath: join(dir, 'q.jsonl'), answersDir: join(dir, 'answers') };
  const take = (id: string, state = 'pending', text: string | null = null): void => {
    const d = join(deps.filesDir, 'dictation', id);
    mkdirSync(d, { recursive: true });
    const rec = createDictation(d, tenantId, '.webm', 1000, id);
    writeFileSync(join(d, 'record.json'), JSON.stringify({ ...rec, state, text }));
  };
  const ask = () => {
    const t = createTask(db, tenantId, { source: 'text', requestText: 'x' });
    transitionTask(db, tenantId, t.task_id, 'routed', { eventKind: 'task.routed', routedTo: '-1001234567890_2002', routingReason: 't' });
    transitionTask(db, tenantId, t.task_id, 'running', { eventKind: 'task.progress', eventPayload: { step: 's' } });
    const r = createInputRequest(db, tenantId, t.task_id, { kind: 'choice', prompt: 'Which?', params: { options: ['Yes', 'No'] } });
    return { taskId: t.task_id, requestId: r.request.request_id };
  };
  const queue = () => existsSync(deps.routeQueuePath) ? readFileSync(deps.routeQueuePath, 'utf8').split('\n').filter(Boolean) : [];
  return { dir, db, tenantId, deps, take, ask, queue, end: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

describe('voice answers', () => {
  it('finds markers and fills them, form steps included, quotes and newlines safe', () => {
    assert.deepEqual(voiceRefs(`Yes\n\n${mark(A)}\n\n${mark(B)}`), [A, B]);
    const form = JSON.stringify({ steps: { a: mark(A), b: 'typed' }, files: {} });
    const out = JSON.parse(fillVoiceRefs('form', form, () => 'he said "go"\n$& now')) as { steps: Record<string, string> };
    assert.deepEqual(out.steps, { a: 'he said "go"\n$& now', b: 'typed' });
  });

  it('another account cannot reference a recording', () => {
    const fx = fixture();
    try {
      fx.take(A, 'done', 'hi');
      assert.ok(readVoiceRef(fx.deps.filesDir, fx.tenantId, A));
      assert.equal(readVoiceRef(fx.deps.filesDir, 'someone-else', A), undefined);
    } finally { fx.end(); }
  });

  it('a failed or silent recording, and one that takes too long, reaches the worker as its audio file', () => {
    const fx = fixture();
    try {
      fx.take(A, 'failed');
      fx.take(B);
      const v = (id: string, giveUp: boolean) => settledVoiceValue(fx.deps.filesDir, fx.tenantId, 'choice', mark(id), giveUp);
      assert.match(v(A, false)!, /could not be turned into text.*audio\.webm/);
      assert.equal(v(B, false), undefined);
      assert.match(v(B, true)!, /audio\.webm/);
    } finally { fx.end(); }
  });

  it('the answer lands at once and the worker resumes exactly once, with the words', async () => {
    const fx = fixture();
    try {
      fx.take(A);
      const { taskId, requestId } = fx.ask();
      const value = `Yes\n\n${mark(A)}`;
      holdVoiceAnswer(fx.deps, { tenantId: fx.tenantId, taskId, requestId, kind: 'choice', value });
      await answerAndResume(fx.db, fx.tenantId, taskId, requestId,
        { kind: 'value', value: fillVoiceRefs('choice', value, () => VOICE_PENDING_WORDS) }, { ...fx.deps, holdResume: true });
      const row = getInputRequest(fx.db, fx.tenantId, taskId, requestId)!;
      assert.equal(row.status, 'answered');
      assert.equal(await settleHeldVoiceAnswer(fx.deps, requestId), false, 'still waiting for the words');
      assert.equal(fx.queue().length, 0, 'the worker is not resumed yet');
      fx.take(A, 'done', ' but after three ');
      assert.equal(resumeHeldVoiceAnswers(fx.deps), 1, 'a restart finds it again');
      assert.equal(await settleHeldVoiceAnswer(fx.deps, requestId), true);
      assert.equal(readFileSync(row.answer_pointer!, 'utf8'), 'Yes\n\nbut after three');
      assert.equal(fx.queue().length, 1);
      assert.equal(await settleHeldVoiceAnswer(fx.deps, requestId), true);
      assert.equal(fx.queue().length, 1, 'never resumed twice');
    } finally { fx.end(); }
  });

  it('a task cancelled meanwhile is not resumed, and the wait has an end', async () => {
    const fx = fixture();
    try {
      fx.take(A);
      for (const cancel of [true, false]) {
        const { taskId, requestId } = fx.ask();
        holdVoiceAnswer(fx.deps, { tenantId: fx.tenantId, taskId, requestId, kind: 'choice', value: mark(A) });
        await answerAndResume(fx.db, fx.tenantId, taskId, requestId, { kind: 'value', value: 'w' }, { ...fx.deps, holdResume: true });
        if (cancel) transitionTask(fx.db, fx.tenantId, taskId, 'cancelled', { eventKind: 'task.cancelled' });
        assert.equal(await settleHeldVoiceAnswer(fx.deps, requestId, Date.now() + (cancel ? 0 : VOICE_WAIT_MS + 5000)), true);
        assert.equal(fx.queue().length, cancel ? 0 : 1);
      }
    } finally { fx.end(); }
  });

  it('the real answer route: taken at once, the words follow, one resume; an unknown recording is refused', async () => {
    const fx = fixture();
    try {
      writeFileSync(join(fx.dir, 'names.json'), '{}');
      const handle = createRouter({
        ...fx.deps, repoRoot: '/repo', pairingCodesPath: join(fx.dir, 'codes.json'), topicNamesPath: join(fx.dir, 'names.json'),
        pushStorageDir: join(fx.dir, 'push'),
        config: { port: 8787, inboxTopic: '-1001234567890_0', sessionTtlHours: 168, pairingTtlMinutes: 10, minAudioBytes: 8192 },
      } as RouteDeps);
      const authorization = `Bearer ${createSession(fx.db, fx.tenantId, 168).token}`;
      const { taskId, requestId } = fx.ask();
      const post = (value: string) => {
        const url = new URL(`/api/v1/tasks/${taskId}/inputs/${requestId}`, 'http://127.0.0.1');
        return handle({
          method: 'POST', pathname: url.pathname, query: url.searchParams, remoteAddress: '203.0.113.9',
          headers: { authorization, 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ kind: 'choice', value })),
        });
      };
      assert.equal((await post(mark(B))).status, 400);
      fx.take(A);
      assert.equal((await post(`Yes\n\n${mark(A)}`)).status, 200);
      const row = getInputRequest(fx.db, fx.tenantId, taskId, requestId)!;
      assert.equal(row.status, 'answered');
      assert.ok(!readFileSync(row.answer_pointer!, 'utf8').includes('[[voice:'));
      assert.equal(fx.queue().length, 0);
      fx.take(A, 'done', 'after three');
      for (let i = 0; i < 60 && fx.queue().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
      assert.equal(readFileSync(row.answer_pointer!, 'utf8'), 'Yes\n\nafter three');
      assert.equal(fx.queue().length, 1);
    } finally { fx.end(); }
  });
});
