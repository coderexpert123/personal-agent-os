import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MESSAGE, RESOURCE, T2, openLiveLane, until, type LiveLane } from './live-lane.js';
import { followReattachedRun, listReattachableRuns } from '../src/lib/lane-engine/executor.js';
import { sendLiveMessage, type LiveReceipt } from '../src/lib/live-inbox.js';
import { listWorkerPids } from '../src/worker-pids.js';

/**
 * agy and OpenCode take no messages on their input: pa's wrapper around them
 * fetches the messages. Here the wrapper is a stand-in, everything on pa's side
 * is real. Without the feature the message waits for the next turn, so every
 * test that sends one fails on the build before it.
 */
const DIST_SRC = join(__dirname, '..', 'src');

/** Steered by files: finish, crash-<name> (exit 3), retry (its attempt fails,
 *  it starts another), deaf (fetches nothing). */
const WRAPPER = [
  "const fs = require('fs'); const home = process.env.PA_HOME; const me = process.argv[2];",
  'const live = require(' + JSON.stringify(join(DIST_SRC, 'lib', 'live-inbox.js')) + ');',
  "const on = (f) => fs.existsSync(home + '/' + f); const id = process.env.PA_WORKER_DISPATCH_ID;",
  "const say = (o) => fs.writeSync(1, JSON.stringify(o) + '\\n');",
  "const log = (text) => fs.appendFileSync(home + '/taken.log', JSON.stringify({ me, pid: process.pid, text }) + '\\n');",
  "const prompt = fs.readFileSync(process.argv[3].slice(1), 'utf8');",
  "const open = live.openPull(id, process.env.PA_WORKER_LIVE);",
  "let texts = [prompt], retried = false; log(prompt);",
  "say(me === 'agy' ? { event: 'init', conversation_id: 'c1' } : { type: 'step_start', sessionID: 'ses_1' });",
  "setInterval(() => {",
  "  if (on('crash-' + me)) process.exit(3);",
  "  if (open) live.noteAllActed(id);",
  "  if (on('retry') && !retried) { retried = true; live.pullAgain(id); texts = [prompt]; log('AGAIN'); return; }",
  "  if (open && !on('deaf')) { const got = live.pullMessages(id); for (const m of got) { texts.push(m.text); log(m.text); } live.notePulled(id, got.map((m) => m.id), 'read'); if (got.length) return; }",
  "  if (!on('finish') || (open && !live.closePull(id, on('deaf')))) return;",
  "  const text = 'ANSWER[' + me + ']: ' + prompt + '\\n[PA_META]: {\"actions\":[]}\\n' + texts.slice(1).join(' + ');",
  "  say(me === 'agy' ? { event: 'result', result: { status: 'SUCCESS', conversation_id: 'c1', response: text } } : { type: 'text', sessionID: 'ses_1', part: { text } });",
  "  process.exit(0);",
  "}, 50);",
].join('\n');

describe('a message for a helper that fetches it itself', { skip: process.platform === 'win32' }, () => {
  let lane: LiveLane;
  let hosts: ChildProcess[] = [];
  const workers = (home: string): object[] => {
    writeFileSync(join(home, 'w.js'), WRAPPER);
    return ['agy', 'opencode'].map((name) => ({ name, args: [join(home, 'w.js'), name, '{prompt}'] }));
  };
  beforeEach(async () => { hosts = []; lane = await openLiveLane(workers); });
  afterEach(async () => {
    for (const h of hosts) { try { process.kill(-h.pid!, 'SIGKILL'); } catch { /* gone */ } }
    await lane.close();
  });
  const taken = (): Array<{ me: string; pid: number; text: string }> => lane.lines('taken.log');
  const times = (text: string): number => text.split(MESSAGE).length - 1;

  it('P1 it is read while the helper works: one process, one answer, its [PA_META] line last, no files left', async () => {
    const t = await lane.start();
    await t.send();
    await until('the receipts', async () => (await t.rec()).pendingItems?.[0]?.liveActed);
    lane.say('finish');
    await t.done;
    assert.deepEqual(t.answers, ['ANSWER[agy]: the work\n' + MESSAGE + '\n[PA_META]: {"actions":[]}']);
    assert.equal(new Set(taken().map((x) => x.pid)).size, 1, 'nothing was stopped or started again');
    assert.deepEqual((await t.rec()).pendingItems ?? [], []);
    assert.deepEqual(readdirSync(join(lane.home, 'worker-runs')), []);
  });

  it('P2 the wrapper\'s first attempt fails after reading it: its next attempt gets it again', async () => {
    const t = await lane.start();
    await t.send();
    await until('the receipt', async () => (await t.rec()).pendingItems?.[0]?.liveRead);
    lane.say('retry');
    await until('the second read', () => taken().filter((x) => x.text === MESSAGE).length === 2);
    lane.say('finish');
    await t.done;
    assert.equal(times(t.answers.join()), 1);
    assert.deepEqual((await t.rec()).pendingItems ?? [], []);
  });

  it('P3 the helper dies after reading it: the next helper is told once', async () => {
    const t = await lane.start();
    await t.send();
    await until('the receipt', async () => (await t.rec()).pendingItems?.[0]?.liveRead);
    lane.say('crash-agy');
    lane.say('finish');
    await t.done;
    const second = taken().filter((x) => x.me === 'opencode');
    assert.equal(second.length, 1);
    assert.equal(times(second[0].text), 1, second[0].text);
    assert.equal((await t.rec()).status, 'done');
  });

  it('P4 it ends without reading it: the message is the next turn, once', async () => {
    lane.say('deaf');
    const t = await lane.start();
    await t.send();
    lane.say('finish');
    await t.done;
    assert.equal(taken().reduce((n, x) => n + times(x.text), 0), 1, JSON.stringify(taken()));
    assert.equal((await t.rec()).status, 'done');
  });

  it('P5 the host is replaced: what the helper read meanwhile is recorded by the next host', async () => {
    writeFileSync(join(lane.home, 'host.js'), [
      'const { loadConfig } = require(' + JSON.stringify(join(DIST_SRC, 'config.js')) + ');',
      'const { executeWorker } = require(' + JSON.stringify(join(DIST_SRC, 'worker-exec.js')) + ');',
      '(async () => {',
      "  await executeWorker((await loadConfig()).workers[0], 'the work', { outliveHost: true, onLiveReceipt: () => {}, resource: '" + RESOURCE + "', agentName: 'agy', contextId: 'ctx-1', timeout: 120, idleTimeout: 60 });",
      '})();',
    ].join('\n'));
    const host = spawn(process.execPath, [join(lane.home, 'host.js')], { detached: true, stdio: 'ignore', env: { ...process.env, PA_HOME: lane.home } });
    hosts.push(host);
    await until('the helper to work', () => taken().length === 1);
    const entry = await until('its entry', async () => (await listWorkerPids())[0]);
    process.kill(-host.pid!, 'SIGKILL');
    assert.equal(sendLiveMessage(entry.dispatchId!, { id: T2, text: MESSAGE }).status, 'sent');
    await until('it to be read with no host', () => taken().length === 2);
    const [run] = await until('the run to be free', async () => { const l = await listReattachableRuns(); return l.length > 0 ? l : undefined; });
    const got: LiveReceipt[] = [];
    const followed = followReattachedRun(run, { resource: RESOURCE, onLiveReceipt: (x) => { got.push(x); } });
    lane.say('finish');
    const { result } = await followed;
    assert.equal(times(result.output), 1, result.output);
    assert.deepEqual(got.map((x) => x.id + ' ' + x.stage), [T2 + ' read', T2 + ' acted']);
  });

  it('P6 switched off: the helper is offered no mailbox', async () => {
    await lane.close();
    lane = await openLiveLane(workers, false);
    const t = await lane.start();
    await until('the helper to work', () => taken().length === 1);
    const d = await t.dispatchId();
    assert.equal(existsSync(join(lane.home, 'worker-runs', d + '.inbox')), false);
    assert.equal(sendLiveMessage(d, { id: T2, text: MESSAGE }).status, 'unsupported');
    lane.say('finish');
    await t.done;
    assert.equal(t.answers.length, 1);
  });
});
