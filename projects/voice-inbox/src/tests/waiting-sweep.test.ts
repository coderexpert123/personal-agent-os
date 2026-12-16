/**
 * Waiting sweep (2026-10-13 incident): a WAITING follow-up whose blocking work
 * is already finished in the ledger is started by the server itself.
 *
 * E2E: a real temp ledger, the real createRouter, and runWaitingSweep driven
 * with the router's own startWaitingNow. Timestamps are aged with direct
 * UPDATEs (tasks.updated_at, events.ts), the B14 raw-SQL precedent used by
 * steer-api.test.ts, from which the fixture helpers are copied.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createTask, getTask, listEvents, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { createRouter, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import {
  findStuckWaiting,
  runWaitingSweep,
  WAITING_AUTO_START_GRACE_MS,
  WAITING_RETRY_THROTTLE_MS,
} from '../waiting-sweep.js';

const LANE = '0_5';

type Row = Record<string, unknown>;

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  deps: RouteDeps;
  router: ReturnType<typeof createRouter>;
  tenant: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-waiting-sweep-'));
  const prevHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify({ '-1001234567890': { '2002': { name: 'Errands' } } }),
    'utf8'
  );
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: LANE,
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
  const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: 0, displayName: 'Op' });
  return {
    dir,
    db,
    deps,
    router: createRouter(deps),
    tenant: tenant.tenant_id,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      if (prevHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prevHome;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function pwaLines(fx: Fixture): Row[] {
  const path = join(dirname(fx.deps.routeQueuePath), 'route-queue-pwa.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Row);
}

/** A conversation root that ran to `done`. */
function doneRoot(fx: Fixture): string {
  const root = createTask(fx.db, fx.tenant, { source: 'text', requestText: 'the blocking work' });
  transitionTask(fx.db, fx.tenant, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
  transitionTask(fx.db, fx.tenant, root.task_id, 'running', { eventKind: 'task.progress' });
  transitionTask(fx.db, fx.tenant, root.task_id, 'done', { eventKind: 'task.completed' });
  return root.task_id;
}

/** A WAITING task on the pwa lane: routed to `0_5`, newest marker says queued. */
function waiter(fx: Fixture, conversationId: string, text = 'a queued follow-up'): string {
  const task = createTask(fx.db, fx.tenant, { source: 'text', requestText: text, conversationId });
  transitionTask(fx.db, fx.tenant, task.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
  fx.db
    .prepare(
      `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
       VALUES (?, ?, ?, 'task.progress', ?, ?, ?)`
    )
    .run(
      fx.tenant,
      task.task_id,
      's-0000000000b1',
      'Waiting for the current task',
      JSON.stringify({ steer_outcome: 'queued' }),
      new Date().toISOString()
    );
  return task.task_id;
}

/** Age a task's updated_at and every event ts to `iso`. */
function stamp(fx: Fixture, taskId: string, iso: string): void {
  fx.db.prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?').run(iso, taskId);
  fx.db.prepare('UPDATE events SET ts = ? WHERE task_id = ?').run(iso, taskId);
}

const ago = (base: Date, seconds: number): string => new Date(base.getTime() - seconds * 1000).toISOString();

/** Stamp a task as a machine turn exactly as the machine writer leaves it:
 *  origin "system" plus a user-readable trigger on its newest task.received
 *  payload (the trigger-turns.test.ts systemTask idiom). */
function stampSystemTurn(fx: Fixture, taskId: string, trigger: string): void {
  const received = fx.db
    .prepare(
      `SELECT event_id, payload_json FROM events
       WHERE tenant_id = ? AND task_id = ? AND kind = 'task.received'
       ORDER BY event_id DESC LIMIT 1`
    )
    .get(fx.tenant, taskId) as { event_id: number; payload_json: string } | undefined;
  assert.ok(received, 'task.received event missing');
  const payload = JSON.parse(received.payload_json) as Record<string, unknown>;
  payload['origin'] = 'system';
  payload['trigger'] = trigger;
  fx.db.prepare('UPDATE events SET payload_json = ? WHERE event_id = ?').run(JSON.stringify(payload), received.event_id);
}

/** The carrier a redirect created for `waitingTaskId`, and its newest
 *  task.received payload (parsed). */
function carrierReceivedPayload(fx: Fixture, waitingTaskId: string): { carrierId: string; payload: Record<string, unknown> } {
  const cancelled = listEvents(fx.db, fx.tenant, waitingTaskId).filter((e) => e.kind === 'task.cancelled');
  assert.equal(cancelled.length, 1);
  const carrierId = (JSON.parse(cancelled[0].payload_json) as { started_instead_as: string }).started_instead_as;
  const received = listEvents(fx.db, fx.tenant, carrierId).filter((e) => e.kind === 'task.received');
  assert.equal(received.length, 1);
  return { carrierId, payload: JSON.parse(received[0].payload_json) as Record<string, unknown> };
}

function setCreated(fx: Fixture, taskId: string, iso: string): void {
  fx.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?').run(iso, taskId);
}

/** A conversation member parked at awaiting_input through the legal
 *  received -> running -> awaiting_input path, carrying one pending
 *  input_request (the steer-api.test.ts parkAskingSibling idiom). */
function parkAskingSibling(fx: Fixture, conversationId: string): string {
  const asker = createTask(fx.db, fx.tenant, {
    source: 'text', requestText: 'a parked question', conversationId, supersedeAtJoin: false,
  });
  transitionTask(fx.db, fx.tenant, asker.task_id, 'running', { eventKind: 'task.progress' });
  transitionTask(fx.db, fx.tenant, asker.task_id, 'awaiting_input', {
    eventKind: 'task.input_needed',
    eventPayload: { prompt: 'Proceed?' },
  });
  fx.db
    .prepare(
      "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)"
      + " VALUES (?, ?, ?, 'text', 'Proceed?', '{}', 'pending', ?)"
    )
    .run(`ir-${asker.task_id.slice(3)}`, asker.task_id, fx.tenant, new Date().toISOString());
  return asker.task_id;
}

function inputRequestStatus(fx: Fixture, taskId: string): string | undefined {
  return (
    fx.db.prepare('SELECT status FROM input_requests WHERE task_id = ?').get(taskId) as
      | { status: string }
      | undefined
  )?.status;
}

describe('waiting sweep - finished blockers start the waiting follow-up', () => {
  it('a) done root + stale WAITING follow-up is found and started as an interrupt', async () => {
    const fx = makeFixture();
    try {
      const now = new Date();
      const root = doneRoot(fx);
      const waiting = waiter(fx, root);
      stamp(fx, root, ago(now, 120));
      stamp(fx, waiting, ago(now, 100));

      const found = findStuckWaiting(fx.db, now);
      assert.deepEqual(found, [{ tenantId: fx.tenant, taskId: waiting, conversationId: root }]);

      const lines: string[] = [];
      const attempts = new Map<string, number>();
      await runWaitingSweep(fx.db, fx.router.startWaitingNow, now, attempts, (l) => lines.push(l));

      assert.equal(getTask(fx.db, fx.tenant, waiting)?.state, 'cancelled');
      const cancelled = listEvents(fx.db, fx.tenant, waiting).filter((e) => e.kind === 'task.cancelled');
      assert.equal(cancelled.length, 1);
      const payload = JSON.parse(cancelled[0].payload_json) as { by: string; started_instead_as: string };
      assert.equal(payload.by, 'operator');
      assert.deepEqual(Object.keys(payload).sort(), ['by', 'started_instead_as']);

      const newId = payload.started_instead_as;
      const created = getTask(fx.db, fx.tenant, newId);
      assert.equal(created?.conversation_id, root);
      assert.equal(created?.steer_mode, 'interrupt');
      assert.equal(created?.request_text, 'a queued follow-up');

      const pwa = pwaLines(fx);
      const purges = pwa.filter((l) => l.kind === 'cancel');
      assert.equal(purges.length, 1);
      assert.equal(purges[0].task_id, waiting);
      const inbox = pwa.filter((l) => l.kind === undefined);
      assert.equal(inbox.length, 1);
      assert.equal(inbox[0].task_id, newId);

      assert.deepEqual(lines, [`voice-inbox: auto-started waiting ${waiting} (blocking work finished) -> 200`]);
      assert.equal(attempts.size, 0, 'a 200 leaves no throttle entry');
    } finally {
      fx.cleanup();
    }
  });

  it('b) NEGATIVE: running / awaiting_input / just-finished blockers start nothing', async () => {
    // running blocker
    const running = makeFixture();
    try {
      const now = new Date();
      const root = createTask(running.db, running.tenant, { source: 'text', requestText: 'live work' });
      transitionTask(running.db, running.tenant, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
      transitionTask(running.db, running.tenant, root.task_id, 'running', { eventKind: 'task.progress' });
      const waiting = waiter(running, root.task_id);
      stamp(running, root.task_id, ago(now, 600));
      stamp(running, waiting, ago(now, 600));
      assert.deepEqual(findStuckWaiting(running.db, now), []);
      await runWaitingSweep(running.db, running.router.startWaitingNow, now, new Map(), () => {});
      assert.equal(getTask(running.db, running.tenant, waiting)?.state, 'routed', 'nothing started');
      assert.equal(pwaLines(running).length, 0);
    } finally {
      running.cleanup();
    }

    // awaiting_input blocker — the waiter must join BEFORE the root asks its
    // question: supersede-on-join cancels an awaiting_input sibling at join
    // time (one live question per conversation), so joining afterwards would
    // cancel the root and the sweep would rightly see a terminal blocker.
    // The real path is a running root that goes awaiting_input later.
    const asking = makeFixture();
    try {
      const now = new Date();
      const root = doneRoot(asking);
      const waiting = waiter(asking, root);
      asking.db.prepare("UPDATE tasks SET state = 'awaiting_input' WHERE task_id = ?").run(root);
      stamp(asking, root, ago(now, 600));
      stamp(asking, waiting, ago(now, 600));
      assert.deepEqual(findStuckWaiting(asking.db, now), []);
    } finally {
      asking.cleanup();
    }

    // blocker done only 10 s ago; the same fixture 60 s later is stuck
    const fresh = makeFixture();
    try {
      const now = new Date();
      const root = doneRoot(fresh);
      const waiting = waiter(fresh, root);
      stamp(fresh, root, ago(now, 10));
      stamp(fresh, waiting, ago(now, 200));
      assert.deepEqual(findStuckWaiting(fresh.db, now), []);
      assert.deepEqual(
        findStuckWaiting(fresh.db, new Date(now.getTime() + 60_000)).map((s) => s.taskId),
        [waiting]
      );
      // a smaller grace also finds it at the original clock
      assert.deepEqual(findStuckWaiting(fresh.db, now, 5_000).map((s) => s.taskId), [waiting]);
      assert.equal(WAITING_AUTO_START_GRACE_MS, 45_000);
    } finally {
      fresh.cleanup();
    }
  });

  it('c) two waiters behind one finished blocker: only the oldest starts, the other stays queued', async () => {
    const fx = makeFixture();
    try {
      const now = new Date();
      const root = doneRoot(fx);
      const first = waiter(fx, root, 'first follow-up');
      const second = waiter(fx, root, 'second follow-up');
      stamp(fx, root, ago(now, 300));
      stamp(fx, first, ago(now, 200));
      stamp(fx, second, ago(now, 190));
      // Both waiters can be created in the same millisecond; pin distinct created_at values so
      // "oldest" (ORDER BY created_at) is decided by the fixture, not by a random task id tie-break.
      fx.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?').run(ago(now, 200), first);
      fx.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?').run(ago(now, 190), second);

      assert.deepEqual(findStuckWaiting(fx.db, now).map((s) => s.taskId), [first]);

      await runWaitingSweep(fx.db, fx.router.startWaitingNow, now, new Map(), () => {});
      assert.equal(getTask(fx.db, fx.tenant, first)?.state, 'cancelled');
      assert.equal(getTask(fx.db, fx.tenant, second)?.state, 'routed', 'the later waiter stays queued');

      // The new interrupt task is live, so the remaining waiter is no longer stuck.
      assert.deepEqual(findStuckWaiting(fx.db, now), []);
      assert.deepEqual(findStuckWaiting(fx.db, new Date(now.getTime() + 3_600_000)), []);
    } finally {
      fx.cleanup();
    }
  });

  it('e) a fresh copy made by "Start now instead" is not started again inside the retry window', async () => {
    const fx = makeFixture();
    try {
      const root = doneRoot(fx);
      const old = waiter(fx, root, 'first copy');
      const copy = waiter(fx, root, 'fresh copy');
      transitionTask(fx.db, fx.tenant, old, 'cancelled', { eventKind: 'task.cancelled', eventPayload: { by: 'operator', started_instead_as: copy } });
      const soon = new Date(Date.now() + WAITING_AUTO_START_GRACE_MS + 5_000);
      assert.deepEqual(findStuckWaiting(fx.db, soon), [], 'no second copy a minute later');
      const later = new Date(Date.now() + WAITING_RETRY_THROTTLE_MS + 5_000);
      assert.deepEqual(findStuckWaiting(fx.db, later).map((s) => s.taskId), [copy], 'retried once the window passed');
    } finally {
      fx.cleanup();
    }
  });

  it('d) a non-200 start is throttled for 5 minutes, then retried', async () => {
    const fx = makeFixture();
    try {
      const t0 = new Date();
      const root = doneRoot(fx);
      const waiting = waiter(fx, root);
      stamp(fx, root, ago(t0, 300));
      stamp(fx, waiting, ago(t0, 300));

      let calls = 0;
      const failing = async (): Promise<{ status: number }> => {
        calls += 1;
        return { status: 500 };
      };
      const attempts = new Map<string, number>();
      const lines: string[] = [];
      await runWaitingSweep(fx.db, failing, t0, attempts, (l) => lines.push(l));
      assert.equal(calls, 1);
      assert.deepEqual(lines, [`voice-inbox: auto-started waiting ${waiting} (blocking work finished) -> 500`]);

      await runWaitingSweep(fx.db, failing, new Date(t0.getTime() + 10_000), attempts, () => {});
      await runWaitingSweep(fx.db, failing, new Date(t0.getTime() + WAITING_RETRY_THROTTLE_MS - 1_000), attempts, () => {});
      assert.equal(calls, 1, 'still throttled inside 5 minutes');

      await runWaitingSweep(fx.db, failing, new Date(t0.getTime() + WAITING_RETRY_THROTTLE_MS + 1_000), attempts, () => {});
      assert.equal(calls, 2, 'retried after 5 minutes');
    } finally {
      fx.cleanup();
    }
  });
});

describe('waiting sweep - a machine turn keeps its label, an operator turn does not', () => {
  it('e) a machine waiter auto-started by the sweep keeps origin "system" and its trigger on the carrier', async () => {
    const fx = makeFixture();
    try {
      const now = new Date();
      const root = doneRoot(fx);
      const waiting = waiter(fx, root, 'automatic follow-up work');
      stampSystemTurn(fx, waiting, 'Reminder fired');
      stamp(fx, root, ago(now, 120));
      stamp(fx, waiting, ago(now, 100));

      await runWaitingSweep(fx.db, fx.router.startWaitingNow, now, new Map(), () => {});

      assert.equal(getTask(fx.db, fx.tenant, waiting)?.state, 'cancelled');
      const { payload } = carrierReceivedPayload(fx, waiting);
      assert.equal(payload['origin'], 'system', 'the carrier keeps the machine label');
      assert.equal(payload['trigger'], 'Reminder fired', 'the carrier keeps the trigger');
    } finally {
      fx.cleanup();
    }
  });

  it('f) an operator waiter auto-started by the sweep carries no origin on the carrier', async () => {
    const fx = makeFixture();
    try {
      const now = new Date();
      const root = doneRoot(fx);
      const waiting = waiter(fx, root, 'an operator follow-up');
      stamp(fx, root, ago(now, 120));
      stamp(fx, waiting, ago(now, 100));

      await runWaitingSweep(fx.db, fx.router.startWaitingNow, now, new Map(), () => {});

      assert.equal(getTask(fx.db, fx.tenant, waiting)?.state, 'cancelled');
      const { payload } = carrierReceivedPayload(fx, waiting);
      assert.equal(payload['origin'], undefined, 'an operator turn mints no machine label');
      assert.equal('trigger' in payload, false);
    } finally {
      fx.cleanup();
    }
  });

  it('g) an operator prompt above a machine waiter, folded into it, leaves the carrier with no origin', async () => {
    const fx = makeFixture();
    try {
      const now = new Date();
      const root = doneRoot(fx);
      const waiting = waiter(fx, root, 'automatic follow-up work');
      stampSystemTurn(fx, waiting, 'Reminder fired');
      const operatorAbove = createTask(fx.db, fx.tenant, {
        source: 'text', requestText: 'operator words above', conversationId: root, supersedeAtJoin: false,
      });
      setCreated(fx, operatorAbove.task_id, ago(now, 300));
      setCreated(fx, waiting, ago(now, 200));

      const res = await fx.router.startWaitingNow(fx.tenant, waiting);
      assert.equal(res.status, 200);
      assert.equal(getTask(fx.db, fx.tenant, operatorAbove.task_id)?.state, 'cancelled', 'the prompt above folds into the carrier');
      const { payload } = carrierReceivedPayload(fx, waiting);
      assert.equal(payload['origin'], undefined, 'not every folded-in task is a machine turn, so no label is minted');
      assert.equal('trigger' in payload, false);
    } finally {
      fx.cleanup();
    }
  });

  it('h) a machine waiter never folds an older awaiting_input sibling: it stays parked, its request pending', async () => {
    const fx = makeFixture();
    try {
      const now = new Date();
      const root = doneRoot(fx);
      const waiting = waiter(fx, root, 'automatic follow-up work');
      stampSystemTurn(fx, waiting, 'Reminder fired');
      const sibling = parkAskingSibling(fx, root);
      setCreated(fx, sibling, ago(now, 300));
      setCreated(fx, waiting, ago(now, 200));
      assert.equal(getTask(fx.db, fx.tenant, sibling)?.state, 'awaiting_input');
      assert.equal(inputRequestStatus(fx, sibling), 'pending');

      const res = await fx.router.startWaitingNow(fx.tenant, waiting);
      assert.equal(res.status, 200);
      assert.equal(getTask(fx.db, fx.tenant, sibling)?.state, 'awaiting_input', 'a machine turn never cancels a parked ask');
      assert.equal(inputRequestStatus(fx, sibling), 'pending', 'the pending request is untouched');
    } finally {
      fx.cleanup();
    }
  });

  it('i) an operator waiter in the same setup still folds the awaiting_input sibling', async () => {
    const fx = makeFixture();
    try {
      const now = new Date();
      const root = doneRoot(fx);
      const waiting = waiter(fx, root, 'an operator follow-up');
      const sibling = parkAskingSibling(fx, root);
      setCreated(fx, sibling, ago(now, 300));
      setCreated(fx, waiting, ago(now, 200));
      assert.equal(getTask(fx.db, fx.tenant, sibling)?.state, 'awaiting_input');
      assert.equal(inputRequestStatus(fx, sibling), 'pending');

      const res = await fx.router.startWaitingNow(fx.tenant, waiting);
      assert.equal(res.status, 200);
      assert.equal(getTask(fx.db, fx.tenant, sibling)?.state, 'cancelled', 'today\'s fold stands for an operator turn');
      assert.equal(inputRequestStatus(fx, sibling), 'cancelled', 'the legal cancel path flips the pending ask');
    } finally {
      fx.cleanup();
    }
  });
});
