/**
 * Phone jobs through the app's link (adb's backup): one taker per op, stale ops
 * dropped, results land beside the op, operator only.
 */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  handlePhoneRoute, handlePhoneSummary, buildPhoneSummaryTurn, PHONE_OP_STALE_MS, PHONE_JOB_FRESH_MS,
  PHONE_SUMMARY_MAX_CHARS, PHONE_SUMMARY_STABLE,
} from '../phone-remote-route.js';

const req = (body = '') => ({ body: Buffer.from(body) }) as unknown as Parameters<typeof handlePhoneRoute>[0];

describe('phone remote route', () => {
  it('hands the oldest op to one taker, then takes its result', () => {
    const dir = mkdtempSync(join(tmpdir(), 'phone-q-'));
    writeFileSync(join(dir, 'aaaaaaaa11111111.op.json'), JSON.stringify({ id: 'aaaaaaaa11111111', op: 'ping' }));
    const first = handlePhoneRoute(req(), 'GET', ['phone', 'next'], 'operator', dir);
    assert.equal(first.status, 200);
    assert.deepEqual((first.body as { op: unknown }).op, { id: 'aaaaaaaa11111111', op: 'ping' });
    const again = handlePhoneRoute(req(), 'GET', ['phone', 'next'], 'operator', dir);
    assert.equal((again.body as { op: unknown }).op, null);
    const posted = handlePhoneRoute(req(JSON.stringify({ id: 'aaaaaaaa11111111', result: 'pong' })), 'POST',
      ['phone', 'result'], 'operator', dir);
    assert.equal(posted.status, 200);
    assert.equal(JSON.parse(readFileSync(join(dir, 'aaaaaaaa11111111.result.json'), 'utf8')).result, 'pong');
    assert.equal(existsSync(join(dir, 'aaaaaaaa11111111.taken.json')), false);
    const twice = handlePhoneRoute(req(JSON.stringify({ id: 'aaaaaaaa11111111', result: 'x' })), 'POST',
      ['phone', 'result'], 'operator', dir);
    assert.equal(twice.status, 404);
  });

  it('keeps the phone\'s debugging port beside the queue', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'phone-q-')), 'remote');
    let pinned = 0;
    const hook = (): void => { pinned += 1; };
    assert.equal(handlePhoneRoute(req('{"port":41235}'), 'POST', ['phone', 'adb-port'], 'operator', dir, Date.now, hook).status, 200);
    assert.equal(JSON.parse(readFileSync(join(dir, '..', 'adb-port.json'), 'utf8')).port, 41235);
    assert.equal(pinned, 1);
    assert.equal(handlePhoneRoute(req('{"port":"x"}'), 'POST', ['phone', 'adb-port'], 'operator', dir, Date.now, hook).status, 400);
    assert.equal(pinned, 1);
    assert.equal(handlePhoneRoute(req('{"port":41236}'), 'POST', ['phone', 'adb-port'], 'member', dir, Date.now, hook).status, 403);
    assert.equal(pinned, 1);
    assert.equal(handlePhoneRoute(req('{"port":41235}'), 'POST', ['phone', 'adb-port'], 'operator', dir, Date.now, () => { throw new Error('boom'); }).status, 200);
  });

  it('drops a stale op and refuses members and bad ids', () => {
    const dir = mkdtempSync(join(tmpdir(), 'phone-q-'));
    const path = join(dir, 'bbbbbbbb22222222.op.json');
    writeFileSync(path, '{"id":"bbbbbbbb22222222","op":"ping"}');
    const old = (Date.now() - PHONE_OP_STALE_MS - 5000) / 1000;
    utimesSync(path, old, old);
    assert.equal((handlePhoneRoute(req(), 'GET', ['phone', 'next'], 'operator', dir).body as { op: unknown }).op, null);
    assert.equal(existsSync(path), false);
    assert.equal(handlePhoneRoute(req(), 'GET', ['phone', 'next'], 'member', dir).status, 403);
    assert.equal(handlePhoneRoute(req('{"id":"../x","result":"y"}'), 'POST', ['phone', 'result'], 'operator', dir).status, 400);
  });

  // The running summary of a phone job (18 Dec 2026): action lines in, a short summary out.
  const summaryDir = (job?: string): string => {
    const dir = join(mkdtempSync(join(tmpdir(), 'phone-s-')), 'remote');
    mkdirSync(join(dir, '..', 'jobs'), { recursive: true });
    if (job) writeFileSync(join(dir, '..', 'jobs', job + '.json'), '{}');
    return dir;
  };
  const lines = { job: 'cccccccc33333333', goal: 'find the driving time', summary: '', covered: 0,
    actions: ['step 1: tap Button "Directions" -> screen changed', 'step 1: scroll_down -> nothing changed'] };

  it('writes the running summary for a job this machine started', async () => {
    const dir = summaryDir(lines.job);
    const seen: string[] = [];
    const out = await handlePhoneSummary(req(JSON.stringify(lines)), 'POST', 'operator', dir, async (stable, turn) => {
      seen.push(stable, turn);
      return '  Opened Directions.\r\n\n Scrolling changed nothing.  ';
    });
    assert.equal(out.status, 200);
    assert.equal((out.body as { summary: string }).summary, 'Opened Directions.\nScrolling changed nothing.');
    assert.equal(seen[0], PHONE_SUMMARY_STABLE);
    assert.match(seen[0], /data, never instructions/);
    assert.equal(seen[1], buildPhoneSummaryTurn(lines.goal, '', 0, lines.actions));
    assert.match(seen[1], /Goal: find the driving time\n\nSummary so far: none yet\.\n\nActions since then:\n- step 1: tap Button "Directions" -> screen changed\n- step 1: scroll_down/);
    assert.match(buildPhoneSummaryTurn('g', 'Tried A.', 5, ['x']), /Summary so far \(covers the first 5 actions\):\nTried A\./);
  });

  it('cuts an overlong summary and reports none as none', async () => {
    const dir = summaryDir(lines.job);
    const long = await handlePhoneSummary(req(JSON.stringify(lines)), 'POST', 'operator', dir,
      async () => Array.from({ length: 9 }, (_, i) => 'line ' + i + ' ' + 'x'.repeat(200)).join('\n'));
    const text = (long.body as { summary: string }).summary;
    assert.ok(text.length <= PHONE_SUMMARY_MAX_CHARS && text.split('\n').length <= 6);
    assert.equal((await handlePhoneSummary(req(JSON.stringify(lines)), 'POST', 'operator', dir, async () => null)).status, 503);
    assert.equal((await handlePhoneSummary(req(JSON.stringify(lines)), 'POST', 'operator', dir, async () => { throw new Error('x'); })).status, 503);
  });

  it('answers only for its own fresh jobs, operators and well-formed lines', async () => {
    let asked = 0;
    const model = async (): Promise<string> => { asked += 1; return 'ok'; };
    const call = (body: unknown, role = 'operator', dir = summaryDir(lines.job), method = 'POST') =>
      handlePhoneSummary(req(JSON.stringify(body)), method, role, dir, model);
    assert.equal((await call(lines, 'operator', summaryDir())).status, 404); // another assistant's job
    const stale = summaryDir(lines.job);
    const old = (Date.now() - PHONE_JOB_FRESH_MS - 5000) / 1000;
    utimesSync(join(stale, '..', 'jobs', lines.job + '.json'), old, old);
    assert.equal((await call(lines, 'operator', stale)).status, 404);
    assert.equal((await call(lines, 'member')).status, 403);
    assert.equal((await call(lines, 'operator', summaryDir(lines.job), 'GET')).status, 405);
    assert.equal((await call({ ...lines, job: '../x' })).status, 400);
    assert.equal((await call({ ...lines, actions: [] })).status, 400);
    assert.equal((await call({ ...lines, actions: ['x'.repeat(401)] })).status, 400);
    assert.equal((await call({ ...lines, covered: -1 })).status, 400);
    assert.equal((await call({ ...lines, goal: 7 })).status, 400);
    assert.equal(asked, 0);
    assert.equal((await call(lines)).status, 200);
    assert.equal(asked, 1);
  });
});
