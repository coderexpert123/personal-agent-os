/**
 * Brief 21 (2026-12-17): the standing related-conversations helper. A small
 * fake child script (written to a temp folder) stands in for
 * "pa recall --serve-related"; the real command is exercised end to end in
 * earlier-conversations.test.ts (test 1).
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelatedHelper } from '../related-helper.js';

const FAKE = String.raw`
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const dir = process.argv[2];
const mode = process.argv[3] || '';
const boot = /^boot:(\d+)$/.exec(mode);
appendFileSync(dir + '/starts.log', process.pid + '\n');
process.stderr.write('fake child boot\nsecond line\n');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
// mode 'quiet': writes the ready line, then never replies. mode 'boot:N': slow start, ready line and first read only after N ms.
const rl = createInterface({ input: process.stdin, terminal: false });
const go = () => {
  send({ ready: true });
  rl.on('line', handle);
};
const handle = (line) => {
  if (mode === 'quiet') return;
  const req = JSON.parse(line);
  const t = String(req.task_id);
  const ok = () => send({ id: req.id, ok: true, conversations: [{ conversation_id: 'vi-' + t.replace(/[^a-z0-9]/gi, 'x'), title: t, recap: 'r', last_at: '2026-12-16T00:00:00.000Z' }, { bogus: true }] });
  if (t === 'die') process.exit(3);
  if (t === 'silent') return;
  if (t === 'err') { send({ id: req.id, ok: false, error: 'nope' }); return; }
  const m = /^(slow|late):(\d+):/.exec(t);
  if (m) { setTimeout(ok, Number(m[2])); return; }
  ok();
};
rl.pause();
rl.on('close', () => process.exit(0));
if (boot) setTimeout(() => { rl.resume(); go(); }, Number(boot[1])); else { rl.resume(); go(); }
`;

let dir = '';
let script = '';

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'related-helper-'));
  script = join(dir, 'fake-child.mjs');
  writeFileSync(script, FAKE, 'utf8');
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Line = { level: string; msg: string; ctx?: Record<string, unknown> };

let madeCount = 0;

function make(over: { timeoutMs?: number; now?: () => number; silentKillMs?: number; mode?: string } = {}) {
  const logs: Line[] = [];
  // One folder per helper: a child of an earlier test that boots late must never write into this one's start log.
  const sub = join(dir, 'h' + (madeCount++));
  mkdirSync(sub, { recursive: true });
  const startsFile = join(sub, 'starts.log');
  writeFileSync(startsFile, '', 'utf8');
  const helper = createRelatedHelper({
    command: process.execPath,
    args: over.mode === undefined ? [script, sub] : [script, sub, over.mode],
    timeoutMs: over.timeoutMs ?? 5000,
    ...(over.silentKillMs === undefined ? {} : { silentKillMs: over.silentKillMs }),
    now: over.now,
    log: (level, msg, ctx) => { logs.push({ level, msg, ctx }); },
  });
  const starts = (): number[] => readFileSync(startsFile, 'utf8').split('\n').filter((l) => l !== '').map(Number);
  return { helper, logs, starts };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Wait until the helper's child has booted (its pid is in the start log); a cold node start can take seconds on a busy machine. */
async function booted(starts: () => number[], count = 1): Promise<void> {
  for (let i = 0; i < 150 && starts().length < count; i++) await sleep(100);
  assert.ok(starts().length >= count, 'the child booted');
  await sleep(150);
}
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 60; i++) { if (!alive(pid)) return true; await sleep(100); }
  return false;
}

describe('related helper', () => {
  it('1: parallel searches share ONE child and each gets its own reply, also out of order', async () => {
    const { helper, starts } = make();
    try {
      const [a, b, c] = await Promise.all([
        helper.search('slow:300:a'),
        helper.search('fast'),
        helper.search('slow:100:c'),
      ]);
      assert.equal(a[0].title, 'slow:300:a');
      assert.equal(b[0].title, 'fast');
      assert.equal(c[0].title, 'slow:100:c');
      assert.deepEqual(Object.keys(a[0]).sort(), ['conversation_id', 'last_at', 'recap', 'title']);
      assert.equal(a.length, 1, 'a reply entry without a conversation_id is skipped');
      assert.equal(starts().length, 1, 'one child only');
    } finally {
      helper.stop();
    }
  });

  it('2: a silent child makes search reject at the limit; a late reply is ignored; the child lives on', async () => {
    const { helper, starts, logs } = make({ timeoutMs: 300 });
    try {
      helper.warm();
      await booted(starts);
      const t0 = Date.now();
      await assert.rejects(helper.search('late:700:x'), /timed out/);
      const ms = Date.now() - t0;
      assert.ok(ms >= 250 && ms < 2000, 'rejected at the limit: ' + ms);
      await sleep(600); // the late reply arrives now and must change nothing
      const ok = await helper.search('fine');
      assert.equal(ok[0].title, 'fine');
      assert.equal(starts().length, 1, 'a timeout alone does not kill the child');
      const warns = logs.filter((l) => l.level === 'warn');
      assert.equal(warns.length, 1);
      assert.equal(warns[0].msg, 'related conversations unavailable');
      assert.equal(warns[0].ctx?.taskId, 'late:700:x');
      assert.equal(typeof warns[0].ctx?.why, 'string');
      assert.equal(typeof warns[0].ctx?.ms, 'number');
    } finally {
      helper.stop();
    }
  });

  it('2b: three timeouts kill the child only while it is silent; any reply resets the count', async () => {
    // silentKillMs far below the limit: only the count of timeouts gates the kill here. The limit is wide, because a reply must never be raced on a busy machine.
    const { helper, starts } = make({ timeoutMs: 1500, silentKillMs: 50 });
    try {
      helper.warm();
      await booted(starts);
      const silent2 = (): Promise<unknown> => Promise.all([assert.rejects(helper.search('silent')), assert.rejects(helper.search('silent'))]);
      await silent2();
      await helper.search('fine'); // a reply resets the run
      await silent2();
      assert.equal(starts().length, 1, 'two in a row after a reply: child still the same');
      const [first] = starts();
      assert.ok(alive(first), 'child alive after two timeouts');
      await assert.rejects(helper.search('silent'));
      assert.equal(await gone(first), true, 'the third timeout (silent long enough) killed the child');
      const ok = await helper.search('fresh');
      assert.equal(ok[0].title, 'fresh');
      assert.equal(starts().length, 2, 'the next search started a fresh child at once (no pause)');
    } finally {
      helper.stop();
    }
  });

  it('2c: three parallel timeouts on a slow-starting child do NOT kill it; the same pid answers a later search', async () => {
    const { helper, starts } = make({ timeoutMs: 300, mode: 'boot:2000' });
    try {
      const settled = await Promise.allSettled([helper.search('a'), helper.search('b'), helper.search('c')]);
      assert.deepEqual(settled.map((s) => s.status), ['rejected', 'rejected', 'rejected']);
      await booted(starts);
      const [pid] = starts();
      assert.ok(alive(pid), 'the slow child is still running after three timeouts');
      await sleep(2500); // its ready line arrives and queued requests are answered late and ignored
      const ok = await helper.search('later');
      assert.equal(ok[0].title, 'later');
      assert.equal(starts().length, 1, 'no restart: the same child answered');
      assert.deepEqual(starts(), [pid]);
      assert.ok(alive(pid));
    } finally {
      helper.stop();
    }
  });

  it('2d: a child silent on stdout for silentKillMs is killed on the next timeout; the next search gets a new pid', async () => {
    const { helper, starts, logs } = make({ timeoutMs: 200, silentKillMs: 2500, mode: 'quiet' });
    try {
      helper.warm();
      await booted(starts);
      // the silence clock starts at the ready line (its last stdout line); wait for it before measuring
      for (let i = 0; i < 300 && !logs.some((l) => l.msg === 'related conversations helper ready'); i++) await sleep(100);
      const t0 = Date.now();
      const [first] = starts();
      const settled = await Promise.allSettled([helper.search('a'), helper.search('b'), helper.search('c')]);
      assert.deepEqual(settled.map((s) => s.status), ['rejected', 'rejected', 'rejected']);
      assert.ok(Date.now() - t0 < 2500, 'three timeouts happened before the silence limit');
      assert.ok(alive(first), 'three timeouts alone do not kill a child that has been silent only briefly');
      await sleep(Math.max(0, 2700 - (Date.now() - t0)));
      await assert.rejects(helper.search('d')); // 4th timeout, silence now past the limit
      assert.equal(await gone(first), true, 'the silent child was killed');
      await assert.rejects(helper.search('e'));
      await booted(starts, 2);
      assert.equal(starts().length, 2, 'the next search started a new child');
      assert.notEqual(starts()[1], first);
    } finally {
      helper.stop();
    }
  });

  it('3: a dying child rejects every waiting search; restarts only after 1 s, then 5 s; a reply resets', async () => {
    let t = 1_000_000;
    const { helper, starts } = make({ now: () => t });
    try {
      const waiting = [helper.search('silent'), helper.search('silent'), helper.search('die')];
      const settled = await Promise.allSettled(waiting);
      assert.deepEqual(settled.map((s) => s.status), ['rejected', 'rejected', 'rejected']);
      assert.equal(starts().length, 1);
      const t0 = Date.now();
      await assert.rejects(helper.search('fine'), /unavailable|pause|restart/i);
      assert.ok(Date.now() - t0 < 200, 'inside the pause a search rejects at once');
      assert.equal(starts().length, 1, 'no new child inside the pause');
      t += 1100;
      assert.equal((await helper.search('fine'))[0].title, 'fine', 'after 1 s a fresh child answers');
      assert.equal(starts().length, 2);
      // a reply reset the pauses: the next death waits 1 s again, not 5 s
      await assert.rejects(helper.search('die'));
      t += 1100;
      assert.equal((await helper.search('fine2'))[0].title, 'fine2');
      // two deaths in a row without a reply: 1 s, then 5 s
      await assert.rejects(helper.search('die'));
      t += 1100;
      await assert.rejects(helper.search('die'));
      t += 2000;
      await assert.rejects(helper.search('fine3'), /unavailable|pause|restart/i);
      t += 3200;
      assert.equal((await helper.search('fine3'))[0].title, 'fine3');
    } finally {
      helper.stop();
    }
  });

  it('4: an ok:false reply rejects with its error text', async () => {
    const { helper } = make();
    try {
      await assert.rejects(helper.search('err'), /nope/);
      assert.equal((await helper.search('fine'))[0].title, 'fine', 'the child lives on');
    } finally {
      helper.stop();
    }
  });

  it('5: stop() leaves no process behind, rejects waiting searches, and later searches reject', async () => {
    const { helper, starts } = make();
    const waiting = helper.search('silent');
    const outcome = assert.rejects(waiting);
    await booted(starts);
    const [pid] = starts();
    assert.ok(Number.isInteger(pid) && alive(pid), 'child is running');
    helper.stop();
    await outcome;
    assert.equal(await gone(pid), true, 'the child pid is gone');
    await assert.rejects(helper.search('fine'), /stopped/);
    assert.equal(starts().length, 1);
  });

  it('6: warm() starts the child without a search, once; an info line records the start', async () => {
    const { helper, starts, logs } = make();
    try {
      helper.warm();
      helper.warm();
      await booted(starts);
      assert.equal(starts().length, 1);
      // The child's first stderr line is also logged at info level (contract B.4), so count the start line by its message, and wait for it: the ready line can trail the start log on a busy machine.
      const readyLines = (): Line[] => logs.filter((l) => l.msg === 'related conversations helper ready');
      for (let i = 0; i < 100 && readyLines().length === 0; i++) await sleep(100);
      assert.equal(readyLines().length, 1);
      assert.equal(typeof readyLines()[0].ctx?.ms, 'number');
      assert.equal((await helper.search('fine'))[0].title, 'fine');
      assert.equal(starts().length, 1);
    } finally {
      helper.stop();
    }
  });

  it('7: a helper that was never used starts nothing and stop() is harmless', () => {
    const { helper, starts } = make();
    helper.stop();
    assert.equal(starts().length, 0);
    assert.ok(existsSync(dir));
  });
});
