import { after, afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sharedLimitsCommand } from '../src/commands/shared-limits.js';
import { runSharedLimitsCheck } from '../src/lib/maintenance/jobs/shared-limits-check.js';
import { claimModelSlot, effectiveCap, readModelConcurrency, releaseModelSlotAsync, setOperatorCaps, type ModelSlotClaim } from '../src/lib/model-concurrency.js';
import { newRound, settingChanges, syncOnce } from '../src/lib/shared-limits/exchange.js';
import { createLimitsOwner, type LimitsOwner } from '../src/lib/shared-limits/owner.js';
import { API_PREFIX, cliOfTag, readView, sharedPath } from '../src/lib/shared-limits/store.js';
import { subscriptionIds } from '../src/lib/subscription-id.js';

const realHome = process.env.PA_HOME;
const servers: Server[] = [];
afterEach(() => { if (realHome === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = realHome; });
after(() => { for (const s of servers) { s.close(); s.closeAllConnections(); } });

const read = (p: string) => JSON.parse(readFileSync(p, 'utf8')) as any;
const iso = (ms: number) => new Date(ms).toISOString();

interface Owner { url: string; get: () => LimitsOwner; restart: (flush?: boolean) => void; down: boolean }
/** The owner behind a real HTTP server, as the app server mounts it. */
async function serveOwner(home: string): Promise<Owner> {
  let owner = createLimitsOwner(home);
  const o: Owner = { url: '', down: false, get: () => owner, restart: (flush = true) => { if (flush) owner.flush(); owner = createLimitsOwner(home); } };
  const server = createServer((req, res) => {
    if (o.down) { req.socket.destroy(); return; }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const out = owner.handle((req.url ?? '').slice(API_PREFIX.length), req.headers.authorization, raw);
      res.writeHead(out?.status ?? 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out?.body ?? {}));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  o.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return o;
}

function machine(root: string, name: string, profile: string, subs: Record<string, string>) {
  const home = join(root, name);
  mkdirSync(join(home, 'quota-state'), { recursive: true });
  mkdirSync(join(home, 'shared-limits'), { recursive: true });
  writeFileSync(join(home, 'config.yaml'), `workers:\n  - name: claude\n  - name: devin\n  - name: codex\nprofile:\n  name: ${profile}\n`);
  writeFileSync(sharedPath(home, 'accounts'), JSON.stringify({ at: Date.now(), subs }));
  writeFileSync(join(home, 'rate-limit-state.json'), '{}');
  let mem = newRound();
  const sync = async () => { process.env.PA_HOME = home; return syncOnce(home, mem); };
  const rests = (state?: unknown) => {
    const p = join(home, 'rate-limit-state.json');
    if (state) writeFileSync(p, JSON.stringify(state));
    return read(p);
  };
  const quota = (cli: string, at: number, usedPct: number) => writeFileSync(join(home, 'quota-state', cli + '.json'), JSON.stringify({
    schemaVersion: 1, worker: cli, at: iso(at), source: 'provider-api', headroom: 0.5, confidence: 'measured',
    windows: [{ minutes: 10080, label: 'seven_day', usedPct, resetsAt: null }],
  }));
  const prefs = (v?: unknown) => {
    if (v) writeFileSync(join(home, 'model-prefs.json'), JSON.stringify(v));
    return read(join(home, 'model-prefs.json')) as { cli: Record<string, boolean>; model: Record<string, boolean> };
  };
  return { home, sync, rests, quota, prefs, restart: () => { mem = newRound(); } };
}

async function pair(winSubs: Record<string, string> = { claude: 'A', devin: 'OTHER' }) {
  const root = mkdtempSync(join(tmpdir(), 'pa-shared-limits-'));
  const mac = machine(root, 'mac', 'work', { claude: 'A', devin: 'B' });
  const win = machine(root, 'win', 'personal', winSubs);
  const owner = await serveOwner(mac.home);
  for (const m of [mac, win]) {
    const name = m === mac ? 'mac' : 'win';
    const out = join(root, name + '.link');
    assert.equal(sharedLimitsCommand(['add', name, '--url', owner.url, '--out', out], mac.home, () => undefined), 0);
    assert.equal(sharedLimitsCommand(['join', out], m.home, () => undefined), 0);
  }
  const both = async (rounds = 2) => { for (let i = 0; i < rounds; i++) { await mac.sync(); await win.sync(); } };
  return { root, mac, win, owner, both };
}

const rest = (classification: string, now: number) => ({
  cooldown_until: iso(now + 3_600_000), last_event: iso(now - 1000), reason: 'raw provider text', classification,
});

describe('shared limits: usage', () => {
  it('shares usage and limits for the same subscription only, and lifts a rest when its owner does', async () => {
    const { mac, win, both, owner } = await pair();
    const now = Date.now();
    mac.quota('claude', now - 60_000, 80);
    mac.quota('devin', now - 60_000, 90);
    win.quota('claude', now - 600_000, 20);
    mac.rests({ claude: rest('usage-limit-session', now), devin: rest('account-exhausted', now), 'claude::x': rest('quota-per-minute', now) });
    await both();

    assert.equal(read(join(win.home, 'quota-state', 'claude.json')).windows[0].usedPct, 80);
    assert.ok(!existsSync(join(win.home, 'quota-state', 'devin.json')));
    assert.deepEqual(Object.keys(win.rests()), ['claude']);
    assert.equal(win.rests().claude.shared_from, 'mac');
    const peer = readView(win.home)!.peers[0];
    assert.deepEqual([peer.profile, peer.same, peer.different], ['work', ['claude'], ['devin']]);
    // Not echoed back as the second computer's own; no provider text or fingerprint handed on.
    assert.equal(mac.rests().claude.shared_from, undefined);
    assert.ok(!readFileSync(sharedPath(win.home, 'view'), 'utf8').includes('raw provider'));
    owner.get().flush();
    assert.ok(!readFileSync(sharedPath(mac.home, 'memory'), 'utf8').includes('raw provider'));

    mac.rests({ });
    await both();
    assert.deepEqual(win.rests(), {});
  });

  it('does not put back a rest that was lifted here', async () => {
    const { mac, win, both } = await pair();
    mac.rests({ claude: rest('quota-exhausted', Date.now()) });
    await both();
    assert.ok(win.rests().claude);
    writeFileSync(join(win.home, 'rate-limit-state.json'), '{ }');
    win.restart(); // everything is applied again
    await both();
    assert.equal(win.rests().claude, undefined);
  });

  it('takes over a limit learned from a later refusal, never over an operator limit', async () => {
    const { mac, win, both } = await pair();
    const now = Date.now();
    const learned = (cap: number) => ({ cap, source: 'learned', lastRateLimitedAtMs: now - 1000, lastRaiseAtMs: null, successSinceDrop: 0, events: 1 });
    writeFileSync(join(mac.home, 'model-concurrency.json'), JSON.stringify({ version: 1, savedAtMs: now, groups: { 'claude-x': learned(1) } }));
    await both();
    assert.equal(effectiveCap(await readModelConcurrency(win.home), 'claude-x'), 1);
    await setOperatorCaps({ 'claude-x': 4 }, win.home);
    await both();
    assert.equal(effectiveCap(await readModelConcurrency(win.home), 'claude-x'), 4);
  });
});

describe('shared limits: workers', () => {
  it('matches a tag to the longest assistant name', () => {
    assert.equal(cliOfTag('claude-opus', ['claude', 'aclaude']), 'claude');
    assert.equal(cliOfTag('aclaude-opus', ['claude', 'aclaude']), 'aclaude');
    assert.equal(cliOfTag('grok-4', ['claude']), undefined);
  });

  const take = (m: { home: string }, tag: string, waitMs = 300) => claimModelSlot(tag, { home: m.home, waitMs });

  it('ten means ten, however many ask on both computers at once', async () => {
    const { mac, win, both } = await pair();
    await setOperatorCaps({ 'claude-x': 10 }, mac.home);
    await setOperatorCaps({ 'claude-x': 10 }, win.home);
    await both();
    // No exchange in between: only the question before each start can keep the total right.
    const got = await Promise.all(Array.from({ length: 24 }, (_, i) => take(i % 2 ? mac : win, 'claude-x', 6000)));
    const held = got.filter((c): c is ModelSlotClaim => c !== null);
    assert.equal(held.length, 10);
    assert.ok(held.some((c) => c.dir.startsWith(mac.home)) || held.some((c) => c.dir.startsWith(win.home)));

    // A place freed on one computer is free for the other after its next exchange.
    const freed = held.find((c) => c.dir.startsWith(mac.home)) ? mac : win;
    const other = freed === mac ? win : mac;
    await releaseModelSlotAsync(held.find((c) => c.dir.startsWith(freed.home))!);
    await freed.sync();
    assert.ok(await take(other, 'claude-x', 3000));
    assert.equal(await take(freed, 'claude-x'), null);
  });

  it('separate subscriptions keep their own limit', async () => {
    const { mac, win, both } = await pair();
    await setOperatorCaps({ 'devin-x': 1 }, mac.home);
    await setOperatorCaps({ 'devin-x': 1 }, win.home);
    await both();
    assert.ok(await take(mac, 'devin-x'));
    await both();
    assert.ok(await take(win, 'devin-x'));
  });

  it('an owner that does not answer: the last numbers heard decide, and work goes on', async () => {
    const { mac, win, both, owner } = await pair();
    await setOperatorCaps({ 'claude-x': 2 }, mac.home);
    await setOperatorCaps({ 'claude-x': 2 }, win.home);
    await both();
    assert.ok(await take(mac, 'claude-x'));
    await both();
    owner.down = true;
    await assert.rejects(win.sync());
    const since = readView(win.home)!.down_since;
    assert.ok(since);
    await assert.rejects(win.sync());
    assert.equal(readView(win.home)!.down_since, since, 'the first failure is what is remembered');
    assert.ok(await take(win, 'claude-x'));
    assert.equal(await take(win, 'claude-x'), null);
    // Silent for longer than five minutes: its runs no longer count.
    const view = read(sharedPath(win.home, 'view'));
    view.peers[0].at -= 6 * 60_000;
    writeFileSync(sharedPath(win.home, 'view'), JSON.stringify(view));
    assert.ok(await take(win, 'claude-x'));

    owner.down = false;
    await win.sync();
    assert.equal(readView(win.home)!.down_since, null);
  });

  it('an older count never hides a newer one', async () => {
    const { mac, win, both, owner } = await pair();
    await both();
    const cred = (m: { home: string }) => { const l = read(sharedPath(m.home, 'link')); return `Bearer ${l.machine}:${l.key}`; };
    const ask = (m: { home: string }, at: number, holding: number) =>
      (owner.get().handle('claim', cred(m), JSON.stringify({ at, cli: 'claude', tag: 'claude-y', holding, cap: 3 }))!.body as { granted: boolean }).granted;
    const now = Date.now();
    assert.ok(ask(win, now + 10, 2));
    assert.ok(ask(win, now + 5, 1), 'sent earlier, arrived later');
    assert.equal(ask(mac, now, 2), false);
    assert.ok(ask(mac, now, 1));
  });
});

describe('shared limits: the owner', () => {
  it('carries on after a restart', async () => {
    const { mac, win, both, owner } = await pair();
    mac.prefs({ cli: { codex: false }, model: {} });
    win.prefs({ cli: { codex: false }, model: {} });
    await setOperatorCaps({ 'claude-x': 1 }, mac.home);
    await both(3);
    assert.ok(await claimModelSlot('claude-x', { home: mac.home, waitMs: 300 }));
    await mac.sync();
    owner.restart();
    assert.equal(await claimModelSlot('claude-x', { home: win.home, waitMs: 300 }), null);
    await both();
    assert.equal(win.prefs().cli.codex, false);
  });

  it('remembers a place granted just before it was cut off', async () => {
    const { mac, win, both, owner } = await pair();
    await setOperatorCaps({ 'claude-x': 1 }, mac.home);
    await setOperatorCaps({ 'claude-x': 1 }, win.home);
    await both(3);
    owner.get().flush();
    assert.ok(await claimModelSlot('claude-x', { home: mac.home, waitMs: 300 }));
    owner.restart(false); // no exchange since, and no time to save
    assert.equal(await claimModelSlot('claude-x', { home: win.home, waitMs: 300 }), null);
  });

  it('answers only computers it knows, and nobody when it is not an owner', async () => {
    const { mac, win, owner } = await pair();
    const l = read(sharedPath(win.home, 'link'));
    const status = (auth: string | undefined, raw = '{"at":1,"usage":{"hash":"x"},"settings":null}') => owner.get().handle('sync', auth, raw)?.status;
    assert.equal(status(`Bearer win:${l.key}`), 200);
    assert.equal(status(`Bearer mac:${l.key}`), 401);
    assert.equal(status(`Bearer toString:${l.key}`), 401);
    assert.equal(status(undefined), 401);
    assert.equal(status(`Bearer win:${l.key}`, 'nope'), 400);
    assert.equal(sharedLimitsCommand(['remove', 'win'], mac.home, () => undefined), 0);
    assert.equal(status(`Bearer win:${l.key}`), 401);
    assert.equal(createLimitsOwner(win.home).handle('sync', undefined, '{}'), null);
    assert.ok(!readFileSync(sharedPath(mac.home, 'owner'), 'utf8').includes(l.key));
    if (process.platform !== 'win32') assert.equal(statSync(sharedPath(win.home, 'link')).mode & 0o777, 0o600);
  });

  it('a computer that is not linked shares nothing and waits for nobody', async () => {
    const home = machine(mkdtempSync(join(tmpdir(), 'pa-shared-limits-')), 'solo', 'solo', { claude: 'A' });
    assert.equal(await home.sync(), false);
    assert.ok(await claimModelSlot('claude-x', { home: home.home, waitMs: 300 }));
    assert.deepEqual((await runSharedLimitsCheck({ home: home.home })).detail, { skipped: 'not-linked' });
  });
});

describe('shared limits: Models-page choices', () => {
  it('two computers end with the same switches and worker limits, and a change on either travels', async () => {
    const { mac, win, both } = await pair();
    mac.prefs({ cli: { codex: false }, model: { 'claude/a': true } });
    win.prefs({ cli: { codex: false }, model: { 'claude/a': true, 'claude/b': false } });
    await setOperatorCaps({ 'claude-a': 10 }, mac.home);
    await both(3);
    assert.deepEqual(mac.prefs(), win.prefs());
    assert.equal(win.prefs().model['claude/b'], false);
    assert.equal(effectiveCap(await readModelConcurrency(win.home), 'claude-a'), 10);

    win.prefs({ ...win.prefs(), cli: { codex: true } });
    await setOperatorCaps({ 'claude-a': null }, win.home);
    await win.sync();
    await mac.sync();
    assert.equal(mac.prefs().cli.codex, true);
    assert.equal((await readModelConcurrency(mac.home)).groups['claude-a'], undefined);
  });

  it('a lost or unreadable file never wipes the choices of the others', async () => {
    const { mac, win, both } = await pair();
    mac.prefs({ cli: { codex: false }, model: { 'claude/a': false } });
    await setOperatorCaps({ 'claude-a': 7 }, mac.home);
    await both(3);
    writeFileSync(join(win.home, 'model-prefs.json'), '{ half');
    await both();
    assert.equal(mac.prefs().model['claude/a'], false);
    writeFileSync(join(win.home, 'model-prefs.json'), JSON.stringify(mac.prefs()));
    const { rmSync } = await import('node:fs');
    rmSync(join(win.home, 'model-prefs.json'));
    rmSync(join(win.home, 'model-concurrency.json'));
    await both();
    assert.deepEqual(win.prefs(), mac.prefs());
    assert.equal(effectiveCap(await readModelConcurrency(win.home), 'claude-a'), 7);
    assert.equal(effectiveCap(await readModelConcurrency(mac.home), 'claude-a'), 7);
  });

  it('holds back switches that would leave a computer with no assistant to start, and says so once a day', async () => {
    const { mac, win, both } = await pair();
    writeFileSync(join(win.home, 'config.yaml'), 'workers:\n  - name: codex\n  - name: claude\n    manual_only: true\nprofile:\n  name: personal\n');
    mac.prefs({ cli: { codex: false }, model: { 'claude/a': false } });
    win.prefs({ cli: { codex: true }, model: {} });
    await mac.sync(); await mac.sync();
    await both();
    assert.equal(win.prefs().cli.codex, true);
    assert.equal(win.prefs().model['claude/a'], false);
    assert.equal(mac.prefs().cli.codex, false, 'the held switch is not sent back as a change');
    const pages: Array<{ subject: string; dedupKey: string }> = [];
    const pageFn = ((p: { subject: string; dedupKey: string }) => { pages.push(p); return true; }) as never;
    await runSharedLimitsCheck({ home: win.home, pageFn, subscriptionsFn: () => ({}) });
    assert.match(pages[0].subject, /held back on win/);
    pages.length = 0;
    await runSharedLimitsCheck({ home: win.home, pageFn, nowMs: Date.now() + 2 * 3_600_000, subscriptionsFn: () => ({ claude: 'NEW' }) });
    assert.ok(pages.some((p) => /out of touch on win/.test(p.subject)));
    assert.equal(read(sharedPath(win.home, 'accounts')).subs.claude, 'NEW');
  });

  it('a removed limit is a change; an unchanged one is not', () => {
    assert.deepEqual(settingChanges({ 'cli:a': true }, { 'cli:a': true, 'cap:x': 4 }), { 'cap:x': null });
    assert.deepEqual(settingChanges({ 'cli:a': true }, { 'cli:a': false, 'cap:x': null }), { 'cli:a': true });
  });
});

describe('subscription fingerprints', () => {
  it('match for one account, differ for two, never carry the account, and stay silent when unknown', () => {
    const home = (id: string) => {
      const h = mkdtempSync(join(tmpdir(), 'pa-subs-'));
      writeFileSync(join(h, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: id, organizationUuid: 'org' } }));
      return h;
    };
    const ids = (h: string) => subscriptionIds(['claude', 'devin', 'opencode', 'deepseek'],
      { home: h, env: { DEEPSEEK_API_KEY: 'key-1' }, devinStatus: () => 'User ID:  u|1\n  Team ID:  t1\n' });
    const a = ids(home('acct-1'));
    assert.deepEqual(a, ids(home('acct-1')));
    assert.notEqual(a.claude, ids(home('acct-2')).claude);
    assert.deepEqual(Object.keys(a).sort(), ['claude', 'deepseek', 'devin']);
    assert.ok(!/acct|key-1|u\|1/.test(JSON.stringify(a)));
  });
});
