import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { runConditionResumeWatch, conditionResumeWatchJob } from '../src/lib/maintenance/jobs/condition-resume-watch.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';

// The rules of the sweep are tested where they live:
// projects/reminders/tests/test_recover_stalled.py. Here: the job really runs
// it, tells the operator about a check given up, and never hides a broken sweep.

const ctx: MaintenanceJobContext = { now: Date.now(), everyMs: 300_000 };
const MINUTE = 60_000;
const ago = (minutes: number): string => new Date(Date.now() - minutes * MINUTE).toISOString();

describe('condition-resume-watch', () => {
  let home: string;
  let sent: { subject: string; body: string }[];
  let channelUp: boolean;
  const notifyFn = (async (subject: string, body: string) => {
    if (!channelUp) return { sent: false, suppressed: false, reason: 'send-failed' };
    sent.push({ subject, body });
    return { sent: true, suppressed: false };
  }) as never;

  beforeEach(async () => {
    home = await createTempPaHome();
    sent = [];
    channelUp = true;
  });
  afterEach(async () => {
    await cleanup(home);
  });

  /** A home with one active check whose only run failed `minutes` ago. */
  async function failedCheck(minutes: number, extra: Record<string, unknown>): Promise<string> {
    await mkdir(join(home, 'condition-resume'), { recursive: true });
    await mkdir(join(home, 'voice-inbox'), { recursive: true });
    const db = new Database(join(home, 'voice-inbox', 'ledger.sqlite'));
    db.exec(`CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT);
      CREATE TABLE tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT, conversation_id TEXT, state TEXT,
        request_text TEXT, retried_by TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE events (event_id INTEGER PRIMARY KEY, tenant_id TEXT, task_id TEXT, ref_id TEXT, kind TEXT,
        summary TEXT, payload_json TEXT, ts TEXT);
      CREATE TABLE input_requests (request_id TEXT PRIMARY KEY, task_id TEXT, tenant_id TEXT, status TEXT);`);
    const add = db.prepare("INSERT INTO tasks VALUES (?, 't-1', 'vi-aaaaaaaaaaaa', ?, ?, NULL, ?, ?)");
    add.run('vi-aaaaaaaaaaaa', 'done', 'Is it in?', ago(minutes + 90), ago(minutes + 90));
    add.run('vi-bbbbbbbbbbbb', 'failed', 'Automatic follow-up [cr-0a1b2c3d]: reply check.', ago(minutes + 1), ago(minutes));
    db.close();
    const path = join(home, 'condition-resume', 'cr-0a1b2c3d.json');
    await writeFile(path, JSON.stringify({
      id: 'cr-0a1b2c3d', label: 'reply check', chat_id: 'voice-inbox', thread_id: null, condition: 'c', action: 'a',
      check_in_minutes: 30, max_attempts: 6, attempt: 1, status: 'active', conversation_id: 'vi-aaaaaaaaaaaa',
      history: [{ event: 'armed', at: ago(minutes + 60), attempt: 1 }], ...extra,
    }));
    return path;
  }

  it('gives a check whose run failed a new timer, by the real command', async () => {
    const path = await failedCheck(20, { next_check_at: ago(21) });
    const result = await runConditionResumeWatch(ctx, { notifyFn });
    assert.deepEqual(result, { touched: 1, detail: { recovered: 1, gaveUp: 0, closed: 0, skipped: 0 } });
    const timers = JSON.parse(await readFile(join(home, 'reminders.json'), 'utf8'));
    assert.equal(timers.length, 1);
    assert.match(timers[0].resume_action.prompt, /\[cr-0a1b2c3d\]/);
    assert.equal(JSON.parse(await readFile(path, 'utf8')).status, 'active');
    assert.deepEqual(sent, []);

    const again = await runConditionResumeWatch(ctx, { notifyFn });
    assert.equal(again.touched, 0, 'a check with a timer is left alone');
  });

  it('tells the operator once about a check given up, in plain words, also when the first notice is lost', async () => {
    const path = await failedCheck(60 * 24 * 40, {});
    channelUp = false;
    await assert.rejects(runConditionResumeWatch(ctx, { notifyFn }), /did not get out: send-failed/);
    channelUp = true;
    await runConditionResumeWatch(ctx, { notifyFn });
    await runConditionResumeWatch(ctx, { notifyFn });
    assert.equal(JSON.parse(await readFile(path, 'utf8')).status, 'exhausted');
    assert.equal(sent.length, 1);
    assert.match(sent[0].subject, /reply check/);
    assert.doesNotMatch(sent[0].subject + sent[0].body, /cr-[0-9a-f]|condition-resume|\.py/);
  });

  it('says so when a check cannot be read twice in a row', async () => {
    const path = await failedCheck(20, { next_check_at: ago(21) });
    await writeFile(path, '{"id": "cr-0a1b');
    const result = await runConditionResumeWatch(ctx, { notifyFn });
    assert.equal((result.detail as { skipped: number }).skipped, 1);
    assert.equal(sent.length, 0, 'once can be a busy file');
    channelUp = false;
    await assert.rejects(runConditionResumeWatch(ctx, { notifyFn }), /unreadable check\(s\) did not get out: send-failed/);
    channelUp = true;
    await runConditionResumeWatch(ctx, { notifyFn });
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /1 scheduled check cannot be read/);
  });

  it('fails loudly when the ledger cannot be read', async () => {
    await failedCheck(20, { next_check_at: ago(21) });
    await writeFile(join(home, 'voice-inbox', 'ledger.sqlite'), 'not a database, only text that is long enough to be read');
    await assert.rejects(runConditionResumeWatch(ctx, { notifyFn }), /could not be read/);
    await assert.rejects(runConditionResumeWatch(ctx, { notifyFn, runnerFn: async () => '' }));
  });

  it('is never shed: a stopped check is found also on a loaded machine', () => {
    assert.equal(conditionResumeWatchJob.shedWhenDegraded, false);
    assert.equal(conditionResumeWatchJob.runWhen, 'always');
  });
});
