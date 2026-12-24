/** A style note rewrites the answer it was left on (2026-12-23). */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, getTask, openLedger, upsertTenant } from '../ledger.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import { parseRewrite, type RewritePrompt } from '../answer-rewrite.js';
import { createSession } from '../identity.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-answer-rewrite';

const LONG = 'The export works. First open Settings, then tap Export. The file is named notes.csv.';

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-answer-rewrite-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const prompts: RewritePrompt[] = [];
  const waiting: Array<(text: string | null) => void> = [];
  const deps: RouteDeps = {
    db,
    config: { port: 8787, inboxTopic: '0_0', sessionTtlHours: 168, pairingTtlMinutes: 10 },
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
    answerFlagsPath: join(dir, 'answer-flags.jsonl'),
    answerRewriteDir: join(dir, 'answer-rewrites'),
    answerRewriteModel: (prompt) => new Promise((resolve) => {
      prompts.push(prompt);
      waiting.push((text) => resolve(text === null ? { ok: false } : { ok: true, text, model: 'test-model' }));
    }),
  };
  const handle = createRouter(deps);
  const op = upsertTenant(db, { telegramUserId: 1001, telegramChatId: 1001, displayName: 'Operator' });
  const auth = `Bearer ${createSession(db, op.tenant_id, 168).token}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const url = new URL(path, 'http://127.0.0.1');
    const req: ApiRequest = {
      method, pathname: url.pathname, query: url.searchParams,
      headers: { authorization: auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8'),
    };
    return handle(req);
  };
  const task = createTask(db, op.tenant_id, { source: 'text', requestText: 'how do I export my notes' });
  db.prepare("UPDATE tasks SET state = 'done', result_summary = ?, result_short = ?, result_structured = ? WHERE task_id = ?")
    .run(LONG, 'Export works.', '{"blocks":[]}', task.task_id);
  const path = `/api/v1/tasks/${task.task_id}`;
  return {
    prompts,
    row: () => getTask(db, op.tenant_id, task.task_id)!,
    note: async (note: string) => (await call('PUT', path + '/flag', { fit: null, note })).body as { rewriting: boolean },
    view: async () => ((await call('GET', path)).body as { task: { answer_rewrite?: { state: string; rewritten: boolean } } }).task.answer_rewrite,
    restore: async () => (await call('DELETE', path + '/rewrite')).status,
    answer: async (text: string | null, at = waiting.length - 1) => {
      waiting[at]!(text);
      await new Promise((r) => setImmediate(r));
    },
    cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

describe('a style note rewrites the answer', () => {
  it('changes the same task and puts the first text back exactly', async () => {
    const f = makeFixture();
    try {
      assert.equal((await f.note('as numbered steps')).rewriting, true);
      assert.deepEqual(await f.view(), { state: 'working', rewritten: false, note: 'as numbered steps' });
      assert.equal(f.row().result_summary, LONG);
      assert.match(f.prompts[0]!.turn, /as numbered steps/);
      await f.answer('1. Open Settings.\n2. Tap Export.\n=== SHORT ===\nTwo steps to export.');
      assert.equal(f.row().result_summary, '1. Open Settings.\n2. Tap Export.');
      assert.equal(f.row().result_short, 'Two steps to export.');
      assert.equal(f.row().result_structured, null);
      assert.equal((await f.view())?.state, 'done');
      assert.equal(await f.restore(), 200);
      assert.equal(f.row().result_summary, LONG);
      assert.equal(f.row().result_short, 'Export works.');
      assert.equal(f.row().result_structured, '{"blocks":[]}');
      assert.equal((await f.view())?.rewritten, false);
      assert.equal(await f.restore(), 409);
      assert.equal((await f.note('as numbered steps')).rewriting, false, 'saving the sheet again does not undo the undo');
    } finally { f.cleanup(); }
  });

  it('keeps the first text across a second note', async () => {
    const f = makeFixture();
    try {
      await f.note('shorter');
      await f.answer('Settings, then Export.');
      await f.note('shorter, and name the file');
      assert.match(f.prompts[1]!.turn, /Settings, then Export\./);
      assert.ok(f.prompts[1]!.turn.includes(LONG), 'what the first rewrite cut can still come back');
      await f.answer('Settings, then Export: notes.csv.');
      assert.equal(await f.restore(), 200);
      assert.equal(f.row().result_summary, LONG);
    } finally { f.cleanup(); }
  });

  it('leaves the answer alone when the note needs work or changes nothing, and retries only a failure', async () => {
    const f = makeFixture();
    try {
      await f.note('check whether it works on the web too');
      await f.answer('NEEDS_WORK');
      assert.equal((await f.view())?.state, 'needs-work');
      assert.equal((await f.note('check whether it works on the web too')).rewriting, false);
      await f.note('great answer');
      await f.answer('UNCHANGED');
      assert.equal((await f.view())?.state, 'unchanged');
      await f.note('plainer');
      await f.answer(null);
      assert.equal((await f.view())?.state, 'failed');
      assert.equal((await f.note('plainer')).rewriting, true);
      assert.equal(f.row().result_summary, LONG);
    } finally { f.cleanup(); }
  });

  it('drops an older rewrite that finishes after a newer note', async () => {
    const f = makeFixture();
    try {
      await f.note('shorter');
      await f.note('as a list');
      await f.answer('- Settings\n- Export', 1);
      await f.answer('Settings, Export.', 0);
      assert.equal(f.row().result_summary, '- Settings\n- Export');
    } finally { f.cleanup(); }
  });

  it('reads the reply', () => {
    assert.equal(parseRewrite(' NEEDS_WORK'), 'needs-work');
    assert.equal(parseRewrite('UNCHANGED'), 'unchanged');
    assert.equal(parseRewrite('  '), undefined);
    assert.deepEqual(parseRewrite('<answer>\nDone.\n</answer>'), { summary: 'Done.', short: null });
  });
});
