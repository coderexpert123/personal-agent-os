/**
 * Live delivery end to end (2026-12-31): a message sent while a helper works
 * reaches that helper, the two become one turn, and the turn cannot be closed
 * without it.
 *
 * Everything real except the CLI and the routing brain: the follow-up engine
 * with its production wiring, the pwa adapter, pa's store, executor, failover
 * cascade, worker process, mailbox and stop, the ledger, task_steer.py and
 * task_complete.py. The CLI is pa's stand-in (pa/tests/live-fake-cli.ts).
 */
// First import: the preload binds one better-sqlite3 for the whole process.
import './test-env-setup.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import type { PwaThreadDeps } from '../pwa-thread-adapter.js';
import type { LaneExecutorPa } from '../lane-executor.js';
import type { FollowupEngine } from '../followup-engine.js';
import type { FollowupUrgency } from '../followups.js';
import { resolvePythonCommand } from '../python-command.js';

// Isolation: pin PA_HOME + the notify kill-switch BEFORE any pa module loads.
const SUITE_HOME = mkdtempSync(join(tmpdir(), 'vi-live-suite-'));
process.env.PA_HOME = SUITE_HOME;
process.env.PA_TEST_LOG_HOME = SUITE_HOME;
process.env.PA_NOTIFY_DISABLED = '1';
process.env.PA_WORKER_EDIT_AUDIT = '0';
process.env.PA_IDLE_GATE = '0';
process.env.PA_MAX_CONCURRENT_WORKERS = '64';
process.env.PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB = '0';
process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB = '0';
process.env.PYTHONDONTWRITEBYTECODE = '1';

const { openLedger, createTask, getTask, transitionTask, upsertTenant } = await import('../ledger.js');
const { getFollowup } = await import('../followups.js');
const { createFollowupEngine, FOLLOWUP_PEER_FRAME, FOLLOWUP_REDIRECT_FRAME } = await import('../followup-engine.js');
const { liveCloseLine } = await import('../followup-live.js');
const { followupEngineDeps, followupStoreHooks } = await import('../followup-wiring.js');
const { firePwaRecords, pumpPwaThreads, _waitForPwaFiresForTest } = await import('../pwa-thread-adapter.js');
const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const entries = await import('../../../../pa/dist/src/lib/voice-inbox-entries.js');
const sessionResume = await import('../../../../pa/dist/src/lib/lane-engine/session-resume.js');
const workers = await import('../../../../pa/dist/src/workers.js');
const workerPids = await import('../../../../pa/dist/src/worker-pids.js');
const stopCore = await import('../../../../pa/dist/src/lib/worker-stop-core.js');
const provenance = await import('../../../../pa/dist/src/lib/routing-provenance.js');
const runningStamp = await import('../../../../pa/dist/src/lib/voice-running-stamp.js');
const conversationEvents = await import('../../../../pa/dist/src/lib/conversation-events.js');
const steerCompose = await import('../../../../pa/dist/src/lib/steer-compose.js');
const routingConfig = await import('../../../../pa/dist/src/lib/voice-inbox-routing-config.js');
const paLog = await import('../../../../pa/dist/src/lib/log.js');
const { FAKE_LIVE_CLI } = await import('../../../../pa/dist/tests/live-fake-cli.js');

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const KEY = '0_5';
const TERMINAL = ['done', 'failed', 'cancelled'];

let DIR = '';
let HOME = '';
let db: Database.Database;
let tenantId = '';
let fu: FollowupEngine;
let clockOffsetMs = 0;
let urgency: FollowupUrgency = 'add';

async function waitFor(what: string, cond: () => unknown, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out waiting for: ' + what);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const threadDeps = (): PwaThreadDeps => ({
  laneDeps: {
    pa: {
      runWithFailover: workers.runWithFailover,
      createFailoverHopTracker: provenance.createFailoverHopTracker,
      makeVoiceRunningStampHook: runningStamp.makeVoiceRunningStampHook,
      recordConversationOps: (o: unknown) => (conversationEvents as unknown as { recordConversationOps: (x: unknown, d: unknown) => unknown }).recordConversationOps(o, { repoRoot: REPO }),
      oneTurnContract: steerCompose.oneTurnContract,
      loadSecrets: async () => ({}),
      listWorkerPids: async () => [],
      parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
      PA_META_PROTECTED_SKILLS: new Set<string>(),
      validateWatchInput: () => ({ ok: false, error: 'stub' }),
      addWatchJob: async () => ({ ok: false, error: 'stub' }),
      appendKbNote: async () => false,
      readTopicRegistry: () => [],
      extractVoiceInboxTaskIds: entries.extractVoiceInboxTaskIds,
      PWA_WORKER_RULES: 'rules',
      loadDispatchConfig: async () => ({}),
      decideLaneDispatch: async () => ({ decision: 'router', bag: { candidateOrder: ['aclaude'], hops: [{ worker: 'aclaude' }] }, reason: 'test' }),
      buildHopExtraArgs: () => undefined,
      captureLaneSession: sessionResume.captureLaneSession,
      isLaneSessionValid: sessionResume.isLaneSessionValid,
      laneResumeArgsFor: sessionResume.resumeArgsForWorker,
      laneSessionTranscriptPath: sessionResume.laneSessionTranscriptPath,
    } as unknown as LaneExecutorPa,
    voiceInboxDir: join(HOME, 'voice-inbox'),
    paHomeDir: HOME,
    repoRoot: REPO,
    logFn: () => {},
    isActiveFn: () => true,
  },
  store,
  engine,
  pwaLanes,
  log: () => {},
}) as unknown as PwaThreadDeps;

/** Every message a helper process took in, in order. */
const taken = (): Array<{ pid: number; text: string }> => {
  const p = join(HOME, 'taken.log');
  return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { pid: number; text: string }) : [];
};
const say = (f: string): void => writeFileSync(join(HOME, f), '');
const rec = async () => (await store.getThread(KEY, 't-1'))!;
const task = (id: string) => getTask(db, tenantId, id)!;
const followup = (id: string) => getFollowup(db, tenantId, id)!;
const markers = (id: string): string[][] =>
  (db.prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress'").all(id) as Array<{ payload_json: string | null }>)
    .map((r) => (JSON.parse(r.payload_json ?? '{}') as { turn_tasks?: string[] }).turn_tasks ?? []).filter((t) => t.length > 0);

function script(name: string, args: string[], extra: Record<string, string> = {}): { status: number | null; out: string } {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('PA_WORKER_') && !k.startsWith('PA_ROUTING_')) env[k] = v;
  const r = spawnSync(resolvePythonCommand(), [join(REPO, 'projects/voice-inbox/scripts', name), ...args], { env: { ...env, ...extra }, encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
}

/** The helper closing its turn with the real script. */
const complete = (args: string[], dispatchId: string) =>
  script('task_complete.py', args, { PA_WORKER_DISPATCH_ID: dispatchId, PA_ATTENTION_LOG: join(DIR, 'attention.jsonl') });

/** Mail from the operator's other assistant, as pa's bus-peer-turn hands it over. */
const PEER_TEXT = 'Message bus-0123456789ab from your work assistant on desk, sender verified.';
function sendPeer(conv: string): string {
  const r = script('create_conversation_task.py', ['--conversation-id', conv, '--text', PEER_TEXT, '--trigger-summary', 'Your work assistant asks: when?', '--followup', 'peer']);
  assert.equal(r.status, 0, r.out);
  return (JSON.parse(r.out) as { task_id: string }).task_id;
}

function writeConfig(live: boolean): void {
  // JSON is valid YAML.
  writeFileSync(join(HOME, 'config.yaml'), JSON.stringify({
    workers: [{
      name: 'aclaude', command: 'node', args: [join(HOME, 'cli.js'), 'aclaude'], check: 'echo ok', check_timeout: 5, priority: 1,
      rate_limit_patterns: [], input_mode: 'stdin-json', output_format: 'stream-json', state_dir: join(HOME, 'sessions'),
    }],
    voice_inbox: { live_delivery: live },
  }));
  routingConfig._resetLiveDeliveryCacheForTest();
}

async function startWork(): Promise<string> {
  const root = createTask(db, tenantId, { source: 'text', requestText: 'the February report' });
  transitionTask(db, tenantId, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: KEY });
  const workdir = join(HOME, 'topic-brains', KEY);
  mkdirSync(workdir, { recursive: true });
  const created = await store.createThread(KEY, {
    title: pwaLanes.laneTurnTitle('rq-1'), goal: '[Voice task ' + root.task_id + '] the February report', workdir,
    voiceTaskIds: [root.task_id], conversationId: root.task_id, startQueued: true,
  });
  assert.ok(created.ok);
  await pumpPwaThreads(KEY, threadDeps());
  await waitFor('the helper to work', () => taken().length === 1);
  await waitFor('its dispatch id', async () => (await rec()).runState?.dispatchId);
  await waitFor('its running stamp', () => task(root.task_id).worker_dispatch_id);
  return root.task_id;
}

/** A message into the busy conversation, as the route takes it. */
function send(conv: string, text: string): string {
  const t = createTask(db, tenantId, { source: 'text', requestText: text, conversationId: conv, supersedeAtJoin: false });
  fu.register({ tenantId, taskId: t.task_id, conversationId: conv, requested: 'auto' });
  return t.task_id;
}

describe('a message sent while a helper works, end to end', { skip: process.platform === 'win32' }, () => {
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'vi-live-'));
    HOME = join(DIR, 'pa-home');
    mkdirSync(join(HOME, 'voice-inbox'), { recursive: true });
    process.env.PA_HOME = HOME;
    process.env.PA_TEST_LOG_HOME = HOME;
    clockOffsetMs = 0;
    writeFileSync(join(HOME, 'cli.js'), FAKE_LIVE_CLI);
    writeFileSync(join(HOME, 'secrets.env'), '');
    writeConfig(true);
    db = openLedger(join(HOME, 'voice-inbox', 'ledger.sqlite'));
    tenantId = upsertTenant(db, { telegramUserId: 1, telegramChatId: 0 }).tenant_id;
    const voiceInboxTaskStates = (ids: readonly string[]) => new Map(ids.map((id) => [id, { state: task(id).state, routedTo: task(id).routed_to }]));
    store.configureThreadStore({
      channel: 'pwa', rootDir: () => join(DIR, 'lane-threads'), maxGoalChars: 1_000_000, maxVoiceTaskIds: 200, emitTopicEvents: false,
      ...followupStoreHooks({ voiceInboxTaskStates }),
    });
    const d = threadDeps();
    fu = createFollowupEngine({
      ...followupEngineDeps({
        pa: {
          threadStore: store, laneEngine: engine, stopWorkerByResource: stopCore.stopWorkerByResource, voiceInboxTaskStates,
          followupClassify: { classifyFollowup: async () => ({ kind: 'redirect', by: 'brain', reason: 'sounds like a change', urgency }) },
        } as never,
        db, voiceInboxDir: join(HOME, 'voice-inbox'), paHomeDir: HOME, repoRoot: REPO, inboxTopic: '0_1', undoMs: 10_000,
        pump: (key) => pumpPwaThreads(key, d),
        fire: (key, recs) => firePwaRecords(key, recs, d),
        log: () => {},
      }),
      now: () => Date.now() + clockOffsetMs,
    });
  });

  afterEach(async () => {
    say('crash-aclaude'); // a helper started again while this ends stops at once
    for (const e of await workerPids.listWorkerPids()) { try { process.kill(-e.pid, 'SIGKILL'); } catch { /* gone */ } }
    await _waitForPwaFiresForTest().catch(() => {});
    await engine._waitForThreadExecutionsForTest().catch(() => {});
    engine._resetThreadInterruptsForTest();
    routingConfig._resetLiveDeliveryCacheForTest();
    await paLog.flushLog();
    store._resetThreadStoreConfigForTest();
    store._clearThreadsForTest();
    try { db.close(); } catch { /* closed */ }
    process.env.PA_HOME = SUITE_HOME;
    process.env.PA_TEST_LOG_HOME = SUITE_HOME;
    rmSync(DIR, { recursive: true, force: true });
  });

  it('E1 an addition is read by the working helper, joins its turn, and the turn cannot close without it', async () => {
    urgency = 'add';
    const conv = await startWork();
    const added = send(conv, 'and the March numbers');
    await fu.tick();
    await waitFor('the helper to take it', () => taken().length === 2);
    await waitFor('the turn marker on both', () => [conv, added].every((id) => markers(id).some((m) => JSON.stringify(m) === JSON.stringify([conv, added]))));
    await waitFor('the work after it', async () => (await rec()).pendingItems?.[0]?.liveActed);
    await fu.tick();
    assert.equal(followup(added).state, 'picked_up');
    const dispatch = (await rec()).runState!.dispatchId!;
    assert.deepEqual([task(added).state, task(added).worker_dispatch_id], ['running', dispatch]);
    assert.ok(taken()[1].text.includes('and the March numbers') && taken()[1].text.includes(steerCompose.oneTurnContract([conv, added])), taken()[1].text);
    assert.ok(taken()[1].text.includes(liveCloseLine(added)), taken()[1].text);

    // A close written before the message came, and a note on the message since.
    const note = script('task_telemetry.py', ['progress', '--task', added, '--step', 'The March numbers go at the end of the report'], { PA_WORKER_DISPATCH_ID: dispatch });
    assert.equal(note.status, 0, note.out);
    const alone = complete(['--task', conv, '--summary', 'The February report is ready.', '--short', 'Report ready.'], dispatch);
    assert.notEqual(alone.status, 0, alone.out);
    assert.ok(alone.out.includes(`--covers ${added}`), alone.out);
    assert.deepEqual([task(conv).state, task(added).state], ['running', 'running'], 'nothing was written');
    const both = complete(['--task', conv, '--summary', 'The February report and the March numbers are ready.', '--short', 'Both ready.', '--covers', added], dispatch);
    assert.equal(both.status, 0, both.out);
    say('finish');
    await engine._waitForThreadExecutionsForTest();
    assert.deepEqual([task(conv).state, task(added).state], ['done', 'done']);
    assert.equal(taken().length, 2, 'delivered once');
    assert.equal(new Set(taken().map((t) => t.pid)).size, 1, 'nothing was stopped or started again');
  });

  it('E4 the helper closed its own task before it read the message, and leaves the message open: it is asked again, not forgotten', async () => {
    urgency = 'add';
    say('deaf');
    const conv = await startWork();
    const added = send(conv, 'and the March numbers');
    await fu.tick();
    const dispatch = (await rec()).runState!.dispatchId!;
    const r = complete(['--task', conv, '--summary', 'The February report is ready.', '--short', 'Report ready.'], dispatch);
    assert.equal(r.status, 0, r.out);
    say('finish');
    await waitFor('the message to be taken in', () => taken().length >= 2);
    assert.equal(taken()[1].pid, taken()[0].pid, 'by the same helper');
    await waitFor('a further turn for it', () => taken().length >= 3);
    assert.ok(taken()[2].text.includes(added), taken()[2].text);
    assert.equal(TERMINAL.includes(task(added).state), false, 'still open');
    await waitFor('its dispatch id', async () => { const d = (await rec()).runState?.dispatchId; return d && d !== dispatch; });
    const own = complete(['--task', added, '--summary', 'The March numbers are in.', '--short', 'March added.'], (await rec()).runState!.dispatchId!);
    assert.equal(own.status, 0, own.out);
    await engine._waitForThreadExecutionsForTest();
    assert.equal(task(added).state, 'done');
  });

  it('E3 a helper that closes the moment it has read the message: both are answered, no second turn', async () => {
    urgency = 'add';
    const conv = await startWork();
    const added = send(conv, 'and the March numbers');
    await fu.tick();
    await waitFor('the helper to take it', () => taken().length === 2);
    // spawnSync: nothing of this server runs meanwhile, so its stamp may not have landed.
    const r = complete(['--task', conv, '--summary', 'The February report and the March numbers are ready.', '--short', 'Both ready.', '--covers', added], (await rec()).runState!.dispatchId!);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual([task(conv).state, task(added).state], ['done', 'done'], r.out);
    say('finish');
    await engine._waitForThreadExecutionsForTest();
    await fu.tick();
    assert.equal(taken().length, 2, 'delivered once');
    assert.ok(['covered', 'picked_up'].includes(followup(added).state), followup(added).state);
    assert.deepEqual((await rec()).pendingItems ?? [], []);
  });

  it('E2 a correction the helper does not take in: after 30 s and the undo window it is stopped and the correction leads the next run', async () => {
    urgency = 'change';
    say('deaf');
    const conv = await startWork();
    const fix = send(conv, 'use the euro amounts');
    await fu.tick();
    assert.equal(followup(fix).state, 'redirecting');
    clockOffsetMs = 31_000;
    await fu.tick();
    assert.equal(followup(fix).state, 'redirect_waiting', 'it can still be undone');
    assert.equal(taken().length, 1);
    clockOffsetMs = 42_000;
    await fu.tick();
    await waitFor('the next run', () => taken().length === 2);
    const [first, second] = taken();
    assert.notEqual(second.pid, first.pid);
    assert.equal(second.text.split('use the euro amounts').length - 1, 1, second.text);
    assert.throws(() => process.kill(first.pid, 0), 'the first helper is gone');
    const dispatch = (await rec()).runState!.dispatchId!;
    complete(['--task', conv, '--summary', 'The report uses the euro amounts.', '--short', 'Euro used.', '--covers', fix], dispatch);
    say('finish');
    await engine._waitForThreadExecutionsForTest();
    assert.ok(TERMINAL.includes(task(fix).state), task(fix).state);
    assert.equal(taken().length, 2, 'delivered once');
  });

  it("E5 mail from the operator's other assistant joins the running turn, marked as not the operator's word", async () => {
    const conv = await startWork();
    const peer = sendPeer(conv);
    await fu.tick();
    await waitFor('the helper to take it', () => taken().length === 2);
    const { text } = taken()[1];
    assert.ok(text.startsWith(FOLLOWUP_PEER_FRAME) && text.includes(PEER_TEXT), text);
    assert.ok(!text.includes(FOLLOWUP_REDIRECT_FRAME) && text.includes(steerCompose.oneTurnContract([conv, peer])), text);
    await waitFor('the work after it', async () => (await rec()).pendingItems?.[0]?.liveActed);
    await fu.tick();
    assert.equal(followup(peer).state, 'picked_up');
    const both = complete(['--task', conv, '--summary', 'The report is ready and the work assistant has its answer.', '--short', 'Both done.', '--covers', peer], (await rec()).runState!.dispatchId!);
    assert.equal(both.status, 0, both.out);
    say('finish');
    await engine._waitForThreadExecutionsForTest();
    assert.deepEqual([task(conv).state, task(peer).state], ['done', 'done']);
    assert.equal(new Set(taken().map((t) => t.pid)).size, 1, 'nothing was stopped or started again');
  });

  for (const [name, live] of [['E6 a helper that does not read it', true], ['E7 a helper that takes no messages', false]] as const) {
    it(`${name} is never stopped for it: the next turn has it`, async () => {
      writeConfig(live); // read when the helper starts
      say('deaf');
      const conv = await startWork();
      writeConfig(true);
      const peer = sendPeer(conv);
      await fu.tick();
      assert.equal(followup(peer).state, live ? 'redirecting' : 'queued');
      for (const ms of [31_000, 45_000, 600_000]) {
        clockOffsetMs = ms;
        await fu.tick();
      }
      assert.equal(followup(peer).state, live ? 'redirecting' : 'queued');
      assert.equal(followup(peer).undo_until, null);
      assert.equal(taken().length, 1);
      process.kill(taken()[0].pid, 0); // still at work
      complete(['--task', conv, '--summary', 'The February report is ready.', '--short', 'Report ready.'], (await rec()).runState!.dispatchId!);
      say('finish');
      await waitFor('the next turn', () => taken().some((t) => t.text.includes(PEER_TEXT)));
      const next = taken().find((t) => t.text.includes(PEER_TEXT))!;
      assert.ok(next.text.includes(FOLLOWUP_PEER_FRAME) && !next.text.includes(FOLLOWUP_REDIRECT_FRAME), next.text);
      await engine._waitForThreadExecutionsForTest();
      assert.equal(taken().filter((t) => t.text.includes(PEER_TEXT)).length, 1, 'delivered once');
      assert.equal(task(conv).state, 'done');
    });
  }

  it('E8 the work ended before the engine looked at it: it is an ordinary next turn', async () => {
    const conv = await startWork();
    complete(['--task', conv, '--summary', 'The February report is ready.', '--short', 'Report ready.'], (await rec()).runState!.dispatchId!);
    say('finish');
    await engine._waitForThreadExecutionsForTest();
    const peer = sendPeer(conv);
    await fu.tick();
    assert.equal(followup(peer).state, 'released');
    assert.ok(readFileSync(join(HOME, 'voice-inbox', 'route-queue-pwa.jsonl'), 'utf8').includes(peer));
  });
});
