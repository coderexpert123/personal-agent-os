// Upkeep notices from a family install: the wire body, the operator's card, the
// sender's flush loop, and the whole path across two temp homes (real send,
// ingest, fence and card arm; only the card door is stubbed).
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile, utimes, symlink, lstat, rm } from 'fs/promises';
import { execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { _resetBusQueueForTest, listBusMessages } from '../src/lib/bus-queue.js';
import { resetTenantRoleCacheForTest } from '../src/lib/voice-inbox-ledger.js';
import { FAKE_SLACK_BOT_SHORT } from './support/fake-secrets.js';

// A non-literal specifier: the red run fails at run time, not in tsc.
const UPKEEP_SPEC = '../src/lib/bus-upkeep.js';
const upkeep = async (): Promise<any> => await import(UPKEEP_SPEC);
const ingest = async (): Promise<any> => await import('../src/lib/bus-ingest.js');
const deliver = async (): Promise<any> => await import('../src/lib/bus-deliver.js');

const NOW = Date.parse('2026-12-28T10:05:00.000Z');
const TS = '2026-12-28T10:05:00.000Z';
const ID = 'bus-0123456789ab';
const MIN = 60_000;
const DAY = 86_400_000;

let family: string;
let operator: string;
beforeEach(async () => {
  operator = await createTempPaHome();
  family = await createTempPaHome();
  _resetBusQueueForTest();
  resetTenantRoleCacheForTest();
});
afterEach(async () => {
  _resetBusQueueForTest();
  await cleanup(family);
  await cleanup(operator);
});

const familyList = (dest = true) => ({
  version: 2,
  machines: {
    member2: { profile: 'member2', self: true },
    win: { profile: 'personal', transport: 'local', paHome: operator, accepts: 'receipts', ...(dest ? { upkeep: 'send' } : {}) },
  },
});
const operatorList = () => ({
  version: 2,
  machines: {
    win: { profile: 'personal', self: true },
    member2: { profile: 'member2', transport: 'local', paHome: family, accepts: 'upkeep' },
  },
});

async function setup(dest = true): Promise<void> {
  for (const [home, list] of [[family, familyList(dest)], [operator, operatorList()]] as const) {
    await mkdir(join(home, 'bus'), { recursive: true });
    await writeFile(join(home, 'bus', 'machines.json'), JSON.stringify(list), 'utf8');
  }
  await mkdir(join(operator, 'voice-inbox', 'lane-threads'), { recursive: true });
  await writeFile(join(operator, 'voice-inbox', 'lane-threads', '0_5.json'), '{}', 'utf8');
}

const stored = (over: Record<string, unknown> = {}) => ({
  v: 1, id: ID, ts: TS, skill: 'pa-notify', title: 'Upkeep hand-over test', text: 'Harmless test. Nothing to do.',
  full: { title: 'Upkeep hand-over test', text: 'Harmless test. Nothing to do.' },
  attempts: 0, nextAt: null, outcome: null, ...over,
});
const folder = () => join(family, 'bus', 'upkeep');
async function put(doc: Record<string, unknown> = stored()): Promise<void> {
  await mkdir(folder(), { recursive: true });
  await writeFile(join(folder(), `${doc.id}.json`), JSON.stringify(doc), { mode: 0o600 });
}
const read = async (...p: string[]): Promise<any> => JSON.parse(await readFile(join(folder(), ...p), 'utf8'));
async function logRows(home: string): Promise<any[]> {
  await new Promise((r) => setTimeout(r, 100));
  try {
    return (await readFile(join(home, 'app.log.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
const errors = async () => (await logRows(family)).filter((r) => r.level === 'error' && /upkeep/.test(r.message));

const deps = (nowMs: number, over: Record<string, unknown> = {}): any => ({
  nowFn: () => nowMs,
  notifyFn: async () => ({ sent: true, suppressed: false }),
  doorLaneFn: () => 'lane:0_5',
  ...over,
});

/** One ingest pass of one install. */
async function pass(home: string, nowMs: number): Promise<any> {
  process.env.PA_HOME = home;
  return await (await ingest()).runBusIngest({ now: nowMs, everyMs: 30_000 }, deps(nowMs));
}

/** The operator's card sweep; returns what reached the card door. */
async function sweep(result: any = { delivered: true, channel: 'pwa', taskId: 'vi-aaaaaaaaaaaa' }): Promise<any[]> {
  process.env.PA_HOME = operator;
  const calls: any[] = [];
  await (await deliver()).runBusDeliver({ now: NOW, everyMs: 30_000 }, {
    loadConfigFn: async () => ({}),
    deliverOutputFn: async (input: any) => { calls.push(input); return result; },
    notifyFn: async () => ({ sent: true, suppressed: false }),
  } as any);
  return calls;
}

async function spooled(): Promise<any[]> {
  const dir = join(operator, 'bus', 'spool', 'member2');
  if (!existsSync(dir)) return [];
  const names = (await readdir(dir)).filter((n) => n.startsWith('bus-'));
  return Promise.all(names.map(async (n) => JSON.parse(await readFile(join(dir, n), 'utf8'))));
}

describe('upkeep wire body and card', () => {
  it('constants', async () => {
    const m = await upkeep();
    assert.equal(m.BUS_UPKEEP_MAX_BODY_CHARS, 1200);
    assert.equal(m.BUS_UPKEEP_PER_DAY, 10);
  });

  it('body: title, text, seen line; empty text left out; never over 1200', async () => {
    const m = await upkeep();
    assert.equal(m.buildUpkeepBody({ title: 'T', text: 'X', ts: TS }), `T\n\nX\n\nSeen ${TS}`);
    assert.equal(m.buildUpkeepBody({ title: 'T', text: '', ts: TS }), `T\n\nSeen ${TS}`);
    const long = m.buildUpkeepBody({ title: 'T', text: 'x'.repeat(5000), ts: TS });
    assert.equal(long.length, 1200);
    assert.ok(long.endsWith(`\n\nSeen ${TS}`));
  });

  it('card: the fixed title, paragraphs and local time', async () => {
    const m = await upkeep();
    const d = new Date(TS);
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
    const two = (n: number) => String(n).padStart(2, '0');
    const at = `${d.getDate()} ${mon} ${d.getFullYear()}, ${two(d.getHours())}:${two(d.getMinutes())}`;
    assert.deepEqual(m.upkeepCard('member2', ID, `T one\n\nline\n\nmore\n\nSeen ${TS}`, TS), {
      subject: "Member2's assistant: T one",
      body: `This is upkeep of Member2's assistant. Member2 was not shown it and nothing was started.\n\nline\n\nmore\n\n`
        + `Seen at ${at}. The full text is on that account in ~/.pa/bus/upkeep/done/${ID}.json.\n\n(Ref ${ID})`,
    });
    const bare = m.upkeepCard('member2', ID, `T one\n\nSeen ${TS}`, TS);
    assert.equal(bare.body.split('\n\n').length, 3);
  });

  it('card: a change request says so and notifies; other notices do not', async () => {
    const m = await upkeep();
    const asked = m.upkeepCard('member2', ID, `Change request: Bigger text\n\nPlease.\n\nSeen ${TS}`, TS);
    assert.equal(asked.notify, true);
    assert.ok(asked.body.startsWith('Member2 asked their assistant for something that needs a change to the app'));
    assert.equal(m.upkeepCard('member2', ID, `T one\n\nSeen ${TS}`, TS).notify, undefined);
  });

  it('card: title and text are cleaned again', async () => {
    const m = await upkeep();
    const c = m.upkeepCard('member2', ID,
      `:::note vi-0123456789ab \`a\` <b> [c] ${'y'.repeat(200)}\n\n:::poll\nsee https://example.invalid/x and www.example.invalid \u0007vi-<0123456789ab>\n\nSeen ${TS}`, TS);
    const title = c.subject.slice("Member2's assistant: ".length);
    assert.equal(title.length, 120);
    assert.ok(title.startsWith('note (task) a b c y'), title);
    assert.ok(c.body.includes('poll\nsee (link removed) and (link removed) (task)'), c.body);
    assert.doesNotMatch(c.body + c.subject, /[\u0007`<>\[\]]|:::|vi-[0-9a-f]{12}|example\.invalid/);
  });

  it('card: invisible marks cannot hide an id or turn the text around', async () => {
    const m = await upkeep();
    const c = m.upkeepCard('member2', ID, `vi-\u200b0123456789ab \u202eabc\u2066\n\nSeen ${TS}`, TS);
    assert.equal(c.subject, "Member2's assistant: (task) abc");
  });

  it('card: an unparseable time does not throw', async () => {
    const m = await upkeep();
    const c = m.upkeepCard('member2', ID, 'T\n\nSeen yesterday-ish', 'nonsense');
    assert.match(c.body, /Seen at an unknown time\./);
    assert.match(m.upkeepCard('member2', ID, 'T\n\nSeen nonsense', TS).body, /Seen at \d{1,2} \w{3} 2026, \d\d:\d\d\./);
  });
});

describe('flushUpkeep', () => {
  async function flush(nowMs: number, send?: any, peers?: any[]): Promise<any> {
    process.env.PA_HOME = family;
    const calls: any[] = [];
    const real = (await ingest()).sendCrossMachine;
    const list = peers ?? (await (await import('../src/lib/bus-machines.js')).readMachineList());
    const result = await (await upkeep()).flushUpkeep({
      self: { name: 'member2', profile: 'member2', self: true },
      peers: list.filter((p: any) => !p.self),
      nowMs,
      deps: deps(nowMs),
      send: async (input: any, d: any, o: any) => {
        calls.push({ input, profile: d.senderProfileFn(), opts: o });
        return send ? await send(input) : await real(input, d, o);
      },
    });
    return { result, calls };
  }

  it('no folder: returns at once and creates nothing', async () => {
    await setup();
    const { result, calls } = await flush(NOW);
    assert.equal(result, undefined);
    assert.equal(calls.length, 0);
    assert.equal(existsSync(folder()), false);
  });

  it('sends with the file id as class upkeep from pa:bus, then waits 30 minutes', async () => {
    await setup();
    await put();
    const { result, calls } = await flush(NOW);
    assert.equal(result, 1);
    assert.deepEqual(calls[0].input, {
      to: 'win/lane:inbox', from: 'pa:bus', class: 'upkeep', id: ID,
      body: `Upkeep hand-over test\n\nHarmless test. Nothing to do.\n\nSeen ${TS}`,
    });
    assert.equal(calls[0].profile, 'member2');
    assert.deepEqual(calls[0].opts, { wait: false });
    const doc = await read(`${ID}.json`);
    assert.equal(doc.nextAt, new Date(NOW + 30 * MIN).toISOString());
    assert.equal(doc.attempts, 0);
    assert.deepEqual(doc.full, stored().full);
    // Windows has no POSIX modes: every writable file reads as 0o666 there.
    if (process.platform !== 'win32') assert.equal((await lstat(join(folder(), `${ID}.json`))).mode & 0o777, 0o600);
    assert.equal((await flush(NOW + 29 * MIN)).calls.length, 0);
    assert.equal((await errors()).length, 0);
    assert.equal((await flush(NOW + 30 * MIN)).calls.length, 1, 'no receipt: the same id goes again');
    assert.equal((await errors()).length, 1);
  });

  it('a missing link folder fails, backs off 60 s doubling to 1 h, and sends once it is back', async () => {
    await setup();
    await put();
    await rm(join(operator, 'bus', 'spool'), { recursive: true, force: true });
    await symlink(join(operator, 'nowhere'), join(operator, 'bus', 'spool'));
    let at = NOW;
    for (const wait of [1, 2, 4, 8, 16, 32, 60, 60]) {
      assert.equal((await flush(at)).result, 0);
      assert.equal((await read(`${ID}.json`)).nextAt, new Date(at + wait * MIN).toISOString());
      assert.equal((await flush(at + wait * MIN - 1)).calls.length, 0);
      at += wait * MIN;
    }
    assert.equal((await errors()).length, 8);
    await rm(join(operator, 'bus', 'spool'));
    assert.equal((await flush(at)).result, 1);
    assert.equal((await spooled()).length, 1);
    assert.equal((await read(`${ID}.json`)).attempts, 0);
  });

  it('no destination, or two: an error each time and nothing sent', async () => {
    await setup(false);
    await put();
    const two = [
      { name: 'win', profile: 'personal', self: false, upkeep: 'send' },
      { name: 'mac', profile: 'work', self: false, upkeep: 'send' },
    ];
    assert.equal((await flush(NOW)).calls.length, 0);
    assert.equal((await flush(NOW + MIN, undefined, two)).calls.length, 0);
    assert.equal((await errors()).length, 2);
    assert.ok(existsSync(join(folder(), `${ID}.json`)));
  });

  it('a secret in the text: sent again at once with the title withheld', async () => {
    await setup();
    await put(stored({ text: `token ${FAKE_SLACK_BOT_SHORT}` }));
    const { result, calls } = await flush(NOW);
    assert.equal(result, 1);
    assert.equal(calls.length, 2);
    const [env] = await spooled();
    assert.equal(env.id, ID);
    assert.equal(env.body, `An upkeep notice (text withheld)\n\nSeen ${TS}`);
    const kept = await read(`${ID}.json`);
    assert.equal(JSON.stringify(kept).includes(FAKE_SLACK_BOT_SHORT), false, 'the secret does not stay on disk');
    assert.deepEqual([kept.title, kept.text, kept.id], ['An upkeep notice (text withheld)', '', ID]);
  });

  it('an oversize answer is retried the same way', async () => {
    await setup();
    await put();
    let n = 0;
    const { calls } = await flush(NOW, async () => (n++ ? { ok: true, id: ID } : { ok: false, id: ID, code: 'oversize' }));
    assert.equal(calls.length, 2);
    assert.match(calls[1].input.body, /^An upkeep notice \(text withheld\)\n\nSeen /);
  });

  it('consumed, refused and expired receipts move the file to done; accepted waits', async () => {
    await setup();
    const { appendLedger } = await import('../src/lib/bus-acks.js');
    const ids = ['consumed', 'refused', 'expired', 'accepted'].map((state, i) => ({ state, id: `bus-00000000000${i}` }));
    process.env.PA_HOME = family;
    for (const { state, id } of ids) {
      await put(stored({ id }));
      await appendLedger({ id, dir: 'out', peer: 'win', state: state as any, reason: state === 'refused' ? 'rate-limited' : null });
    }
    const { calls } = await flush(NOW);
    assert.equal(calls.length, 0);
    assert.equal((await read('done', 'bus-000000000000.json')).outcome, 'delivered');
    assert.equal((await read('done', 'bus-000000000001.json')).outcome, 'refused: rate-limited');
    assert.equal((await read('done', 'bus-000000000002.json')).outcome, 'expired');
    assert.ok(existsSync(join(folder(), 'bus-000000000003.json')));
    assert.equal((await errors()).length, 2);
  });

  it('an unreadable file moves to done with an error; a planted link is left alone; old done files are deleted', async () => {
    await setup();
    await mkdir(join(folder(), 'done'), { recursive: true });
    await writeFile(join(folder(), `${ID}.json`), '{not json', 'utf8');
    await writeFile(join(operator, 'other.json'), JSON.stringify(stored({ id: 'bus-00000000000f' })), 'utf8');
    await symlink(join(operator, 'other.json'), join(folder(), 'bus-00000000000f.json'));
    const old = join(folder(), 'done', 'bus-00000000000a.json');
    const recent = join(folder(), 'done', 'bus-00000000000b.json');
    await writeFile(old, '{}');
    await writeFile(recent, '{}');
    await utimes(old, new Date(NOW - 8 * DAY), new Date(NOW - 8 * DAY));
    await utimes(recent, new Date(NOW - 6 * DAY), new Date(NOW - 6 * DAY));
    const { calls } = await flush(NOW);
    assert.equal(calls.length, 0);
    assert.ok(existsSync(join(folder(), 'done', `${ID}.json`)));
    assert.equal(existsSync(join(folder(), `${ID}.json`)), false);
    assert.equal(existsSync(old), false);
    assert.ok(existsSync(recent));
    assert.equal((await errors()).length, 1);
    await flush(NOW + MIN);
    assert.ok(existsSync(join(folder(), 'done', `${ID}.json`)), 'a just-moved file keeps its 7 days');
  });
});

describe('the whole path between two installs', () => {
  it('stored file -> send -> fence -> one card -> receipts -> done', async () => {
    await setup();
    await put();
    const sent = await pass(family, NOW);
    assert.equal(sent.detail.upkeep, 1);

    const got = await pass(operator, NOW + 1000);
    assert.equal(got.detail.accepted, 1);
    const calls = await sweep();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].subject, "Member2's assistant: Upkeep hand-over test");
    assert.match(calls[0].body, /^This is upkeep of Member2's assistant\./);
    assert.ok(calls[0].body.includes('Harmless test. Nothing to do.'));
    assert.equal(calls[0].opts.skillName, 'pa-bus-member');
    assert.equal(calls[0].opts.quiet, true);
    assert.deepEqual(calls[0].destination, { conversation: '0_5' });

    await pass(family, NOW + 2000);
    assert.ok(existsSync(join(folder(), `${ID}.json`)), 'accepted: waits for the read');
    await pass(operator, NOW + 3000);
    await pass(family, NOW + 4000);
    assert.equal((await read('done', `${ID}.json`)).outcome, 'delivered');
    assert.equal(existsSync(join(folder(), `${ID}.json`)), false);
  });

  it('a file stored by the card writer\'s own script reaches the operator\'s card', async () => {
    await setup();
    await mkdir(folder(), { recursive: true });
    const scripts = join(__dirname, '..', '..', '..', 'projects', 'voice-inbox', 'scripts');
    const code = 'import sys, json; sys.path.insert(0, sys.argv[1]); import machine_noise, upkeep_handover; '
      + 't = "Upkeep hand-over test"; row = machine_noise.upkeep("pa-notify", t); '
      + 'print(upkeep_handover.hand_over(sys.argv[2], skill="pa-notify", title=t, text="From the writer.", row=row)["id"])';
    const id = execFileSync(process.env.PA_TEST_PYTHON || 'python', ['-B', '-c', code, scripts, family], { encoding: 'utf8' }).trim();

    const now = Date.now();
    assert.equal((await pass(family, now)).detail.upkeep, 1);
    assert.equal((await pass(operator, now + 1000)).detail.accepted, 1);
    const calls = await sweep();
    assert.equal(calls[0].subject, "Member2's assistant: Upkeep hand-over test");
    assert.ok(calls[0].body.includes('From the writer.'));
    assert.match(calls[0].body, /Seen at \d{1,2} \w{3} \d{4}, \d\d:\d\d\./);
    await pass(operator, now + 2000);
    await pass(family, now + 3000);
    assert.equal((await read('done', `${id}.json`)).outcome, 'delivered');
  });

  it('a suppressed repeat card is marked read and the queue goes on', async () => {
    await setup();
    await put();
    await put(stored({ id: 'bus-0123456789ac', title: 'Second' }));
    await pass(family, NOW);
    await pass(operator, NOW + 1000);
    const calls = await sweep({ delivered: false, channel: 'pwa', reason: 'card-dedup-suppressed' });
    assert.equal(calls.length, 2);
    const queue = await listBusMessages('lane:0_5');
    assert.ok(queue.every((e) => (e.readBy ?? []).includes('pa:card')), JSON.stringify(queue));
  });

  it('the eleventh notice in a day is rate-limited and logged on the family side', async () => {
    await setup();
    for (let i = 0; i < 10; i++) await put(stored({ id: `bus-0000000001${String(i).padStart(2, '0')}` }));
    await pass(family, NOW);
    assert.equal((await pass(operator, NOW + 1000)).detail.accepted, 10);
    await put(stored({ id: 'bus-000000000200' }));
    await pass(family, NOW + 2000);
    assert.equal((await pass(operator, NOW + 3000)).detail.refused, 1);
    await pass(family, NOW + 4000);
    assert.equal((await read('done', 'bus-000000000200.json')).outcome, 'refused: rate-limited');
    assert.ok((await errors()).some((r) => r.message.includes('bus-000000000200')));
    await put(stored({ id: 'bus-000000000201' }));
    await pass(family, NOW + DAY + 2000);
    assert.equal((await pass(operator, NOW + DAY + 3000)).detail.accepted, 1);
  });

  it('a planted link in the spool is never followed', async () => {
    await setup();
    const dir = join(operator, 'bus', 'spool', 'member2');
    await mkdir(dir, { recursive: true });
    await writeFile(join(family, 'private'), 'private', 'utf8');
    await symlink(join(family, 'private'), join(dir, ID));
    const got = await pass(operator, NOW);
    assert.equal(got.detail.accepted + got.detail.refused, 0);
  });

  const envelope = (id: string, from = 'member2') => ({
    id, from: `${from}/pa:bus`, to: 'win/lane:inbox', ts: TS, hops: 0, reply_to: null,
    body: `From ${from}\n\nSeen ${TS}`, sender_profile: from, class: 'upkeep', kind: 'message',
  });
  async function drop(id: string, data: unknown, peer = 'member2'): Promise<void> {
    const dir = join(operator, 'bus', 'spool', peer);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, id), typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
  }

  it('the operator cannot send coordination to a parent: nothing reaches a folder that account reads', async () => {
    await setup();
    process.env.PA_HOME = operator;
    const send = async (cls: string) => (await ingest()).sendCrossMachine(
      { to: 'member2/lane:inbox', from: 'pa:bus', body: 'operator text', class: cls }, deps(NOW, { senderProfileFn: () => 'personal' }), { wait: false });
    assert.equal((await send('coordination')).code, 'class-denied');
    assert.equal((await send('upkeep')).code, 'class-denied', 'upkeep goes only to the peer marked for it');
    assert.equal(existsSync(join(family, 'bus', 'spool')), false);
  });

  it('a card refused for the words of its title: the held notice drops them and the queue goes on', async () => {
    await setup();
    await put(stored({ title: 'Release flow alarm: SAVEDPIN' }));
    await put(stored({ id: 'bus-0123456789ac', title: 'Second' }));
    await pass(family, NOW);
    await pass(operator, NOW + 1000);
    process.env.PA_HOME = operator;
    const shown: any[] = [];
    await (await deliver()).runBusDeliver({ now: NOW, everyMs: 30_000 }, {
      loadConfigFn: async () => ({}),
      deliverOutputFn: async (input: any) => {
        if (JSON.stringify(input).includes('SAVEDPIN')) return { delivered: false, channel: 'pwa', reason: 'card-failed' };
        shown.push(input);
        return { delivered: true, channel: 'pwa', taskId: 'vi-aaaaaaaaaaaa' };
      },
      notifyFn: async () => ({ sent: true, suppressed: false }),
    } as any);
    assert.deepEqual(shown.map((c) => c.subject),
      ["Member2's assistant: An upkeep notice (text withheld)", "Member2's assistant: Second"]);
    assert.ok((await listBusMessages('lane:0_5')).every((e) => (e.readBy ?? []).includes('pa:card')));
  });

  it('an id another peer already used is refused aloud, not swallowed as a repeat', async () => {
    await setup();
    const list = operatorList() as any;
    list.machines.member3 = { profile: 'member3', transport: 'local', paHome: join(operator, 'member3') };
    await writeFile(join(operator, 'bus', 'machines.json'), JSON.stringify(list), 'utf8');
    await drop(ID, envelope(ID, 'member3'), 'member3');
    assert.equal((await pass(operator, NOW)).detail.accepted, 1);
    await put();
    await pass(family, NOW + 1000);
    const got = await pass(operator, NOW + 2000);
    assert.deepEqual([got.detail.accepted, got.detail.refused], [0, 1]);
    await pass(family, NOW + 3000);
    assert.equal((await read('done', `${ID}.json`)).outcome, 'refused: bad-shape');
    assert.equal((await errors()).length, 1);
    const calls = await sweep();
    assert.deepEqual(calls.map((c) => c.subject), ["Member3's assistant: From member3"]);
  });

  it('deeply nested mail is refused, and its quarantine copy stays small', async () => {
    await setup();
    const nested = (n: number) => '['.repeat(n) + ']'.repeat(n);
    await drop('bus-00000000000a', nested(3000));
    await drop('bus-00000000000b', nested(30_000));
    assert.equal((await pass(operator, NOW)).detail.refused, 2);
    assert.deepEqual(await readdir(join(operator, 'bus', 'spool', 'member2')), []);
    for (const name of await readdir(join(operator, 'bus', 'quarantine'))) {
      assert.ok((await lstat(join(operator, 'bus', 'quarantine', name))).size < 65_536 + 1000, name);
    }
  });

  it('a flood of refused files: at most 500 a pass and 60 answered an hour', async () => {
    await setup();
    for (let i = 0; i < 600; i++) await drop(`bus-${i.toString(16).padStart(12, '0')}`, 'x');
    assert.equal((await pass(operator, NOW)).detail.refused, 500);
    assert.equal((await pass(operator, NOW + 1000)).detail.refused, 100);
    const ledger = (await readFile(join(operator, 'bus', 'ledger.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(ledger.length, 60);
    assert.equal((await readdir(join(family, 'bus', 'spool', 'win'))).length, 60);
  });

  it('a mailbox file swapped for a link or a pipe is not read', { skip: process.platform === 'win32', timeout: 10_000 }, async () => {
    const { readSpoolFile } = await ingest();
    await writeFile(join(family, 'plain'), '{}', 'utf8');
    await symlink(join(family, 'plain'), join(family, 'link'));
    execFileSync('mkfifo', [join(family, 'pipe')]);
    assert.equal(await readSpoolFile(join(family, 'plain')), '{}');
    await assert.rejects(readSpoolFile(join(family, 'link')));
    await assert.rejects(readSpoolFile(join(family, 'pipe')));
    await writeFile(join(family, 'big'), 'x'.repeat(70_000), 'utf8');
    await assert.rejects(readSpoolFile(join(family, 'big')));
  });

  it('a delivery never writes through a link left under its temporary name', { skip: process.platform === 'win32' }, async () => {
    const dir = join(family, 'bus', 'spool', 'win');
    await mkdir(dir, { recursive: true });
    await writeFile(join(operator, 'config.yaml'), 'mine', 'utf8');
    await symlink(join(operator, 'config.yaml'), join(dir, `.${ID}.tmp`));
    assert.equal((await (await deliver()).deliverToLocalSpool(family, 'win', ID, '{}')).ok, true);
    assert.equal(await readFile(join(operator, 'config.yaml'), 'utf8'), 'mine');
    assert.equal(await readFile(join(dir, ID), 'utf8'), '{}');
  });

  it('a next try far in the future (a clock that was ahead) does not hold the notice back', async () => {
    await setup();
    await put(stored({ attempts: 1, nextAt: '2027-12-28T00:00:00.000Z' }));
    assert.equal((await pass(family, NOW)).detail.upkeep, 1);
  });

  it('an install with no self machine still runs the flush and reports skipped', async () => {
    await setup();
    await put();
    await writeFile(join(family, 'bus', 'machines.json'), JSON.stringify({ version: 2, machines: {} }), 'utf8');
    const out = await pass(family, NOW);
    assert.deepEqual(out.detail, { skipped: 1 });
    assert.equal((await errors()).length, 1);
    assert.equal((await read(`${ID}.json`)).attempts, 1);
  });

  it('a parent cannot send coordination, and nothing is stored', async () => {
    await setup();
    process.env.PA_HOME = family;
    const r = await (await ingest()).sendCrossMachine(
      { to: 'win/lane:inbox', from: 'claude@r#1', body: 'private' }, deps(NOW, { senderProfileFn: () => 'member2' }), { wait: false });
    assert.equal(r.code, 'class-denied');
    assert.equal((await spooled()).length, 0);
    const u = await (await ingest()).sendCrossMachine(
      { to: 'win/lane:inbox', from: 'claude@r#1', body: 'x', class: 'upkeep' }, deps(NOW, { senderProfileFn: () => 'member2' }), { wait: false });
    assert.equal(u.code, 'class-denied', 'upkeep only from pa:bus');
  });
});
