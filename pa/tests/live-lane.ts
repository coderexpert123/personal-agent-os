import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, createTempConfig, createTempPaHome, createTempSecrets } from './helpers.js';
import { executeLaneThread, type LaneThreadAdapter } from '../src/lib/lane-engine/executor.js';
import { addPendingItem, createThread, getThread, updateThread, type ThreadRecord } from '../src/lib/lane-engine/thread-store.js';
import { sendLiveMessage } from '../src/lib/live-inbox.js';
import { _resetLiveDeliveryCacheForTest } from '../src/lib/voice-inbox-routing-config.js';
import { listWorkerPids } from '../src/worker-pids.js';

/**
 * One conversation turn through the real path (lane executor, failover, worker
 * process), for the helpers that fetch their messages themselves. The workers
 * are stand-ins a test steers with files in PA_HOME.
 */
export const RESOURCE = 'pwa-0_9-th1';
export const T1 = 'vi-0000000000c1';
export const T2 = 'vi-0000000000c2';
export const MESSAGE = 'and the March numbers';

export async function until<T>(what: string, probe: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 25));
  }
}

export interface LiveTurn {
  done: Promise<void>;
  answers: string[];
  rec(): Promise<ThreadRecord>;
  dispatchId(): Promise<string>;
  /** Put MESSAGE on the record and hand it to the running worker. */
  send(): Promise<void>;
}

export interface LiveLane {
  home: string;
  /** Create a steering file. */
  say(file: string): void;
  /** The JSON lines a stand-in wrote to a file. */
  lines<T>(file: string): T[];
  start(): Promise<LiveTurn>;
  close(): Promise<void>;
}

export async function openLiveLane(workers: (home: string) => object[], live = true): Promise<LiveLane> {
  const home = await createTempPaHome();
  _resetLiveDeliveryCacheForTest();
  await createTempSecrets(home, '');
  await createTempConfig(home, workers(home).map((w, i) => ({
    command: 'node', input_mode: 'arg', output_format: 'stream-json', check: 'echo ok', check_timeout: 5,
    rate_limit_patterns: [], priority: i + 1, ...w,
  })), { voice_inbox: { live_delivery: live } });
  return {
    home,
    say: (f) => writeFileSync(join(home, f), ''),
    lines: <T>(f: string): T[] => {
      const p = join(home, f);
      return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as T) : [];
    },
    async start() {
      const created = await createThread('0_9', { title: 't', goal: 'the work', workdir: home, startQueued: false, voiceTaskIds: [T1] } as never);
      assert.ok(created.ok);
      const id = created.thread.id;
      await updateThread('0_9', id, { status: 'running' });
      const rec = async (): Promise<ThreadRecord> => (await getThread('0_9', id))!;
      const answers: string[] = [];
      let turn = 0;
      const adapter = {
        logModule: 'test', resourceFor: () => RESOURCE, onStart: async () => {},
        prepareDispatch: async (i: { drainedText: string; isCancelled: () => boolean }) => ({
          prompt: i.drainedText || 'the work',
          options: { resource: RESOURCE, isCancelled: i.isCancelled, outliveHost: true, contextId: 'ctx-' + ++turn, timeout: 120, idleTimeout: 60, cwd: home },
        }),
        parseOutput: (o: string) => ({ cleaned: o.trim(), meta: undefined, premature: false }), emptyOutputIsFailure: false,
        onParked: async () => {}, onRetry: async () => {}, onFailed: async () => {}, captureSession: async () => undefined,
        onDone: async (_r: unknown, i: { cleaned: string }) => { answers.push(i.cleaned); },
        fire: () => {}, claimOptions: () => ({}), canClaim: () => false, releaseReservationsOnTerminal: false,
      } as unknown as LaneThreadAdapter;
      const done = executeLaneThread({ key: '0_9', thread: await rec(), adapter });
      const dispatchId = (): Promise<string> => until('its dispatch id', async () => (await rec()).runState?.dispatchId);
      return {
        done, answers, rec, dispatchId,
        async send() {
          await addPendingItem('0_9', id, { id: T2, kind: 'redirect', text: MESSAGE, taskIds: [T2] });
          const d = await dispatchId();
          await until('the mailbox', () => existsSync(join(home, 'worker-runs', d + '.inbox')));
          assert.equal(sendLiveMessage(d, { id: T2, text: MESSAGE }).status, 'sent');
        },
      };
    },
    async close() {
      _resetLiveDeliveryCacheForTest();
      for (const e of await listWorkerPids()) { try { process.kill(-e.pid, 'SIGKILL'); } catch { /* gone */ } }
      await cleanup(home);
    },
  };
}
