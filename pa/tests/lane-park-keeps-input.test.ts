import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmRetry } from './rm-retry.js';
import {
  MAX_PENDING_INPUT_PER_THREAD,
  THREAD_ACTIVITY_THROTTLE_MS,
  addPendingItem,
  cancelOneThread,
  claimThreadStarts,
  createThread,
  getThread,
  queueThreadInput,
  updateThread,
  wakeWallParked,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
} from '../src/lib/lane-engine/thread-store.js';
import { THREAD_PARK_VALVE, executeLaneThread, _setActivityPumpIntervalForTest } from '../src/lib/lane-engine/executor.js';
import type { LaneThreadAdapter } from '../src/lib/lane-engine/executor.js';
import { NO_WORKERS_AVAILABLE_ERROR } from '../src/workers.js';
import type { CommandResult, RunOptions } from '../src/types.js';

// A message taken by a turn that finds no free helper must survive the wait.
// Real store, real claim, real executor; only the worker hop is a script of
// results. Synthetic lane key and task ids.

const KEY = '-1001234567890_5001';
const OLD = 'vi-00000000000a';
const NEW = 'vi-00000000000b';
const MSG = `[Voice task ${NEW}] and the second city?`;

const refused = (over: Partial<CommandResult>): CommandResult =>
  ({ success: false, output: '', error: 'busy', exitCode: -1, ...over }) as CommandResult;
const CAP = refused({ modelCapHoldExpired: true });
const CONTENTION = refused({ workerHoldExpired: true });
const WALL = refused({ error: NO_WORKERS_AVAILABLE_ERROR });
const LIMIT = refused({ error: 'rate limit exceeded', exitCode: 1, limitWall: true });
const BOOM = refused({ error: 'boom', exitCode: 1 });
const OK: CommandResult = { success: true, output: 'answer', exitCode: 0 };

interface Turn { mode: string; text: string }

describe('lane park keeps the message it had taken', () => {
  let home: string;
  let turns: Turn[];
  let dispatches: number;
  let parks: number;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-park-input-'));
    process.env.PA_HOME = join(home, 'pa-home');
    mkdirSync(join(home, 'pa-home'), { recursive: true });
    _resetThreadStoreConfigForTest();
    _setStoreDirForTest(join(home, 'store'));
    _clearThreadsForTest();
    _setActivityPumpIntervalForTest(50);
    turns = [];
    dispatches = 0;
    parks = 0;
  });

  afterEach(async () => {
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    _setActivityPumpIntervalForTest(THREAD_ACTIVITY_THROTTLE_MS);
    delete process.env.PA_HOME;
    await rmRetry(home);
  });

  const adapter = (over: Partial<LaneThreadAdapter> = {}): LaneThreadAdapter => ({
    logModule: 'thread-executor',
    resourceFor: (n) => `topic-k-th${n}`,
    onStart: async () => {},
    prepareDispatch: async (input) => {
      turns.push({ mode: input.mode, text: input.drainedText });
      return { prompt: input.mode === 'resumed' ? input.drainedText : input.rec.goal, options: { resource: input.resource, isCancelled: input.isCancelled } as RunOptions };
    },
    parseOutput: (o) => ({ cleaned: o, meta: null, premature: false }),
    emptyOutputIsFailure: true,
    onParked: async () => { parks++; },
    onRetry: async () => {},
    onFailed: async () => {},
    captureSession: async () => undefined,
    onDone: async () => {},
    fire: () => {},
    claimOptions: () => ({}),
    canClaim: () => true,
    releaseReservationsOnTerminal: false,
    ...over,
  });

  /** A finished record, as a follow-up finds it. */
  async function finished(over: { lane?: 'chat' } = {}): Promise<string> {
    const created = await createThread(KEY, { title: 't-one', goal: `[Voice task ${OLD}] the first city?`, workdir: home, voiceTaskIds: [OLD], ...over });
    assert.ok(created.ok);
    await updateThread(KEY, created.thread.id, { status: over.lane === 'chat' ? 'queued' : 'done', lastResult: 'the first answer' });
    return created.thread.id;
  }

  /** The follow-up wake: the text is queued and the record waits for a claim. */
  async function wake(id: string, text = MSG): Promise<void> {
    assert.ok((await queueThreadInput(KEY, id, text)).ok);
    await updateThread(KEY, id, { status: 'queued', voiceTaskIds: [NEW] });
  }

  /** One claimed run: `script` gives each dispatch's result in order. */
  async function run(script: Array<CommandResult | ((id: string) => Promise<CommandResult>)>, over?: Partial<LaneThreadAdapter>): Promise<void> {
    await wakeWallParked();
    const claimed = await claimThreadStarts(KEY);
    assert.equal(claimed.length, 1, 'the record is claimable');
    const queue = [...script];
    await executeLaneThread({
      key: KEY,
      thread: claimed[0],
      adapter: adapter(over),
      dispatch: async () => {
        dispatches++;
        const next = queue.shift();
        assert.ok(next, 'an unexpected extra dispatch');
        return { worker: 'wa', result: typeof next === 'function' ? await next(claimed[0].id) : next };
      },
    });
    assert.equal(queue.length, 0, 'every scripted dispatch ran');
  }

  for (const [kind, park] of [['cap', CAP], ['wall', WALL], ['wall', LIMIT], ['contention', CONTENTION]] as const) {
    it(`PK1 (${kind}${park === LIMIT ? ', last helper at its limit' : ''}): two parks in a row, then the revival still carries the message once`, async () => {
      const id = await finished();
      await wake(id);
      await run([park]);
      const parked = await getThread(KEY, id);
      assert.equal(parked?.status, 'queued');
      assert.equal(parked?.parkKind, kind);
      assert.deepEqual(parked?.pendingInput, [MSG], 'the message is back on the record with the park');
      await run([park]);
      await run([OK]);
      assert.deepEqual(turns, Array(3).fill({ mode: 'resumed', text: MSG }));
      const rec = await getThread(KEY, id);
      assert.equal(rec?.status, 'done');
      assert.deepEqual(rec?.pendingInput, [], 'an answered turn restores nothing');
    });
  }

  it('PK2: what arrives while the turn holds, and during the wait, reads after the restored text', async () => {
    const id = await finished();
    await wake(id);
    await run([async (rid) => { assert.ok((await queueThreadInput(KEY, rid, 'held')).ok); return CAP; }]);
    assert.ok((await queueThreadInput(KEY, id, 'waiting')).ok);
    await run([CAP]);
    await run([OK]);
    assert.deepEqual(turns.map((t) => t.text), [MSG, `${MSG}\n\nheld\n\nwaiting`, `${MSG}\n\nheld\n\nwaiting`]);
  });

  it('PK3: a full queue of later messages never drops the restored one', async () => {
    const id = await finished();
    await wake(id);
    const later = Array.from({ length: MAX_PENDING_INPUT_PER_THREAD }, (_, i) => `later ${i}`);
    await run([async (rid) => { for (const t of later) assert.ok((await queueThreadInput(KEY, rid, t)).ok); return CAP; }]);
    await run([OK]);
    assert.equal(turns[1].text, [MSG, ...later].join('\n\n'));
  });

  it('PK4: a turn drained mid-run that parks keeps its own text, not the answered one', async () => {
    const id = await finished();
    await wake(id, 'first');
    await run([async (rid) => { assert.ok((await queueThreadInput(KEY, rid, MSG)).ok); return OK; }, CAP]);
    await run([OK]);
    assert.deepEqual(turns.map((t) => t.text), ['first', MSG, MSG]);
  });

  it('PK5: a retried turn that then parks keeps one copy', async () => {
    const id = await finished();
    await wake(id);
    await run([BOOM, CAP]);
    await run([OK]);
    assert.deepEqual(turns, Array(3).fill({ mode: 'resumed', text: MSG }));
  });

  it('PK6: a waiting follow-up item is delivered once per turn, beside the plain message', async () => {
    const id = await finished();
    await wake(id);
    assert.ok((await addPendingItem(KEY, id, { id: 'vi-00000000000c', kind: 'queue', text: 'the item', taskIds: ['vi-00000000000c'], at: '2026-12-28T00:00:00.000Z' })).ok);
    await run([CAP]);
    assert.deepEqual((await getThread(KEY, id))?.pendingInput, [MSG], 'only the plain message is restored');
    await run([CAP]);
    await run([OK]);
    assert.deepEqual(turns.map((t) => t.text), Array(3).fill(`${MSG}\n\nthe item`));
    assert.deepEqual((await getThread(KEY, id))?.pendingItems, []);
  });

  it('PK7: the park valve gives up without restoring', async () => {
    const id = await finished();
    await wake(id);
    for (let i = 0; i < THREAD_PARK_VALVE; i++) await run([CAP]);
    await run([CAP]);
    const rec = await getThread(KEY, id);
    assert.equal(rec?.status, 'failed');
    assert.deepEqual(rec?.pendingInput, []);
  });

  it('PK8: a chat turn waiting for a helper is revived; a failed chat turn still idles empty', async () => {
    const id = await finished({ lane: 'chat' });
    await wake(id);
    await run([CAP]);
    await run([BOOM]);
    assert.deepEqual(turns.map((t) => t.text), [MSG, MSG]);
    const rec = await getThread(KEY, id);
    assert.equal(rec?.status, 'queued');
    assert.deepEqual(rec?.pendingInput, []);
  });

  it('PK9: a stop landing as the park is written wins', async () => {
    const id = await finished();
    await wake(id);
    let stop: Promise<boolean> | undefined;
    // The stop enters the store's queue ahead of the park write: the settle
    // read has already passed when parsing the refusal.
    await run([CAP], { parseOutput: (o) => { stop = cancelOneThread(KEY, id); return { cleaned: o, meta: null, premature: false }; } });
    assert.equal(await stop, true);
    assert.equal((await getThread(KEY, id))?.status, 'cancelled');
    assert.equal(parks, 0, 'a stopped turn is not announced as waiting');
  });

  it('PK10: the text a turn took stays on the record until the turn ends', async () => {
    const id = await finished();
    await wake(id);
    let during: string[] | undefined;
    const taken = (r: unknown): string[] | undefined => (r as { takenInput?: string[] }).takenInput;
    await run([async (rid) => { during = taken(await getThread(KEY, rid)); return OK; }]);
    assert.deepEqual(during, [MSG], 'a restart during the run still finds the message');
    const answered = await getThread(KEY, id);
    assert.deepEqual([answered?.pendingInput, taken(answered)], [[], undefined], 'an answered turn owes nothing');
    await wake(id);
    let running: string[] | undefined;
    await run([async (rid) => { running = taken(await getThread(KEY, rid)); await cancelOneThread(KEY, rid); return BOOM; }]);
    assert.deepEqual(running, [MSG]);
    const stopped = await getThread(KEY, id);
    assert.deepEqual([stopped?.pendingInput, taken(stopped)], [[], undefined], 'a stopped turn owes nothing');
  });

  it('ST1: a stop before the first take leaves the message queued and starts nothing', async () => {
    const id = await finished();
    await wake(id);
    await run([], { onStart: async () => { await cancelOneThread(KEY, id); } });
    const rec = await getThread(KEY, id);
    assert.equal(rec?.status, 'cancelled');
    assert.deepEqual(rec?.pendingInput, [MSG]);
    assert.equal(dispatches, 0);
  });

  it('ST2: a stop landing between the first take and the start wins', async () => {
    const id = await finished();
    await wake(id);
    let stop: Promise<boolean> | undefined;
    // Not awaited by onStart: a timer turn later the take already holds the
    // record's lock, so the stop is the very next write after it.
    await run([], { onStart: async () => { setImmediate(() => { stop = cancelOneThread(KEY, id); }); } });
    assert.equal(await stop, true);
    assert.equal((await getThread(KEY, id))?.status, 'cancelled');
    assert.equal(dispatches, 0);
  });
});
