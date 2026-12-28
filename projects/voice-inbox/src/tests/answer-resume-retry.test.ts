/**
 * AF-06 (audit-fix wave, race 11): answerAndResume must retry a steer append
 * that lost the route-queue lock to another process ONCE, after
 * ANSWER_RESUME_RETRY_DELAY_MS, and log one error-level line when the resume
 * still cannot be queued. Harness copied from answer-resume.test.ts (temp
 * ledger, running task with a telegram routed_to, pending secret ask, the
 * route-queue file that test asserts on). The lock is held with the REAL
 * proper-lockfile, the same guard appendRouteEntry takes.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { answerAndResume } from '../answer-resume.js';
import {
  createInputRequest,
  createTask,
  getInputRequest,
  openLedger,
  transitionTask,
  upsertTenant,
} from '../ledger.js';

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  tenantId: string;
  routeQueuePath: string;
  answersDir: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-answer-resume-retry-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const tenant = upsertTenant(db, { telegramUserId: 42, telegramChatId: -1001234567890, displayName: 'Op' });
  return {
    dir,
    db,
    tenantId: tenant.tenant_id,
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    answersDir: join(dir, 'answers'),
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

/** Move a task received -> routed -> running and open a secret input request. */
function makeRunningTaskWithRequest(fx: Fixture): { taskId: string; requestId: string } {
  const task = createTask(fx.db, fx.tenantId, { source: 'text', requestText: 'renew the cert' });
  transitionTask(fx.db, fx.tenantId, task.task_id, 'routed', {
    eventKind: 'task.routed',
    routedTo: '-1001234567890_2002',
    routingReason: 'test',
  });
  transitionTask(fx.db, fx.tenantId, task.task_id, 'running', {
    eventKind: 'task.progress',
    eventPayload: { step: 'starting' },
  });
  const created = createInputRequest(fx.db, fx.tenantId, task.task_id, {
    kind: 'secret',
    prompt: 'API key?',
    params: {},
  });
  return { taskId: task.task_id, requestId: created.request.request_id };
}

function readQueueLines(routeQueuePath: string): Record<string, unknown>[] {
  try {
    const raw = readFileSync(routeQueuePath, 'utf8');
    return raw
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function steerLinesFor(fx: Fixture, taskId: string): Record<string, unknown>[] {
  return readQueueLines(fx.routeQueuePath).filter((l) => l.kind === 'steer' && l.task_id === taskId);
}

/** pa's app log inside a temporary PA_HOME: the lines the broker would write. */
async function captureAppLog(fx: Fixture): Promise<{ read: () => Promise<Record<string, unknown>[]>; restore: () => void }> {
  const paLog = await import('../../../../pa/dist/src/lib/log.js');
  const prior = process.env.PA_HOME;
  process.env.PA_HOME = join(fx.dir, 'pa-home');
  mkdirSync(process.env.PA_HOME, { recursive: true });
  return {
    read: async () => {
      await paLog.flushLog();
      const path = join(fx.dir, 'pa-home', 'app.log.jsonl');
      if (!existsSync(path)) return [];
      return readFileSync(path, 'utf8').split('\n').filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((e) => e.module === 'auth-broker');
    },
    restore: () => {
      if (prior === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prior;
    },
  };
}

/** Create the queue file, then hold it with the REAL proper-lockfile the way
 *  a concurrent route_task.py append would. stale 10s + 1s mtime update keeps
 *  our hold fresh well past appendRouteEntry's own 5s staleness window. */
async function holdQueueLock(queuePath: string): Promise<{ release: () => Promise<void> }> {
  const fd = openSync(queuePath, 'a');
  closeSync(fd);
  const release = await lockfile.lock(queuePath, { stale: 10_000, update: 1_000 });
  return { release: async () => { await release(); } };
}

describe('answerAndResume — route-queue lock busy (AF-06)', () => {
  it('AR1: a lock held past the first attempt budget is retried', async () => {
    const fx = makeFixture();
    const lock = await holdQueueLock(fx.routeQueuePath);
    let releasePromise: Promise<void> | undefined;
    const start = Date.now();
    const releaseTimer = setTimeout(() => {
      releasePromise = lock.release();
    }, 4_500);
    try {
      const { taskId, requestId } = makeRunningTaskWithRequest(fx);
      const result = await answerAndResume(
        fx.db,
        fx.tenantId,
        taskId,
        requestId,
        { kind: 'value', value: 'sk-secret-value' },
        { routeQueuePath: fx.routeQueuePath, answersDir: fx.answersDir }
      );
      assert.equal(result.steer_queued, true);
      assert.equal(result.steer_skipped_reason, undefined);
      const steer = steerLinesFor(fx, taskId);
      assert.equal(steer.length, 1, `exactly one steer line expected, got ${steer.length}`);
      assert.equal(steer[0].kind, 'steer');
      assert.ok(Date.now() - start >= 4_000, 'the retry must have waited for the lock release');
    } finally {
      clearTimeout(releaseTimer);
      await (releasePromise ?? lock.release());
      fx.cleanup();
    }
  });

  it('AR2: a lock held through both attempts — recorded, not duplicated, and said', async () => {
    const fx = makeFixture();
    const lock = await holdQueueLock(fx.routeQueuePath);
    const captured = await captureAppLog(fx);
    try {
      const { taskId, requestId } = makeRunningTaskWithRequest(fx);
      const result = await answerAndResume(
        fx.db,
        fx.tenantId,
        taskId,
        requestId,
        { kind: 'value', value: 'sk-secret-value' },
        { routeQueuePath: fx.routeQueuePath, answersDir: fx.answersDir }
      );
      assert.equal(result.steer_queued, false);
      assert.equal(result.steer_skipped_reason, 'append-failed');
      assert.equal(result.request.status, 'answered');
      const requestRow = getInputRequest(fx.db, fx.tenantId, taskId, requestId);
      assert.equal(requestRow?.status, 'answered');
      assert.equal(steerLinesFor(fx, taskId).length, 0, 'no steer line may be written');
      const entries = await captured.read();
      assert.equal(entries.length, 1, `exactly one log line expected, got ${JSON.stringify(entries)}`);
      assert.equal(entries[0].message, 'answer recorded but the waiting task was not resumed');
      assert.ok(JSON.stringify(entries[0]).includes(`"taskId":"${taskId}"`));
      assert.ok(JSON.stringify(entries[0]).includes('"cause":"ELOCKED"'));
    } finally {
      captured.restore();
      await lock.release();
      fx.cleanup();
    }
  });

  it('AR3: a non-lock failure is not retried', async () => {
    const fx = makeFixture();
    const captured = await captureAppLog(fx);
    try {
      const { taskId, requestId } = makeRunningTaskWithRequest(fx);
      // The queue path IS a directory: the append fails with EISDIR — a code
      // other than ELOCKED — so no retry wait may run.
      mkdirSync(fx.routeQueuePath, { recursive: true });
      const start = Date.now();
      const result = await answerAndResume(
        fx.db,
        fx.tenantId,
        taskId,
        requestId,
        { kind: 'value', value: 'sk-secret-value' },
        { routeQueuePath: fx.routeQueuePath, answersDir: fx.answersDir }
      );
      const elapsed = Date.now() - start;
      assert.equal(result.steer_queued, false);
      assert.equal(result.steer_skipped_reason, 'append-failed');
      assert.ok(elapsed < 1_500, `a non-lock failure must not wait the retry delay; took ${elapsed}ms`);
      const entries = await captured.read();
      assert.equal(entries.length, 1, `exactly one log line expected, got ${JSON.stringify(entries)}`);
      assert.equal(entries[0].level, 'warn');
      assert.ok(JSON.stringify(entries[0]).includes(`"requestId":"${requestId}"`));
    } finally {
      captured.restore();
      fx.cleanup();
    }
  });
});
