/**
 * Phone jobs through the app's link (adb's backup): one taker per op, stale ops
 * dropped, results land beside the op, operator only.
 */
import { mkdtempSync, writeFileSync, existsSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handlePhoneRoute, PHONE_OP_STALE_MS } from '../phone-remote-route.js';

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
    assert.equal(handlePhoneRoute(req('{"port":41235}'), 'POST', ['phone', 'adb-port'], 'operator', dir).status, 200);
    assert.equal(JSON.parse(readFileSync(join(dir, '..', 'adb-port.json'), 'utf8')).port, 41235);
    assert.equal(handlePhoneRoute(req('{"port":"x"}'), 'POST', ['phone', 'adb-port'], 'operator', dir).status, 400);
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
});
