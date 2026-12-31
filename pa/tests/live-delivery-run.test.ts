import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, createTempConfig, createTempPaHome, createTempSecrets } from './helpers.js';
import { FAKE_LIVE_CLI } from './live-fake-cli.js';
import { executeLaneThread, followReattachedRun, listReattachableRuns, type LaneThreadAdapter } from '../src/lib/lane-engine/executor.js';
import { addPendingItem, createThread, getThread, updateThread, type ThreadRecord } from '../src/lib/lane-engine/thread-store.js';
import { sendLiveMessage, type LiveReceipt } from '../src/lib/live-inbox.js';
import { _resetLiveDeliveryCacheForTest } from '../src/lib/voice-inbox-routing-config.js';
import { _setResultLingerGraceMsForTest } from '../src/worker-exec.js';
import { listWorkerPids } from '../src/worker-pids.js';

/**
 * An operator message reaches a working helper through the real path: lane
 * executor, failover, worker process. Only the CLI is a stand-in
 * (live-fake-cli.ts). Without the feature the message waits for the next turn,
 * so every test here fails on the build before it.
 */

const RESOURCE = 'pwa-0_9-th1';
const DIST_SRC = join(__dirname, '..', 'src');
const T1 = 'vi-0000000000b1';
const T2 = 'vi-0000000000b2';
const MESSAGE = 'and the March numbers';

async function until<T>(what: string, probe: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('a message sent while a helper works', { skip: process.platform === 'win32' }, () => {
  let home: string;
  let hosts: ChildProcess[];
  beforeEach(async () => {
    home = await createTempPaHome();
    hosts = [];
    _resetLiveDeliveryCacheForTest();
    await createTempSecrets(home, '');
    writeFileSync(join(home, 'cli.js'), FAKE_LIVE_CLI);
    const worker = (name: string, priority: number) => ({
      name, command: 'node', args: [join(home, 'cli.js'), name], check: 'echo ok', rate_limit_patterns: [],
      priority, input_mode: 'stdin-json', output_format: 'stream-json', check_timeout: 5,
    });
    await createTempConfig(home, [worker('one', 1), worker('two', 2)], { voice_inbox: { live_delivery: true } });
  });
  afterEach(async () => {
    _resetLiveDeliveryCacheForTest();
    for (const h of hosts) { try { process.kill(-h.pid!, 'SIGKILL'); } catch { /* gone */ } }
    for (const e of await listWorkerPids()) { try { process.kill(-e.pid, 'SIGKILL'); } catch { /* gone */ } }
    await cleanup(home);
  });

  const say = (f: string): void => writeFileSync(join(home, f), '');
  /** Every message a helper process took in, in order. */
  const taken = (): Array<{ me: string; pid: number; text: string }> => {
    const p = join(home, 'taken.log');
    return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { me: string; pid: number; text: string }) : [];
  };
  const times = (text: string, what: string): number => text.split(what).length - 1;

  async function startRecord(): Promise<{ id: string; done: Promise<void>; answers: string[]; reads: string[]; rec: () => Promise<ThreadRecord> }> {
    const created = await createThread('0_9', { title: 't', goal: 'the work', workdir: home, startQueued: false, voiceTaskIds: [T1] } as never);
    assert.ok(created.ok);
    const id = created.thread.id;
    await updateThread('0_9', id, { status: 'running' });
    const answers: string[] = [];
    const reads: string[] = [];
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
      onLiveRead: async (r: ThreadRecord, item: string) => { reads.push(item + ' in ' + (r.voiceTaskIds ?? []).join(',')); },
      fire: () => {}, claimOptions: () => ({}), canClaim: () => false, releaseReservationsOnTerminal: false,
    } as unknown as LaneThreadAdapter;
    const done = executeLaneThread({ key: '0_9', thread: (await getThread('0_9', id))!, adapter });
    return { id, done, answers, reads, rec: async () => (await getThread('0_9', id))! };
  }
  /** Wait until helper n works, put the message on the record, hand it over. */
  async function send(r: { id: string; rec: () => Promise<ThreadRecord> }, n = 1): Promise<void> {
    await until('helper ' + n + ' to work', () => new Set(taken().map((t) => t.pid)).size === n);
    await addPendingItem('0_9', r.id, { id: T2, kind: 'redirect', text: MESSAGE, taskIds: [T2] });
    const dispatchId = await until('its dispatch id', async () => (await r.rec()).runState?.dispatchId);
    assert.equal(sendLiveMessage(dispatchId, { id: T2, text: MESSAGE }).status, 'sent');
  }

  it('R1 it is read between two steps: one process, one turn, one answer, no files left', async () => {
    const r = await startRecord();
    await send(r);
    await until('the receipts', async () => (await r.rec()).pendingItems?.[0]?.liveActed);
    assert.deepEqual(r.reads, [T2 + ' in ' + T2 + ',' + T1]);
    say('finish');
    await r.done;
    assert.deepEqual(r.answers, ['ANSWER[one]: the work + ' + MESSAGE]);
    assert.equal(new Set(taken().map((t) => t.pid)).size, 1, 'nothing was stopped or started again');
    assert.deepEqual((await r.rec()).pendingItems ?? [], []);
    assert.deepEqual(readdirSync(join(home, 'worker-runs')), []);
  });

  it('R2 read only after the result: the same process answers it before the turn ends', async () => {
    say('deaf');
    const r = await startRecord();
    await send(r);
    say('finish');
    await r.done;
    assert.deepEqual(r.answers, ['ANSWER[one]: the work + ' + MESSAGE]);
    assert.equal(new Set(taken().map((t) => t.pid)).size, 1);
  });

  it('R2b the helper stays after its last result and is stopped: the [PA_META] line of the first result is still kept', async () => {
    for (const f of ['deaf', 'meta', 'linger']) say(f);
    _setResultLingerGraceMsForTest(500);
    try {
      const r = await startRecord();
      await send(r);
      say('finish');
      await r.done;
      assert.deepEqual(r.answers, ['ANSWER[one]: the work + ' + MESSAGE + '\n[PA_META]: {}']);
    } finally {
      _setResultLingerGraceMsForTest(null);
    }
  });

  it('R3 the helper dies after reading it: the next one is told once', async () => {
    const r = await startRecord();
    await send(r);
    await until('the receipt', async () => (await r.rec()).pendingItems?.[0]?.liveRead);
    say('crash-one');
    say('finish');
    await r.done;
    const second = taken().filter((t) => t.me === 'two').map((t) => t.text);
    assert.equal(second.length, 1);
    assert.equal(times(second[0], MESSAGE), 1, second[0]);
    assert.equal(r.answers.length, 1);
    assert.equal((await r.rec()).status, 'done');
  });

  it('R4 the helper dies before reading it: it is still delivered, once', async () => {
    say('deaf');
    const r = await startRecord();
    await send(r);
    say('crash-one');
    say('finish');
    await r.done;
    const texts = taken().map((t) => t.text);
    assert.equal(texts.reduce((n, t) => n + times(t, MESSAGE), 0), 1, JSON.stringify(texts));
    assert.equal((await r.rec()).status, 'done');
  });

  it('R5 the host is replaced between sent and read: the next host records it and the run still ends by itself', async () => {
    say('deaf');
    writeFileSync(join(home, 'host.js'), [
      "const { loadConfig } = require(process.env.DIST_SRC + '/config.js');",
      "const { executeWorker } = require(process.env.DIST_SRC + '/worker-exec.js');",
      '(async () => {',
      '  const worker = (await loadConfig()).workers[0];',
      "  await executeWorker(worker, 'the work', { outliveHost: true, onLiveReceipt: () => {}, resource: '" + RESOURCE + "', agentName: 'one', contextId: 'ctx-1', timeout: 120, idleTimeout: 60 });",
      '})();',
    ].join('\n'));
    const host = spawn(process.execPath, [join(home, 'host.js')], { detached: true, stdio: 'ignore', env: { ...process.env, PA_HOME: home, DIST_SRC } });
    hosts.push(host);
    await until('the helper to work', () => taken().length === 1);
    const entry = await until('its entry', async () => (await listWorkerPids())[0]);
    assert.equal(sendLiveMessage(entry.dispatchId!, { id: T2, text: MESSAGE }).status, 'sent');
    process.kill(-host.pid!, 'SIGKILL');
    const [run] = await until('the run to be free', async () => { const l = await listReattachableRuns(); return l.length > 0 ? l : undefined; });
    const got: LiveReceipt[] = [];
    const followed = followReattachedRun(run, { resource: RESOURCE, onLiveReceipt: (x) => { got.push(x); } });
    say('finish');
    const { result } = await followed;
    assert.equal(result.success, true, JSON.stringify(result));
    assert.ok(result.output.includes(MESSAGE), result.output);
    assert.deepEqual(got.map((x) => x.stage), ['read', 'acted']);
    assert.deepEqual(readdirSync(join(home, 'worker-runs')), []);
  });
});
