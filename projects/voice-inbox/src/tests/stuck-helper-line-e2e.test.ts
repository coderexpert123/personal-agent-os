/**
 * AI-617 / PA-25: the one line a conversation gets when its helper is replaced
 * or restarted, end to end.
 *
 * Everything real except the CLIs: the REAL pa runWithFailover cascade, thread
 * store, executor, pwa adapter, hop tracker, running stamp (which runs the
 * REAL task_telemetry.py) and ledger, over node-script workers `aclaude`
 * (stream output) and `codex` (plain text). An answering stub closes its
 * requests with the REAL task_complete.py, as a helper does.
 */
// First import: the preload binds one better-sqlite3 for the whole process.
import './test-env-setup.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import type { PwaThreadDeps } from '../pwa-thread-adapter.js';
import type { LaneExecutorPa } from '../lane-executor.js';
import { resolvePythonCommand } from '../python-command.js';

// Isolation: pin PA_HOME + the notify kill-switch BEFORE any pa module loads.
const SUITE_HOME = mkdtempSync(join(tmpdir(), 'vi-stall-suite-'));
process.env.PA_HOME = SUITE_HOME;
process.env.PA_TEST_LOG_HOME = SUITE_HOME;
process.env.PA_NOTIFY_DISABLED = '1';
process.env.PA_WORKER_EDIT_AUDIT = '0';
process.env.PA_IDLE_GATE = '0';
process.env.PA_MAX_CONCURRENT_WORKERS = '64';
process.env.PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB = '0';
process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB = '0';
process.env.PA_CODEX_SESSIONS_DIR = join(SUITE_HOME, 'codex-sessions-absent');
process.env.PYTHONDONTWRITEBYTECODE = '1';

const { openLedger, createTask, transitionTask, upsertTenant } = await import('../ledger.js');
const { pumpPwaThreads, _waitForPwaFiresForTest } = await import('../pwa-thread-adapter.js');
const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const entries = await import('../../../../pa/dist/src/lib/voice-inbox-entries.js');
const workers = await import('../../../../pa/dist/src/workers.js');
const provenance = await import('../../../../pa/dist/src/lib/routing-provenance.js');
const runningStamp = await import('../../../../pa/dist/src/lib/voice-running-stamp.js');
const stallWatch = await import('../../../../pa/dist/src/lib/stall-watch.js');
const routingConfig = await import('../../../../pa/dist/src/lib/voice-inbox-routing-config.js');
const paLog = await import('../../../../pa/dist/src/lib/log.js');

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const TASK_COMPLETE = join(REPO, 'projects', 'voice-inbox', 'scripts', 'task_complete.py');
const KEY = '0_5';
const CONV = 'vi-0000000000c1';

const REPLACED = 'The first helper stopped making progress, so it was stopped and another one is continuing';
const RESTARTED = 'The helper stopped making progress, so it was stopped and started again';
const STOPPED = 'The first helper stopped before finishing — another one picked the work up';

let DIR = '';
let PA_HOME_DIR = '';
let FAKE = '';
let db: Database.Database;
let tenantId = '';

type Mode = 'stuck' | 'fail' | 'answer' | 'slow14' | 'slow18';

// One script for every helper: argv[2] is its name, plan.json lists what its
// 1st, 2nd, ... start does (after the list: answer).
const STUB = String.raw`"use strict";
const fs = require('fs'), cp = require('child_process');
const [, , who, fake, taskComplete, python] = process.argv;
let prompt = fs.readFileSync(0, 'utf8');
try { prompt = JSON.parse(prompt).message.content; } catch { /* stdin-text worker */ }
fs.appendFileSync(fake + '/' + who + '.pids', process.pid + '\n');
const n = fs.readFileSync(fake + '/' + who + '.pids', 'utf8').trim().split('\n').length;
fs.writeFileSync(fake + '/' + who + '-' + n + '.prompt', prompt);
const mode = (JSON.parse(fs.readFileSync(fake + '/plan.json', 'utf8'))[who] || [])[n - 1] || 'answer';
const stream = who === 'aclaude';
const say = (o) => fs.writeSync(1, JSON.stringify(o) + '\n');
const block = (type, b) => say({ type, message: { content: [b] } });
const text = (t) => stream ? block('assistant', { type: 'text', text: t }) : fs.writeSync(1, t + '\n');
// Wait for the running stamp of THIS start (its dispatch id: a restart of the
// same helper finds the row already running under its name),
// then close every request it serves.
const CLOSE = [
  'import sqlite3, subprocess, sys, time',
  'db, script, dispatch, *ids = sys.argv[1:]',
  'for tid in ids:',
  '    for _ in range(200):',
  '        c = sqlite3.connect(db); r = c.execute("select state, worker_dispatch_id from tasks where task_id=?", (tid,)).fetchone(); c.close()',
  '        if r[0] != "running" and r[0] != "routed": break',
  '        if r[0] == "running" and r[1] == dispatch: break',
  '        time.sleep(0.1)',
  '    if r[0] == "running": subprocess.run([sys.executable, script, "--task", tid, "--summary", "The answer is ready."], capture_output=True)',
].join('\n');
const answer = () => {
  const ids = JSON.parse(fs.readFileSync(fake + '/requests.json', 'utf8'));
  cp.spawnSync(python, ['-c', CLOSE, process.env.PA_HOME + '/voice-inbox/ledger.sqlite', taskComplete, process.env.PA_WORKER_DISPATCH_ID, ...ids]);
  if (stream) say({ type: 'result', subtype: 'success', is_error: false, session_id: 's-' + who + '-' + n, result: 'answer from ' + who });
  else fs.writeSync(1, 'answer from ' + who + '\n');
  process.exit(0);
};
text('Starting on it.');
if (mode === 'fail') process.exit(1);
else if (mode === 'answer') answer();
else if (mode === 'slow14') { setInterval(() => {}, 1000); setTimeout(answer, 14000); }
else if (mode === 'slow18') { setInterval(() => {}, 1000); setTimeout(answer, 18000); }
else {
  process.on('SIGTERM', () => {});
  block('assistant', { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: 'notes.txt' } });
  block('user', { type: 'tool_result', tool_use_id: 't1', content: 'done' });
  setInterval(() => {}, 1000);
  setTimeout(() => process.exit(1), 60000); // safety: without the stop this run would not end
}
`;

function writeWorkers(names: Array<'aclaude' | 'codex'>, plan: Partial<Record<'aclaude' | 'codex', Mode[]>>, config: Record<string, unknown> = {}): void {
  writeFileSync(join(FAKE, 'helper.js'), STUB);
  writeFileSync(join(FAKE, 'plan.json'), JSON.stringify(plan));
  const mk = (name: string, priority: number) => ({
    name,
    command: 'node',
    args: [join(FAKE, 'helper.js'), name, FAKE, TASK_COMPLETE, resolvePythonCommand()],
    check: 'echo ok',
    check_timeout: 5,
    priority,
    rate_limit_patterns: [],
    ...(name === 'aclaude' ? { input_mode: 'stdin-json', output_format: 'stream-json' } : { input_mode: 'stdin-text' }),
    state_dir: join(FAKE, `${name}-sessions`),
  });
  // JSON is valid YAML.
  writeFileSync(join(PA_HOME_DIR, 'config.yaml'), JSON.stringify({ workers: names.map((n, i) => mk(n, i + 1)), ...config }));
  writeFileSync(join(PA_HOME_DIR, 'secrets.env'), '');
}

function makeSurface(): LaneExecutorPa {
  return {
    runWithFailover: ((prompt: string, options: Record<string, unknown>) =>
      workers.runWithFailover(prompt, { ...options, _bgTaskHooks: { heartbeatIntervalMs: 1_000 } } as never)) as unknown as LaneExecutorPa['runWithFailover'],
    createFailoverHopTracker: provenance.createFailoverHopTracker,
    makeVoiceRunningStampHook: runningStamp.makeVoiceRunningStampHook,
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
  } as unknown as LaneExecutorPa;
}

function makeThreadDeps(): PwaThreadDeps {
  return {
    laneDeps: {
      pa: makeSurface(),
      voiceInboxDir: join(PA_HOME_DIR, 'voice-inbox'),
      paHomeDir: PA_HOME_DIR,
      repoRoot: DIR,
      logFn: () => {},
      isActiveFn: () => true,
    },
    store,
    engine,
    pwaLanes,
    log: () => {},
  } as unknown as PwaThreadDeps;
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 60_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const pids = (who: string): number[] =>
  existsSync(join(FAKE, `${who}.pids`)) ? readFileSync(join(FAKE, `${who}.pids`), 'utf8').trim().split('\n').map(Number) : [];
const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

function newTask(text: string): string {
  const t = createTask(db, tenantId, { source: 'text', requestText: text });
  transitionTask(db, tenantId, t.task_id, 'routed', { eventKind: 'task.routed', routedTo: KEY });
  return t.task_id;
}

/** One queued record serving `taskIds`, dispatched by the real adapter. */
async function startRecord(taskIds: string[]): Promise<void> {
  writeFileSync(join(FAKE, 'requests.json'), JSON.stringify(taskIds));
  const workdir = join(PA_HOME_DIR, 'topic-brains', KEY);
  mkdirSync(workdir, { recursive: true });
  const created = await store.createThread(KEY, {
    title: pwaLanes.laneTurnTitle('rq-1'),
    goal: 'the question',
    workdir,
    voiceTaskIds: taskIds,
    conversationId: CONV,
    startQueued: true,
  });
  assert.ok(created.ok, 'record created');
  await pumpPwaThreads(KEY, makeThreadDeps());
}

async function settleAll(): Promise<void> {
  await _waitForPwaFiresForTest();
  await engine._waitForThreadExecutionsForTest();
}

interface Line { step: string; worker_switch: Record<string, unknown> }

const rows = (taskId: string): Array<{ kind: string; payload_json: string }> =>
  db.prepare('SELECT * FROM events WHERE task_id = ? ORDER BY event_id').all(taskId) as Array<{ kind: string; payload_json: string }>;

/** Every switch line of one request, as { step, worker_switch without models }. */
const switchLines = (taskId: string): Line[] => rows(taskId)
  .filter((r) => r.kind === 'task.progress')
  .map((r) => JSON.parse(r.payload_json) as Line)
  .filter((p) => p.worker_switch !== undefined)
  .map((p) => {
    const { from, to, failover, reason } = p.worker_switch;
    return { step: p.step, worker_switch: { from, to, ...(failover !== undefined ? { failover } : {}), reason } };
  });

const line = (step: string, from: string, to: string, reason: string): Line =>
  ({ step, worker_switch: { from, to, failover: true, reason } });

const state = (taskId: string): string =>
  (db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(taskId) as { state: string }).state;

describe('the line a conversation gets when its helper is replaced (AI-617)', () => {
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'vi-stall-'));
    PA_HOME_DIR = join(DIR, 'pa-home');
    FAKE = join(DIR, 'fake');
    for (const d of [PA_HOME_DIR, join(PA_HOME_DIR, 'voice-inbox'), FAKE]) mkdirSync(d, { recursive: true });
    process.env.PA_HOME = PA_HOME_DIR;
    process.env.PA_TEST_LOG_HOME = PA_HOME_DIR;
    routingConfig._resetStuckHelperStopCacheForTest();
    stallWatch._setStallTimingForTest({ limitMs: 3_000, startUpMs: 2_000 });
    db = openLedger(join(PA_HOME_DIR, 'voice-inbox', 'ledger.sqlite'));
    tenantId = upsertTenant(db, { telegramUserId: 1, telegramChatId: 0 }).tenant_id;
    store.configureThreadStore({
      channel: 'pwa',
      rootDir: () => join(DIR, 'lane-threads'),
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
    });
  });

  afterEach(async () => {
    await settleAll().catch(() => {});
    for (const pid of [...pids('aclaude'), ...pids('codex')]) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
    stallWatch._setStallTimingForTest(null);
    routingConfig._resetStuckHelperStopCacheForTest();
    engine._resetThreadInterruptsForTest();
    await paLog.flushLog();
    store._resetThreadStoreConfigForTest();
    store._clearThreadsForTest();
    try { db.close(); } catch { /* closed */ }
    process.env.PA_HOME = SUITE_HOME;
    process.env.PA_TEST_LOG_HOME = SUITE_HOME;
    rmSync(DIR, { recursive: true, force: true });
  });

  it('V1: a silent helper is replaced and the request says so once', async () => {
    writeWorkers(['aclaude', 'codex'], { aclaude: ['stuck'] });
    const taskId = newTask('one request');
    await startRecord([taskId]);
    await settleAll();
    assert.equal(pids('codex').length, 1, 'the second helper ran');
    assert.equal(state(taskId), 'done');
    assert.deepEqual(switchLines(taskId), [line(REPLACED, 'aclaude', 'codex', 'stuck')]);
  });

  it('V2: a turn serving two requests writes the line on each', async () => {
    writeWorkers(['aclaude', 'codex'], { aclaude: ['stuck'] });
    const ids = [newTask('first request'), newTask('second request')];
    await startRecord(ids);
    await settleAll();
    for (const taskId of ids) {
      assert.deepEqual(switchLines(taskId), [line(REPLACED, 'aclaude', 'codex', 'stuck')], taskId);
    }
  });

  it('V3a: the same helper started again gets what the first one did', async () => {
    writeWorkers(['aclaude'], { aclaude: ['stuck'] });
    const taskId = newTask('one request');
    await startRecord([taskId]);
    await settleAll();
    assert.equal(pids('aclaude').length, 2);
    assert.ok(!readFileSync(join(FAKE, 'aclaude-1.prompt'), 'utf8').includes('<previous-helper-record>'));
    assert.ok(readFileSync(join(FAKE, 'aclaude-2.prompt'), 'utf8').includes('<previous-helper-record>'));
  });

  it('V3: the same helper started again, and the request says so once', async () => {
    writeWorkers(['aclaude'], { aclaude: ['stuck'] });
    const taskId = newTask('one request');
    await startRecord([taskId]);
    await settleAll();
    assert.equal(state(taskId), 'done');
    assert.deepEqual(switchLines(taskId), [line(RESTARTED, 'aclaude', 'aclaude', 'stuck')]);
  });

  it('V4: a helper that exits with an error reads as stopped', async () => {
    writeWorkers(['aclaude', 'codex'], { aclaude: ['fail'] });
    const taskId = newTask('one request');
    await startRecord([taskId]);
    await settleAll();
    assert.deepEqual(switchLines(taskId), [line(STOPPED, 'aclaude', 'codex', 'stopped')]);
  });

  it('V5: silent twice writes one restart line and fails in plain words', async () => {
    writeWorkers(['aclaude'], { aclaude: ['stuck', 'stuck'] });
    const taskId = newTask('one request');
    await startRecord([taskId]);
    await settleAll();
    assert.equal(pids('aclaude').length, 2);
    assert.equal(state(taskId), 'failed');
    const card = rows(taskId).filter((r) => r.kind === 'task.failed').map((r) => JSON.stringify(r)).join('\n');
    assert.ok(card.includes(stallWatch.STUCK_FAILED_REASON), card);
    assert.ok(!card.includes(stallWatch.STUCK_STOP_ERROR), card);
    assert.deepEqual(switchLines(taskId), [line(RESTARTED, 'aclaude', 'aclaude', 'stuck')]);
  });

  it('V6: with stuck_helper_stop off the silent helper finishes and nothing is written', async () => {
    writeWorkers(['aclaude', 'codex'], { aclaude: ['slow14'] }, { voice_inbox: { stuck_helper_stop: false } });
    const taskId = newTask('one request');
    await startRecord([taskId]);
    await settleAll();
    assert.equal(state(taskId), 'done');
    assert.equal(pids('aclaude').length, 1);
    assert.equal(pids('codex').length, 0);
    assert.deepEqual(switchLines(taskId), []);
  });

  it('V7: a helper whose request waits for the operator is left alone', async () => {
    writeWorkers(['aclaude', 'codex'], { aclaude: ['slow18'] });
    const taskId = newTask('one request');
    await startRecord([taskId]);
    await waitFor(() => pids('aclaude').length === 1, 'the helper to start');
    const startedAt = Date.now();
    await waitFor(() => state(taskId) === 'running', 'the running stamp');
    transitionTask(db, tenantId, taskId, 'awaiting_input', { eventKind: 'task.input_needed' });
    await waitFor(() => Date.now() - startedAt >= 14_000, '14 s of silence');
    assert.equal(alive(pids('aclaude')[0]), true, 'the helper is alive after 14 s');
    assert.equal(pids('codex').length, 0);
    assert.deepEqual(switchLines(taskId), []);
  });
});
