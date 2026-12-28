/**
 * The server's voice for "Hey buddy" (live-voice.ts), through handleLiveVoice over a local http
 * stand-in for the speech provider. No network, no real key.
 *
 * What can go wrong, each with a test below:
 *  1. pieces do not join to the provider's bytes (gap, overlap, half a sample);
 *  2. a repeated call gets other bytes, or starts a second making;
 *  3. a wait that ran out empty is remembered, and the phone's next call never gets audio;
 *  4. no key, a provider error or a dead provider leaves the phone waiting instead of ok false;
 *  5. a failure midway loses what came, or is never said;
 *  6. a making outlives its use, more than 8 are kept, or a dropped one keeps the provider busy;
 *  7. anyone but the operator gets a voice, or bad input is accepted;
 *  8. the wrong voice for the script, or a broken voice.json is believed;
 *  9. the text reaches the log;
 * 10. a kept connection that the provider had closed loses the sentence;
 * 11. the router never gets the call to this handler;
 * 12. pieces do not grow, or grow at the wrong place;
 * 13. the connection is not kept open for the next sentence, is kept open for ever, or a second one is opened beside it;
 * 14. a hands-free call does not warm the voice, or another caller does.
 * 15. "Rs." before an amount is spelled out as letters by the voice.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleLiveVoice, defaultVoiceDeps, warmVoice, coolVoice, voiceWarmUntil, type VoiceDeps } from '../live-voice.js';
import { openLedger, upsertTenant } from '../ledger.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import { createSession } from '../identity.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-live-voice';

const SESSION = 'live-test-voice';
const SENTENCE = 'The blue kettle is on the second shelf.';

interface Call { path: string; headers: IncomingMessage['headers']; body: string; res: ServerResponse; socket: IncomingMessage['socket']; closed: boolean }

const open: Array<() => void> = [];
afterEach(() => { coolVoice(); for (const close of open.splice(0)) close(); });

/** The provider: every request waits for the test to write to it, unless `answer` does at once. */
async function provider(answer?: (call: Call) => void) {
  const calls: Call[] = [];
  const nudges: Array<{ path: string; socket: IncomingMessage['socket'] }> = [];
  const server: Server = createServer((req, res) => {
    if (req.method === 'OPTIONS') { nudges.push({ path: req.url ?? '', socket: req.socket }); res.end(); return; }
    const parts: Buffer[] = [];
    req.on('data', (p: Buffer) => parts.push(p));
    req.on('end', () => {
      const call: Call = { path: req.url ?? '', headers: req.headers, body: Buffer.concat(parts).toString('utf8'), res, socket: req.socket, closed: false };
      res.on('close', () => { if (!res.writableFinished) call.closed = true; });
      calls.push(call);
      answer?.(call);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  open.push(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port;
  return { calls, nudges, url: 'http://127.0.0.1:' + port };
}

async function until(what: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (what()) return;
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.fail('it never happened');
}

function world(url: string, more: Partial<VoiceDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vi-live-voice-'));
  open.push(() => rmSync(dir, { recursive: true, force: true }));
  const logged: Array<Record<string, unknown>> = [];
  // A fresh object every call, as the router makes one for every request.
  const deps = (): VoiceDeps => ({ dir, url, key: async () => 'test-key', log: (e) => { logged.push(e); }, ...more });
  return { dir, logged, deps };
}

let ids = 0;
const freshId = (): string => 'voice-id-' + (++ids) + '-' + process.pid;

const req = (body: unknown) => ({ body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) }) as unknown as ApiRequest;
interface Said { ok: boolean; rate?: number; audio?: string; end?: boolean; error?: string }
async function call(deps: VoiceDeps, id: string, at = 0, text = SENTENCE) {
  const made = await handleLiveVoice(req({ session: SESSION, text, id, at }), 'POST', ['voice-live', 'voice'], 'operator', deps);
  const body = made.body as Said;
  return { status: made.status, body, audio: Buffer.from(body.audio ?? '', 'base64') };
}

/** Bytes that show a gap, an overlap or a shift. */
const sound = (length: number, from = 0): Buffer => Buffer.from(Array.from({ length }, (_, i) => ((from + i) * 7 + ((from + i) >> 8)) & 255));

describe('the server voice', () => {
  it('serves the provider bytes in pieces that join exactly, whole samples only, from odd-length chunks', async () => {
    const p = await provider();
    const w = world(p.url);
    const id = freshId();
    const all = sound(150_001);
    let at = 0;
    const got: Buffer[] = [];
    const first = call(w.deps(), id);
    await until(() => p.calls.length === 1);
    const res = p.calls[0].res;
    res.writeHead(200);
    res.write(all.subarray(0, 8_001));
    let answered = false;
    void first.then(() => { answered = true; });
    await new Promise((done) => setTimeout(done, 40));
    assert.equal(answered, false, '8,001 bytes are under 0.3 s');
    res.write(all.subarray(8_001, 14_401));
    const one = await first;
    assert.deepEqual([one.status, one.body.ok, one.body.rate, one.body.end, one.audio.length], [200, true, 24000, false, 14_400]);
    got.push(one.audio);
    at += one.audio.length;

    const second = call(w.deps(), id, at);
    let early = false;
    void second.then(() => { early = true; });
    res.write(all.subarray(14_401, 28_001));
    await new Promise((done) => setTimeout(done, 40));
    assert.equal(early, false, 'a later call waits for 14,400 bytes more too');
    res.write(all.subarray(28_001, 30_001));
    // Well inside the 6 s a call may wait: it is the bytes that answer it, not the clock.
    const two = await Promise.race([second, new Promise<never>((_, no) => setTimeout(() => no(new Error('still waiting')), 1_000).unref())]);
    assert.deepEqual([two.body.end, two.audio.length], [false, 15_600]);
    res.write(all.subarray(30_001, 70_001));
    got.push(two.audio);
    at += two.audio.length;

    res.end(all.subarray(70_001));
    for (let end = false; !end;) {
      const next = await call(w.deps(), id, at);
      assert.equal(next.body.ok, true);
      assert.equal(next.audio.length % 2, 0);
      got.push(next.audio);
      at += next.audio.length;
      end = next.body.end!;
    }
    assert.ok(Buffer.concat(got).equals(all.subarray(0, 150_000)), 'the odd last byte is half a sample');
    assert.equal(p.calls.length, 1);
    const sent = new URL(p.calls[0].path, p.url);
    assert.equal(sent.pathname, '/v2/speak');
    assert.deepEqual(Object.fromEntries(sent.searchParams), { model: 'flux-rohan-en', encoding: 'linear16', sample_rate: '24000', container: 'none', expressivity: '1', mip_opt_out: 'true' });
    assert.equal(p.calls[0].headers.authorization, 'Token test-key');
    assert.deepEqual(JSON.parse(p.calls[0].body), { text: SENTENCE });
    await until(() => w.logged.length === 1);
    const line = w.logged[0];
    assert.deepEqual([line.kind, line.session, line.chars, line.voice, line.ok, line.seconds], ['voice', SESSION, SENTENCE.length, 'flux-rohan-en', true, 3.13]);
    assert.ok(typeof line.first === 'number' && typeof line.ms === 'number');
    assert.ok(!JSON.stringify(w.logged).includes('kettle'));
  });

  it('makes the pieces longer once the phone has sound in hand', async () => {
    const p = await provider();
    const w = world(p.url);
    const id = freshId();
    const first = call(w.deps(), id);
    await until(() => p.calls.length === 1);
    const res = p.calls[0].res;
    res.writeHead(200);
    let written = 0;
    const write = (upTo: number): void => { res.write(sound(upTo - written, written)); written = upTo; };
    write(57_600);
    let at = (await first).audio.length;
    while (at < 57_600) at += (await call(w.deps(), id, at)).audio.length;
    for (const [from, least] of [[57_600, 24_000], [144_000, 48_000]]) {
      if (at < from) { write(from); while (at < from) at += (await call(w.deps(), id, at)).audio.length; }
      const next = call(w.deps(), id, at);
      let answered = false;
      void next.then(() => { answered = true; });
      write(at + least - 2);
      await new Promise((done) => setTimeout(done, 60));
      assert.equal(answered, false, 'at ' + at + ' it waits for ' + least);
      write(at + least);
      const got = await next;
      assert.equal(got.audio.length, least);
      at += least;
    }
    res.end();
  });

  it('keeps one connection open for the next sentence, and only for a while', async () => {
    const p = await provider((c) => { c.res.writeHead(200); c.res.end(sound(10)); });
    const w = world(p.url, { limits: { nudgeMs: 20, warmMs: 250 } });
    warmVoice(w.deps());
    await until(() => p.nudges.length >= 3);
    assert.equal((await call(w.deps(), freshId())).audio.length, 10);
    const then = p.nudges.length;
    await until(() => p.nudges.length >= then + 3);
    assert.equal((await call(w.deps(), freshId())).audio.length, 10);
    const sockets = new Set([...p.nudges, ...p.calls].map((c) => c.socket));
    assert.equal(sockets.size, 1, 'every nudge and every making on one connection');
    assert.equal(p.nudges[0].path, '/v2/speak');
    await new Promise((done) => setTimeout(done, 350));
    const after = p.nudges.length;
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(p.nudges.length, after, 'it stops when nobody has asked for a while');
  });

  it('sends no nudge beside a making, nor without a key', async () => {
    const p = await provider();
    const w = world(p.url, { limits: { nudgeMs: 10 } });
    const first = call(w.deps(), freshId());
    await until(() => p.calls.length === 1);
    await new Promise((done) => setTimeout(done, 60));
    assert.equal(p.nudges.length, 0);
    p.calls[0].res.writeHead(200);
    p.calls[0].res.end(sound(10));
    await first;
    await until(() => p.nudges.length > 0);
    coolVoice();
    const held = p.nudges.length;
    warmVoice(world(p.url, { limits: { nudgeMs: 60_000 } }).deps());
    await until(() => p.nudges.length > held);
    coolVoice();
    const before = p.nudges.length;
    warmVoice(world(p.url, { key: async () => undefined, limits: { nudgeMs: 10 } }).deps());
    await new Promise((done) => setTimeout(done, 60));
    assert.equal(p.nudges.length, before);
  });

  it('gives the same bytes to a repeated call, though more has come since, and makes once', async () => {
    const p = await provider();
    const w = world(p.url);
    const id = freshId();
    const both = [call(w.deps(), id), call(w.deps(), id)];
    await until(() => p.calls.length === 1);
    p.calls[0].res.writeHead(200);
    p.calls[0].res.write(sound(20_000));
    const [a, b] = await Promise.all(both);
    assert.ok(a.audio.equals(b.audio));
    p.calls[0].res.end(sound(30_000, 20_000));
    await until(() => w.logged.length === 1);
    const again = await call(w.deps(), id);
    assert.deepEqual([again.audio.length, again.body.end], [a.audio.length, a.body.end]);
    assert.ok(again.audio.equals(a.audio));
    const rest = await call(w.deps(), id, a.audio.length);
    assert.deepEqual([rest.audio.length, rest.body.end], [50_000 - a.audio.length, true]);
    assert.equal(p.calls.length, 1);
  });

  it('answers empty when a wait runs out, and the same call later gets the audio', async () => {
    const p = await provider();
    const w = world(p.url, { limits: { waitMs: 30 } });
    const id = freshId();
    const empty = await call(w.deps(), id);
    assert.deepEqual([empty.body.ok, empty.body.audio, empty.body.end], [true, '', false]);
    await until(() => p.calls.length === 1);
    p.calls[0].res.writeHead(200);
    p.calls[0].res.end(sound(1_000));
    await until(() => w.logged.length === 1);
    const later = await call(w.deps(), id);
    assert.deepEqual([later.audio.length, later.body.end], [1_000, true]);
  });

  it('says ok false with no key, without asking the provider', async () => {
    const p = await provider();
    const w = world(p.url, { key: async () => undefined });
    assert.deepEqual((await call(w.deps(), freshId())).body, { ok: false });
    assert.equal(p.calls.length, 0);
    assert.deepEqual([w.logged.length, w.logged[0].ok], [1, false]);
  });

  it('says ok false for a provider error and keeps the text out of the log', async () => {
    const p = await provider((c) => { c.res.writeHead(500); c.res.end('bad: ' + SENTENCE); });
    const w = world(p.url);
    assert.deepEqual((await call(w.deps(), freshId())).body, { ok: false });
    assert.deepEqual([w.logged.length, w.logged[0].ok, w.logged[0].seconds], [1, false, 0]);
    assert.ok(!JSON.stringify(w.logged).includes('kettle'));
  });

  it('serves what came before a failure, then ok false', async () => {
    const p = await provider();
    const w = world(p.url);
    const id = freshId();
    const first = call(w.deps(), id);
    await until(() => p.calls.length === 1);
    p.calls[0].res.writeHead(200);
    p.calls[0].res.write(sound(16_000));
    const one = await first;
    assert.equal(one.audio.length, 16_000);
    const more = call(w.deps(), id, 16_000);
    p.calls[0].res.write(sound(2_000, 16_000));
    await new Promise((done) => setTimeout(done, 40));
    p.calls[0].res.destroy();
    const two = await more;
    assert.deepEqual([two.body.ok, two.audio.length, two.body.end], [true, 2_000, false]);
    assert.ok(two.audio.equals(sound(2_000, 16_000)));
    assert.deepEqual((await call(w.deps(), id, 18_000)).body, { ok: false });
    assert.equal(w.logged[0].ok, false);
  });

  it('gives up on a provider with no first byte, and on one that takes too long', async () => {
    const p = await provider();
    const silent = world(p.url, { limits: { firstByteMs: 40 } });
    assert.deepEqual((await call(silent.deps(), freshId())).body, { ok: false });
    await until(() => p.calls[0].closed);
    const slow = world(p.url, { limits: { totalMs: 80 } });
    const first = call(slow.deps(), freshId());
    await until(() => p.calls.length === 2);
    p.calls[1].res.writeHead(200);
    p.calls[1].res.write(sound(100));
    const got = await first;
    assert.deepEqual([got.body.ok, got.audio.length, got.body.end], [true, 100, false]);
    await until(() => p.calls[1].closed);
  });

  it('keeps 8 makings at most, and a dropped one is stopped and unknown', async () => {
    const p = await provider((c) => { c.res.writeHead(200); c.res.write(sound(14_400)); });
    const w = world(p.url);
    const made = Array.from({ length: 9 }, freshId);
    for (const id of made) await call(w.deps(), id);
    await until(() => p.calls[0].closed);
    assert.equal(p.calls.filter((c) => c.closed).length, 1);
    assert.deepEqual((await call(w.deps(), made[0], 14_400)).body, { ok: false });
    assert.equal((await call(w.deps(), made[8])).audio.length, 14_400);
    assert.equal(p.calls.length, 9);
  });

  it('forgets a making after its last call', async () => {
    const p = await provider((c) => { c.res.writeHead(200); c.res.write(sound(14_400)); });
    const w = world(p.url, { limits: { forgetMs: 60 } });
    const id = freshId();
    await call(w.deps(), id);
    await until(() => p.calls[0].closed);
    assert.deepEqual((await call(w.deps(), id, 14_400)).body, { ok: false });
    assert.equal(w.logged.length, 1);
  });

  it('is for the operator only and takes only what it knows', async () => {
    const p = await provider();
    const w = world(p.url);
    const good = { session: SESSION, text: 'Yes.', id: freshId(), at: 0 };
    const status = async (body: unknown, role = 'operator', method = 'POST', rest = ['voice-live', 'voice']) =>
      (await handleLiveVoice(req(body), method, rest, role, w.deps())).status;
    assert.equal(await status(good, 'member'), 403);
    assert.equal(await status(good, 'operator', 'GET'), 405);
    assert.equal(await status(good, 'operator', 'POST', ['voice-live', 'voice', 'x']), 404);
    for (const bad of [
      'nope', 'null', { ...good, session: 'x' }, { ...good, session: undefined }, { ...good, text: '' }, { ...good, text: 'a'.repeat(601) }, { ...good, text: 5 },
      { ...good, id: 'short' }, { ...good, id: 'UPPER-case-id' }, { ...good, id: 'a'.repeat(65) }, { ...good, at: -2 }, { ...good, at: 3 }, { ...good, at: 1.5 }, { ...good, at: '0' }, { ...good, at: undefined },
    ]) assert.equal(await status(bad), 400, JSON.stringify(bad));
    assert.equal(p.calls.length, 0);
    assert.deepEqual((await call(w.deps(), freshId(), 2)).body, { ok: false }, 'an unknown id past the start');
    assert.equal(p.calls.length, 0);
  });

  it('picks the voice by script and by voice.json', async () => {
    const p = await provider((c) => { c.res.writeHead(200); c.res.end(sound(10)); });
    const w = world(p.url);
    const asked = async (text: string): Promise<[string | null, string | null]> => {
      assert.equal((await call(w.deps(), freshId(), 0, text)).body.ok, true);
      const q = new URL(p.calls[p.calls.length - 1].path, p.url).searchParams;
      return [q.get('model'), q.get('expressivity')];
    };
    assert.deepEqual(await asked('\u0928\u092e\u0938\u094d\u0924\u0947, \u0906\u092a \u0915\u0948\u0938\u0947 \u0939\u0948\u0902? OK'), ['flux-shreya-hi', null]);
    assert.deepEqual(await asked('\u0ca8\u0cae\u0cb8\u0ccd\u0c95\u0cbe\u0cb0, \u0cb9\u0cc7\u0c97\u0cbf\u0ca6\u0ccd\u0ca6\u0cc0\u0cb0\u0cbf?'), ['flux-manjunath-kn', null]);
    assert.deepEqual(await asked('Call \u0930\u093e\u092e when you reach the office.'), ['flux-rohan-en', '1']);
    assert.deepEqual(await asked('42.'), ['flux-rohan-en', '1']);
    const before = p.calls.length;
    assert.deepEqual((await call(w.deps(), freshId(), 0, '\u043f\u0440\u0438\u0432\u0435\u0442 \u043c\u0438\u0440')).body, { ok: false });
    assert.equal(p.calls.length, before);
    const file = join(w.dir, 'voice.json');
    writeFileSync(file, JSON.stringify({ voice: 'flux-asha-en', expressivity: -2 }));
    assert.deepEqual(await asked('Hello.'), ['flux-asha-en', '-2']);
    writeFileSync(file, JSON.stringify({ voice: 'flux-asha-en&x=1', expressivity: 3 }));
    assert.deepEqual(await asked('Hello.'), ['flux-rohan-en', '1']);
    writeFileSync(file, 'not json');
    assert.deepEqual(await asked('Hello.'), ['flux-rohan-en', '1']);
  });

  it('asks again when the kept connection had been closed', async () => {
    const used = new WeakSet<object>();
    const p = await provider((c) => {
      if (used.has(c.socket)) { c.socket.destroy(); return; }
      used.add(c.socket);
      c.res.writeHead(200);
      c.res.end(sound(10));
    });
    const w = world(p.url);
    assert.equal((await call(w.deps(), freshId())).audio.length, 10);
    assert.equal((await call(w.deps(), freshId())).audio.length, 10);
    assert.equal(p.calls.length, 3);
    assert.equal(p.calls[0].socket, p.calls[1].socket, 'the connection is kept');
  });

  it('writes its log line beside live mode\'s', async () => {
    const w = world('http://127.0.0.1:1');
    const deps = defaultVoiceDeps(w.dir);
    deps.log({ kind: 'voice', session: SESSION, ok: true });
    const line = JSON.parse(readFileSync(join(w.dir, 'log.jsonl'), 'utf8'));
    assert.deepEqual([line.kind, line.session, typeof line.at], ['voice', SESSION, 'string']);
  });

  it('is reached through the router', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-live-voice-router-'));
    const db = openLedger(join(dir, 'ledger.sqlite'));
    open.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
    const routeDeps: RouteDeps = {
      db, config: { port: 8787, inboxTopic: '-1001234567890_1040', sessionTtlHours: 168, pairingTtlMinutes: 10 }, repoRoot: '/repo',
      pairingCodesPath: join(dir, 'pairing-codes.json'), routeQueuePath: join(dir, 'route-queue.jsonl'),
      topicNamesPath: join(dir, 'topic-names.json'), answersDir: join(dir, 'answers'), filesDir: join(dir, 'files'),
    };
    const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
    const { token } = createSession(db, tenant.tenant_id, 168);
    const handle = createRouter(routeDeps);
    const post = (body: unknown) => handle({
      method: 'POST', pathname: '/api/v1/voice-live/voice', query: new URLSearchParams(),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)),
    });
    // A script with no voice: the whole way through the real deps, with no key read and nothing asked outside.
    const none = await post({ session: SESSION, text: '\u043f\u0440\u0438\u0432\u0435\u0442', id: freshId(), at: 0 });
    assert.deepEqual([none.status, none.body], [200, { ok: false }]);
    assert.equal((await post({ session: SESSION, text: 'Yes.', id: 'no', at: 0 })).status, 400);
    assert.ok(!existsSync(join(dir, 'live-mode', 'log.jsonl')), 'nothing was made');

    // A hands-free call warms the voice on its way to live mode. No key here, so nothing is asked outside.
    delete process.env.DEEPGRAM_API_KEY;
    const timing = (body: string, method = 'POST') => handle({
      method, pathname: '/api/v1/voice-live/timing', query: new URLSearchParams(),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: Buffer.from(body),
    });
    await timing('{"session":"live-test-voice","hands_free":false}');
    await timing('{"session":"live-test-voice","hands_free":true}', 'GET');
    assert.equal(voiceWarmUntil(), 0);
    for (const body of ['{"session":"live-test-voice","hands_free":true}', '{"session":"live-test-voice","hands_free": true}']) {
      coolVoice();
      assert.equal((await timing(body)).status, 200, 'live mode still has the call');
      assert.ok(voiceWarmUntil() > Date.now() + 50_000);
    }
  });

  it('says rupees as a word, not as the letters before the amount', async () => {
    const at = await provider((c) => c.res.end(sound(1000)));
    const w = world(at.url);
    const said = async (text: string) => {
      assert.equal((await call(w.deps(), freshId(), 0, text)).body.ok, true);
      return (JSON.parse(at.calls.at(-1)!.body) as { text: string }).text;
    };
    assert.equal(await said('You paid Rs. 1,26,237 today, then Rs 500, and Rs.3.5 lakh or INR 2 cr more.'),
      'You paid 1,26,237 rupees today, then 500 rupees, and 3.5 lakh rupees or 2 crore rupees more.');
    assert.equal(await said('The hours 5 to 6 suit Dr. Rao; the Rs column is empty, ₹45 is not.'),
      'The hours 5 to 6 suit Dr. Rao; the Rs column is empty, ₹45 is not.');
    assert.equal(w.logged.at(-2)!.chars, 'You paid Rs. 1,26,237 today, then Rs 500, and Rs.3.5 lakh or INR 2 cr more.'.length);
  });
});
