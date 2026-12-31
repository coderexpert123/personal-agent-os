import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { MESSAGE, T2, openLiveLane, until, type LiveLane } from './live-lane.js';
import { sendLiveMessage } from '../src/lib/live-inbox.js';
import { isProcessAlive } from '../src/worker-pids.js';

/**
 * A message reaches a working OpenCode helper through the real path: lane
 * executor, worker process, opencode-free-models.js. Only the CLI is a stand-in,
 * as measured on 0.0.0-beta-19271 (2026-12-31): `serve --stdio` prints its
 * address and ends with its input; a "steer" enters the session before the next
 * step, also after the last answer; every id is newer than the one before. A step
 * is announced before the model has said anything; the client prints a tool when it
 * has ended, the server lists it while it runs.
 */
const WRAPPER = join(__dirname, '..', '..', 'scripts', 'opencode-free-models.js');

/** Steered by files: finish, noserver, limited-<model> (that model refuses),
 *  gap (the client ends although a message waits), slow (one 3 s tool),
 *  hang (a step, and then nothing), mute (the same, but only for the step that got
 *  a message), tool (that step answered and its tool runs), slowpost (the server
 *  answers a post 1.5 s after it took it), stubborn (the client ignores SIGTERM),
 *  stuckserver (it never says its address and does not end with its input). */
const FAKE = [
  '#!/usr/bin/env node',
  "const fs = require('fs'), http = require('http');",
  "const home = process.env.PA_HOME, argv = process.argv.slice(2), pw = process.env.OPENCODE_SERVER_PASSWORD;",
  "const on = (f) => fs.existsSync(home + '/' + f);",
  "const val = (f) => argv[argv.indexOf(f) + 1];",
  "const log = (o) => fs.appendFileSync(home + '/oc.log', JSON.stringify({ pid: process.pid, ...o }) + '\\n');",
  "const wait = (ms) => new Promise((r) => setTimeout(r, ms));",
  "const auth = 'Basic ' + Buffer.from('opencode:' + pw).toString('base64');",
  "log({ argv, offered: process.env.PA_WORKER_LIVE ?? 'unset' });",
  "if (argv[0] === 'serve') {",
  "  if (on('noserver')) process.exit(1);",
  "  if (on('stuckserver')) { setInterval(() => {}, 1e6); return; }",
  "  let inbox = [], heard = [], n = 0, cur; const id = () => 'msg_' + String(++n).padStart(6, '0');",
  "  const srv = http.createServer((q, s) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => {",
  "    if (q.headers.authorization !== auth) { s.writeHead(401); s.end(); return; }",
  "    const at = q.url.split('/'), body = b ? JSON.parse(b) : {}; let out = {};",
  "    if (at[4] === 'prompt') { const m = { id: id(), text: body.text }; if (body.delivery !== 'steer') throw new Error('no steer'); inbox.push(m); log({ steer: m.text }); out = { data: m }; }",
  "    else if (at[4] === 'inbox') inbox = inbox.filter((m) => m.id !== at[5]);",
  "    else if (at[4] === 'step') { heard.push(...(body.first || []), ...inbox.splice(0).map((m) => m.text)); cur = { id: id(), type: 'assistant', content: [] }; out = { id: cur.id, heard }; }",
  "    else if (at[4] === 'answered') cur.content.push({ type: 'tool', state: { status: 'running' } });",
  "    else if (at[4] === 'message?limit=1&order=desc') out = { data: cur ? [cur] : [] };",
  "    else if (at[4] === 'waiting') out = { n: inbox.length };",
  "    setTimeout(() => s.end(JSON.stringify(out)), at[4] === 'prompt' && on('slowpost') ? 1500 : 0); }); });",
  "  srv.listen(0, '127.0.0.1', () => process.stdout.write(JSON.stringify({ url: 'http://127.0.0.1:' + srv.address().port }) + '\\n'));",
  "  process.stdin.resume(); process.stdin.on('end', () => process.exit(0));",
  "} else (async () => {",
  "  const model = val('--model'), sessionID = 'ses_1';",
  "  if (on('stubborn')) process.on('SIGTERM', () => {});",
  "  const p = argv.findIndex((a) => a.startsWith('@')), more = argv[p + 1];",
  "  const prompt = p < 0 ? argv[argv.length - 1] : fs.readFileSync(argv[p].slice(1), 'utf8') + (more && !more.startsWith('--') ? ' + ' + more : '');",
  "  const say = (type, part) => fs.writeSync(1, JSON.stringify({ type, sessionID, part }) + '\\n');",
  "  const url = argv.includes('--server') ? val('--server') : undefined;",
  "  const call = async (route, body) => (await fetch(url + '/api/session/' + sessionID + '/' + route, { method: 'POST', headers: { authorization: auth }, body: JSON.stringify(body) })).json();",
  "  let first = [prompt], count = 0;",
  "  for (;;) {",
  "    const step = url ? await call('step', { first }) : { id: 'msg_1', heard: [prompt] }; first = [];",
  "    say('step_start', { messageID: step.id }); log({ model, heard: step.heard });",
  "    if (on('limited-' + model.split('/')[1])) { fs.writeSync(1, JSON.stringify({ type: 'error', sessionID, error: { message: 'Free usage limit reached', retryAfterMs: 60000 } }) + '\\n'); process.exit(1); }",
  "    if (on('hang')) await wait(1e9);",
  "    while (step.heard.length > 1 && on('mute')) await wait(25);",
  "    if (url) await call('answered', {});",
  "    while (step.heard.length > 1 && on('tool')) await wait(25);",
  "    if (on('slow') && count++ === 0) await wait(3000);",
  "    if (!on('finish')) { await wait(100); say('step_finish', { messageID: step.id, reason: 'tool-calls' }); continue; }",
  "    say('text', { messageID: step.id, text: 'ANSWER[' + model + ']: ' + step.heard.join(' + ') });",
  "    say('step_finish', { messageID: step.id, reason: 'stop' });",
  "    if (on('gap')) { fs.writeFileSync(home + '/ending', ''); while (!on('sent')) await wait(25); fs.rmSync(home + '/gap'); process.exit(0); }",
  "    if (!url || (await call('waiting', {})).n === 0) process.exit(0);",
  "  }",
  "})();",
].join('\n');

interface Row { pid: number; argv?: string[]; offered?: string; heard?: string[]; steer?: string; model?: string }

describe('a message sent while OpenCode works', { skip: process.platform === 'win32' }, () => {
  let lane: LiveLane;
  const kept = { PATH: process.env.PATH, PA_OPENCODE_ATTEMPT_MS: process.env.PA_OPENCODE_ATTEMPT_MS };
  const workers = (home: string): object[] => {
    mkdirSync(join(home, 'bin'));
    writeFileSync(join(home, 'bin', 'opencode'), FAKE);
    chmodSync(join(home, 'bin', 'opencode'), 0o755);
    process.env.PATH = join(home, 'bin') + delimiter + kept.PATH;
    writeFileSync(join(home, 'model-catalog.json'), JSON.stringify({ workers: { opencode: { live: ['opencode/a-free', 'opencode/b-free'] } } }));
    return [{ name: 'opencode', args: [WRAPPER, 'run', '--standalone', '--format', 'json', '--auto', '{prompt}'] }];
  };
  beforeEach(async () => { lane = await openLiveLane(workers); });
  afterEach(async () => {
    await lane.close();
    for (const [k, v] of Object.entries(kept)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  const rows = (): Row[] => lane.lines<Row>('oc.log');
  const servers = (): Row[] => rows().filter((r) => r.argv?.[0] === 'serve');
  const runs = (): Row[] => rows().filter((r) => r.argv?.[0] === 'run');
  const heard = (model: string): boolean => rows().some((r) => r.model === model && r.heard!.includes(MESSAGE));
  const noServerLeft = (): void => assert.deepEqual(servers().filter((r) => isProcessAlive(r.pid)), []);

  it('O1 it is read between two steps: one run, one answer, its server gone at the end', async () => {
    const t = await lane.start();
    await t.send();
    await until('the receipts', async () => (await t.rec()).pendingItems?.[0]?.liveActed);
    lane.say('finish');
    await t.done;
    assert.deepEqual(t.answers, ['ANSWER[opencode/a-free]: the work + ' + MESSAGE]);
    assert.equal(runs().length, 1, 'nothing was stopped or started again');
    assert.equal(rows().filter((r) => r.steer !== undefined).length, 1, 'posted once');
    assert.ok(rows().every((r) => r.offered === undefined || r.offered === 'unset'), 'what OpenCode starts is not offered this mailbox');
    noServerLeft();
  });

  it('O2 it arrives as the last answer ends: it is asked once more in the same session', async () => {
    lane.say('gap');
    lane.say('finish');
    const t = await lane.start();
    await until('its end', () => existsSync(join(lane.home, 'ending')));
    await t.send();
    await until('it to be posted', () => rows().some((r) => r.steer === MESSAGE));
    lane.say('sent');
    await t.done;
    assert.equal(t.answers.length, 1);
    assert.match(t.answers[0], new RegExp('^ANSWER\\[opencode/a-free\\]: the work\\nANSWER\\[.*' + MESSAGE + '$'));
    assert.equal(t.answers[0].split(MESSAGE).length, 2, 'taken in once');
    assert.equal(runs().length, 2);
    assert.ok(runs()[1].argv!.join(' ').includes('--session ses_1'));
    noServerLeft();
  });

  it('O3 the first model runs out after reading it: the next one gets it again', async () => {
    const t = await lane.start();
    await t.send();
    await until('the first read', () => heard('opencode/a-free'));
    lane.say('limited-a-free');
    await until('the second read', () => heard('opencode/b-free'));
    assert.equal(isProcessAlive(servers()[0].pid), false, 'the failed attempt cannot work on in the background');
    lane.say('finish');
    await t.done;
    assert.deepEqual(t.answers, ['ANSWER[opencode/b-free]: the work + ' + MESSAGE]);
    noServerLeft();
  });

  it('O4 no server: the run is as before and says that it takes no messages', async () => {
    lane.say('noserver');
    const t = await lane.start();
    await until('it to work', () => runs().length === 1 && rows().some((r) => r.heard));
    assert.equal(sendLiveMessage(await t.dispatchId(), { id: T2, text: MESSAGE }).status, 'unsupported');
    assert.ok(runs()[0].argv!.includes('--standalone'));
    lane.say('finish');
    await t.done;
    assert.deepEqual(t.answers, ['ANSWER[opencode/a-free]: the work']);
  });

  it('O5 switched off: OpenCode is started exactly as before', async () => {
    await lane.close();
    lane = await openLiveLane(workers, false);
    lane.say('finish');
    const t = await lane.start();
    await t.done;
    assert.deepEqual(rows().filter((r) => r.argv).map((r) => r.argv!.map((a) => (a.startsWith('@') ? '@prompt' : a))),
      [['run', '--standalone', '--format', 'json', '--auto', '@prompt', '--model', 'opencode/a-free']]);
  });

  it('O7 read, and then no sign of the model: noted as read only, so a correction still stops it; its next tool counts as work while it runs', async () => {
    lane.say('mute');
    lane.say('tool');
    const t = await lane.start();
    await t.send();
    const item = async () => (await t.rec()).pendingItems?.[0];
    await until('the read receipt', async () => (await item())?.liveRead);
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal((await item())?.liveActed, undefined);
    rmSync(join(lane.home, 'mute'));
    await until('the work after it', async () => (await item())?.liveActed);
    rmSync(join(lane.home, 'tool'));
    lane.say('finish');
    await t.done;
    assert.deepEqual(t.answers, ['ANSWER[opencode/a-free]: the work + ' + MESSAGE]);
  });

  it('O6 a long tool is not cut off; a model that opens a step and says nothing is', async () => {
    process.env.PA_OPENCODE_ATTEMPT_MS = '1500';
    lane.say('slow');
    lane.say('finish');
    const t = await lane.start();
    await t.done;
    assert.deepEqual(t.answers, ['ANSWER[opencode/a-free]: the work']);
    assert.equal(runs().length, 1);
    lane.say('hang');
    const hung = await lane.start();
    await hung.done;
    assert.equal(runs().length >= 3, true, 'both models were tried and given up');
    assert.deepEqual(hung.answers, []);
    noServerLeft();
  });

  it('O8 the model that read it runs out and no second server starts: it goes into the prompt of the next one', async () => {
    const t = await lane.start();
    await t.send();
    await until('the first read', () => heard('opencode/a-free'));
    lane.say('noserver');
    lane.say('finish');
    lane.say('limited-a-free');
    await t.done;
    assert.deepEqual(t.answers, ['ANSWER[opencode/b-free]: the work + ' + MESSAGE]);
  });

  it('O9 the client ends while a message is still being posted: it is taken in once', async () => {
    for (const f of ['gap', 'finish', 'slowpost']) lane.say(f);
    const t = await lane.start();
    await until('its end', () => existsSync(join(lane.home, 'ending')));
    await t.send();
    await until('the post', () => rows().some((r) => r.steer === MESSAGE));
    lane.say('sent');
    await t.done;
    assert.equal(t.answers.join('').split(MESSAGE).length, 2, t.answers.join(''));
    noServerLeft();
  });

  it('O12 a server that hangs while it starts is not left behind', async () => {
    lane.say('stuckserver');
    lane.say('finish');
    const t = await lane.start();
    await t.done; // after the 20 s a server gets to start
    assert.deepEqual(t.answers, ['ANSWER[opencode/a-free]: the work']);
    try {
      noServerLeft();
    } finally {
      for (const r of servers()) { try { process.kill(r.pid, 'SIGKILL'); } catch { /* gone */ } }
    }
  });

  it('O10 a hung client that ignores the first signal is still ended', async () => {
    process.env.PA_OPENCODE_ATTEMPT_MS = '1500';
    lane.say('hang');
    lane.say('stubborn');
    const t = await lane.start();
    try {
      await until('both models to be given up', () => runs().length === 2 && runs().every((r) => !isProcessAlive(r.pid)));
    } finally {
      for (const r of runs()) { try { process.kill(r.pid, 'SIGKILL'); } catch { /* gone */ } }
    }
    await t.done;
    noServerLeft();
  });

  it('O11 what it read cannot be noted: it is asked once more, not for ever', async () => {
    const t = await lane.start();
    const base = join(lane.home, 'worker-runs', await t.dispatchId());
    mkdirSync(base + '.read');
    await t.send();
    await until('the read', () => heard('opencode/a-free'));
    lane.say('finish');
    try {
      await until('the end of the run', () => existsSync(base + '.exit') || runs().length > 4);
      assert.equal(runs().length, 2);
    } finally {
      rmSync(base + '.read', { recursive: true, force: true });
    }
    await t.done;
  });
});
