/**
 * A payment finished by hand on a shared page (1 Jan 2027): the helper sat in
 * `pa auth wait`, asked for steps the person had already done, and put a
 * question on an extra message. One story on a real sqlite ledger.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { authCommand, type AuthCommandDeps } from '../src/commands/auth.js';
import { writeRow, readRow } from '../src/lib/auth/store.js';

const TENANT = 't-page';
const CONV = 'vi-a';
const ago = (seconds: number): string => new Date(Date.now() - seconds * 1000).toISOString();

let home: string;
let db: any;
let made = 0;
let out: string[];
let err: string[];
const realLog = console.log;
const realError = console.error;

const getTask = (d: any, tenant: string, id: string): any =>
  d.prepare('SELECT * FROM tasks WHERE task_id = ? AND tenant_id = ?').get(id, tenant);
const getInputRequest = (d: any, tenant: string, task: string, id: string): any =>
  d.prepare('SELECT * FROM input_requests WHERE request_id = ? AND task_id = ? AND tenant_id = ?').get(id, task, tenant);

const ledger = {
  openLedger: () => db,
  getTask,
  getInputRequest,
  createTask(d: any, tenant: string, input: any): any {
    const id = `vi-made${++made}`;
    d.prepare('INSERT INTO tasks VALUES (?,?,?,?)').run(id, tenant, 'received', input.conversationId ?? id);
    return getTask(d, tenant, id);
  },
  transitionTask(d: any, tenant: string, id: string, state: string): any {
    d.prepare('UPDATE tasks SET state = ? WHERE task_id = ? AND tenant_id = ?').run(state, id, tenant);
    return { task: getTask(d, tenant, id) };
  },
  createInputRequest(d: any, tenant: string, task: string, input: any): any {
    const id = `ir-made${++made}`;
    d.prepare('INSERT INTO input_requests VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, task, tenant, input.kind, input.prompt, '{}', 'pending', null, ago(0), null);
    return { request: getInputRequest(d, tenant, task, id) };
  },
};

const deps = {
  repoRootFn: async () => '/fake/repo',
  notifyFn: async () => undefined,
  loadVoiceInboxModules: async () => ({
    ledger,
    config: { ledgerPath: () => ':memory:', answersDir: () => join(home, 'answers'), routeQueuePath: () => join(home, 'q.jsonl') },
    bridgeWriter: {},
    answerResume: {},
  }),
} as unknown as Partial<AuthCommandDeps>;

const task = (id: string, state: string, conversation = CONV): void => {
  db.prepare('INSERT INTO tasks VALUES (?,?,?,?)').run(id, TENANT, state, conversation);
};
const event = (id: string, kind: string, payload: unknown, ts: string): void => {
  db.prepare('INSERT INTO events (tenant_id, task_id, kind, payload_json, ts) VALUES (?,?,?,?,?)')
    .run(TENANT, id, kind, JSON.stringify(payload), ts);
};
const touch = (id: string, seconds: number): void =>
  event(id, 'task.progress', { live_input: { type: 'tap', chars: 0 } }, ago(seconds));
const replaced = (id: string, by: string, how = 'superseded_by'): void => event(id, 'task.cancelled', { [how]: by }, ago(1));
/** A question asked 60 s ago on `taskId`. */
const question = (taskId: string, status = 'pending', pointer: string | null = null): string => {
  const id = `ir-q${++made}`;
  db.prepare('INSERT INTO input_requests VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, taskId, TENANT, 'secret', 'code?', '{}', status, pointer, ago(60), null);
  writeRow({
    request_id: id, task_id: taskId, tenant_id: TENANT, shape: 'S3', provider: 'bank.example', kind: 'secret',
    status: 'pending', created_at: ago(60), expires_at: ago(-600), state: null, code_verifier: null,
    redirect_uri: null, auth_id: null, answer_pointer: null, delivered_at: null,
  });
  return id;
};
const wait = async (id: string, timeout = '0'): Promise<{ code: number; said: any }> => {
  out = [];
  const code = await authCommand(['wait', id, '--timeout', timeout, '--json'], deps);
  return { code, said: JSON.parse(out[0]) };
};
const ask = async (taskId: string, ...more: string[]): Promise<number> => {
  out = [];
  err = [];
  return authCommand(
    ['request', '--shape', 'S5', '--provider', 'shop.example', '--tenant', TENANT, '--task', taskId,
      '--prompt', 'Done?', '--option', 'Yes', '--json', ...more], deps);
};
const count = (table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('pa auth — a step done by hand on a shared page', () => {
  beforeEach(async () => {
    home = await createTempPaHome();
    db = new Database(':memory:');
    db.exec(`
      CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY);
      CREATE TABLE tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT, state TEXT, conversation_id TEXT);
      CREATE TABLE input_requests (request_id TEXT PRIMARY KEY, task_id TEXT, tenant_id TEXT, kind TEXT, prompt TEXT,
        params_json TEXT, status TEXT, answer_pointer TEXT, created_at TEXT, answered_at TEXT);
      CREATE TABLE events (event_id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT, task_id TEXT, kind TEXT,
        summary TEXT, payload_json TEXT, ts TEXT);
    `);
    db.close = () => db; // the command closes its handle after each call; this one is shared
    out = [];
    err = [];
    console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
    console.error = (...a: unknown[]) => { err.push(a.map(String).join(' ')); };
  });
  afterEach(async () => {
    console.log = realLog;
    console.error = realError;
    await cleanup(home);
  });

  it('a wait closed by a newer message says so and names the task that runs now', async () => {
    task('vi-a', 'cancelled');
    task('vi-b', 'cancelled');
    task('vi-c', 'running');
    replaced('vi-a', 'vi-b');
    replaced('vi-b', 'vi-c', 'redirected_by');
    const { code, said } = await wait(question('vi-a', 'cancelled'));
    assert.equal(code, 4);
    assert.deepEqual(said, { ok: false, status: 'expired', reason: 'newer_message', newer_task: 'vi-c' });
  });

  it('"start instead" counts as a newer message, and the plain wording says so too', async () => {
    task('vi-a', 'cancelled');
    task('vi-b', 'running');
    replaced('vi-a', 'vi-b', 'started_instead_as');
    assert.equal(await authCommand(['wait', question('vi-a', 'cancelled'), '--timeout', '0'], deps), 4);
    assert.match(out.join(' '), /newer_message.*vi-b runs now/);
  });

  it('a second question on a task that already waits is refused, and the open one stays', async () => {
    task('vi-a', 'awaiting_input');
    question('vi-a');
    assert.equal(await ask('vi-a'), 3);
    assert.match(err.join(' '), /vi-a already has an open question/);
    assert.equal(count('tasks'), 1);
  });

  it('a question withdrawn by the helper itself names no newer message', async () => {
    task('vi-a', 'running');
    assert.deepEqual((await wait(question('vi-a', 'cancelled'))).said, { ok: false, status: 'expired' });
  });

  it('a question for a replaced task goes to the task that runs now, not to an extra message', async () => {
    task('vi-a', 'cancelled');
    task('vi-b', 'cancelled');
    task('vi-c', 'running');
    replaced('vi-a', 'vi-b');
    replaced('vi-b', 'vi-c', 'redirected_by');
    assert.equal(await ask('vi-a'), 0);
    assert.equal(JSON.parse(out[0]).task_id, 'vi-c');
    assert.equal(count('tasks'), 3);
  });

  it('a wait ends once the person has worked on the page and paused, and keeps the question open', async () => {
    task('vi-a', 'awaiting_input');
    const id = question('vi-a');
    touch('vi-a', 20);
    const first = await wait(id, '5');
    assert.equal(first.code, 4);
    assert.deepEqual(first.said, { ok: false, status: 'timeout', reason: 'page_used' });
    assert.equal(getInputRequest(db, TENANT, 'vi-a', id).status, 'pending');
    assert.equal(readRow(id)?.status, 'pending');
    assert.deepEqual((await wait(id)).said, { ok: false, status: 'timeout' }, 'the same touch is told once');
    touch('vi-a', 15);
    assert.equal((await wait(id)).said.reason, 'page_used', 'a later touch is told again');
  });

  it('a person still typing is not interrupted', async () => {
    task('vi-a', 'awaiting_input');
    const id = question('vi-a');
    touch('vi-a', 20);
    touch('vi-a', 2);
    assert.deepEqual((await wait(id)).said, { ok: false, status: 'timeout' });
  });

  it('an answer wins over a touch on the page', async () => {
    task('vi-a', 'running');
    touch('vi-a', 20);
    const { code, said } = await wait(question('vi-a', 'answered', '/x/answer.txt'));
    assert.equal(code, 0);
    assert.equal(said.pointer, '/x/answer.txt');
  });

  it('a new question is refused while the page is in use, until the page was checked', async () => {
    task('vi-old', 'cancelled');
    task('vi-a', 'running');
    touch('vi-old', 5); // the app may still log touches on the earlier message of the conversation
    assert.equal(await ask('vi-a'), 3);
    assert.match(err.join('\n'), /may have done this already.*--page-checked/);
    assert.equal(count('input_requests'), 0);
    assert.equal(count('tasks'), 2);
    assert.equal(await ask('vi-a', '--page-checked'), 0);
  });

  it('an old touch, or one in another conversation, refuses nothing', async () => {
    task('vi-a', 'running');
    task('vi-x', 'running', 'vi-x');
    touch('vi-a', 300);
    touch('vi-x', 5);
    assert.equal(await ask('vi-a'), 0);
  });
});
