/**
 * PWA conversation continuation — the END-TO-END witness (WP-3 of
 * 2026-10-05-pwa-continuation-and-batch-semantics-SPEC.md §2.5).
 *
 * ONE realistic E2E over the WHOLE wired path: a real route line ->
 * `enqueueRouteRecord` -> the REAL pa-core decider (`continueLaneConversation`)
 * over the REAL pa-core thread store, the REAL pa-core executor core
 * (`claimThreadStarts` / `takePendingInput` / `fireLaneThread`) and the REAL
 * session-resume module, plus the pwa adapter's own `prepareLaneDispatch`
 * resumed arm. The only stub is the LLM hop itself (`pa.runWithFailover`),
 * and it HOLDS the dispatch — that is what makes this an end-to-end witness
 * of the claimed/running state rather than another adapter-level unit test.
 *
 * The scenario (spec §2.5, verbatim):
 *   leg 1 — a `done` incumbent t-1 on lane `0_5` holds a captured claude
 *     session; two route lines for the same conversation race it (vi-B, vi-C):
 *       A1  no t-2 was ever minted for the follow-up
 *       A2  t-1 was claimed and is RUNNING with `pendingInput` drained
 *       A3  the prepared dispatch options carry `getExtraArgs` ->
 *            ['--resume', <sid>] on the claude hop and NOTHING on an agy hop
 *       A4  the second enqueue APPENDED (never minted), both texts drained
 *            into the ONE resumed turn, and neither the goal nor the first
 *            wake's qId was re-stamped
 *   leg 2 — the backward-compat arm, on a second lane with the same VI_A/VI_B
 *     roles: a follow-up arriving while the previous turn's dispatch is STILL
 *     LIVE spawns t-2 exactly as today.
 *
 * Isolation (nothing touches `~/.pa`): a temp store root, a temp `PA_HOME`
 * (so pa's own logger writes into the temp tree — the decider's spawn reason
 * is read back from there), a temp session home holding a real claude
 * transcript file, and an injected ledger reader. No process is spawned, no
 * service is touched, no live state is written.
 */
import './test-env-setup.js'; // one better-sqlite3 image for the ledger legs
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  enqueueRouteRecord,
  pumpPwaThreads,
  type PwaThreadDeps,
} from '../pwa-thread-adapter.js';
import { buildLeanEntryText } from '../bridge-writer.js';
import { redispatchLaneRecord } from '../restart-adoption.js';
import { createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import type { LaneExecutorPa } from '../lane-executor.js';

const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const { buildCloseResumeNudge } = await import('../../../../pa/dist/src/lib/lane-engine/close-resume.js');
const continuation = await import('../../../../pa/dist/src/lib/lane-engine/conversation-continuation.js');
const sessionResume = await import('../../../../pa/dist/src/lib/lane-engine/session-resume.js');
const brain = await import('../../../../pa/dist/src/lib/model-router/brain.js');
const paLog = await import('../../../../pa/dist/src/lib/log.js');
const paLedger = await import('../../../../pa/dist/src/lib/voice-inbox-ledger.js');
const entries = await import('../../../../pa/dist/src/lib/voice-inbox-entries.js');

type ThreadRecord = import('../../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;

// --- the conversations under test ------------------------------------------------

const vi = (n: number): string => `vi-${String(n).padStart(12, '0')}`;
const VI_A = vi(1); // leg 1's root turn (the seeded incumbent's task)
const VI_B = vi(2); // leg 1's first follow-up (the wake)
const VI_C = vi(3); // leg 1's second follow-up (the append)
const VI_D = vi(4); // leg 2's root turn — the VI_A role, still dispatching
const VI_E = vi(5); // leg 2's follow-up — the VI_B role

/** In the ledger a conversation's id IS its root task id. */
const CONV_1 = VI_A;
const CONV_2 = VI_D;

const KEY = '0_5';
const KEY_HELD = '0_6';

/** The two racing follow-ups; the drained turn is their `\n\n` join. */
const TEXT_B = 'and 44 ABC?';
const TEXT_C = 'and how much is that in INR?';
const DRAINED = `${TEXT_B}\n\n${TEXT_C}`;

const SESSION_1 = 'sess-0000-1111';
const SESSION_2 = 'sess-0000-2222';

let DIR = '';
let SESS_HOME = '';
let PA_HOME_DIR = '';
let PRIOR_PA_HOME: string | undefined;

/** Per-conversation ledger facts. `open` = the non-terminal task ids. */
const LEDGER: Record<string, { conversationId: string; taskIds: string[]; open: Set<string> }> = {
  [CONV_1]: { conversationId: CONV_1, taskIds: [VI_A, VI_B, VI_C], open: new Set() },
  [CONV_2]: { conversationId: CONV_2, taskIds: [VI_D, VI_E], open: new Set() },
};

/** A task was received/routed: non-terminal in the ledger. */
function markOpen(conv: string, ...ids: string[]): void {
  for (const id of ids) LEDGER[conv].open.add(id);
}

const carryFor = (chain: string[]): Record<string, unknown> => ({ v: 1, tier: 'standard', score: 3, chain, hops: [] });

// --- dispatch gates --------------------------------------------------------------

interface Gate { promise: Promise<void>; release: () => void }

const holdGates = new Map<string, Gate>();
/** Hold the worker on `resource` (the dispatch stays live) until released. */
function hold(resource: string): void {
  if (holdGates.has(resource)) return;
  let release!: () => void;
  const promise = new Promise<void>((r) => { release = r; });
  holdGates.set(resource, { promise, release });
}
function releaseGate(resource: string): void {
  holdGates.get(resource)?.release();
}
function releaseAllGates(): void {
  for (const g of holdGates.values()) g.release();
}

interface CapturedDispatch { resource: string; prompt: string; options: Record<string, unknown> }

let dispatches: CapturedDispatch[] = [];
/** Results of the next worker hops, in order; empty = the answer below. */
let refusals: Record<string, unknown>[] = [];

/** The LLM hop: capture exactly what the executor handed over, then hold. */
async function runWithFailover(prompt: string, options: Record<string, unknown>) {
  const resource = String(options.resource ?? '');
  dispatches.push({ resource, prompt, options });
  await holdGates.get(resource)?.promise;
  const refusal = refusals.shift();
  if (refusal !== undefined) return { worker: 'claude', result: { success: false, output: '', exitCode: -1, ...refusal } };
  return {
    worker: 'claude',
    result: { success: true, output: '44 ABC is 17.60 USD', exitCode: 0, sessionId: SESSION_2 } as unknown as Record<string, unknown>,
  };
}

async function waitFor(cond: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** pa's own app.log inside the temp PA_HOME — the decider's reasons land here. */
function continuationLog(): string {
  const p = join(PA_HOME_DIR, 'app.log.jsonl');
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
}
async function waitForLogFragment(fragment: string, what: string): Promise<void> {
  await waitFor(async () => {
    await paLog.flushLog();
    return continuationLog().includes(fragment);
  }, what);
}

// --- harness ---------------------------------------------------------------------

const workdirOf = (key: string): string => join(DIR, 'pa-home', 'topic-brains', key);

/** A real claude transcript file so `isLaneSessionValid` passes honestly. */
function writeClaudeTranscript(sessionId: string, key: string): void {
  const p = sessionResume.claudeSessionPath(sessionId, workdirOf(key));
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, '{}\n', 'utf8');
}

function makeSurface(over: Record<string, unknown> = {}): LaneExecutorPa {
  return {
    runWithFailover: runWithFailover as unknown as LaneExecutorPa['runWithFailover'],
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set<string>(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [],
    extractVoiceInboxTaskIds: () => [] as string[],
    PWA_WORKER_RULES: 'rules',
    parseBrainCarry: brain.parseBrainCarry,
    voiceInboxTaskConversationIds: (ids: string[]) =>
      new Map(ids.map((id) => [id, LEDGER[CONV_1].taskIds.includes(id) ? CONV_1 : CONV_2])),
    // Phase A's dispatch-decision seam: a router bag whose head hop is the
    // session's own CLI, with a foreign CLI behind it as the failover hop.
    loadDispatchConfig: async () => ({}),
    decideLaneDispatch: async () => ({
      decision: 'router',
      bag: { candidateOrder: ['claude', 'agy'], hops: [{ worker: 'claude' }, { worker: 'agy' }] },
      reason: 'e2e',
    }),
    buildHopExtraArgs: () => undefined,
    // The four WP-2 continuation seams: the REAL pa modules.
    captureLaneSession: sessionResume.captureLaneSession,
    isLaneSessionValid: sessionResume.isLaneSessionValid,
    laneResumeArgsFor: sessionResume.resumeArgsForWorker,
    continueLaneConversation: continuation.continueLaneConversation,
    ...over,
  } as unknown as LaneExecutorPa;
}

/** True once the drain is released; false holds the claim (the append window). */
let pumpHeld = false;

interface Harness extends PwaThreadDeps { logs: string[] }

function makeDeps(pa: LaneExecutorPa = makeSurface()): Harness {
  const logs: string[] = [];
  const log = (level: string, msg: string): void => { logs.push(`${level}: ${msg}`); };
  return {
    laneDeps: {
      pa,
      voiceInboxDir: join(DIR, 'voice-inbox'),
      paHomeDir: PA_HOME_DIR,
      repoRoot: DIR,
      logFn: log,
      nowFn: () => Date.parse('2026-10-06T06:30:00.000Z'),
      isActiveFn: () => !pumpHeld,
    },
    store,
    engine,
    pwaLanes,
    log,
    logs,
  } as unknown as Harness;
}

function routeEntry(key: string, taskId: string, text: string, qId: string): Parameters<typeof enqueueRouteRecord>[0] {
  const [chatId, threadId] = key.split('_');
  return {
    q_id: qId,
    ts: '2026-10-06T06:30:00.000Z',
    task_id: taskId,
    chat_id: Number(chatId),
    thread_id: Number(threadId),
    text,
    decision: carryFor(['claude']),
  } as unknown as Parameters<typeof enqueueRouteRecord>[0];
}

/** A `done` incumbent holding a captured claude session (the continuation candidate). */
async function seedDoneIncumbent(key: string, taskId: string, goal: string, lastResult: string): Promise<ThreadRecord> {
  mkdirSync(workdirOf(key), { recursive: true });
  const created = await store.createThread(key, {
    title: pwaLanes.laneTurnTitle(`rq-seed-${taskId.slice(-2)}`),
    goal,
    workdir: workdirOf(key),
    voiceTaskIds: [taskId],
    conversationId: taskId,
    startQueued: true,
    pwa: { qId: `rq-seed-${taskId.slice(-2)}`, queuedTs: '2026-10-06T00:00:00.000Z' },
  });
  assert.ok(created.ok, `seed createThread: ${JSON.stringify(created)}`);
  await store.updateThread(key, 't-1', {
    status: 'done',
    lastResult,
    session: { session_id: SESSION_1, worker: 'claude', started_at: new Date().toISOString() },
    attempts: 2,
  });
  const rec = await store.getThread(key, 't-1');
  assert.ok(rec, 'the seeded incumbent reads back');
  return rec!;
}

describe('pwa continuation E2E (WP-3) — the whole wired path', () => {
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'pwa-cont-e2e-'));
    SESS_HOME = join(DIR, 'sess-home');
    PA_HOME_DIR = join(DIR, 'pa-home');
    for (const d of [SESS_HOME, PA_HOME_DIR, join(DIR, 'voice-inbox')]) mkdirSync(d, { recursive: true });
    // pa's logger (and every paHome()-derived path) lands in the temp tree.
    PRIOR_PA_HOME = process.env.PA_HOME;
    process.env.PA_HOME = PA_HOME_DIR;
    store.configureThreadStore({
      channel: 'pwa',
      rootDir: () => join(DIR, 'lane-threads'),
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
    });
    sessionResume._setSessionHomeDirForTest(SESS_HOME);
    continuation._setLaneLedgerReaderForTest((ids) => {
      const row = Object.values(LEDGER).find((c) => ids.some((id) => c.taskIds.includes(id)));
      if (row === undefined) return undefined;
      return { conversationId: row.conversationId, taskIds: [...row.taskIds], openTaskIds: new Set(row.open) };
    });
    writeClaudeTranscript(SESSION_1, KEY);
    dispatches = [];
    refusals = [];
    holdGates.clear();
    pumpHeld = false;
    LEDGER[CONV_1].open.clear();
    LEDGER[CONV_2].open.clear();
  });

  afterEach(async () => {
    releaseAllGates();
    await engine._waitForThreadExecutionsForTest();
    await paLog.flushLog();
    continuation._setLaneLedgerReaderForTest(undefined);
    sessionResume._setSessionHomeDirForTest(undefined);
    store._resetThreadStoreConfigForTest();
    store._clearThreadsForTest();
    holdGates.clear();
    if (PRIOR_PA_HOME === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = PRIOR_PA_HOME;
    // Something the run started can still use the ledger a moment longer (likely a script): a late file
    // (ENOTEMPTY) or an open one (EBUSY on Windows). The async rm starts the removal over; rmSync does not.
    await rm(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('a follow-up resumes the finished turn, a racing follow-up appends, a live dispatch still spawns', async () => {
    const deps = makeDeps();
    await seedDoneIncumbent(KEY, VI_A, 'what is 4 ABC in USD?', '4 ABC is about 1.60 USD');
    // The follow-ups are received/routed — non-terminal in the ledger; the root is not.
    markOpen(CONV_1, VI_B);
    markOpen(CONV_1, VI_C);

    // === the wake =============================================================
    // The drain is held, so the woken record stays `queued` with its input
    // queued — exactly the window spec §2.2's append arm guards.
    pumpHeld = true;
    await enqueueRouteRecord(routeEntry(KEY, VI_B, TEXT_B, 'rq-B'), deps);

    let all = await store.listThreads(KEY);
    assert.equal(all.length, 1, `A1: the wake must not mint a record — got ${JSON.stringify(all.map((r) => r.id))}`);
    assert.deepEqual(all.map((r) => r.id), ['t-1'], 'A1: the conversation keeps exactly its one record');

    const afterWake = (await store.getThread(KEY, 't-1'))!;
    assert.equal(afterWake.status, 'queued', 'the wake parks the record queued');
    assert.deepEqual(afterWake.pendingInput, [TEXT_B], "the follow-up's text is queued as pending input");
    assert.deepEqual(afterWake.voiceTaskIds, [VI_B], 'ids refresh new-first; the terminal root id is dropped');
    assert.equal(afterWake.attempts, 0, 'the attempt ladder resets on a wake');
    assert.ok(afterWake.pwa?.decision, 'the validated carry rides the record');
    assert.equal(afterWake.pwa?.qId, 'rq-B', "the wake stamps the follow-up's q_id");

    // === the racing append ====================================================
    await enqueueRouteRecord(routeEntry(KEY, VI_C, TEXT_C, 'rq-C'), deps);

    all = await store.listThreads(KEY);
    assert.equal(all.length, 1, `A4: the racing follow-up appends, never mints — got ${JSON.stringify(all.map((r) => r.id))}`);
    const appended = all[0];
    assert.deepEqual(appended.pendingInput, [TEXT_B, TEXT_C], 'both texts queued, in arrival order');
    assert.equal(appended.goal, 'what is 4 ABC in USD?', 'the append never re-patches the goal');
    assert.equal(appended.pwa?.qId, 'rq-B', "the append never re-stamps the first wake's q_id");
    assert.equal(appended.voiceTaskIds?.[0], VI_C, 'the appended id is recorded first (WP-1R append-arm recording)');
    assert.ok(appended.voiceTaskIds?.includes(VI_B), 'the still-open prior id is retained after the append');
    assert.ok(deps.logs.some((l) => l.includes('conversation continued into t-1 (append)')), deps.logs.join('\n'));

    // === the ONE resumed turn ================================================
    hold(`pwa-${KEY}-th1`);
    pumpHeld = false;
    await pumpPwaThreads(KEY, deps);
    await waitFor(() => dispatches.length === 1, 'the woken record to reach the worker');

    const claimed = (await store.getThread(KEY, 't-1'))!;
    assert.equal(claimed.status, 'running', 'A2: the woken record was claimed and is running');
    assert.deepEqual(claimed.pendingInput, [], 'A2: the executor drained the queued input');
    assert.ok(engine.isThreadExecutionInFlight(KEY, 't-1'), 'A2: the executor really has this record in flight');

    const d0 = dispatches[0];
    assert.equal(d0.resource, `pwa-${KEY}-th1`, 'the dispatch runs on the woken record resource');
    const getExtraArgs = d0.options.getExtraArgs as (w: { name: string }) => string[] | undefined;
    assert.deepEqual(getExtraArgs({ name: 'claude' }), ['--resume', SESSION_1], 'A3: the claude hop resumes the session');
    assert.deepEqual(getExtraArgs({ name: 'zclaude' }), ['--resume', SESSION_1], 'A3: its resume-compatible sibling too');
    assert.equal(getExtraArgs({ name: 'agy' }), undefined, 'A3: a failed-over foreign CLI gets nothing');
    assert.ok(d0.prompt.includes(`This conversation's CLI sessions, newest first:\n- claude session ${SESSION_1}`), d0.prompt); // follow-ups v2 (D4)
    assert.ok(d0.prompt.includes(`## Your turn\n${DRAINED}`), 'both texts became ONE resumed turn — nothing lost');
    assert.ok(!d0.prompt.includes('what is 4 ABC in USD?'), 'the goal is NOT re-sent — the session carries it');
    assert.ok(!d0.prompt.includes('## Rules'), 'the resumed turn does not include rules');

    releaseGate(`pwa-${KEY}-th1`);
    await engine._waitForThreadExecutionsForTest();
    const settled = (await store.getThread(KEY, 't-1'))!;
    assert.equal(settled.status, 'done');
    assert.equal(settled.session?.session_id, SESSION_2, 'the resumed turn captured the NEW session');
    assert.equal((await store.listThreads(KEY)).length, 1, 'still exactly one record for the whole conversation');

    // === leg 2: the backward-compat arm ======================================
    // Same VI_A/VI_B roles on a second lane: the root turn's dispatch is STILL
    // LIVE when its follow-up's route line is enqueued.
    markOpen(CONV_2, VI_E);
    const live = await store.createThread(KEY_HELD, {
      title: pwaLanes.laneTurnTitle('rq-D'),
      goal: 'what is 1 EUR in INR?',
      workdir: workdirOf(KEY_HELD),
      voiceTaskIds: [VI_D],
      conversationId: CONV_2,
      startQueued: true,
      pwa: { qId: 'rq-D', queuedTs: '2026-10-06T06:00:00.000Z' },
    });
    assert.ok(live.ok, `leg 2 createThread: ${JSON.stringify(live)}`);
    hold(`pwa-${KEY_HELD}-th1`);
    await pumpPwaThreads(KEY_HELD, deps);
    await waitFor(() => dispatches.length === 2, "leg 2's root turn to reach the worker");
    assert.equal((await store.getThread(KEY_HELD, 't-1'))!.status, 'running', "leg 2's root turn is live");
    assert.ok(engine.isThreadExecutionInFlight(KEY_HELD, 't-1'), 'the live dispatch is registered with the executor');

    await enqueueRouteRecord(routeEntry(KEY_HELD, VI_E, 'and 100 EUR?', 'rq-E'), deps);
    await waitForLogFragment('spawning as today:', 'the decider to record its refusal reason');

    const held = await store.listThreads(KEY_HELD);
    const minted = held.find((r) => r.id === 't-2');
    assert.ok(minted, `leg 2: the follow-up must mint t-2 — got ${JSON.stringify(held.map((r) => r.id))}`);
    assert.equal(minted.goal, 'and 100 EUR?', "t-2 carries today's fresh goal (the follow-up text)");
    assert.deepEqual(minted.voiceTaskIds, [VI_E], 't-2 carries only its own task id');
    assert.equal(minted.conversationId, CONV_2, 't-2 joins the same conversation');
    assert.equal(minted.pwa?.qId, 'rq-E', "t-2 carries today's q_id stamp");

    const untouched = (await store.getThread(KEY_HELD, 't-1'))!;
    assert.equal(untouched.status, 'running', 'the live record was not re-parked');
    assert.deepEqual(untouched.pendingInput, [], 'the live record gained no pending input');
    assert.deepEqual(untouched.voiceTaskIds, [VI_D], "the live record's ids were not rewritten");
    assert.ok(
      continuationLog().includes('spawning as today: incumbent-not-done'),
      `expected the incumbent-not-done refusal in the log; got:\n${continuationLog()}`,
    );

    releaseAllGates();
    await engine._waitForThreadExecutionsForTest();
  });

  /** Every parked record is due again: the fleet-return wake, then the claim. */
  async function revive(deps: Harness): Promise<void> {
    await store.wakeWallParked();
    await pumpPwaThreads(KEY, deps);
    await engine._waitForThreadExecutionsForTest();
  }

  it('a follow-up that waits for a busy helper reaches it once, with what arrived meanwhile', async () => {
    const deps = makeDeps(makeSurface({ extractVoiceInboxTaskIds: entries.extractVoiceInboxTaskIds }));
    await seedDoneIncumbent(KEY, VI_A, `[Voice inbox task ${VI_A}] what is 4 ABC in USD?`, '4 ABC is about 1.60 USD');
    const first = buildLeanEntryText({ taskId: VI_B, requestText: TEXT_B, repoRoot: 'D:/example/repo' });
    const second = buildLeanEntryText({ taskId: VI_C, requestText: TEXT_C, repoRoot: 'D:/example/repo' });
    refusals = [{ error: 'model cap full', modelCapHoldExpired: true }, { error: 'worker already active on this resource', workerHoldExpired: true }];

    markOpen(CONV_1, VI_B);
    await enqueueRouteRecord(routeEntry(KEY, VI_B, first, 'rq-B'), deps);
    await engine._waitForThreadExecutionsForTest();
    assert.equal((await store.getThread(KEY, 't-1'))!.parkKind, 'cap', 'the follow-up is waiting for a helper');

    // A second message sent during the wait joins the same record.
    markOpen(CONV_1, VI_C);
    await enqueueRouteRecord(routeEntry(KEY, VI_C, second, 'rq-C'), deps);
    await revive(deps);
    assert.equal((await store.getThread(KEY, 't-1'))!.parkKind, 'contention', 'the second try waits too');
    await revive(deps);

    assert.equal(dispatches.length, 3);
    assert.equal((await store.listThreads(KEY)).length, 1, 'still one record for the conversation');
    const last = dispatches[2];
    assert.ok(last.prompt.includes('## Your turn\n'), `the revival is a resumed turn:\n${last.prompt}`);
    const turn = last.prompt.slice(last.prompt.indexOf('## Your turn\n'));
    assert.ok(turn.includes(`${first}\n\n${second}`), `both messages, in order:\n${turn}`);
    for (const text of [TEXT_B, TEXT_C]) assert.equal(last.prompt.split(text).length - 1, 1, `"${text}" is asked once`);
    assert.ok(!last.prompt.includes('what is 4 ABC in USD?'), 'the finished request is not asked again');
    assert.deepEqual((last.options.getExtraArgs as (w: { name: string }) => string[] | undefined)({ name: 'claude' }), ['--resume', SESSION_1]);
    assert.equal((await store.getThread(KEY, 't-1'))!.status, 'done');
  });

  describe('messages that wait while a turn has no helper (real ledger)', () => {
    const FIRST = 'which river is longest?';
    const SECOND = 'and the longest road?';
    const THIRD = 'and the longest bridge?';
    const CAP = { error: 'model cap full', modelCapHoldExpired: true };

    function ledger<T>(fn: (db: ReturnType<typeof openLedger>, tenant: string) => T): T {
      const db = openLedger(join(PA_HOME_DIR, 'voice-inbox', 'ledger.sqlite'));
      try {
        return fn(db, upsertTenant(db, { telegramUserId: 42, telegramChatId: 0, displayName: 'Operator' }).tenant_id);
      } finally {
        db.close();
      }
    }
    const task = (requestText: string, conversationId?: string): string =>
      ledger((db, tenant) => createTask(db, tenant, { source: 'text', requestText, ...(conversationId !== undefined ? { conversationId } : {}) }).task_id);
    const finish = (id: string): void => ledger((db, tenant) => {
      transitionTask(db, tenant, id, 'running', { eventKind: 'task.progress' });
      transitionTask(db, tenant, id, 'done', { eventKind: 'task.completed' });
    });
    const lean = (id: string, text: string): string => buildLeanEntryText({ taskId: id, requestText: text, repoRoot: 'D:/example/repo' });
    const times = (text: string, words: string): number => text.split(words).length - 1;
    const turnOf = (d: CapturedDispatch): string => d.prompt.slice(d.prompt.indexOf('## Your turn\n'));
    const send = async (deps: Harness, id: string, text: string): Promise<void> => enqueueRouteRecord(routeEntry(KEY, id, lean(id, text), 'rq-' + id), deps);

    /** The real readers; an answered turn closes the tasks its text names. */
    function realDeps(over: Record<string, unknown> = {}): Harness {
      continuation._setLaneLedgerReaderForTest(undefined);
      return makeDeps(makeSurface({
        ...over,
        extractVoiceInboxTaskIds: entries.extractVoiceInboxTaskIds,
        voiceInboxTaskConversationIds: paLedger.voiceInboxTaskConversationIds,
        runWithFailover: async (prompt: string, options: Record<string, unknown>) => {
          const out = await runWithFailover(prompt, options);
          if (out.result.success === true) entries.extractVoiceInboxTaskIds(turnOf(dispatches.at(-1)!)).forEach((id) => { try { finish(id); } catch { /* already over */ } });
          return out;
        },
      }));
    }

    async function reviveAll(deps: Harness): Promise<void> {
      for (const rec of await store.listThreads(KEY)) if (rec.status === 'queued') await store.updateThread(KEY, rec.id, { parkedUntil: undefined });
      await pumpPwaThreads(KEY, deps);
      await engine._waitForThreadExecutionsForTest();
    }

    /** A finished first question and a second one; the second turn holds for a helper. */
    async function secondHolds(deps: Harness): Promise<{ first: string; second: string }> {
      const first = task(FIRST);
      finish(first);
      const second = task(SECOND, first);
      await seedDoneIncumbent(KEY, first, `[Voice inbox task ${first}] ${FIRST}`, 'the first answer');
      refusals = [CAP];
      hold(`pwa-${KEY}-th1`);
      await send(deps, second, SECOND);
      await waitFor(() => dispatches.length === 1, 'the second turn holds');
      return { first, second };
    }
    async function park(): Promise<void> {
      releaseAllGates();
      await engine._waitForThreadExecutionsForTest();
      holdGates.clear();
      dispatches = [];
    }

    it('a message sent while the turn holds is answered too, not folded into a goal nobody reads', async () => {
      const deps = realDeps();
      const { first } = await secondHolds(deps);
      await send(deps, task(THIRD, first), THIRD);
      await park();
      await reviveAll(deps);
      await reviveAll(deps);
      const turns = dispatches.map(turnOf).join('\n');
      for (const words of [SECOND, THIRD]) assert.equal(times(turns, words), 1, turns);
      assert.equal(times(turns, FIRST), 0, turns);
    });

    it('a parked turn never takes in a later turn that has its own waiting message', async () => {
      const deps = realDeps();
      const first = task(FIRST);
      refusals = [CAP];
      hold(`pwa-${KEY}-th1`);
      await send(deps, first, FIRST);
      await waitFor(() => dispatches.length === 1, 'the first turn holds');
      await send(deps, task(SECOND, first), SECOND);
      await park();
      await pumpPwaThreads(KEY, deps);
      await engine._waitForThreadExecutionsForTest();
      assert.equal((await store.getThread(KEY, 't-2'))?.status, 'done', 'the second turn is answered while the first waits');
      writeClaudeTranscript(SESSION_2, KEY);
      dispatches = [];
      refusals = [CAP];
      await send(deps, task(THIRD, first), THIRD);
      await engine._waitForThreadExecutionsForTest();
      const waiting = await store.listThreads(KEY);
      assert.deepEqual(waiting.map((r) => [r.status, r.pendingInput.length]), [['queued', 0], ['queued', 1]]);
      dispatches = [];
      await reviveAll(deps);
      await reviveAll(deps);
      const turns = dispatches.map(turnOf).join('\n');
      for (const words of [FIRST, THIRD]) assert.equal(times(turns, words), 1, turns);
    });

    it('a close reminder on a turn with no session comes with the goal and the answer so far', async () => {
      continuation._setLaneLedgerReaderForTest(undefined);
      const deps = makeDeps(makeSurface({ extractVoiceInboxTaskIds: entries.extractVoiceInboxTaskIds }));
      const first = task(FIRST);
      // The helper answers, but closes nothing and reports no session.
      refusals = [{ success: true, output: 'still looking into it', exitCode: 0 }];
      await send(deps, first, FIRST);
      await engine._waitForThreadExecutionsForTest();
      assert.ok(dispatches.length >= 2, deps.logs.join('\n'));
      const turn = turnOf(dispatches[1]);
      for (const words of [FIRST, 'still looking into it', buildCloseResumeNudge([first])]) assert.equal(times(turn, words), 1, turn);
    });

    it('a redirect while the turn holds asks the held message beside the correction', async () => {
      const deps = realDeps();
      const { first } = await secondHolds(deps);
      const fix = task(THIRD, first);
      const running = (await store.getThread(KEY, 't-1'))!;
      assert.ok((await store.addPendingItem(KEY, 't-1', { id: fix, kind: 'redirect', text: lean(fix, THIRD), taskIds: [fix], at: new Date().toISOString() })).ok);
      engine.signalThreadInterrupt(`pwa-${KEY}-th1`, running.runSeq);
      await park();
      await store.updateThread(KEY, 't-1', { status: 'queued' });
      await reviveAll(deps);
      const turn = turnOf(dispatches[0]);
      for (const words of [SECOND, THIRD]) assert.equal(times(turn, words), 1, turn);
    });

    it('a finished request queued beside an open one is never folded into its run', async () => {
      const deps = realDeps();
      const first = task(FIRST);
      const second = task(SECOND, first);
      mkdirSync(workdirOf(KEY), { recursive: true });
      for (const [id, words] of [[first, FIRST], [second, SECOND]] as const) {
        const made = await store.createThread(KEY, { title: 't', goal: lean(id, words), workdir: workdirOf(KEY), voiceTaskIds: [id], conversationId: first, startQueued: true, pwa: { queuedTs: '2026-10-06T06:00:00.000Z' } });
        assert.ok(made.ok);
      }
      finish(first);
      await pumpPwaThreads(KEY, deps);
      // Cancelling the finished record wakes the queue, which claims the open one.
      await waitFor(() => dispatches.length > 0, 'the open request to reach the worker');
      await engine._waitForThreadExecutionsForTest();
      assert.equal(dispatches.length, 1);
      assert.ok(dispatches[0].prompt.includes(SECOND), dispatches[0].prompt);
      assert.ok(!dispatches[0].prompt.includes(FIRST), dispatches[0].prompt);
      assert.equal((await store.getThread(KEY, 't-1'))!.status, 'cancelled');
    });

    it('the same message delivered again during the wait stays one message', async () => {
      const deps = realDeps();
      const { second } = await secondHolds(deps);
      await park();
      await send(deps, second, SECOND);
      await reviveAll(deps);
      assert.equal(dispatches.length, 1);
      assert.equal(times(turnOf(dispatches[0]), SECOND), 1, turnOf(dispatches[0]));
    });

    it('a message stopped during the wait never runs, also not with the next one', async () => {
      const deps = realDeps();
      const { first, second } = await secondHolds(deps);
      await park();
      ledger((db, tenant) => transitionTask(db, tenant, second, 'cancelled', { eventKind: 'task.cancelled' }));
      assert.equal(await store.cancelOneThread(KEY, 't-1'), true);
      await send(deps, task(THIRD, first), THIRD);
      await reviveAll(deps);
      assert.equal(dispatches.length, 1);
      assert.ok(turnOf(dispatches[0]).includes(THIRD), turnOf(dispatches[0]));
      assert.ok(!turnOf(dispatches[0]).includes(SECOND), turnOf(dispatches[0]));
    });

    it('a message that joins a first turn with no session yet is asked beside the goal', async () => {
      const deps = realDeps();
      const first = task(FIRST);
      refusals = [CAP];
      hold(`pwa-${KEY}-th1`);
      await send(deps, first, FIRST);
      await waitFor(() => dispatches.length === 1, 'the first turn holds');
      const second = task(SECOND, first);
      assert.ok((await store.queueThreadInput(KEY, 't-1', lean(second, SECOND))).ok);
      await store.appendVoiceTaskIds(KEY, 't-1', [second], { cap: 9, newFirst: true });
      await park();
      await reviveAll(deps);
      for (const words of [FIRST, SECOND]) assert.equal(times(turnOf(dispatches[0]), words), 1, turnOf(dispatches[0]));
    });

    it('the same message delivered again while the turn still holds stays one message', async () => {
      const deps = realDeps();
      const { second } = await secondHolds(deps);
      assert.ok((await store.queueThreadInput(KEY, 't-1', lean(second, SECOND))).ok);
      await park();
      await reviveAll(deps);
      assert.equal(times(dispatches.map(turnOf).join('\n'), SECOND), 1, turnOf(dispatches[0]));
    });

    it('the same words sent as two tasks are two messages', async () => {
      const deps = realDeps();
      const { first, second } = await secondHolds(deps);
      const again = task(SECOND, first);
      assert.ok((await store.queueThreadInput(KEY, 't-1', lean(again, SECOND))).ok);
      await store.appendVoiceTaskIds(KEY, 't-1', [again], { cap: 9, newFirst: true });
      await park();
      await reviveAll(deps);
      const turns = dispatches.map(turnOf).join('\n');
      assert.ok(turns.includes(second) && turns.includes(again), turns);
    });

    /** A first turn (no session yet) holds for a helper; a second message joins its record. */
    async function firstHoldsWithSecond(deps: Harness): Promise<{ first: string; second: string }> {
      const first = task(FIRST);
      refusals = [CAP];
      hold(`pwa-${KEY}-th1`);
      await send(deps, first, FIRST);
      await waitFor(() => dispatches.length === 1, 'the first turn holds');
      const second = task(SECOND, first);
      assert.ok((await store.queueThreadInput(KEY, 't-1', lean(second, SECOND))).ok);
      await store.appendVoiceTaskIds(KEY, 't-1', [second], { cap: 9, newFirst: true });
      return { first, second };
    }

    it('a finished goal beside a waiting message is background, never "do it first"', async () => {
      const deps = realDeps();
      const { first } = await firstHoldsWithSecond(deps);
      await park();
      ledger((db, tenant) => transitionTask(db, tenant, first, 'cancelled', { eventKind: 'task.cancelled' }));
      await reviveAll(deps);
      const turn = turnOf(dispatches[0]);
      assert.equal(times(turn, SECOND), 1, turn);
      assert.ok(!turn.includes('do it first') && turn.includes('do not do it again'), turn);
    });

    for (const session of [false, true]) it(`a restart carries a message that waits on the running record (${session ? 'with' : 'without'} a session)`, async () => {
      const deps = realDeps();
      await firstHoldsWithSecond(deps);
      const captured = { session_id: SESSION_1, worker: 'claude', started_at: new Date().toISOString() };
      if (session) {
        await store.updateThread(KEY, 't-1', { session: captured, lineage: store.withLineage(undefined, captured) });
        writeFileSync(sessionResume.claudeSessionPath(SESSION_1, workdirOf(KEY)), '{"type":"assistant","message":{"model":"claude-x","content":[]}}\n', 'utf8');
      }
      const moved = await redispatchLaneRecord(store, () => {}, KEY, (await store.getThread(KEY, 't-1'))!, { cause: 'test', titlePrefix: 'restart resume: ', bootTimeMs: 0 });
      assert.ok(moved.ok);
      await park();
      await reviveAll(deps);
      const turn = turnOf(dispatches[0]);
      for (const words of [FIRST, SECOND]) assert.equal(times(turn, words), 1, turn);
      if (session) assert.ok(turn.includes('never repeat it blindly') && turn.includes(SESSION_1), turn);
      assert.deepEqual((await store.getThread(KEY, 't-1'))!.pendingInput, [], 'the old record keeps no copy');
    });

    it('a restart that comes long after the crash still asks the held message', async () => {
      const deps = realDeps();
      await secondHolds(deps);
      const held = JSON.parse(JSON.stringify(await store.getThread(KEY, 't-1'))) as ThreadRecord;
      await park();
      // park() does not wait for the finished run's last activity touches; one that
      // lands after the write below would stamp the record fresh again.
      await store.listThreads(KEY); // queues behind them on the key's lock
      // What the dead server left: a running record nobody has touched for longer than the stale limit.
      const path = join(DIR, 'lane-threads', `${KEY}.json`);
      const stale = { ...held, pwa: { ...held.pwa, steer: 'queue' }, updatedAt: new Date(Date.now() - 40 * 60_000).toISOString() };
      writeFileSync(path, JSON.stringify({ 't-1': stale }), 'utf8');
      store._clearThreadsForTest();
      await reviveAll(deps);
      await waitFor(() => dispatches.length === 1, 'the held message to be asked');
      assert.equal(times(turnOf(dispatches[0]), SECOND), 1, turnOf(dispatches[0]));
    });

    it('a follow-up that waits out a limit after its session was captured runs again, it does not stop itself', async () => {
      const deps = realDeps();
      const first = task(FIRST);
      mkdirSync(workdirOf(KEY), { recursive: true });
      const made = await store.createThread(KEY, { title: 't', goal: lean(first, FIRST), workdir: workdirOf(KEY), voiceTaskIds: [first], conversationId: first, startQueued: true, pwa: { steer: 'queue', leanGoal: lean(first, FIRST) } });
      assert.ok(made.ok);
      refusals = [{ error: 'rate limit exceeded', limitWall: true }];
      hold(`pwa-${KEY}-th1`);
      await pumpPwaThreads(KEY, deps);
      await waitFor(() => dispatches.length === 1, 'the turn to start');
      (dispatches[0].options.onSessionId as (id: string, w: string) => void)(SESSION_1, 'claude');
      await park();
      assert.equal((await store.getThread(KEY, 't-1'))!.session?.session_id, SESSION_1);
      await reviveAll(deps);
      assert.equal(dispatches.length, 1, deps.logs.join('\n'));
      assert.equal(times(dispatches[0].prompt, FIRST), 1, dispatches[0].prompt);
    });

    it('a record whose goal is finished never joins another run with those words under its open id', async () => {
      const deps = realDeps();
      const { first } = await secondHolds(deps);
      await send(deps, task(THIRD, first), THIRD);
      // A run the server before this field existed had started: its text is nowhere on the record.
      await store.updateThread(KEY, 't-1', { takenInput: undefined });
      const moved = await redispatchLaneRecord(store, () => {}, KEY, (await store.getThread(KEY, 't-1'))!, { cause: 'test', titlePrefix: 'restart resume: ', bootTimeMs: 0 });
      assert.ok(moved.ok);
      await park();
      await reviveAll(deps);
      await reviveAll(deps);
      const prompts = dispatches.map((d) => d.prompt).join('\n');
      for (const words of [SECOND, THIRD]) assert.equal(times(prompts, words), 1, prompts);
      assert.equal(times(prompts, FIRST), 0, prompts);
    });

    for (const answered of [false, true]) it(`a restart while the turn holds asks the open message, never the finished one (${answered ? 'resuming its session' : 'its session never answered'})`, async () => {
      const deps = realDeps({ laneSessionHasAnswer: (sessionResume as Record<string, unknown>).laneSessionHasAnswer });
      const { first, second } = await secondHolds(deps);
      if (answered) writeFileSync(sessionResume.claudeSessionPath(SESSION_1, workdirOf(KEY)), '{"type":"assistant","message":{"model":"claude-x","content":[]}}\n', 'utf8');
      const captured = { session_id: SESSION_1, worker: 'claude', started_at: new Date().toISOString() };
      await store.updateThread(KEY, 't-1', { voiceTaskIds: [second, first], lineage: store.withLineage(undefined, captured) });
      const moved = await redispatchLaneRecord(store, () => {}, KEY, (await store.getThread(KEY, 't-1'))!, { cause: 'test', titlePrefix: 'restart resume: ', bootTimeMs: 0 });
      assert.ok(moved.ok);
      await park();
      await reviveAll(deps);
      const { prompt, options } = dispatches[0];
      assert.ok(prompt.includes(second), prompt);
      assert.equal(times(prompt, SECOND), 1, prompt);
      assert.equal(times(prompt, FIRST), 0, prompt);
      // A session that never answered did nothing, so there is no step to warn about.
      if (answered) {
        assert.ok(prompt.includes('never repeat it blindly'), prompt);
        assert.deepEqual((options.getExtraArgs as (w: { name: string }) => string[] | undefined)({ name: 'claude' }), ['--resume', SESSION_1]);
        assert.ok(!prompt.includes('resume that run as a child session'), prompt);
      }
    });

    for (const alsoServesFirst of [false, true]) {
      it(`a restart keeps its one-shot warning (${alsoServesFirst ? 'the head names no task' : 'the head names the open task'})`, async () => {
        const deps = realDeps();
        const { first, second } = await secondHolds(deps);
        await park();
        // The lost run had answered something, so its session can be resumed.
        writeFileSync(sessionResume.claudeSessionPath(SESSION_1, workdirOf(KEY)), '{"type":"assistant","message":{"model":"claude-x","content":[]}}\n', 'utf8');
        // The executor died after the take: the text is gone from the record.
        await store.updateThread(KEY, 't-1', { status: 'running', pendingInput: [], voiceTaskIds: alsoServesFirst ? [second, first] : [second] });
        const moved = await redispatchLaneRecord(store, () => {}, KEY, (await store.getThread(KEY, 't-1'))!, { cause: 'test', titlePrefix: 'restart resume: ', bootTimeMs: 0 });
        assert.ok(moved.ok);
        await reviveAll(deps);
        const turn = turnOf(dispatches[0]);
        assert.ok(turn.includes('never repeat it blindly'), turn);
        assert.ok(turn.includes(second), turn);
        assert.ok(turn.includes(SECOND) && !turn.includes(FIRST), turn);
      });
    }
  });

  describe('a fresh start whose goal is already finished', () => {
    const OLD_WORDS = 'what is the tallest tower?';
    const NEW_WORDS = 'and the tallest bridge?';

    /** A queued record with no waiting input: its goal names one task, it serves another. */
    async function start(opts: { goalDone: boolean; session: boolean; transcribing?: boolean }): Promise<{ prompt: string; live: string; logs: string[] }> {
      const db = openLedger(join(PA_HOME_DIR, 'voice-inbox', 'ledger.sqlite'));
      let goalId = '';
      let live = '';
      try {
        const tenant = upsertTenant(db, { telegramUserId: 42, telegramChatId: 0, displayName: 'Operator' }).tenant_id;
        goalId = createTask(db, tenant, { source: 'text', requestText: OLD_WORDS }).task_id;
        if (opts.goalDone) {
          transitionTask(db, tenant, goalId, 'running', { eventKind: 'task.progress' });
          transitionTask(db, tenant, goalId, 'done', { eventKind: 'task.completed' });
        }
        live = createTask(db, tenant, opts.transcribing
          ? { source: 'voice', requestText: 'Voice message', initialState: 'transcribing', conversationId: goalId }
          : { source: 'text', requestText: NEW_WORDS, conversationId: goalId }).task_id;
      } finally {
        db.close();
      }
      const deps = makeDeps(makeSurface({ extractVoiceInboxTaskIds: entries.extractVoiceInboxTaskIds }));
      await seedDoneIncumbent(KEY, VI_A, `[Voice inbox task ${goalId}] ${OLD_WORDS}`, 'the first answer');
      await store.updateThread(KEY, 't-1', { status: 'queued', voiceTaskIds: [live], ...(opts.session ? {} : { session: undefined }) });
      await pumpPwaThreads(KEY, deps);
      await engine._waitForThreadExecutionsForTest();
      assert.ok(dispatches.length >= 1, deps.logs.join('\n'));
      return { prompt: dispatches[0].prompt, live, logs: deps.logs };
    }

    for (const session of [true, false]) {
      it(`asks the live task's own words instead (${session ? 'with' : 'without'} a session)`, async () => {
        const { prompt, live, logs } = await start({ goalDone: true, session });
        assert.ok(prompt.includes(`[Voice task ${live}] ${NEW_WORDS}`), prompt);
        assert.ok(prompt.includes(`task_complete.py" --task ${live}`), 'the turn says how to close the live task');
        assert.ok(!prompt.includes(OLD_WORDS), `the finished request is not asked again:\n${prompt}`);
        assert.ok(logs.some((l) => l.startsWith('warn:') && l.includes(live)), logs.join('\n'));
      });
    }

    it('keeps the goal while one of its tasks is open', async () => {
      const { prompt } = await start({ goalDone: false, session: true });
      assert.ok(prompt.includes(OLD_WORDS), prompt);
      assert.ok(!prompt.includes(NEW_WORDS), prompt);
    });

    it('says how to read the live words when they cannot be read yet', async () => {
      const { prompt, live, logs } = await start({ goalDone: true, session: true, transcribing: true });
      assert.ok(prompt.includes(`task_request.py" show --task ${live}`), prompt);
      assert.ok(!prompt.includes(OLD_WORDS), prompt);
      assert.ok(logs.some((l) => l.startsWith('warn:') && l.includes(live) && l.includes('cannot be read')), logs.join('\n'));
    });
  });
});
