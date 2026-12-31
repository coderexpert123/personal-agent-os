import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { endedSessions, runLiveModeReview, type LiveModeReviewDeps } from '../src/lib/maintenance/jobs/live-mode-review.js';
import { deliverFollowUp, type FollowUpInput, type FollowUpResult } from '../src/lib/operator-follow-up.js';
import { validateTaskPrompt } from '../src/lib/topic-tasks.js';
import { voiceInboxConversationIdle } from '../src/lib/voice-inbox-ledger.js';

const MIN = 60_000;
// Local constructor, so the day boundary and the HH:MM texts hold in any time zone.
const NOW = new Date(2026, 11, 28, 15, 0, 0).getTime();
const CONV = 'vi-0123456789ab';
const CONV2 = 'vi-ba9876543210';

let home: string;
let calls: FollowUpInput[];
let results: Array<FollowUpResult | Error>;
let idle: boolean;

const iso = (ms: number): string => new Date(ms).toISOString();
const statePath = (): string => join(home, 'live-mode', 'review-state.json');
const state = (): any => JSON.parse(readFileSync(statePath(), 'utf8'));

function log(rows: object[]): void {
  appendFileSync(join(home, 'voice-inbox', 'live-mode', 'log.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

/** A session whose newest row is `end`. */
function session(id: string, end: number, o: { typed?: boolean; open?: boolean; silent?: object } = {}): void {
  const rows: object[] = [];
  if (!o.silent) {
    rows.push({ at: iso(end - MIN), kind: 'utterance', session: id, heard: 'open the maps', ...(o.typed ? {} : { mic: 'call level=900 room=5' }) });
  }
  rows.push(o.open
    ? { at: iso(end), kind: 'step', session: id, status: 'opened' }
    : { at: iso(end), kind: 'noise', session: id, seconds: 60, room: 3, ...(o.silent ?? {}) });
  log(rows);
}

function run(now = NOW, deps: LiveModeReviewDeps = {}) {
  return runLiveModeReview({ now, everyMs: MIN }, {
    followUpFn: async (input) => {
      calls.push(input);
      const next = results.shift() ?? { status: 'started', conversationId: input.originTask ?? CONV };
      if (next instanceof Error) throw next;
      return next;
    },
    idleFn: () => idle,
    ...deps,
  });
}

describe('live-mode-review job', () => {
  beforeEach(async () => {
    home = await createTempPaHome();
    mkdirSync(join(home, 'live-mode'), { recursive: true });
    mkdirSync(join(home, 'voice-inbox', 'live-mode'), { recursive: true });
    writeFileSync(join(home, 'live-mode', 'review.json'), JSON.stringify({ topic: '0_7', since: iso(NOW - 3 * 24 * 60 * MIN) }));
    calls = [];
    results = [];
    idle = true;
  });
  afterEach(async () => {
    await cleanup(home);
  });

  it('a spoken session that ended 3 minutes ago starts one turn, once', async () => {
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    assert.equal((await run()).touched, 1);
    await run(NOW + MIN);
    assert.equal(calls.length, 1);
    assert.deepEqual(
      { key: calls[0].key, title: calls[0].title, createdBy: calls[0].createdBy, mode: calls[0].mode, quiet: calls[0].quiet, originTask: calls[0].originTask },
      { key: '0_7', title: 'Live mode improvements, 28 Dec', createdBy: 'skill:live-mode-review', mode: 'run', quiet: true, originTask: undefined }
    );
    assert.match(calls[0].prompt, /Sessions: live-aaaa1111-0001\.$/);
    assert.equal(calls[0].triggerSummary, 'Looking over your live mode conversation at 14:56');
    assert.equal(state().turns, 1);
  });

  it('waits when the session ended 1 minute ago', async () => {
    session('live-aaaa1111-0001', NOW - MIN);
    await run();
    assert.equal(calls.length, 0);
    await run(NOW + 2 * MIN);
    assert.equal(calls.length, 1);
  });

  it('waits while another session is still open', async () => {
    session('live-aaaa1111-0001', NOW - 10 * MIN);
    session('live-bbbb2222-0002', NOW - 5 * MIN, { open: true });
    await run();
    assert.equal(calls.length, 0);
    await run(NOW + 11 * MIN);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].triggerSummary, 'Looking over 2 live mode conversations, 14:49 to 14:54');
  });

  it('never reviews a session whose first utterance was typed', async () => {
    session('live-test0000-0001', NOW - 5 * MIN, { typed: true });
    log([{ at: iso(NOW - 4 * MIN), kind: 'utterance', session: 'live-test0000-0001', heard: 'spoken later', mic: 'call' }]);
    await run();
    assert.equal(calls.length, 0);
    assert.deepEqual(state().reviewed, ['live-test0000-0001']);
  });

  it('reviews a session that heard nothing, when it has sound and lasted 5 seconds', async () => {
    session('live-deaf0000-0001', NOW - 5 * MIN, { silent: { seconds: 20, sound: 'unheard.wav' } });
    session('live-short000-0002', NOW - 4 * MIN, { silent: { seconds: 4, sound: 'unheard.wav' } });
    session('live-quiet000-0003', NOW - 3 * MIN, { silent: { seconds: 20 } });
    await run();
    assert.equal(calls.length, 1);
    assert.match(calls[0].prompt, /Sessions: live-deaf0000-0001\.$/);
  });

  it('a second session the same day continues the same conversation; the next day makes a new one', async () => {
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    await run();
    session('live-bbbb2222-0002', NOW + 30 * MIN);
    await run(NOW + 33 * MIN);
    assert.equal(calls[1].originTask, CONV);
    const tomorrow = NOW + 24 * 60 * MIN;
    session('live-cccc3333-0003', tomorrow);
    results = [{ status: 'started', conversationId: CONV2 }];
    await run(tomorrow + 3 * MIN);
    assert.equal(calls[2].originTask, undefined);
    assert.equal(calls[2].title, 'Live mode improvements, 29 Dec');
    assert.deepEqual([state().conversation, state().day, state().turns], [CONV2, '2026-12-29', 1]);
  });

  it('waits while the thread is busy, then takes both sessions in one turn', async () => {
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    await run();
    idle = false;
    session('live-bbbb2222-0002', NOW + 10 * MIN);
    assert.deepEqual((await run(NOW + 13 * MIN)).detail, { skipped: 'busy' });
    session('live-cccc3333-0003', NOW + 15 * MIN);
    await run(NOW + 18 * MIN);
    assert.equal(calls.length, 1);
    idle = true;
    await run(NOW + 19 * MIN);
    assert.equal(calls.length, 2);
    assert.match(calls[1].prompt, /Sessions: live-bbbb2222-0002 live-cccc3333-0003\.$/);
  });

  it('a thread still busy 9 minutes after the oldest waiting session ended: nothing starts', async () => {
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    await run();
    idle = false;
    session('live-bbbb2222-0002', NOW + 10 * MIN);
    assert.deepEqual((await run(NOW + 19 * MIN)).detail, { skipped: 'busy' });
    assert.equal(calls.length, 1);
    assert.deepEqual([state().conversation, state().turns], [CONV, 1]);
  });

  it('a thread busy for over 10 minutes: one new conversation reviews the waiting sessions (real deliverFollowUp)', async () => {
    const { seen, deps } = seam(new Set());
    const busy: LiveModeReviewDeps = { ...deps, idleFn: () => false };
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    await run(NOW, deps);
    // The oldest waiting session counts, not the newest.
    session('live-bbbb2222-0002', NOW + 10 * MIN);
    session('live-cccc3333-0003', NOW + 18 * MIN);
    assert.equal((await run(NOW + 21 * MIN, busy)).touched, 2);
    // Same title on the same day, yet not refused as a repeat: a second card, and the turn goes into it.
    assert.equal(seen.cards, 2);
    assert.deepEqual(seen.turns.map((t) => t.id), [CONV, CONV2]);
    assert.match(seen.turns[1].prompt, /Sessions: live-bbbb2222-0002 live-cccc3333-0003\.$/);
    assert.deepEqual([state().conversation, state().turns, state().failures], [CONV2, 2, 0]);
    assert.deepEqual(state().reviewed, ['live-aaaa1111-0001', 'live-bbbb2222-0002', 'live-cccc3333-0003']);
    await run(NOW + 22 * MIN, busy);
    assert.deepEqual([seen.cards, seen.turns.length], [2, 2]);
  });

  it('a thread with a task awaiting_input is busy (real idle check); its sessions are not lost', async () => {
    const db = new Database(join(home, 'voice-inbox', 'ledger.sqlite'));
    db.exec('CREATE TABLE tasks (task_id TEXT PRIMARY KEY, conversation_id TEXT, state TEXT, updated_at TEXT)');
    db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?)').run(CONV, CONV, 'awaiting_input', iso(NOW - 24 * 60 * MIN));
    db.close();
    const real = { idleFn: voiceInboxConversationIdle };
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    await run(NOW, real);
    session('live-bbbb2222-0002', NOW + 10 * MIN);
    assert.deepEqual((await run(NOW + 13 * MIN, real)).detail, { skipped: 'busy' });
    assert.equal(calls.length, 1);
    await run(NOW + 24 * 60 * MIN, real);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].originTask, undefined);
    assert.match(calls[1].prompt, /live-bbbb2222-0002/);
  });

  it('a failed follow-up throws, records nothing and is retried', async () => {
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    results = [{ status: 'not-delivered', delivery: {} as never }, new Error('boom')];
    await assert.rejects(run(), /turn was not started \(not-delivered\)/);
    await assert.rejects(run(NOW + MIN), /turn was not started/);
    // Both starts count against the day; no session is marked and the floor has not moved.
    assert.deepEqual([state().turns, state().reviewed, state().until], [2, [], iso(NOW - 3 * 24 * 60 * MIN)]);
    await run(NOW + 2 * MIN);
    assert.equal(calls.length, 3);
    assert.deepEqual(state().reviewed, ['live-aaaa1111-0001']);
  });

  it('turn-failed on a new thread does not make a second card', async () => {
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    results = [{ status: 'turn-failed', conversationId: CONV }];
    await assert.rejects(run());
    assert.deepEqual(state().reviewed, []);
    await run(NOW + MIN);
    assert.equal(calls[1].originTask, CONV);
    assert.deepEqual(state().reviewed, ['live-aaaa1111-0001']);
  });

  it('through the real deliverFollowUp: a duplicate refusal with no card id gets a different prompt next time', async () => {
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    const bodies: string[] = [];
    const prompts: string[] = [];
    let attempts = 0;
    const real: LiveModeReviewDeps = {
      followUpFn: (input) => deliverFollowUp(input, {
        deliverFn: async (opts) => {
          bodies.push(opts.body);
          return (++attempts === 1
            ? { delivered: true, reason: 'duplicate-deliverable' }
            : { delivered: true, reason: 'sent', taskId: CONV }) as never;
        },
        resumeFn: async (_id, prompt) => { prompts.push(prompt); return true; },
      }),
    };
    await assert.rejects(run(NOW, real), /deduped/);
    await run(NOW + MIN, real);
    assert.notEqual(bodies[0], bodies[1]);
    assert.match(prompts[0], /live-aaaa1111-0001\. \(try 2\)$/);
    assert.equal(state().conversation, CONV);
    // The second turn of the day goes into that conversation, through the real validators.
    session('live-bbbb2222-0002', NOW + 10 * MIN);
    await run(NOW + 13 * MIN, real);
    assert.equal(prompts.length, 2);
    assert.equal(bodies.length, 2);
  });

  /** The real follow-up seam over a card door that refuses a repeated body and a turn injection that fails for dead ids. */
  function seam(dead: Set<string>) {
    const seen = { bodies: new Set<string>(), cards: 0, turns: [] as Array<{ id: string; prompt: string }> };
    const deps: LiveModeReviewDeps = {
      followUpFn: (input) => deliverFollowUp(input, {
        deliverFn: async (opts) => {
          if (seen.bodies.has(opts.body)) return { delivered: true, reason: 'duplicate-deliverable' } as never;
          seen.bodies.add(opts.body);
          seen.cards++;
          return { delivered: true, reason: 'sent', taskId: seen.cards === 1 ? CONV : CONV2 } as never;
        },
        resumeFn: async (id, prompt) => {
          seen.turns.push({ id, prompt });
          return !dead.has(id);
        },
      }),
    };
    return { seen, deps };
  }

  it('after 2 failed starts on a thread it makes a new one, and the sessions are not lost', async () => {
    const dead = new Set<string>();
    const { seen, deps } = seam(dead);
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    await run(NOW, deps);
    dead.add(CONV);
    session('live-bbbb2222-0002', NOW + 10 * MIN);
    await assert.rejects(run(NOW + 13 * MIN, deps), /turn-failed/);
    await assert.rejects(run(NOW + 14 * MIN, deps), /turn-failed/);
    assert.deepEqual(state().reviewed, ['live-aaaa1111-0001']);
    await run(NOW + 44 * MIN, deps);
    assert.equal(seen.cards, 2);
    assert.deepEqual(seen.turns.map((t) => t.id), [CONV, CONV, CONV, CONV2]);
    assert.deepEqual([state().conversation, state().turns], [CONV2, 4]);
    assert.deepEqual(state().reviewed, ['live-aaaa1111-0001', 'live-bbbb2222-0002']);
  });

  it('the card made after giving up on a thread is not refused as a repeat of the dead one', async () => {
    const { seen, deps } = seam(new Set([CONV]));
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    // The card is made, then its conversation refuses the turn: once on creation, twice more on retry.
    for (let i = 0; i < 3; i++) await assert.rejects(run(NOW + i * MIN, deps), /turn-failed/);
    await run(NOW + 40 * MIN, deps);
    assert.deepEqual([seen.cards, seen.turns.length, state().conversation], [2, 4, CONV2]);
    assert.deepEqual(state().reviewed, ['live-aaaa1111-0001']);
  });

  it('a late row for an already reviewed session starts nothing', async () => {
    session('live-aaaa1111-0001', NOW - 10 * MIN);
    await run();
    log([{ at: iso(NOW - 5 * MIN), kind: 'step', session: 'live-aaaa1111-0001', status: 'done' }]);
    await run(NOW + MIN);
    assert.equal(calls.length, 1);
  });

  it('a transport that never takes a turn makes a bounded number of starts and cards a day', async () => {
    const { seen, deps } = seam(new Set([CONV, CONV2]));
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    for (let i = 0; i < 40; i++) await run(NOW + i * MIN, deps).catch(() => {});
    assert.ok(seen.turns.length <= 10 && seen.cards <= 4, `turns=${seen.turns.length} cards=${seen.cards}`);
    assert.equal(state().turns, 10);
    assert.deepEqual(state().reviewed, []);
    const before = seen.turns.length;
    await run(NOW + 24 * 60 * MIN, deps).catch(() => {});
    assert.equal(seen.turns.length, before + 1);
  });

  it('a follow-up that throws after the turn started is bounded by the daily limit', async () => {
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    results = Array.from({ length: 40 }, () => new Error('timed out after the insert'));
    for (let i = 0; i < 40; i++) await run(NOW + i * MIN).catch(() => {});
    assert.equal(calls.length, 10);
  });

  // A read-only folder stops nothing on Windows or for root.
  const readOnlyHolds = process.platform !== 'win32' && process.getuid?.() !== 0;
  it('starts no turn when the start cannot be recorded first', { skip: !readOnlyHolds }, async () => {
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    chmodSync(join(home, 'live-mode'), 0o500);
    try {
      for (let i = 0; i < 3; i++) await assert.rejects(run(NOW + i * MIN));
    } finally {
      chmodSync(join(home, 'live-mode'), 0o700);
    }
    assert.equal(calls.length, 0);
  });

  it("a failed start on a new day does not adopt yesterday's thread", async () => {
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    await run();
    const tomorrow = NOW + 24 * 60 * MIN;
    session('live-bbbb2222-0002', tomorrow - 3 * MIN);
    results = [{ status: 'not-delivered', delivery: {} as never }];
    await assert.rejects(run(tomorrow));
    await run(tomorrow + MIN);
    assert.equal(calls[2].originTask, undefined);
  });

  it('a typed test stays a test when a spoken row was logged before its typed first words', async () => {
    const id = 'live-test0000-0002';
    log([
      { at: iso(NOW - 6 * MIN), kind: 'utterance', session: id, seq: 2, heard: 'room talk', mic: 'call' },
      { at: iso(NOW - 5 * MIN), kind: 'utterance', session: id, seq: 1, heard: 'open the maps' },
      { at: iso(NOW - 4 * MIN), kind: 'noise', session: id, seconds: 60 },
    ]);
    await run();
    assert.equal(calls.length, 0);
  });

  it('reviews a typed test in which the operator then spoke a request', async () => {
    const id = 'live-test0000-0004';
    log([
      { at: iso(NOW - 6 * MIN), kind: 'utterance', session: id, seq: 1, heard: 'open the maps' },
      { at: iso(NOW - 5 * MIN), kind: 'utterance', session: id, seq: 2, heard: 'press back', mic: 'call level=600 room=3', route: 'job' },
      { at: iso(NOW - 4 * MIN), kind: 'noise', session: id, seconds: 60 },
    ]);
    await run();
    assert.equal(calls.length, 1);
    assert.match(calls[0].prompt, /Sessions: live-test0000-0004\.$/);
  });

  it('a typed test stays a test when the spoken words after it were ignored', async () => {
    const id = 'live-test0000-0005';
    log([
      { at: iso(NOW - 6 * MIN), kind: 'utterance', session: id, seq: 1, heard: 'open the maps' },
      { at: iso(NOW - 5 * MIN), kind: 'utterance', session: id, seq: 2, heard: 'press back', mic: 'call level=600 room=3', route: 'ignore' },
      { at: iso(NOW - 4 * MIN), kind: 'noise', session: id, seconds: 60 },
    ]);
    await run();
    assert.equal(calls.length, 0);
    assert.deepEqual(state().reviewed, [id]);
  });

  it('words without a piece number keep their place: a typed first row stays first', async () => {
    const id = 'live-test0000-0003';
    log([
      { at: iso(NOW - 6 * MIN), kind: 'utterance', session: id, heard: 'open the maps' },
      { at: iso(NOW - 5 * MIN), kind: 'utterance', session: id, seq: 1, heard: 'room talk', mic: 'call' },
      { at: iso(NOW - 4 * MIN), kind: 'noise', session: id, seconds: 60 },
    ]);
    await run();
    assert.equal(calls.length, 0);
  });

  it('a corrupt state file does nothing', async () => {
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    writeFileSync(statePath(), '{"until": ');
    assert.deepEqual(await run(), { touched: 0, detail: { skipped: 'bad-state' } });
    assert.equal(calls.length, 0);
    assert.equal(readFileSync(statePath(), 'utf8'), '{"until": ');
  });

  it('a missing or unusable switch file does nothing', async () => {
    session('live-aaaa1111-0001', NOW - 3 * MIN);
    const file = join(home, 'live-mode', 'review.json');
    for (const content of ['nope', JSON.stringify({ topic: 'x', since: iso(0) }), JSON.stringify({ topic: '0_7' })]) {
      writeFileSync(file, content);
      assert.deepEqual(await run(), { touched: 0, detail: { skipped: 'off' } });
    }
    const { unlinkSync } = await import('fs');
    unlinkSync(file);
    assert.deepEqual(await run(), { touched: 0, detail: { skipped: 'off' } });
    assert.equal(calls.length, 0);
  });

  it('never reviews a session that ended before since', async () => {
    session('live-old00000-0001', NOW - 4 * 24 * 60 * MIN);
    await run();
    assert.equal(calls.length, 0);
  });

  it('since is still the floor when the state reaches further back', async () => {
    writeFileSync(statePath(), JSON.stringify({ until: iso(NOW - 10 * 24 * 60 * MIN), reviewed: [], day: '', conversation: '', turns: 0 }));
    session('live-old00000-0001', NOW - 4 * 24 * 60 * MIN);
    await run();
    assert.equal(calls.length, 0);
  });

  it('201 and more old test and reviewed sessions start nothing on repeated runs', async () => {
    const id = (kind: string, i: number): string => `live-${kind}-${String(i).padStart(4, '0')}`;
    for (let i = 0; i < 230; i++) session(id('spoken', i), NOW - 2000 * MIN + i * MIN);
    for (let i = 0; i < 230; i++) session(id('typed', i), NOW - 1000 * MIN + i * MIN, { typed: true });
    // 12 a turn; each turn in its own day, so the daily limit stays out of the way.
    for (let day = 0; day < 20; day++) await run(NOW + day * 24 * 60 * MIN);
    assert.equal(calls.length, 20);
    assert.equal(state().reviewed.length, 200);
    for (let day = 20; day < 23; day++) assert.equal((await run(NOW + day * 24 * 60 * MIN)).touched, 0);
    assert.equal(calls.length, 20);
  });

  it('until never passes a session still waiting, when a later test session is left out', async () => {
    for (let i = 0; i < 13; i++) session(`live-many0000-${String(i).padStart(4, '0')}`, NOW - 60 * MIN + i * MIN);
    session('live-test0000-0001', NOW - 5 * MIN, { typed: true });
    await run();
    await run(NOW + MIN);
    assert.equal(calls.length, 2);
    assert.match(calls[1].prompt, /Sessions: live-many0000-0012\.$/);
  });

  it('does not start an 11th turn in a day; the session waits for the next day', async () => {
    for (let i = 0; i < 11; i++) {
      session(`live-turn0000-${String(i).padStart(4, '0')}`, NOW + i * 10 * MIN);
      await run(NOW + i * 10 * MIN + 3 * MIN);
    }
    assert.equal(calls.length, 10);
    assert.deepEqual((await run(NOW + 110 * MIN)).detail, { skipped: 'daily-limit' });
    await run(NOW + 24 * 60 * MIN);
    assert.equal(calls.length, 11);
    assert.match(calls[10].prompt, /live-turn0000-0010/);
  });

  it('keeps the prompt to one line of at most 500 characters with 12 sessions', async () => {
    for (let i = 0; i < 12; i++) session(`live-abcd1234-${String(i).padStart(4, '0')}`, NOW - 60 * MIN + i * MIN);
    await run();
    assert.equal(validateTaskPrompt(calls[0].prompt).ok, true);
    assert.equal(calls[0].prompt.match(/live-abcd1234/g)?.length, 12);
  });

  it('gives the time range when the ids do not fit', async () => {
    for (let i = 0; i < 12; i++) session(`live-${'x'.repeat(40)}-${String(i).padStart(4, '0')}`, NOW - 60 * MIN + i * MIN);
    await run();
    assert.equal(validateTaskPrompt(calls[0].prompt).ok, true);
    assert.ok(calls[0].prompt.endsWith(`Sessions: all of the operator from ${iso(NOW - 61 * MIN)} to ${iso(NOW - 49 * MIN)}.`));
  });

  it('endedSessions: noise row or 15 quiet minutes ends a session; rows without a session are ignored', () => {
    const rows = [
      { at: iso(NOW - 20 * MIN), kind: 'utterance', session: 'a', mic: 'call' },
      { at: iso(NOW - 14 * MIN), kind: 'utterance', session: 'b', mic: 'call' },
      { at: iso(NOW), kind: 'model' },
    ];
    assert.deepEqual(endedSessions(rows, NOW).map((s) => s.id), ['a']);
  });
});
