import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { answerBefore, operatorRevisionPick, wantsNewVersion, REVISION_QUESTION_ID } from '../src/lib/model-router/revision-classify.js';
import type { QuickDeps } from '../src/lib/model-router/quick-ask.js';

const ROW = { task_id: 'vi-000000000009', tenant_id: 't', conversation_id: 'vi-000000000001' };

function ledger(tasks: Array<{ id: string; state?: string; source?: string; answer?: string | null; closed?: object }>, events: object[] = []): Database.Database {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE tasks (task_id TEXT, tenant_id TEXT, conversation_id TEXT, source TEXT, state TEXT, request_text TEXT, result_summary TEXT, created_at TEXT);'
    + 'CREATE TABLE events (event_id INTEGER PRIMARY KEY, task_id TEXT, kind TEXT, payload_json TEXT)');
  tasks.forEach((t, i) => {
    db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?)').run(t.id, 't', ROW.conversation_id, t.source ?? 'text', t.state ?? 'done', 'ask ' + t.id, t.answer === undefined ? 'answer' : t.answer, String(i));
    if (t.closed) db.prepare("INSERT INTO events (task_id, kind, payload_json) VALUES (?, 'task.completed', ?)").run(t.id, JSON.stringify(t.closed));
  });
  for (const e of events) db.prepare("INSERT INTO events (task_id, kind, payload_json) VALUES (?, 'task.received', ?)").run(ROW.task_id, JSON.stringify(e));
  return db;
}

const answering = (choice: string, confidence: number): QuickDeps => ({
  askFn: (async () => ({ ok: true, answers: { [REVISION_QUESTION_ID]: { type: 'choice', choice, confidence } } })) as unknown as QuickDeps['askFn'],
});
const EV = { message: 'make it shorter', lastRequest: 'a', lastAnswer: 'b' };

describe('answer versions: does a message change the last answer', () => {
  it('only a confident revise makes a version; a long brief never asks', async () => {
    assert.equal(await wantsNewVersion(EV, answering('revise', 0.9)), true);
    assert.equal(await wantsNewVersion(EV, answering('revise', 0.6)), false);
    assert.equal(await wantsNewVersion(EV, answering('new_turn', 0.99)), false);
    assert.equal(await wantsNewVersion({ ...EV, message: 'x'.repeat(1300) }, answering('revise', 1)), false);
  });

  it('finds the finished answer before the message, or none', () => {
    const two = [{ id: 'vi-000000000001' }, { id: 'vi-000000000002' }];
    assert.equal(answerBefore(ledger(two), ROW)?.taskId, 'vi-000000000002');
    assert.equal(answerBefore(ledger([...two, { id: 'g', closed: { glance: true } }]), ROW)?.taskId, 'vi-000000000002', 'a quick answer is not a turn');
    assert.equal(answerBefore(ledger([...two, { id: 'c', closed: { answered_in: 'vi-000000000001' } }]), ROW)?.taskId, 'vi-000000000001', 'a covered message points at its answer');
    assert.equal(answerBefore(ledger([...two, { id: 'r', state: 'running' }]), ROW), undefined);
    assert.equal(answerBefore(ledger([...two, { id: 'f', state: 'failed', answer: null }]), ROW), undefined);
    assert.equal(answerBefore(ledger([{ id: 's', source: 'skill' }]), ROW), undefined);
  });

  it('the operator\'s pick wins, and a machine turn is always its own', () => {
    assert.equal(operatorRevisionPick(ledger([], [{}]), ROW.task_id), undefined);
    assert.equal(operatorRevisionPick(ledger([], [{ revises: { task_id: null } }]), ROW.task_id), null);
    assert.equal(operatorRevisionPick(ledger([], [{ revises: { task_id: 'vi-1' } }]), ROW.task_id), 'vi-1');
    assert.equal(operatorRevisionPick(ledger([], [{ origin: 'system' }]), ROW.task_id), null);
  });
});
