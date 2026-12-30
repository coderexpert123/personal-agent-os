/**
 * "Hey buddy" (28 Dec 2026): a hands-free live session, as the server sees it. No network: every outside call is faked.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handleStep, handleUtterance, stripWake, LIVE_TALK_HOLD_MS, TALK_STABLE, type LiveAnswers, type LiveDeps, type LivePending, type LiveReply } from '../live-mode.js';
import { handleVoiceLiveRoute } from '../live-mode-route.js';
import { wavOf } from '../live-listen.js';
import type { MasterDecision } from '../live-master.js';

const APPS = [{ label: 'WhatsApp', package: 'com.whatsapp' }];
const HEARS = 'They called you by voice and hear your answer read aloud; they may be driving. Say at most two short plain sentences: no lists, links, symbols or notes. Ask only when you must, one short question.';
const LOCKED = 'The phone is locked: nothing can be opened, pressed or read on it. Answer, look it up (lookup, web), or give it to their assistant (computer).';
const CAR = 'The phone is connected to their car.';
const ASK = "Your phone is locked, so I can't do that on it. Shall I give it to your assistant?";

let count = 0;
const fresh = (): string => 'hands-' + String(++count).replace(/\d/g, (d) => 'abcdefghij'[Number(d)]);

function world(o: { answers?: LiveAnswers | ((purpose: string) => LiveAnswers | null); thoughts?: string | string[]; heard?: string } = {}) {
  let clock = 1_000_000;
  const queue = Array.isArray(o.thoughts) ? [...o.thoughts] : [];
  const w = {
    asked: [] as string[], turns: [] as string[], stable: [] as string[], sent: [] as string[], told: [] as string[], events: [] as string[],
    kept: [] as string[], logged: [] as Array<Record<string, unknown>>, later: (ms: number): void => { clock += ms; }, deps: undefined as unknown as LiveDeps,
    decision: null as MasterDecision | null,
  };
  w.deps = {
    transcribe: async () => o.heard ?? '',
    ask: async (_request, purpose) => {
      w.asked.push(purpose);
      return typeof o.answers === 'function' ? o.answers(purpose) : o.answers ?? null;
    },
    think: async (parts) => {
      w.turns.push(parts.turn);
      w.stable.push(parts.stable);
      const text = Array.isArray(o.thoughts) ? queue.shift() : o.thoughts;
      return text === undefined ? null : { text, by: 'model' };
    },
    master: {
      decide: async (_session, event) => { w.events.push(event); return w.decision; },
      tell: (_session, line) => { w.told.push(line); },
    } as LiveDeps['master'],
    notes: () => '',
    toAssistant: async (text) => { w.sent.push(text); return true; },
    keepTalk: (lines) => { w.kept.push(...lines.map((line) => line.text)); },
    log: (entry) => { w.logged.push(entry); },
    now: () => clock,
  };
  return w;
}

const who = (choice: string, p: number, more: LiveAnswers = {}): LiveAnswers =>
  ({ who: { type: 'choice', choice, probabilities: { [choice]: p } }, money: { type: 'noul', noul: 0.02 }, meant: { type: 'noul', noul: 0.95 }, ...more });
const sorted = (answers: LiveAnswers) => (purpose: string): LiveAnswers | null =>
  (purpose === 'live-confirm' ? { confirm: { choice: 'yes', probabilities: { yes: 0.99 } } } : purpose === 'live-sort' ? answers : null);
const said = (text: string, more: Partial<Parameters<typeof handleUtterance>[0]> = {}) =>
  ({ session: fresh(), text, frontApp: 'Home screen', screen: 'x', apps: APPS, busy: false, ...more });
const ended = (more: Partial<Parameters<typeof handleStep>[0]> = {}) =>
  ({ session: fresh(), heard: 'x', job: { goal: '', steps: [], values: {}, notes: {}, plain: [] }, status: 'done', why: '', done: [], frontApp: 'YouTube', screen: 'x', apps: APPS, ...more });
const act = (more: Record<string, unknown>): string => JSON.stringify({ note: 'On it', app: '', steps: [], ...more });
const say = (text: string): string => JSON.stringify({ say: text });

const req = (body: unknown) => ({ body: Buffer.from(JSON.stringify(body)) }) as unknown as Parameters<typeof handleVoiceLiveRoute>[0];
const post = async (path: string, body: Record<string, unknown>, deps: LiveDeps): Promise<LiveReply> => {
  const made = await handleVoiceLiveRoute(req({ front_app: 'Home screen', screen: 'x', apps: APPS, ...body }), 'POST', ['voice-live', path], 'operator', deps);
  assert.equal(made.status, 200);
  return made.body as LiveReply;
};
const sound = wavOf(Buffer.alloc(32_000)).toString('base64');

describe('hands-free: the wake phrase', () => {
  it('is found as speech services write it, near the start only', () => {
    const rest = (text: string) => [stripWake(text).found, stripWake(text).rest];
    assert.deepEqual(rest('Hey buddy, open maps'), [true, 'open maps']);
    assert.deepEqual(rest('hey buddy, hey buddy open maps'), [true, 'open maps']);
    assert.deepEqual(rest('Hey buddy, call a buddy'), [true, 'call a buddy']);
    assert.deepEqual(rest('Hey buddy, find a body shop'), [true, 'find a body shop']);
    assert.deepEqual(rest('Okay. Bodhi! What time is it?'), [true, 'What time is it?']);
    assert.deepEqual(rest('Hey buddy\u2019s play music'), [true, 'play music']);
    assert.deepEqual(rest('um so well hey buddie.'), [true, '']);
    // The operator's own call, said fast, as Deepgram wrote it (28 Dec 2026).
    assert.deepEqual(rest('Anybody, open maps'), [true, 'open maps']);
    assert.deepEqual(rest('Anybody.'), [true, '']);
    assert.deepEqual(rest('Is anybody at home'), [false, 'Is anybody at home']);
    assert.deepEqual(rest('Tell my buddy to call'), [false, 'Tell my buddy to call']);
    assert.deepEqual(rest('one two three four five hey buddy go'), [false, 'one two three four five hey buddy go']);
  });
});

describe('hands-free: the first piece after the phrase', () => {
  it('is passed on by the listener unjudged, with the phrase still in it', async () => {
    const w = world({ heard: 'Hey buddy, what is the time?' });
    const got = await post('listen', { session: fresh(), audio: sound, woke: true, hands_free: true }, w.deps);
    assert.deepEqual(got, { ok: true, heard: 'Hey buddy, what is the time?', mine: true });
    assert.deepEqual([w.asked, w.kept, w.told], [[], [], []]);
    assert.deepEqual(await post('listen', { session: fresh(), audio: sound, woke: true }, world({ heard: '' }).deps), { ok: true, heard: '', mine: true });
  });

  it('keeps nothing of a false alarm and answers asleep', async () => {
    const session = fresh();
    const w = world({ answers: who('planner', 0.9), thoughts: say('Noon.') });
    const got = await post('utterance', { session, text: 'the parcel comes on Tuesday', woke: true, hands_free: true, mic: 'voice' }, w.deps);
    assert.deepEqual(got, { ok: true, heard: 'the parcel comes on Tuesday', route: 'ignore', show: '', asleep: true });
    assert.deepEqual([w.asked, w.turns, w.told, w.events], [[], [], [], []]);
    assert.deepEqual(['mic' in w.logged[0], w.logged[0].asleep, w.logged[0].heard], [false, true, ''], 'no "mic": the review never takes it for the talk of the operator');
    await post('utterance', { session: fresh(), text: 'Hey buddy', woke: true, mic: 'voice' }, w.deps);
    assert.equal(w.logged[w.logged.length - 1].mic, 'voice', 'a real call keeps it');
    w.logged.splice(1);
    w.later(LIVE_TALK_HOLD_MS);
    await post('utterance', { session, text: 'what is the time', hands_free: true }, w.deps);
    w.later(LIVE_TALK_HOLD_MS);
    await post('utterance', { session, text: 'and the date', hands_free: true }, w.deps);
    assert.ok(w.kept.includes('what is the time'), 'the record of the day does get talk');
    assert.doesNotMatch([...w.turns, ...w.kept, ...w.told].join('\n'), /parcel/);
  });

  it('answers woken when they only called, by text or by sound', async () => {
    const w = world({ heard: 'Hey, buddy.' });
    assert.deepEqual(await post('utterance', { session: fresh(), audio: sound, woke: true, hands_free: true }, w.deps), { ok: true, heard: 'Hey, buddy.', route: 'ignore', show: '', woken: true });
    assert.deepEqual(await post('utterance', { session: fresh(), text: '', woke: true, hands_free: true }, w.deps), { ok: true, heard: '', route: 'ignore', show: '', woken: true });
    assert.deepEqual([w.asked, w.told, w.kept], [[], [], []]);
  });

  it('gives the planner the command without the phrase, as surely meant for it', async () => {
    const w = world({ answers: who('ignore', 0.99, { meant: { type: 'noul', noul: 0.1 } }), thoughts: say('It is noon.') });
    const got = await post('utterance', { session: fresh(), text: 'Hey buddy, what is the time', woke: true, hands_free: true }, w.deps);
    assert.deepEqual([got.route, got.heard, got.show], ['done', 'what is the time', 'It is noon.']);
    assert.match(w.turns[0], /The person just said: "what is the time"/);
    assert.doesNotMatch(w.turns[0], /buddy/i);
  });

  it('takes the phrase off a later hands-free piece too, and only then', async () => {
    const w = world({ answers: who('planner', 0.9), thoughts: say('Yes.') });
    assert.equal((await handleUtterance(said('Hey buddy, are you there', { handsFree: true }), w.deps)).heard, 'are you there');
    assert.equal((await handleUtterance(said('Hey buddy, are you there'), w.deps)).heard, 'Hey buddy, are you there');
  });
});

describe('hands-free: a later piece loses only a plain "Hey buddy" at its start', () => {
  it('leaves ordinary English as it is', async () => {
    const heard = async (text: string) => (await handleUtterance(said(text, { handsFree: true }), world({ answers: who('planner', 0.9), thoughts: say('Yes.') }).deps)).heard;
    for (const text of ['find me a body shop', 'hi body lotion', 'he bud, wait', 'call a buddy', 'say hey buddy to Ravi']) assert.equal(await heard(text), text);
    assert.equal(await heard('Okay, budy. Hey buddie play music'), 'play music');
    assert.equal(await heard('hey buddy'), 'hey buddy');
  });
});

describe('hands-free: after they only called', () => {
  const room = sorted(who('ignore', 0.99, { meant: { type: 'noul', noul: 0.1 } }));
  const call = async (session: string, w: ReturnType<typeof world>) => {
    assert.equal((await post('utterance', { session, text: 'Hey buddy', woke: true, hands_free: true }, w.deps)).woken, true);
  };

  it('takes the next words within twelve seconds as meant for it, unjudged, once', async () => {
    const w = world({ answers: room, thoughts: say('It is noon.'), heard: 'what is the time' });
    const session = fresh();
    await call(session, w);
    w.later(11_000);
    assert.deepEqual(await post('listen', { session, audio: sound, hands_free: true }, w.deps), { ok: true, heard: 'what is the time', mine: true });
    assert.equal(w.asked.length, 0);
    const got = await post('utterance', { session, text: 'what is the time', hands_free: true }, w.deps);
    assert.deepEqual([got.route, got.show], ['done', 'It is noon.']);
    w.asked.length = 0;
    await post('listen', { session, audio: sound, hands_free: true }, w.deps);
    assert.ok(w.asked.includes('live-listen'), 'used up: judged again');
  });

  it('works without the listener, and ends after twelve seconds', async () => {
    const run = async (after: number) => {
      const w = world({ answers: room, thoughts: say('It is noon.') });
      const session = fresh();
      await call(session, w);
      w.later(after);
      return (await post('utterance', { session, text: 'what is the time', hands_free: true }, w.deps)).route;
    };
    assert.deepEqual([await run(11_000), await run(13_000)], ['done', 'ignore']);
  });

  it('lets the listener judge again after twelve seconds', async () => {
    const w = world({ heard: 'what is the time' });
    const session = fresh();
    await call(session, w);
    w.later(13_000);
    await post('listen', { session, audio: sound }, w.deps);
    assert.ok(w.asked.includes('live-listen'));
  });
});

describe('hands-free: the listener on the first piece, and the numbered app', () => {
  it('answers mine when the words could not be made out while they go on', async () => {
    const w = world();
    w.deps.transcribe = async () => null;
    assert.deepEqual(await post('listen', { session: fresh(), audio: sound, woke: true, goes_on: true }, w.deps), { ok: true, heard: '', mine: true, lost: true });
    const session = fresh();
    await post('utterance', { session, text: 'Hey buddy', woke: true }, w.deps);
    assert.deepEqual(await post('listen', { session, audio: sound, goes_on: true }, w.deps), { ok: true, heard: '', mine: true, lost: true });
  });

  it('shows the command without the phrase while it thinks, and hands a locked request over on send', async () => {
    const w = world({ answers: sorted(who('planner', 0.9)), thoughts: act({ steps: ['Tap Compose'] }) });
    const session = fresh();
    const first = await post('utterance', { session, seq: 1, since: 1, text: 'Hey buddy, write to Ravi', woke: true, hands_free: true, locked: true }, w.deps);
    assert.deepEqual([first.route, first.show], ['thinking', '“write to Ravi”']);
    const asked = await post('answer', { session, seq: 1 }, w.deps);
    assert.equal(asked.show, ASK);
    const yes = await post('utterance', { session, seq: 2, since: 2, text: 'yes', hands_free: true, locked: true, pending: asked.pending }, w.deps);
    assert.deepEqual([yes.route, yes.hand, w.sent.length], ['assistant', true, 0]);
    assert.equal((await post('send', { session, seq: 2 }, w.deps)).route, 'assistant');
    assert.ok(w.sent[0].startsWith('write to Ravi'));
  });
});

describe('hands-free: the sound of a false alarm', () => {
  const run = async (path: string, heard: string, more: Record<string, unknown>) => {
    const w = world({ heard, answers: who('planner', 0.9), thoughts: say('Noon.') });
    let kept = 0;
    w.deps.keepHeard = () => { kept++; };
    await post(path, { session: fresh(), audio: sound, ...more }, w.deps);
    return kept;
  };

  it('is not kept, while every other piece is', async () => {
    for (const path of ['utterance', 'listen']) {
      assert.equal(await run(path, 'the parcel comes on Tuesday', { woke: true }), 0, path);
      assert.equal(await run(path, 'Hey buddy, what is the time', { woke: true }), 1, path);
      assert.equal(await run(path, 'Hey buddy', { woke: true }), 1, path);
      assert.equal(await run(path, 'the parcel comes on Tuesday', {}), 1, path);
    }
  });
});

describe('hands-free: what the model is told', () => {
  it('says nothing new without the flags', async () => {
    const w = world({ answers: who('planner', 0.9), thoughts: say('Noon.') });
    w.decision = null;
    await post('utterance', { session: fresh(), text: 'what is the time' }, w.deps);
    await handleStep(ended({ mission: { goal: 'find it', turns: 1, trail: [] } }), w.deps);
    for (const text of [...w.turns, ...w.events]) for (const line of [HEARS, LOCKED, CAR]) assert.ok(!text.includes(line));
    assert.ok(w.events.length > 0);
    assert.deepEqual(Object.keys(w.logged[0]).filter((key) => ['handsFree', 'car', 'locked'].includes(key)), []);
  });

  it('tells planner and master how it is heard, not in the shared instructions, and logs it', async () => {
    const w = world({ answers: who('planner', 0.9), thoughts: say('Noon.') });
    await post('utterance', { session: fresh(), text: 'what is the time', hands_free: true, locked: true, car: true }, w.deps);
    await handleStep(ended({ handsFree: true, mission: { goal: 'find it', turns: 1, trail: [] } }), w.deps);
    for (const line of [HEARS, LOCKED, CAR]) {
      assert.ok(w.turns[0].includes(line), 'planner: ' + line);
      assert.ok(w.events[0].includes(line), 'master: ' + line);
      assert.ok(!TALK_STABLE.includes(line));
    }
    assert.ok(w.turns[1].includes(HEARS) && !w.turns[1].includes(LOCKED) && !w.turns[1].includes(CAR), 'the step too');
    const log = w.logged.find((entry) => entry.kind === 'utterance')!;
    assert.deepEqual([log.handsFree, log.car, log.locked], [true, true, true]);
  });
});

describe('hands-free: a locked phone', () => {
  const yes = async (w: ReturnType<typeof world>, session: string, got: LiveReply): Promise<LiveReply> =>
    post('utterance', { session, text: 'yes', hands_free: true, locked: true, pending: JSON.parse(JSON.stringify(got.pending)) as LivePending }, w.deps);
  const locked = (got: LiveReply, request: string): void => {
    assert.deepEqual([got.route, got.show, got.launch, got.job, got.press], ['ask', ASK, undefined, undefined, undefined]);
    assert.deepEqual(got.pending, { kind: 'hand', why: '', say: 'Shall your assistant on the computer do this instead of the phone: ' + request + '?', mission: { goal: request, turns: 0, trail: [] } });
  };

  it('asks instead of a planned job, and a yes hands the request over', async () => {
    const w = world({ answers: sorted(who('planner', 0.9)), thoughts: act({ steps: ['Tap Compose'] }) });
    const session = fresh();
    const got = await post('utterance', { session, text: 'write to Ravi that I am late', hands_free: true, locked: true }, w.deps);
    locked(got, 'write to Ravi that I am late');
    assert.ok(!w.told.join('\n').includes('On it'), 'the master is not told that the phone does it');
    assert.equal(w.logged.find((entry) => entry.kind === 'utterance')!.route, 'ask');
    assert.equal((await yes(w, session, got)).route, 'assistant');
    assert.equal(w.sent.length, 1);
    assert.ok(w.sent[0].startsWith('write to Ravi that I am late'), w.sent[0]);
  });

  it('asks instead of opening an app at once', async () => {
    const w = world({ answers: sorted(who('open_app', 0.99, { app: { choice: 'a0', probabilities: { a0: 0.97 } } })) });
    const session = fresh();
    const got = await post('utterance', { session, text: 'open WhatsApp', locked: true }, w.deps);
    locked(got, 'open WhatsApp');
    assert.equal((await yes(w, session, got)).route, 'assistant');
    assert.ok(w.sent[0].startsWith('open WhatsApp'));
  });

  it('asks instead of a press by Jev, for these words and not the request before them', async () => {
    const got = await handleUtterance(said('scroll down', { locked: true, doing: 'order dinner' }), world({ answers: who('jev', 0.97) }).deps);
    locked(got, 'scroll down');
  });

  it('asks instead of the press that was waiting for a yes', async () => {
    const w = world({ answers: sorted(who('planner', 0.9)) });
    const got = await handleUtterance(said('yes', { locked: true, pending: { kind: 'press', x: 1, y: 2, label: 'Send', say: 'Shall I press Send?', mission: { goal: 'send the note', turns: 1, trail: [] } } }), w.deps);
    locked(got, 'send the note');
  });

  it('asks instead of the next move on a job that ended', async () => {
    const w = world({ thoughts: act({ steps: ['Tap Search'] }) });
    const got = await handleStep(ended({ locked: true, mission: { goal: 'find the ticket', turns: 1, trail: [] } }), w.deps);
    locked(got, 'find the ticket');
  });

  it('asks also when the answer is fetched after thinking', async () => {
    const w = world({ answers: who('explore', 0.95), thoughts: act({ app: 'WhatsApp' }) });
    const session = fresh();
    assert.equal((await post('utterance', { session, seq: 1, since: 1, text: 'find my ticket', locked: true }, w.deps)).route, 'thinking');
    locked(await post('answer', { session, seq: 1 }, w.deps), 'find my ticket');
  });

  it('does not open the work of the assistant', async () => {
    const pending: LivePending = { kind: 'open', conversation: 'vi-0123456789ab', say: 'Shall I take you there?' };
    const got = await handleUtterance(said('yes', { locked: true, pending }), world({ answers: sorted(who('planner', 0.9)) }).deps);
    assert.deepEqual([got.route, got.show, got.conversation, got.pending], ['done', 'It is in your inbox. Unlock your phone to see it.', undefined, undefined]);
  });

  it('drops it on a plain no, and lets what plays be paused', async () => {
    const no = (purpose: string): LiveAnswers | null => (purpose === 'live-confirm' ? { confirm: { choice: 'no', probabilities: { no: 0.99 } } } : null);
    const got = await handleUtterance(said('no', { locked: true, pending: { kind: 'hand', why: '', say: 'Shall it?', mission: { goal: 'order dinner', turns: 0, trail: [] } } }), world({ answers: no }).deps);
    assert.deepEqual([got.route, got.show], ['cancelled', 'Okay, I left it.']);
    const paused = await handleUtterance(said('pause', { locked: true, player: 'playing' }), world({ answers: who('jev', 0.9, { player: { type: 'choice', choice: 'pause', probabilities: { pause: 0.9 } } }) }).deps);
    assert.equal(paused.route, 'player');
  });

  it('holds for a request that waited its turn', async () => {
    const w = world({ answers: sorted(who('jev', 0.97)), thoughts: [say('Sent.'), act({ app: 'WhatsApp' })] });
    w.decision = { do: 'plan', text: '', brief: '', then: ['open WhatsApp'], why: '', by: 'm', ms: 1 };
    const session = fresh();
    await handleUtterance(said('what is new and then open WhatsApp', { session, handsFree: true, locked: true, busy: true }), w.deps);
    w.decision = null;
    const got = await handleStep(ended({ session, handsFree: true, locked: true, mission: { goal: 'send it', turns: 1, trail: [] } }), w.deps);
    assert.deepEqual([got.route, got.launch], ['ask', undefined]);
    assert.match(got.show, /Next: Your phone is locked/);
  });

  it('reads out what ended whole before the next request, in a hands-free session', async () => {
    const long = 'I sent the note to Ravi and told him that you are running late because the traffic on the outer ring road has not moved for a while now.';
    const run = async (handsFree: boolean) => {
      const w = world({ answers: sorted(who('jev', 0.97)), thoughts: [say(long)] });
      w.decision = { do: 'plan', text: '', brief: '', then: ['what is the time'], why: '', by: 'm', ms: 1 };
      const session = fresh();
      await handleUtterance(said('send it and then what is the time', { session, busy: true, ...(handsFree ? { handsFree } : {}) }), w.deps);
      w.decision = null;
      return (await handleStep(ended({ session, ...(handsFree ? { handsFree } : {}), mission: { goal: 'send it', turns: 1, trail: [] } }), w.deps)).show;
    };
    assert.equal(await run(true), long + ' Next: On it');
    assert.ok((await run(false)).startsWith(long.slice(0, 100)) && (await run(false)).includes('… Next: '), 'as before without the flag');
  });
});

describe('hands-free: an answer is said, not put on the screen', () => {
  it('says a long answer whole on an unlocked phone with no note open', async () => {
    const long = 'Rain is not expected in Bengaluru this evening. It stays mostly clear and cools from 27 degrees at six to about 22 degrees by nine.';
    const w = world({ answers: who('planner', 0.9), thoughts: say(long) });
    const got = await handleUtterance(said('will it rain this evening', { handsFree: true, panels: [] }), w.deps);
    assert.deepEqual([got.show, got.panel], [long, undefined]);
  });
});

describe('hands-free: no floating notes in a car or on a locked phone', () => {
  const note = JSON.stringify({ say: 'Here it is.', panel: { title: 'Cabs', text: 'One\nTwo' } });
  const body = (more: Record<string, unknown>) => ({ session: fresh(), text: 'note the cab prices', panels: true, panels_open: [], ...more });
  const run = async (more: Record<string, unknown>) => {
    const w = world({ answers: who('planner', 0.9), thoughts: note });
    const got = await post('utterance', body(more), w.deps);
    return { panel: got.panel !== undefined, turn: w.turns[0].includes('"panel"') };
  };

  it('neither offers nor sends one', async () => {
    assert.deepEqual(await run({ hands_free: true }), { panel: true, turn: true });
    assert.deepEqual(await run({ car: true }), { panel: true, turn: true }, 'without a hands-free session nothing changes');
    assert.deepEqual(await run({ hands_free: true, car: true }), { panel: false, turn: false });
    assert.deepEqual(await run({ hands_free: true, locked: true }), { panel: false, turn: false });
  });

  it('nor on what the assistant reports back', async () => {
    const news = async (more: Record<string, unknown>) => {
      const w = world();
      w.deps.toAssistant = async () => 'hands-' + JSON.stringify(more);
      w.deps.outcome = async () => ({ state: 'done', conversation: 'vi-0123456789ab', text: 'Three cabs.', more: 'Uber: 300\nOla: 280\nAuto: 150' });
      const session = fresh();
      await post('give', { session, goal: 'compare cabs', text: 'compare cabs' }, w.deps);
      return (await post('news', { session, panels: true, panels_open: [], ...more }, w.deps)).panel !== undefined;
    };
    assert.equal(await news({ hands_free: true }), true);
    assert.equal(await news({ hands_free: true, car: true }), false);
  });

  it('nor when the request comes without the route', async () => {
    const w = world({ answers: who('planner', 0.9), thoughts: note });
    const got = await handleUtterance(said('note the cab prices', { handsFree: true, car: true, panels: [] }), w.deps);
    assert.deepEqual([got.panel, w.turns[0].includes('"panel"')], [undefined, false]);
  });
});

describe('hands-free: what the assistant reports back is heard, not tapped', () => {
  const LONG = 'Three cabs are free right now. Uber is three hundred rupees, Ola is two hundred and eighty, and the auto is one hundred and fifty. Ola comes first, in four minutes.';
  const given = async (state: 'done' | 'failed' | 'asks', text: string) => {
    const w = world({ answers: who('planner', 0.9), thoughts: say('Noon.') });
    const session = fresh();
    const id = 'task-' + session;
    const continued: Array<[string, string | undefined]> = [];
    w.deps.toAssistant = async (words, continues) => { continued.push([words, continues]); return continues ? id + '-next' : id; };
    w.deps.outcome = async (asked) => (asked === id ? { state, conversation: 'vi-0123456789ab', text } : null);
    await post('give', { session, goal: 'compare cabs', text: 'compare cabs' }, w.deps);
    continued.length = 0;
    const news = async (more: Record<string, unknown>) => await post('news', { session, ...more }, w.deps) as LiveReply & { left: number };
    return { w, session, id, continued, news };
  };
  /** Other tests leave their own requests with the assistant, which these deps report as gone. */
  const answerOf = (got: LiveReply) => [got.route, got.show, got.pending];

  it('says the whole short answer and asks nothing, when done', async () => {
    const t = await given('done', LONG);
    assert.deepEqual(answerOf(await t.news({ hands_free: true })), ['done', 'Your assistant is done with “compare cabs”: ' + LONG, undefined]);
    const failed = await given('failed', '');
    assert.deepEqual(answerOf(await failed.news({ hands_free: true })), ['done', 'Your assistant could not finish “compare cabs”.', undefined]);
  });

  it('ends a very long answer at a whole sentence', async () => {
    const t = await given('done', 'This is one sentence about a cab. '.repeat(30) + 'The last one has no end');
    const got = await t.news({ hands_free: true });
    assert.ok(got.show.endsWith('about a cab.') && got.show.length < 660, got.show.slice(-80));
  });

  it('is as before without the flag', async () => {
    const t = await given('done', LONG);
    const got = await t.news({});
    assert.deepEqual([got.route, got.pending?.kind], ['ask', 'open']);
    assert.match(got.show, /… Shall I take you there\?$|\. Shall I take you there\?$/);
    assert.ok(!got.show.includes('in four minutes'), 'cut as before');
  });

  it('tells a question whole and leaves it in the inbox, since a message from here would not answer it', async () => {
    for (const [more, who] of [[{ hands_free: true }, 'Your assistant'], [{ hands_free: true, named: 'Personal' }, 'Your personal assistant']] as const) {
      const t = await given('asks', 'Should I book the Ola or the Uber, seeing that the Ola is twenty rupees cheaper but takes ten minutes longer to reach you?');
      const got = await t.news(more);
      assert.deepEqual(answerOf(got), ['done', who + ' has a question about “compare cabs”: Should I book the Ola or the Uber, seeing that the Ola is twenty rupees cheaper but takes ten minutes longer to reach you? It is waiting in your inbox.', undefined]);
      await handleUtterance(said('the Ola one', { session: t.session, handsFree: true }), t.w.deps);
      assert.deepEqual(t.continued, [], 'nothing is sent that would cancel the waiting task');
    }
  });
});

describe('hands-free: a press still needs a spoken yes', () => {
  it('presses nothing on other words just after a call, and presses on a yes', async () => {
    const pending: LivePending = { kind: 'press', x: 1, y: 2, label: 'Send', say: 'Shall I press Send?', mission: { goal: 'send the note', turns: 1, trail: [] } };
    for (const [words, answer, route] of [['what is the time', 'other', 'done'], ['yes', 'yes', 'press']] as const) {
      const w = world({ thoughts: say('Noon.') });
      w.deps.ask = async (_request, purpose) => (purpose === 'live-confirm' ? { confirm: { choice: answer, probabilities: { [answer]: 0.99 } } } : purpose === 'live-sort' ? who('planner', 0.9) : null);
      const session = fresh();
      await handleUtterance(said('Hey buddy', { session, handsFree: true, woke: true }), w.deps);
      assert.equal((await handleUtterance(said(words, { session, handsFree: true, pending }), w.deps)).route, route, words);
    }
  });
});

describe('hands-free: a yes to a press once the phone is locked', () => {
  it('hands over the request that the press was for, not the yes', async () => {
    const w = world({ answers: sorted(who('planner', 0.9)) });
    const session = fresh();
    w.deps.ask = async (_request, purpose) => (purpose === 'live-confirm' ? { confirm: { choice: 'yes', probabilities: { yes: 0.99 } } } : null);
    const asked = await handleStep(ended({ session, status: 'needs_you', key: 'enter', button: 'Send', x: undefined, y: undefined, job: { goal: 'send the note to Ravi', steps: ['Press Send'], values: {}, notes: {}, plain: [] }, frontApp: 'WhatsApp' }), w.deps);
    assert.equal(asked.pending?.kind, 'press');
    const got = await handleUtterance(said('yes', { session, handsFree: true, locked: true, pending: asked.pending }), w.deps);
    assert.deepEqual([got.route, got.pending?.kind, got.pending?.mission?.goal], ['ask', 'hand', 'send the note to Ravi']);
  });
});

describe('hands-free: finding something out never ends in "I could not find that" (28 Dec 2026)', () => {
  const searching = (thoughts: string[], heard: Record<string, string> = {}, sort = 'planner') => {
    const w = world({ answers: sorted(who(sort, 0.95)), thoughts });
    const asked: string[] = [];
    w.deps.webSearch = async (query) => { asked.push(query); return heard[query] ?? 'Nothing about it.'; };
    return { w, asked };
  };
  const speak = (text: string): string => JSON.stringify({ say: text });

  it('searches once more with other words and answers from that', async () => {
    const { w, asked } = searching(['{"web":"visa round"}', '{"web":"visa round november"}', speak('Architects got none.')], { 'visa round november': 'Architects: none.' });
    const got = await handleUtterance(said('which jobs got no invitations', { handsFree: true }), w.deps);
    assert.deepEqual([got.route, got.show, asked], ['done', 'Architects got none.', ['visa round', 'visa round november']]);
    assert.match(w.turns[2], /Architects: none\./);
  });

  it('goes on with the phone browser when the searches were not enough', async () => {
    const { w } = searching(['{"web":"a"}', '{"web":"b"}', '{"web":"c"}', JSON.stringify({ steps: ['Tap the search box'], note: 'Looking on the page' })]);
    const got = await handleUtterance(said('which jobs got no invitations', { handsFree: true }), w.deps);
    assert.equal(got.route, 'job');
    assert.match(w.turns[3], /No more searches/);
    assert.equal(w.sent.length, 0);
  });

  it('else it goes to the assistant in the background, unasked, with the talk before it', async () => {
    const { w, asked } = searching([speak('It was on 12 November.'), '{"web":"a"}', '{"web":"b"}', '{"web":"c"}', '{"web":"d"}'], {}, 'question');
    const session = fresh();
    await handleUtterance(said('when was the last skilled visa round', { session, handsFree: true }), w.deps);
    const got = await handleUtterance(said('which jobs got no invitations', { session, handsFree: true }), w.deps);
    assert.deepEqual([got.route, got.pending, asked], ['assistant', undefined, ['a', 'b']]);
    assert.match(got.show, /^I'm looking that up in the background/);
    assert.equal(w.sent.length, 1);
    assert.ok(w.sent[0].startsWith('which jobs got no invitations'), w.sent[0]);
    assert.match(w.sent[0], /Only find this out/);
    assert.match(w.sent[0], /skilled visa round[\s\S]*12 November/);
  });

  it('what spends money or does more than ask is never sent off unasked', async () => {
    const four = ['{"web":"a"}', '{"web":"b"}', '{"web":"c"}', '{"web":"d"}'];
    const book = searching(four).w;
    const got = await handleUtterance(said('find the cheapest flight and book it', { handsFree: true }), book.deps);
    assert.deepEqual([got.route, got.pending?.kind, book.sent.length], ['ask', 'hand', 0]);
    const pay = world({ answers: sorted(who('planner', 0.95, { money: { type: 'noul', noul: 0.9 } })), thoughts: '{"computer":true,"find":true,"why":"booking"}' });
    const paid = await handleUtterance(said('find the cheapest flight and book it', { handsFree: true, full: true }), pay.deps);
    assert.deepEqual([paid.route, pay.sent.length], ['ask', 0]);
  });

  it('a search after a look at their notes is read too', async () => {
    const { w, asked } = searching(['{"lookup":"which visa do they want"}', '{"web":"visa round"}', speak('It was on 4 December.')]);
    w.deps.brain = (async () => 'Skilled independent') as unknown as LiveDeps['brain'];
    const got = await handleUtterance(said('when was my visa round', { handsFree: true }), w.deps);
    assert.deepEqual([got.show, asked], ['It was on 4 December.', ['visa round']]);
  });

  it('a long look-up the model gives away goes at once, also from a locked phone; anything else is still asked about', async () => {
    const find = world({ answers: sorted(who('planner', 0.95)), thoughts: '{"computer":true,"find":true,"why":"many pages to compare"}' });
    const got = await handleUtterance(said('compare the last five visa rounds', { handsFree: true, locked: true }), find.deps);
    assert.deepEqual([got.route, find.sent.length], ['assistant', 1]);
    const work = world({ answers: sorted(who('planner', 0.95)), thoughts: '{"computer":true,"why":"long writing"}' });
    const other = await handleUtterance(said('write a report about it', { handsFree: true }), work.deps);
    assert.deepEqual([other.route, other.pending?.kind, work.sent.length], ['ask', 'hand', 0]);
    // Not called by voice: nothing goes without their yes.
    const held = world({ answers: sorted(who('planner', 0.95)), thoughts: '{"computer":true,"find":true,"why":"many pages"}' });
    const third = await handleUtterance(said('compare the last five visa rounds'), held.deps);
    assert.deepEqual([third.route, held.sent.length], ['ask', 0]);
  });
});

describe('hands-free: what is only shown (30 Dec 2026)', () => {
  const step = (thought: Record<string, unknown>) => {
    const w = world({ thoughts: JSON.stringify(thought) });
    return handleStep(ended({ handsFree: true, mission: { goal: 'play it', turns: 1, trail: [] } }), w.deps);
  };

  it('shows a bare confirmation without reading it, and reads answers, questions and failures', async () => {
    const quiet = await step({ say: 'It is playing.', quiet: true });
    assert.deepEqual([quiet.route, quiet.show, quiet.say], ['done', 'It is playing.', '']);
    for (const thought of [{ say: 'It is 30 degrees.' }, { say: 'I could not find that chat.' }, { say: 'Which one?', quiet: true }, { say: 'Tell me the words', listen: true, quiet: true }]) {
      const got = await step(thought);
      assert.deepEqual([got.show, got.say], [thought.say, undefined], thought.say);
    }
  });

  it('reads a question that still waits, also after a line it need not read', async () => {
    const w = world({ answers: (purpose) => (purpose === 'live-confirm' ? { confirm: { choice: 'other', probabilities: { other: 0.95 } } } : who('question', 0.95)), thoughts: JSON.stringify({ say: 'It is open.', quiet: true }) });
    const pending: LivePending = { kind: 'press', x: 1, y: 2, label: 'Send', say: 'Shall I press Send?', mission: { goal: 'send the note', turns: 1, trail: [] } };
    const got = await handleUtterance(said('is it open', { handsFree: true, pending }), w.deps);
    assert.match(got.show, /^It is open\. .*Send/);
    assert.equal(got.say ?? got.show, got.show);
  });

  it('reads nothing for a job that ended as asked', async () => {
    const w = world({ answers: { met: { type: 'noul', noul: 0.99 } } });
    const got = await handleStep(ended({ handsFree: true, heard: 'open WhatsApp', status: 'opened' }), w.deps);
    assert.deepEqual([got.show, got.say], ['Done: open WhatsApp', '']);
  });

  it('reads only what is worth it of two requests said in one breath', async () => {
    const run = async (first: Record<string, unknown>, second: Record<string, unknown>) => {
      const w = world({ answers: sorted(who('planner', 0.97)), thoughts: [{ say: 'Said while the job runs.' }, first, second].map((one) => JSON.stringify(one)) });
      w.decision = { do: 'plan', text: '', brief: '', then: ['what is the time'], why: '', by: 'm', ms: 1 };
      const session = fresh();
      await handleUtterance(said('play it and then what is the time', { session, busy: true, handsFree: true }), w.deps);
      w.decision = null;
      const got = await handleStep(ended({ session, handsFree: true, mission: { goal: 'play it', turns: 1, trail: [] } }), w.deps);
      return [got.show, got.say];
    };
    assert.deepEqual(await run({ say: 'It is playing.', quiet: true }, { say: 'It is noon.' }), ['It is playing. Next: It is noon.', 'It is noon.']);
    assert.deepEqual(await run({ say: 'It is 30 degrees.' }, { say: 'It is open.', quiet: true }), ['It is 30 degrees. Next: It is open.', 'It is 30 degrees.']);
  });

  it('tells the planner so in a hands-free session only', async () => {
    const w = world({ thoughts: say('Noon.') });
    await handleStep(ended({ handsFree: true, mission: { goal: 'find it', turns: 1, trail: [] } }), w.deps);
    await handleStep(ended({ mission: { goal: 'find it', turns: 1, trail: [] } }), w.deps);
    assert.deepEqual(w.turns.map((turn) => turn.includes('put "quiet": true')), [true, false]);
    assert.ok(!TALK_STABLE.includes('"quiet"'));
  });
});
