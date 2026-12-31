import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, createTempConfig, createTempPaHome, killPids, spawnSleeper } from './helpers.js';
import { FAKE_LIVE_CLI } from './live-fake-cli.js';
import { durableRunPaths, durableRunsDir, removeDurableRunFiles, spawnDurable, type DurableRun } from '../src/lib/durable-run.js';
import { closeIfDrained, createLiveReceiver, liveSupported, liveUserLine, openLiveInbox, sendLiveMessage, type LiveReceipt } from '../src/lib/live-inbox.js';
import { isProcessAlive } from '../src/worker-pids.js';
import { executeLaneThread, type LaneThreadAdapter } from '../src/lib/lane-engine/executor.js';
import { addPendingItem, createThread, getThread, noteLiveItem, updateThread } from '../src/lib/lane-engine/thread-store.js';
import { _resetLiveDeliveryCacheForTest } from '../src/lib/voice-inbox-routing-config.js';
import type { RunOptions } from '../src/types.js';

/**
 * Live messages (plans/2026-12-31-realtime-messages-briefs/SPEC-A.md). The run
 * tests start a real process tree: shell, feeder and a stand-in for the CLI.
 */

const POSIX = process.platform !== 'win32';

async function until<T>(what: string, probe: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('a message reaches a running worker', { skip: !POSIX }, () => {
  let home: string;
  let pids: number[];
  beforeEach(async () => { home = await createTempPaHome(); pids = []; writeFileSync(join(home, 'cli.js'), FAKE_LIVE_CLI); });
  afterEach(async () => {
    for (const p of pids) { try { process.kill(-p, 'SIGKILL'); } catch { /* gone */ } }
    await cleanup(home);
  });

  function start(id: string): { run: DurableRun; base: string; receipts: LiveReceipt[]; answers: string[]; stderr: () => string; closed: Promise<number | null>; pid: number } {
    const { stdinPath, ...paths } = durableRunPaths(id);
    const run: DurableRun = { ...paths, stdoutPath: join(home, id + '.out'), stdoutOffset: 0, spawnedAtMs: Date.now() };
    const child = spawnDurable({
      commandLine: 'node "' + join(home, 'cli.js') + '" one --replay-user-messages', run, stdinPath, stdinText: liveUserLine('u-prompt', 'the work'),
      live: true, prompt: 'the work', cwd: home, env: { ...process.env, PA_HOME: home },
    });
    pids.push(child.pid!);
    const receipts: LiveReceipt[] = [];
    const answers: string[] = [];
    const rx = createLiveReceiver(run, (r) => receipts.push(r))!;
    let rest = '';
    child.stdout!.on('data', (d: Buffer) => {
      rest += d.toString();
      const lines = rest.split('\n');
      rest = lines.pop()!;
      for (const l of lines) {
        const e = JSON.parse(l) as { type: string; result?: string };
        rx.observe(e);
        if (e.type === 'result') answers.push(e.result!);
      }
    });
    const closed = new Promise<number | null>((r) => { child.on('close', (code) => r(code)); });
    return { run, base: join(durableRunsDir(), id), receipts, answers, stderr: () => readFileSync(run.stderrPath, 'utf8'), closed, pid: child.pid! };
  }
  const say = (f: string): void => writeFileSync(join(home, f), '');
  const feederOf = (base: string): number => Number(readFileSync(base + '.feeder', 'utf8'));
  const working = (r: { run: DurableRun }): Promise<unknown> => until('the worker to work', () => existsSync(r.run.stdoutPath) && readFileSync(r.run.stdoutPath, 'utf8').includes('tool_use'));

  it('L1 it is read between two steps, the run answers it, ends by itself and leaves nothing behind', async () => {
    const r = start('d1');
    await working(r);
    const feeder = feederOf(r.base);
    const sent = sendLiveMessage('d1', { id: 'm1', text: 'and this' });
    assert.equal(sent.status, 'sent');
    await until('both receipts', () => r.receipts.length === 2);
    assert.deepEqual(r.receipts.map((x) => [x.id, x.stage]), [['m1', 'read'], ['m1', 'acted']]);
    assert.equal(r.answers.length, 0, 'read while the turn was still running');
    say('finish');
    assert.equal(await r.closed, 0);
    assert.deepEqual(r.answers, ['ANSWER[one]: the work + and this']);
    assert.equal(r.stderr(), '');
    assert.equal(isProcessAlive(feeder), false);
    removeDurableRunFiles(r.run);
    assert.deepEqual(readdirSync(durableRunsDir()), []);
  });

  it('L2 a crash keeps its exit code and takes the feeder with it', async () => {
    const r = start('d2');
    await working(r);
    const feeder = feederOf(r.base);
    say('crash-one');
    assert.equal(await r.closed, 3);
    await until('the feeder to go', () => !isProcessAlive(feeder));
  });

  it('L3 the same message sent twice is written once', async () => {
    const r = start('d3');
    await working(r);
    const a = sendLiveMessage('d3', { id: 'm1', text: 'once' });
    const b = sendLiveMessage('d3', { id: 'm1', text: 'once' });
    assert.deepEqual(a, b);
    await until('the receipt', () => r.receipts.length > 0);
    say('finish');
    await r.closed;
    assert.deepEqual(r.answers, ['ANSWER[one]: the work + once']);
  });

  it('L3b a message still unread at the result starts a second turn in the same run', async () => {
    say('deaf');
    const r = start('d11');
    await working(r);
    assert.equal(sendLiveMessage('d11', { id: 'm1', text: 'last minute' }).status, 'sent');
    say('finish');
    assert.equal(await r.closed, 0);
    assert.deepEqual(r.answers, ['ANSWER[one]: the work', 'ANSWER[one]: the work + last minute']);
  });

  it('L3c an empty result before the run has taken its prompt in (a resumed session reports a killed background task) closes nothing', async () => {
    say('resumed');
    const r = start('d12');
    await working(r);
    assert.equal(sendLiveMessage('d12', { id: 'm1', text: 'and this' }).status, 'sent');
    await until('the receipt', () => r.receipts.length === 2);
    say('finish');
    assert.equal(await r.closed, 0);
    assert.deepEqual(r.answers, ['', 'ANSWER[one]: the work + and this']);
  });

  it('L4 after the result the run takes no more; a run without a mailbox never did', async () => {
    const r = start('d4');
    await working(r);
    assert.equal(liveSupported('d4'), true);
    say('finish');
    await r.closed;
    assert.deepEqual(sendLiveMessage('d4', { id: 'late', text: 'x' }), { status: 'closed' });
    assert.equal(liveSupported('d4'), false);
    assert.deepEqual(sendLiveMessage('nobody', { id: 'm', text: 'x' }), { status: 'unsupported' });
    assert.deepEqual(sendLiveMessage('../etc', { id: 'm', text: 'x' }), { status: 'unsupported' });
  });

  it('L5 an error result closes the input even with a message unread', async () => {
    say('deaf');
    const r = start('d5');
    await working(r);
    assert.equal(sendLiveMessage('d5', { id: 'm1', text: 'x' }).status, 'sent');
    say('bad');
    // Without the forced close it waits for the end of its input forever.
    await until('the input to be closed', () => existsSync(r.base + '.closed'));
    await until('the feeder to go', () => !isProcessAlive(feederOf(r.base)));
  });

  it('L6 removing the files stops a feeder left behind, and never a process that took over its number', async () => {
    const r = start('d6');
    await working(r);
    const feeder = feederOf(r.base);
    // Everything but the feeder dies at once.
    for (const p of execFileSync('pgrep', ['-g', String(r.pid)], { encoding: 'utf8' }).trim().split('\n').map(Number)) {
      if (p !== feeder) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
    }
    assert.equal(isProcessAlive(feeder), true);
    removeDurableRunFiles(r.run);
    await until('the feeder to go', () => !isProcessAlive(feeder));
    const other = spawnSleeper();
    try {
      const { stdinPath: _s, ...paths } = durableRunPaths('d7');
      writeFileSync(join(durableRunsDir(), 'd7.feeder'), String(other));
      removeDurableRunFiles(paths);
      assert.equal(isProcessAlive(other), true);
    } finally {
      killPids([other]);
    }
  });

  it('L7 a lock left by a dead writer is taken over, and a message nobody read keeps the input open', () => {
    const base = join(durableRunsDir(), 'd8');
    mkdirSync(durableRunsDir(), { recursive: true });
    openLiveInbox(base);
    writeFileSync(base + '.stdin', '');
    mkdirSync(base + '.inbox.lock');
    const old = new Date(Date.now() - 60_000);
    utimesSync(base + '.inbox.lock', old, old);
    assert.equal(sendLiveMessage('d8', { id: 'm1', text: 'x' }).status, 'sent');
    assert.equal(closeIfDrained(base), false);
    assert.equal(liveSupported('d8'), true);
  });

  it('L8 a run read again from its start is not closed at the first of its two results', async () => {
    const base = join(durableRunsDir(), 'd9');
    mkdirSync(durableRunsDir(), { recursive: true });
    openLiveInbox(base);
    writeFileSync(base + '.stdin', '');
    const sent = sendLiveMessage('d9', { id: 'm1', text: 'x' });
    assert.ok(sent.status === 'sent');
    // The host before this one had already noted it as read.
    writeFileSync(base + '.read', JSON.stringify({ id: 'm1', at: sent.at }) + '\n');
    const got: string[] = [];
    const rx = createLiveReceiver({ promptPath: base + '.prompt' }, (r) => got.push(r.stage))!;
    const result = { type: 'result', subtype: 'success', is_error: false, result: 'a' };
    const replay = { type: 'user', isReplay: true, uuid: sent.uuid };
    for (const e of [result, replay, { type: 'assistant', parent_tool_use_id: 'sub' }, { type: 'assistant' }]) rx.observe(e);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(got, ['read', 'acted']);
    assert.equal(existsSync(base + '.closed'), false, 'the second turn is still running');
    rx.observe(result);
    await until('the close', () => existsSync(base + '.closed'));
    assert.equal(closeIfDrained(base), true);
  });

  it('L9 an action line of the first result survives a second result without one', () => {
    const base = join(durableRunsDir(), 'd10');
    mkdirSync(durableRunsDir(), { recursive: true });
    openLiveInbox(base);
    const rx = createLiveReceiver({ promptPath: base + '.prompt' })!;
    assert.equal(rx.finalText('one\n[PA_META]: {"a":1}'), 'one\n[PA_META]: {"a":1}');
    assert.equal(rx.finalText('two'), 'two\n[PA_META]: {"a":1}');
    assert.equal(rx.finalText('three\n[PA_META]: {"a":2}'), 'three\n[PA_META]: {"a":2}');
  });
});

describe('the lane record knows what a running helper read', () => {
  const T1 = 'vi-0000000000a1';
  const T2 = 'vi-0000000000a2';
  let home: string;
  beforeEach(async () => { home = await createTempPaHome(); _resetLiveDeliveryCacheForTest(); });
  afterEach(async () => { _resetLiveDeliveryCacheForTest(); await cleanup(home); });

  async function drive(live: boolean, dispatch: (prompt: string, o: RunOptions, n: number, id: string) => Promise<{ success: boolean; output: string }>): Promise<{ sections: string[]; prompts: string[]; read: string[]; id: string }> {
    await createTempConfig(home, [], live ? { voice_inbox: { live_delivery: true } } : {});
    const created = await createThread('0_9', { title: 't', goal: 'the work', workdir: home, startQueued: false, voiceTaskIds: [T1] } as never);
    assert.ok(created.ok);
    const id = created.thread.id;
    await updateThread('0_9', id, { status: 'running' });
    const out = { sections: [] as string[], prompts: [] as string[], read: [] as string[], id };
    let n = 0;
    await executeLaneThread({
      key: '0_9', thread: (await getThread('0_9', id))!,
      adapter: {
        logModule: 'test', resourceFor: () => 'pwa-0_9-th1', onStart: async () => {},
        prepareDispatch: async (i: { drainedText: string; isCancelled: () => boolean }) => ({ prompt: i.drainedText || 'the work', options: { resource: 'pwa-0_9-th1', isCancelled: i.isCancelled } }),
        parseOutput: (o: string) => ({ cleaned: o, meta: undefined, premature: false }), emptyOutputIsFailure: false,
        onParked: async () => {}, onRetry: async () => {}, onFailed: async () => {}, captureSession: async () => undefined, onDone: async () => {},
        onLiveRead: async (rec: { voiceTaskIds?: string[] }, item: string) => { out.read.push(item + ' in ' + (rec.voiceTaskIds ?? []).join(',')); },
        fire: () => {}, claimOptions: () => ({}), canClaim: () => false, releaseReservationsOnTerminal: false,
      } as unknown as LaneThreadAdapter,
      dispatch: async (prompt, o) => {
        n += 1;
        out.prompts.push(prompt);
        const r = await dispatch(prompt, o, n, id);
        out.sections.push((await o.handoverSection?.('claude')) ?? '');
        return { worker: 'claude', result: { ...r, exitCode: r.success ? 0 : 1 } };
      },
    });
    return out;
  }
  const add = (id: string): Promise<unknown> => addPendingItem('0_9', id, { id: T2, kind: 'redirect', text: 'and the March numbers', taskIds: [T2] });
  const at = '2026-12-31T00:00:00.000Z';

  it('L10 a message read in the run is taken by it, joins its tasks, and is not delivered again', async () => {
    const out = await drive(true, async (_p, o, _n, id) => {
      await add(id);
      o.onLiveReceipt!({ id: T2, uuid: 'u', stage: 'read', at });
      o.onLiveReceipt!({ id: T2, uuid: 'u', stage: 'read', at });
      o.onLiveReceipt!({ id: T2, uuid: 'u', stage: 'acted', at });
      await until('the receipt', async () => (await getThread('0_9', id))?.pendingItems?.[0]?.liveActed === at);
      const rec = (await getThread('0_9', id))!;
      assert.equal(rec.pendingItems![0].takenRunSeq, rec.runSeq);
      return { success: true, output: 'both done' };
    });
    assert.deepEqual(out.read, [T2 + ' in ' + T2 + ',' + T1]);
    assert.equal(out.prompts.length, 1, 'no second turn for it');
    const rec = (await getThread('0_9', out.id))!;
    assert.equal(rec.status, 'done');
    assert.deepEqual(rec.pendingItems ?? [], []);
  });

  it('L11 the next helper is told once what the one before had read', async () => {
    const out = await drive(true, async (_p, o, n, id) => {
      if (n === 1) {
        await add(id);
        o.onLiveReceipt!({ id: T2, uuid: 'u', stage: 'read', at });
        return { success: false, output: '' };
      }
      return { success: true, output: 'ok' };
    });
    assert.equal(out.prompts.length, 2);
    assert.equal(out.sections[0].split('and the March numbers').length, 2, out.sections[0]);
    assert.equal(out.prompts[1].includes('and the March numbers'), false, 'the prompt itself has it not: the hand-over text does');
    assert.equal(out.sections[1].split('and the March numbers').length, 2);
  });

  it('L12 a message nobody read is the next turn, as before', async () => {
    const out = await drive(true, async (_p, _o, n, id) => { if (n === 1) await add(id); return { success: true, output: 'ok ' + n }; });
    assert.equal(out.prompts.length, 2);
    assert.ok(out.prompts[1].includes('and the March numbers'));
    assert.equal(out.sections[1].includes('and the March numbers'), false);
  });

  it('L14 the host died after recording a read and before joining the message to the turn: the next host joins it', async () => {
    const created = await createThread('0_9', { title: 't', goal: 'the work', workdir: home, startQueued: false, voiceTaskIds: [T1] } as never);
    assert.ok(created.ok);
    const id = created.thread.id;
    await updateThread('0_9', id, { status: 'running' });
    await add(id);
    const joined: string[] = [];
    await noteLiveItem('0_9', id, T2, (await getThread('0_9', id))!.runSeq, 'read', at); // as far as the old host came
    await executeLaneThread({
      key: '0_9', thread: (await getThread('0_9', id))!,
      adapter: {
        logModule: 'test', resourceFor: () => 'pwa-0_9-th1', onStart: async () => {},
        parseOutput: (o: string) => ({ cleaned: o, meta: undefined, premature: false }), emptyOutputIsFailure: false,
        onParked: async () => {}, onRetry: async () => {}, onFailed: async () => {}, captureSession: async () => undefined, onDone: async () => {},
        onLiveRead: async (_r: unknown, item: string) => { joined.push(item); },
        fire: () => {}, claimOptions: () => ({}), canClaim: () => false, releaseReservationsOnTerminal: false,
      } as unknown as LaneThreadAdapter,
      reattach: {
        dispatch: async (o: RunOptions) => {
          o.onLiveReceipt!({ id: T2, uuid: 'u', stage: 'read', at });
          return { worker: 'claude', result: { success: true, output: 'ok', exitCode: 0 } };
        },
        onLost: async () => {},
      },
    } as never);
    assert.deepEqual(joined, [T2]);
  });

  it('L15 a lock that cannot be removed: the sender gives up instead of waiting for ever', () => {
    const base = join(home, 'worker-runs', 'locked');
    mkdirSync(join(home, 'worker-runs'), { recursive: true });
    writeFileSync(base + '.inbox', '');
    writeFileSync(base + '.inbox.lock', ''); // a file: rmdir fails
    const code = 'console.log(require(' + JSON.stringify(join(__dirname, '..', 'src', 'lib', 'live-inbox.js')) + ").sendLiveMessage('locked', { id: 'm', text: 't' }).status)";
    assert.equal(execFileSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 20_000 }).trim(), 'unsupported');
  });

  it('L13 with the switch off no run listens', async () => {
    let listens: unknown = 'unset';
    await drive(false, async (_p, o) => { listens = o.onLiveReceipt; return { success: true, output: 'ok' }; });
    assert.equal(listens, undefined);
  });
});
