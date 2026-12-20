/**
 * Live voice control: who picks up what the phone heard, how pieces of one request become one, what is
 * remembered, and how a request is worked out on the phone itself. No network: every outside call is faked.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  handleStep, handleUtterance, handOver, news, receive, giveBack, soFar, parsePlan, parseThought, sortQuestions, cleanApps, cleanMission, aboutPaying, hideSecrets, madeUp, misheard, spelled, takeSecrets, ungreeted,
  LIVE_ENGAGED_MS, LIVE_MISSION_TURNS, LIVE_PIN_QUIET, LIVE_QUIET, LIVE_SECRET_MS, LIVE_LOOK_ANYWAY, LIVE_TRAIL_MOST, LIVE_WAITS_LONG, TALK_STABLE, remembered, type LiveAnswers, type LiveDeps, type LiveMission, type LiveOutcome, type LivePending, type LiveReply,
  mediaMove, spokenApp, spokenNames, masterEvent, screenNames, relativeVolume,
} from '../live-mode.js';
import { LiveMaster, parseDecision, type MasterDecision } from '../live-master.js';
import { AGY_DEFAULT_MODEL, agyModel, agySwitch, brainNotes, defaultLiveDeps, devinAnswered, groqAnswered, groqReady, handleVoiceLiveRoute, holdRestart, liveKind, LIVE_UNHEARD_BYTES, nameGroups, withNames } from '../live-mode-route.js';
import { WarmModel, formatWarmInput, parseWarmLine } from '../live-warm.js';

const APPS = [{ label: 'WhatsApp', package: 'com.whatsapp' }, { label: 'YouTube', package: 'com.google.android.youtube' }];
const TUBE = APPS.map((a) => (a.label === 'YouTube' ? { ...a, search: true as const } : a));
const NO_JOB = { goal: '', steps: [], values: {}, notes: {}, plain: [] };

interface World {
  deps: LiveDeps;
  asked: Array<{ purpose: string; request: { state: unknown; questions: Record<string, unknown> } }>;
  thought: Array<{ turn: string; stable: string; picture?: string }>;
  sent: string[];
  logged: Array<Record<string, unknown>>;
  later: (ms: number) => void;
}

/** thoughts: what the model replies; a list is used up one by one, anything else is said every time. */
function world(o: {
  answers?: LiveAnswers | null | ((purpose: string) => LiveAnswers | null);
  thoughts?: string | null | Array<string | null>;
  heard?: string | null;
  assistant?: boolean;
} = {}): World {
  let clock = 1_000_000;
  const queue = Array.isArray(o.thoughts) ? [...o.thoughts] : [];
  const w: World = { asked: [], thought: [], sent: [], logged: [], later: (ms) => { clock += ms; }, deps: undefined as unknown as LiveDeps };
  w.deps = {
    transcribe: async () => (o.heard === undefined ? 'open WhatsApp' : o.heard),
    ask: async (request, purpose) => {
      w.asked.push({ purpose, request });
      return typeof o.answers === 'function' ? o.answers(purpose) : o.answers === undefined ? null : o.answers;
    },
    think: async (parts) => {
      w.thought.push(parts);
      clock += 500;
      const text = Array.isArray(o.thoughts) ? queue.shift() : o.thoughts;
      return text === undefined || text === null ? null : { text, by: 'model' };
    },
    notes: () => 'Chats are on WhatsApp.',
    toAssistant: async (text) => { w.sent.push(text); return o.assistant !== false; },
    log: (entry) => { w.logged.push(entry); },
    now: () => clock,
  };
  return w;
}

const who = (choice: string, p: number, more: LiveAnswers = {}): LiveAnswers => ({
  who: { type: 'choice', choice, probabilities: { [choice]: p } }, money: { type: 'noul', noul: 0.02 }, meant: { type: 'noul', noul: 0.95 }, ...more,
});
const meant = (p: number): LiveAnswers => ({ meant: { type: 'noul', noul: p } });
const confirm = (choice: string, p: number, rest: LiveAnswers = who('planner', 0.9)) => (purpose: string): LiveAnswers =>
  (purpose === 'live-confirm' ? { confirm: { choice, probabilities: { [choice]: p } } } : rest);
let sessions = 0;
/** In letters: digits are what the PIN tests look for. */
const fresh = (): string => 'live-test-' + String(++sessions).replace(/\d/g, (d) => 'abcdefghij'[Number(d)]);
/** A session of its own unless one is named: what was said before in a session counts. */
const said = (text: string, more: Partial<Parameters<typeof handleUtterance>[0]> = {}) =>
  ({ session: fresh(), text, frontApp: 'Home screen', screen: 'x', apps: APPS, busy: false, ...more });
const ended = (more: Partial<Parameters<typeof handleStep>[0]> = {}) =>
  ({ session: fresh(), heard: 'x', job: NO_JOB, status: 'done', why: '', done: [], frontApp: 'YouTube', screen: 'x', apps: APPS, ...more });
const act = (more: Record<string, unknown>): string => JSON.stringify({ note: 'On it', app: '', steps: [], ...more });
const say = (text: string, listen = false): string => JSON.stringify({ say: text, listen });
type Press = Extract<LivePending, { kind: 'press' }>;
const COMPUTER = JSON.stringify({ computer: true, why: 'the report is long' });
const PRESS: Press = { kind: 'press', x: 5, y: 6, label: 'Send', say: 'Shall I press Send?' };

const player = (key: string, p: number, rest: LiveAnswers = who('ignore', 0.9, meant(0.2))): LiveAnswers => ({ ...rest, player: { type: 'choice', choice: key, probabilities: { [key]: p } } });

describe('live voice control: while something plays', () => {
  it('pauses with the media key, whoever the sorting thought it was for, also beside a running request', async () => {
    const w = world({ answers: player('pause', 0.8) });
    for (const busy of [false, true]) {
      const r = await handleUtterance(said('Report the video first.', { media: true, player: 'playing', busy, doing: 'order dinner' }), w.deps);
      assert.deepEqual([r.route, r.key, r.show, r.doing, r.job?.steps], ['player', 'pause', 'Paused', undefined, ['Pause what is playing']]);
    }
    assert.equal(w.thought.length, 0, 'no model');
  });

  it('asks about the key only when something plays or was paused, and needs to be sure', async () => {
    const w = world({ answers: player('none', 0.9) });
    await handleUtterance(said('hello'), w.deps);
    assert.deepEqual(Object.keys((w.asked[0].request.questions.player as { criteria: Record<string, string> }).criteria), ['volume', 'none'], 'with nothing playing only the sound can be changed');
    await handleUtterance(said('hello', { player: 'paused' }), w.deps);
    const asked = w.asked[w.asked.length - 1].request.questions.player as { criteria: Record<string, string> };
    assert.deepEqual(Object.keys(asked.criteria), ['play', 'next', 'previous', 'seek', 'volume', 'none']);
    assert.equal((await handleUtterance(said('hm', { media: true, player: 'playing' }), world({ answers: player('pause', 0.6) }).deps)).route, 'ignore');
  });

  it('takes a bare stop for the video only when nothing else is going on', async () => {
    const run = async (more: Parameters<typeof said>[1]) => (await handleUtterance(said('Stop it.', more), world({ answers: who('stop_job', 0.9) }).deps)).route;
    assert.equal(await run({ media: true, player: 'playing' }), 'player');
    assert.equal(await run({ media: true, player: 'playing', busy: true }), 'stop_job');
    assert.equal(await run({ player: 'paused' }), 'stop_job');
  });
});

describe('live voice control: what the recordings of 19 Dec 2026 showed', () => {
  it('makes two touches of one step that names both', () => {
    const steps = (line: string) => parsePlan(act({ steps: [line] }), 'x', APPS)?.job?.steps;
    assert.deepEqual(steps('Touch 90,110: the video, to show its controls, then touch 180,145: the pause button'), ['Touch 90,110: the video, to show its controls', 'touch 180,145: the pause button']);
    assert.deepEqual(steps('Tap Save, then touch base with him'), ['Tap Save, then touch base with him']);
  });

  it('does what comes first and then goes off', async () => {
    const w = world({ answers: who('end_session', 0.46), thoughts: act({ steps: ['Open the notifications', 'Tap Stop'], finished: true, off: true }) });
    const r = await handleUtterance(said('Now stop the screen recording first and then the live mode.'), w.deps);
    assert.deepEqual([r.route, r.off, r.job?.steps.length], ['job', true, 2]);
    assert.equal((await handleUtterance(said('Okay, that is all, you can switch off now.'), world({ answers: who('end_session', 0.99) }).deps)).route, 'end');
  });

  it('answers an open question instead of switching off on a doubtful goodbye', async () => {
    const session = fresh();
    const w = world({
      answers: who('end_session', 0.5),
      thoughts: [say('The cart is ready. Shall I order?', true), act({ steps: ['Tap Place order'], finished: true })],
    });
    const asked = await handleStep(ended({ session, mission: { goal: 'order groceries', turns: 2, trail: ['cart checked'] } }), w.deps);
    assert.equal(asked.question, true);
    const r = await handleUtterance(said("Okay. That's it.", { session, doing: 'order groceries' }), w.deps);
    assert.deepEqual([r.route, r.job?.steps], ['job', ['Tap Place order']]);
  });

  it('switches off only when plainly told to, never on praise or a goodbye it is not sure of', async () => {
    const w = world({ answers: who('end_session', 0.8), thoughts: JSON.stringify({ ignore: true }) });
    const r = await handleUtterance(said("Fantastic. That's it."), w.deps);
    assert.notEqual(r.route, 'end');
    assert.equal(w.thought.length, 1, 'the model works out what it was');
    assert.equal((await handleUtterance(said('Switch off live mode.'), world({ answers: who('end_session', 0.97) }).deps)).route, 'end');
  });

  it('keeps room talk out of the running work and only notes it as overheard', async () => {
    const busy = { busy: true, doing: 'book a cab to the airport' };
    const w = world({ answers: who('planner', 0.5, meant(0.6)) });
    const r = await handleUtterance(said('What time is dinner tonight?', busy), w.deps);
    assert.deepEqual([r.route, r.show, w.thought.length], ['ignore', '', 0]);
  });

  it('cancels a thing in the world instead of its own work on it', async () => {
    const run = async (p: number) => (await handleUtterance(said('Cancel the order', { busy: true, doing: 'order dinner' }), world({ answers: who('stop_job', p) }).deps)).route;
    assert.deepEqual([await run(0.43), await run(0.98)], ['adjust', 'stop_job']);
  });

  it('presses nothing on a broken-off remark', async () => {
    const run = (more: LiveAnswers) => handleUtterance(said('Fantastic. Now', { pending: PRESS }), world({ answers: confirm('other', 0.6, who('ignore', 0.98, more)), thoughts: '{"press":true}' }).deps);
    assert.notEqual((await run({ ...meant(0.3), cut: { type: 'noul', noul: 0.95 } })).route, 'press');
    assert.notEqual((await run(meant(0.3))).route, 'press');
  });

  it('uses the search box of an app that shows an old page instead of the search', async () => {
    const w = world({ thoughts: act({ app: 'YouTube', steps: ['Tap Search'] }) });
    const mission = { goal: 'find it', turns: 1, trail: ['Looking -> searched YouTube for "history of India"'] };
    await handleStep(ended({ status: 'opened', apps: TUBE, mission, screen: 'YRF channel, Subscribe' }), w.deps);
    assert.match(w.thought[0].turn, /shows another page, not the search/);
    await handleStep(ended({ status: 'opened', apps: TUBE, mission, screen: 'History of India, 3 results' }), w.deps);
    assert.doesNotMatch(w.thought[1].turn, /another page/);
  });
});

describe('live voice control: sorting', () => {
  it('opens a named app on the phone itself, with no model', async () => {
    const w = world({ answers: who('open_app', 0.99, { app: { choice: 'a0', probabilities: { a0: 0.97 } } }) });
    const r = await handleUtterance(said('open WhatsApp'), w.deps);
    assert.deepEqual([r.route, r.launch, r.job, r.quiet], ['open_app', 'com.whatsapp', undefined, undefined]);
    assert.deepEqual([w.thought.length, w.asked.length], [0, 1], 'one ask sorts it');
  });

  it('gives a direct action to Jev as a goal-only job', async () => {
    const r = await handleUtterance(said('scroll down'), world({ answers: who('jev', 0.97) }).deps);
    assert.equal(r.route, 'job');
    assert.deepEqual(r.job, { goal: 'scroll down', steps: ['scroll down'], values: {}, notes: {}, plain: [] });
  });

  it('turns audio into words first and ignores silence or a stray sound', async () => {
    const heard = world({ heard: 'go back', answers: who('jev', 0.95) });
    assert.equal((await handleUtterance({ ...said(''), text: undefined, audio: Buffer.alloc(100) }, heard.deps)).heard, 'go back');
    const nothing = world({ heard: ' . ' });
    assert.equal((await handleUtterance({ ...said(''), text: undefined, audio: Buffer.alloc(100) }, nothing.deps)).route, 'ignore');
    assert.equal(nothing.asked.length, 0, 'nothing is sorted when nothing was said');
    const lost = world({ heard: null });
    const r = await handleUtterance({ ...said(''), text: undefined, audio: Buffer.alloc(100) }, lost.deps);
    assert.equal(r.route, 'failed', 'the person is told, not left waiting');
    assert.match(r.show, /say it again/);
  });

  it('asks about a long app list in two questions and takes the surest name', async () => {
    const many = Array.from({ length: 325 }, (_, i) => ({ label: 'App ' + i, package: 'p.x' + i }));
    const questions = sortQuestions(many) as Record<string, { criteria: Record<string, string> }>;
    assert.ok(Object.keys(questions.app.criteria).length <= 255 && Object.keys(questions.app2.criteria).length <= 255, 'Jev takes at most 255 choices');
    assert.equal(questions.app2.criteria.a324, 'App 324');
    const answers = who('open_app', 1, { app: { choice: 'none', probabilities: { none: 0.98 } }, app2: { choice: 'a300', probabilities: { a300: 0.97 } } });
    assert.equal((await handleUtterance(said('open app 300', { apps: many }), world({ answers }).deps)).launch, 'p.x300');
    assert.equal('app2' in sortQuestions(many.slice(0, 200)), false);
  });

  it('does at once what was clearly said to the phone, and lets the model judge the rest', async () => {
    const run = async (p: number, m: number, media = false) => {
      const w = world({ answers: who('jev', p, meant(m)), thoughts: '{"ignore":true}' });
      return [(await handleUtterance(said('turn on do not disturb', { media }), w.deps)).route, w.thought.length];
    };
    assert.deepEqual(await run(0.56, 0.96), ['job', 0]);
    assert.deepEqual(await run(0.56, 0.77), ['ignore', 1], 'a tutorial video sounds like this');
    assert.deepEqual(await run(0.95, 0.3), ['ignore', 1], 'a plain instruction to somebody else');
    assert.deepEqual(await run(0.56, 0.96, true), ['job', 0], 'the microphone takes the sound of a video out');
    assert.deepEqual(await run(0.56, 0.6, true), ['ignore', 1]);
    assert.deepEqual(await run(0.56, 0.4, true), ['ignore', 0], 'over a video a doubtful line is left alone');
  });

  it('leaves no trace of talk that is not for it', async () => {
    const w = world({ answers: who('ignore', 1, meant(0.04)) });
    const r = await handleUtterance(said('can you pass me the salt'), w.deps);
    assert.deepEqual([r.route, r.show, w.thought.length], ['ignore', '', 0]);
  });

  it('never lets money take the fast path', async () => {
    const w = world({ answers: who('planner', 0.9, { money: { type: 'noul', noul: 0.8 } }) });
    const r = await handleUtterance(said('pay the electricity bill'), w.deps);
    assert.deepEqual([r.route, r.pending?.kind, w.sent.length, w.thought.length], ['ask', 'hand', 0, 0]);
  });

  it('stops at once on the word, and lets "switch off" through while a job runs', async () => {
    const w = world();
    assert.equal((await handleUtterance(said('No, stop it.', { busy: true }), w.deps)).route, 'stop_job');
    assert.equal(w.asked.length, 0, 'nobody is asked about a plain stop');
    assert.equal((await handleUtterance(said('could you leave that alone now', { busy: true }), world({ answers: who('stop_job', 0.9) }).deps)).route, 'stop_job');
    assert.equal((await handleUtterance(said('live mode off'), world({ answers: who('end_session', 0.9) }).deps)).route, 'end');
  });

  it('lets the model decide alone when the sorting gave no answer', async () => {
    const w = world({ answers: null, thoughts: act({ app: 'WhatsApp' }) });
    assert.equal((await handleUtterance(said('open WhatsApp'), w.deps)).route, 'open_app');
    assert.equal(w.thought.length, 1);
  });

  it('offers "changes the request in hand" only when there is one', () => {
    const criteria = (q: Record<string, unknown>) => (q.who as { criteria: object }).criteria;
    assert.equal('adjust' in criteria(sortQuestions(APPS)), false);
    assert.ok('adjust' in criteria(sortQuestions(APPS, true)) && !('instead' in sortQuestions(APPS, true)), 'nothing runs, nothing to drop');
    assert.ok('instead' in sortQuestions(APPS, true, true));
  });

  it('tells the sorter the words are a machine\'s and may be misheard, except over a video (19 Dec 2026)', () => {
    const text = (q: Record<string, unknown>, key: string) => (q[key] as { instructions: string }).instructions;
    assert.match(text(sortQuestions(APPS), 'who'), /sound like/);
    assert.match(text(sortQuestions(APPS), 'meant'), /sound like/);
    assert.match(text(sortQuestions(APPS, false, false, false, undefined, true), 'who'), /sound like/);
    assert.doesNotMatch(text(sortQuestions(APPS, false, false, false, undefined, true), 'meant'), /sound like/, 'a line of the video must not sound meant');
    assert.doesNotMatch(text(sortQuestions(APPS, false, false, false, 'paused'), 'meant'), /sound like/);
  });

  it('hears the names of people as well as the apps', async () => {
    const w = world({ answers: who('open_app', 0.95) });
    const given: string[][] = [];
    await handleUtterance(said('', { audio: Buffer.alloc(100) }), { ...w.deps, names: () => ['Hemir'], transcribe: async (_, __, names = []) => { given.push(names); return 'open WhatsApp'; } });
    assert.equal(given[0][0], 'Hemir');
    assert.ok(given[0].includes(APPS[0].label));
  });
});

describe('live voice control: one request said in pieces', () => {
  /** Pieces 1, 2, 3 ... of one session, none of them acted on yet. */
  const speak = (w: World, session: string) => {
    let seq = 0;
    return (text: string, more: Partial<Parameters<typeof handleUtterance>[0]> = {}) => handleUtterance(said(text, { session, seq: ++seq, since: 1, ...more }), w.deps);
  };
  const cut = { cut: { type: 'noul', noul: 0.97 } };

  it('answers all the pieces as one, and remembers them as one', async () => {
    const session = fresh();
    const w = world({ answers: who('explore', 0.9), thoughts: act({ app: 'YouTube', search: 'x', steps: ['Tap Search'] }) });
    const next = speak(w, session);
    await next('Can you play some good');
    const r = await next('videos about architecture');
    assert.equal(r.heard, 'Can you play some good videos about architecture');
    assert.deepEqual(w.asked.map((a) => a.purpose), ['live-sort', 'live-more', 'live-sort']);
    assert.match(JSON.stringify(w.asked[2].request.state), /Can you play some good videos about architecture/);
    await handleUtterance(said('the longer one', { session, seq: 3, since: 3 }), w.deps);
    const talk = w.thought[2].turn;
    assert.equal(talk.split('Can you play some good').length, 2, 'said once, not in two versions');
    assert.match(talk, /Person: Can you play some good videos about architecture\nPhone: On it/);
    assert.equal((await handleUtterance(said('go back', { session, seq: 4, since: 4 }), world({ answers: who('jev', 0.97) }).deps)).heard, 'go back', 'what was acted on is not said again');
  });

  it('drops what was decided about half of it, and nothing is passed on twice', async () => {
    const session = fresh();
    let free: (text: string) => void = () => undefined;
    const w = world({ answers: who('planner', 0.9) });
    const slow = { ...w.deps, think: (parts: { stable: string; turn: string }) => { w.thought.push(parts); return new Promise<{ text: string; by: string }>((resolve) => { free = (text) => resolve({ text, by: 'model' }); }); } };
    const first = handleUtterance(said('Write to Kavita that', { session, seq: 1, since: 1 }), slow);
    while (w.thought.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    const second = handleUtterance(said('I am late', { session, seq: 2, since: 1 }), { ...w.deps, think: async () => ({ text: say('Fine'), by: 'model' }) });
    await second;
    free('{"computer":true,"why":"half"}');
    assert.equal((await first).route, 'ignore');
    assert.equal(w.sent.length, 0);
  });

  it('hands a request to the assistant only once the app says that the person is done', async () => {
    const session = fresh();
    const w = world({ answers: who('assistant', 0.95), thoughts: COMPUTER });
    const next = speak(w, session);
    assert.deepEqual([(await next('Ask my assistant to write the report on sales')).hand, w.sent.length], [true, 0]);
    const whole = await next('with the numbers of last week');
    assert.deepEqual([whole.route, whole.hand, w.sent.length], ['assistant', true, 0]);
    assert.equal((await handOver(session, 1, w.deps)).route, 'failed', 'the half that was replaced is gone');
    await next('for the whole team');
    const sent = await handOver(session, 3, w.deps);
    assert.equal(sent.route, 'assistant');
    assert.match(w.sent[0], /^Ask my assistant to write the report on sales with the numbers of last week for the whole team\n\n\(Live voice mode worked on this.*Left for the computer: the report is long/);
    assert.equal(w.sent.length, 1);
    const old = world({ answers: who('assistant', 0.95), thoughts: COMPUTER });
    await handleUtterance(said('Let my assistant write the report'), old.deps);
    assert.equal(old.sent.length, 1, 'an app that numbers nothing does not ask for it either');
  });

  it('does a whole request said first, when the talk after it is taken with it as not for the phone (19 Dec 2026)', async () => {
    const session = fresh();
    let sorts = 0;
    const answers = (purpose: string): LiveAnswers => (purpose !== 'live-sort' ? who('planner', 0.9)
      : ++sorts === 2 ? who('ignore', 0.9, meant(0.1)) : who('planner', 0.9, meant(0.93)));
    let free: (text: string) => void = () => undefined;
    const w = world({ answers, thoughts: act({ steps: ['Drag the video to the middle'] }) });
    const slow = { ...w.deps, think: (parts: { stable: string; turn: string }) => { w.thought.push(parts); return new Promise<{ text: string; by: string }>((resolve) => { free = (text) => resolve({ text, by: 'model' }); }); } };
    const first = handleUtterance(said('Pause it and go to the middle of the video.', { session, seq: 1, since: 1, media: true }), slow);
    while (w.thought.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    const second = await handleUtterance(said('The classrooms are all different nowadays.', { session, seq: 2, since: 1, media: true }), w.deps);
    free(act({ steps: ['x'] }));
    assert.equal((await first).route, 'ignore', 'the first answer is not used: it was replaced');
    assert.equal(second.route, 'job');
    assert.equal(second.heard, 'Pause it and go to the middle of the video.');
    assert.ok(w.logged.some((entry) => entry.kind === 'kept'));
    const talk = world({ answers: who('ignore', 0.9, meant(0.1)) });
    await handleUtterance(said('So the school bus', { session: 'live-talk-only', seq: 1, since: 1, media: true }), talk.deps);
    assert.equal((await handleUtterance(said('comes at eight', { session: 'live-talk-only', seq: 2, since: 1, media: true }), talk.deps)).route, 'ignore', 'talk stays talk');
    assert.equal(talk.logged.some((entry) => entry.kind === 'kept'), false);
  });

  it('keeps what was said before a cough', async () => {
    const session = fresh();
    const w = world({ answers: who('planner', 0.9), thoughts: act({ app: 'WhatsApp', steps: ['Tap Priya'] }) });
    const r = await handleUtterance(said('open my chat with Priya', { session, seq: 1, since: 1 }), w.deps);
    const after = await handleUtterance(said('.', { session, seq: 2, since: 1 }), w.deps);
    assert.deepEqual({ ...after, quiet: r.quiet }, r);
  });

  it('waits longer when a sentence breaks off or is dictated, and not at all for a plain press', async () => {
    const quiet = async (answers: LiveAnswers, text: string, session = fresh()) =>
      (await handleUtterance(said(text, { session }), world({ answers, thoughts: say('What should I write?', true) }).deps)).quiet;
    assert.equal(await quiet(who('jev', 0.97), 'scroll down'), undefined);
    assert.equal(await quiet(who('planner', 0.9), 'message Kavita'), LIVE_QUIET.workedOut);
    assert.equal(await quiet(who('planner', 0.9, cut), 'message Kavita that'), LIVE_QUIET.goesOn);
    const session = fresh();
    await quiet(who('planner', 0.9), 'message Kavita', session);
    assert.equal(await quiet(who('ignore', 0.9, meant(0.1)), 'the second one', session), LIVE_QUIET.workedOut, 'a short answer');
    assert.equal(await quiet(who('ignore', 0.9, meant(0.1)), 'So I think most of the things we discussed', session), LIVE_QUIET.goesOn);
  });

  it('waits for the rest of what it could make nothing of, only in the middle of a talk with it', async () => {
    const session = fresh();
    const w = world({ answers: who('ignore', 0.9, { ...meant(0.1), ...cut }), thoughts: '{"ignore":true}' });
    assert.equal((await handleUtterance(said('so in fact the', { session }), w.deps)).quiet, undefined);
    w.deps.ask = async () => who('explore', 0.9);
    await handleUtterance(said('find me a film', { session }), w.deps);
    w.deps.ask = async () => who('ignore', 0.9, { ...meant(0.1), ...cut });
    assert.equal((await handleUtterance(said('so in fact the', { session }), w.deps)).quiet, LIVE_QUIET.goesOn);
  });

  it('shows the words at once, and only those that were for it', async () => {
    const shown: LiveReply[] = [];
    const run = (text: string, answers: LiveAnswers, session: string) => handleUtterance(said(text, { session, onWords: (r) => { shown.push(r); } }), world({ answers, thoughts: '{"ignore":true}' }).deps);
    const session = fresh();
    await run('find me a film', who('explore', 0.9), session);
    await run('did you lock the door', who('ignore', 0.9, meant(0.05)), session);
    const long = 'the first thing I want to say is rather long, '.repeat(4) + 'and these are the last words';
    await run(long, who('planner', 0.9), session);
    assert.deepEqual(shown.slice(0, 2).map((r) => [r.route, r.show]), [['thinking', '“find me a film”'], ['thinking', '']]);
    assert.match(shown[2].show, /^“….*and these are the last words”$/);
  });
});

describe('live voice control: what it remembers', () => {
  it('gives the model the whole talk, with what was said to others marked', async () => {
    const session = fresh();
    const w = world({ answers: who('ignore', 0.9, meant(0.05)), thoughts: [say('It is open.'), act({ steps: ['Type the reply'] })] });
    await handleUtterance(said('samples can be shared', { session }), w.deps);
    assert.equal(w.thought.length, 0, 'nothing was said to the phone yet');
    w.deps.ask = async () => who('planner', 0.95);
    await handleUtterance(said('open the chat with Kabir', { session }), w.deps);
    await handleUtterance(said('type what you think you need to send', { session }), w.deps);
    assert.match(w.thought[1].turn, /Talk so far:\nOverheard: samples can be shared\nPerson: open the chat with Kabir\nPhone: It is open\.\n/);
    assert.match(w.thought[1].turn, /The person just said: "type what you think you need to send"$/);
    await handleUtterance(said('hello', { session: fresh() }), w.deps);
    assert.doesNotMatch(w.thought[2].turn, /samples/, 'never over to another session');
  });

  it('lets the model hear every line for a while after something said to the phone', async () => {
    const session = fresh();
    const w = world({ answers: who('planner', 0.95), thoughts: '{"ignore":true}' });
    await handleUtterance(said('send a message like this', { session }), w.deps);
    w.deps.ask = async () => who('ignore', 0.9, meant(0.03));
    const line = (text: string, media = false) => handleUtterance(said(text, { session, media }), w.deps);
    assert.deepEqual([(await line('the physical part is what I liked')).show, w.thought.length], ['', 2], 'a dictated line sounds like talk to somebody else');
    await line('and the rest is dense', true);
    assert.equal(w.thought.length, 2, 'not what a video says');
    w.later(LIVE_ENGAGED_MS + 1000);
    await line('did you lock the door');
    assert.equal(w.thought.length, 2, 'later the sorting decides again');
  });

  it('takes the next words as the answer to what it asked', async () => {
    const session = fresh();
    const w = world({ answers: who('planner', 0.95), thoughts: [say('What should I write?', true), act({ steps: ['Type it'], values: { message: 'I am late' } })] });
    await handleUtterance(said('message Kavita', { session }), w.deps);
    w.deps.ask = async () => who('ignore', 0.97, meant(0.02));
    const r = await handleUtterance(said('I am late', { session, doing: 'message Kavita' }), w.deps);
    assert.deepEqual([r.route, r.job?.values.message], ['job', 'I am late']);
    assert.match(w.thought[1].turn, /Request in hand: "message Kavita"/);
  });

  it('gives the assistant what was said before, without what others said', async () => {
    const session = fresh();
    const w = world({ answers: who('ignore', 0.9, meant(0.05)) });
    await handleUtterance(said('the milk is finished', { session }), w.deps);
    w.deps.ask = async () => who('jev', 0.97);
    await handleUtterance(said('scroll down', { session }), w.deps);
    w.deps.ask = async () => who('assistant', 0.97);
    w.deps.think = async () => ({ text: COMPUTER, by: 'model' });
    await handleUtterance(said('my assistant can write the report', { session }), w.deps);
    assert.match(w.sent[0], /^my assistant can write the report\n\n.*\n\n\(Said in live mode before this:\nPerson: scroll down\nPhone: On it\)$/);
  });

  it('keeps what the last request found for the one after it', async () => {
    const session = fresh();
    const w = world({ answers: who('explore', 0.95), thoughts: [say('Reddit: a new points test starts 1 July 2027.'), act({ app: 'WhatsApp' })] });
    await handleUtterance(said('check Reddit for visa news', { session }), w.deps);
    await handleUtterance(said('copy the latest news into a note', { session }), w.deps);
    assert.match(w.thought[1].turn, /Person: check Reddit for visa news\nPhone: Reddit: a new points test starts 1 July 2027\./);
    assert.match(JSON.stringify(w.asked[1].request.state), /points test/, 'the sorting knows it too');
  });

  it('looks one thing up in the notes when the model asks, and keeps it for the session', async () => {
    const asked: string[] = [];
    const plan = act({ app: 'WhatsApp', steps: ['Tap Search'] });
    const w = world({ answers: who('planner', 0.95), thoughts: ['{"lookup":"Who is Ravi?"}', plan, plan] });
    w.deps.brain = async (q) => { asked.push(q); return 'A colleague.'; };
    const session = fresh();
    assert.equal((await handleUtterance(said('message Ravi', { session }), w.deps)).launch, 'com.whatsapp');
    assert.match(w.thought[1].turn, /Looked up in the notes: Who is Ravi\? A colleague\./);
    await handleUtterance(said('message Ravi again', { session }), w.deps);
    assert.deepEqual(asked, ['Who is Ravi?']);
    assert.match(w.thought[2].turn, /A colleague\./);
    for (const fact of ['', null]) {
      const none = world({ answers: who('question', 0.95), thoughts: ['{"lookup":"Who is Ravi?"}', say('I do not know.')] });
      none.deps.brain = async () => { if (fact === null) throw new Error('down'); return fact; };
      assert.equal((await handleUtterance(said('who is Ravi'), none.deps)).show, 'I do not know.');
      assert.match(none.thought[1].turn, /Not written down there/);
    }
  });

  it('asks the person what only the person knows', async () => {
    const asked: string[] = [];
    const run = async (lookup: string) => {
      const w = world({ answers: who('planner', 0.95), thoughts: [JSON.stringify({ lookup }), act({ app: 'WhatsApp' })] });
      w.deps.brain = async (q) => { asked.push(q); return 'x'; };
      return handleUtterance(said('book me a flight'), w.deps);
    };
    const mine = await run('Which city are you flying from?');
    assert.deepEqual([mine.route, mine.show, mine.question, asked.length], ['done', 'Which city are you flying from?', true, 0]);
    await run('Which app do you usually book with?');
    assert.deepEqual(asked, ['Which app do you usually book with?']);
  });

  it('tells the model the names they use, the time and what is in front', async () => {
    const w = world({ answers: who('planner', 0.95), thoughts: act({ app: 'WhatsApp' }) });
    await handleUtterance(said('message Meet', { frontApp: 'Chrome', screen: 'News' }), { ...w.deps, names: () => ['Kabir', 'Kavita'] });
    assert.match(w.thought[0].turn, /^Now: .*1970/);
    assert.match(w.thought[0].turn, /About the person: Chats are on WhatsApp\.\nNames they use: Kabir, Kavita\n/);
    assert.match(w.thought[0].turn, /App in front: Chrome\nApps on the phone: WhatsApp, YouTube\nScreen now:\nNews\n/);
    assert.equal(w.thought[0].stable, TALK_STABLE);
  });
});

describe('live voice control: people talking around', () => {
  const around = (more: number, rest: LiveAnswers = who('planner', 0.9)) => (purpose: string): LiveAnswers => (purpose === 'live-more' ? { more: { type: 'noul', noul: more } } : rest);
  const late = act({ app: 'WhatsApp', steps: ['Type the message'], values: { message: 'I am late' } });

  it('leaves talk in the room out of a request and does not let it start the wait again', async () => {
    // 18 Dec 2026, a request with the family around: every line of theirs started the wait again, and nothing was done for 22 s.
    const session = fresh();
    const w = world({ answers: around(0.05), thoughts: late });
    const one = await handleUtterance(said('message Kavita that I am late', { session, seq: 1, since: 1 }), w.deps);
    assert.deepEqual([one.route, one.quiet], ['job', LIVE_QUIET.workedOut]);
    w.later(1_000);
    const two = await handleUtterance(said('did you put the gas off', { session, seq: 2, since: 1 }), w.deps);
    assert.deepEqual([two.job, two.heard, w.thought.length], [one.job, 'message Kavita that I am late', 1], 'the request stands, and no model is asked again');
    assert.equal(two.quiet, LIVE_QUIET.workedOut - 1_500, 'the wait goes on from the last word that was for the phone');
    w.later(2_000);
    assert.equal((await handleUtterance(said('it is still on', { session, seq: 3, since: 1 }), w.deps)).quiet, 0, 'long enough: done at once, also while others talk');
    const more = await handleUtterance(said('because the car broke down', { session, seq: 4, since: 1 }), { ...w.deps, ask: world({ answers: around(0.9) }).deps.ask });
    assert.equal(more.heard, 'message Kavita that I am late because the car broke down', 'what others said is not part of it');
    assert.match(w.thought[1].turn, /Overheard: did you put the gas off\nOverheard: it is still on\n/, 'and the model knows of it');
  });

  it('counts a line as theirs when nobody can tell, and never leaves out a stop', async () => {
    const session = fresh();
    const w = world({ answers: around(0.16), thoughts: late });
    await handleUtterance(said('message Kavita', { session, seq: 1, since: 1 }), w.deps);
    assert.equal((await handleUtterance(said('that I am late', { session, seq: 2, since: 1 }), w.deps)).heard, 'message Kavita that I am late');
    assert.equal((await handleUtterance(said('now', { session, seq: 3, since: 1 }), { ...w.deps, ask: async () => null })).heard, 'message Kavita that I am late now');
    assert.equal((await handleUtterance(said('stop', { session, seq: 4, since: 1 }), world({ answers: around(0) }).deps)).route, 'stop_job');
  });

  it('lets a noise without words go by, but acts over no one who is speaking', async () => {
    const session = fresh();
    const w = world({ answers: around(0.9), thoughts: late });
    await handleUtterance(said('message Kavita that I am late', { session, seq: 1, since: 1 }), w.deps);
    w.later(9_000);
    const r = await handleUtterance(said(' . ', { session, seq: 2, since: 1 }), w.deps);
    assert.deepEqual([r.route, r.quiet, r.heard], ['job', 1, 'message Kavita that I am late']);
  });

  it('still passes a request on to the assistant when others talked after it', async () => {
    const session = fresh();
    const w = world({ answers: around(0.05, who('assistant', 0.95)), thoughts: COMPUTER });
    assert.equal((await handleUtterance(said('my assistant is to write the report on last week', { session, seq: 1, since: 1 }), w.deps)).hand, true);
    assert.equal((await handleUtterance(said('are you coming or not', { session, seq: 2, since: 1 }), w.deps)).hand, true);
    assert.equal((await handOver(session, 2, w.deps)).route, 'assistant');
    assert.match(w.sent[0], /^my assistant is to write the report on last week/);
  });

  it('shows nothing of their talk over an open question', async () => {
    const w = world({ answers: confirm('other', 0.9, who('ignore', 0.9, meant(0.3))), thoughts: '{"ignore":true}' });
    const shown: string[] = [];
    const r = await handleUtterance(said('we will go now', { pending: PRESS, onWords: (words) => shown.push(words.show) }), w.deps);
    assert.deepEqual([r.route, r.show, shown], ['ignore', '', ['']]);
  });
});

describe('live voice control: yes, no and what comes with it', () => {
  it('presses on a plain yes and drops it on a plain no, with nobody else asked', async () => {
    const yes = world({ answers: confirm('yes', 0.95) });
    assert.deepEqual((await handleUtterance(said('yes', { pending: PRESS }), yes.deps)).press, { x: 5, y: 6, label: 'Send' });
    assert.deepEqual(yes.asked.map((a) => a.purpose), ['live-confirm']);
    const no = world({ answers: confirm('no', 0.95) });
    const r = await handleUtterance(said('no', { pending: PRESS }), no.deps);
    assert.deepEqual([r.route, r.show, no.thought.length], ['cancelled', 'Okay, not pressed.', 0]);
    assert.equal((await handleUtterance(said('stop', { pending: PRESS }), world().deps)).route, 'cancelled');
  });

  it('works out what was said after the yes or the no, with the question still open', async () => {
    // 18 Dec 2026: "No. This is not the message. I dictated the whole message." got "Cancelled", and all but the no was lost.
    const w = world({ answers: confirm('no', 0.95), thoughts: act({ steps: ['Type the whole message'], values: { message: 'The whole message' } }) });
    const r = await handleUtterance(said('No. This is not the message. I dictated the whole message.', { pending: PRESS }), w.deps);
    assert.equal(r.route, 'job');
    assert.match(w.thought[0].turn, /This waits for their yes: "Shall I press Send\?"/);
    const but = world({ answers: confirm('yes', 0.95), thoughts: act({ steps: ['Type Sunday'] }) });
    assert.equal((await handleUtterance(said('yes but change it to Sunday', { pending: PRESS }), but.deps)).route, 'job', 'a yes that changes something presses nothing');
    const long = world({ answers: confirm('yes', 0.95), thoughts: '{"press":true}' });
    assert.equal((await handleUtterance(said('yes and you do not have to wait for me every time you do this', { pending: PRESS }), long.deps)).route, 'press');
  });

  it('keeps the press that waits when the model asks for it in its own words, or answers something in between', async () => {
    // A replay of 18 Dec 2026: "This is Amma's chat ... Shall I send it?", "Yes. And don't wait for me." got "I didn't understand what to do".
    const session = fresh();
    const own = world({ answers: confirm('other', 0.9, who('adjust', 0.9)), thoughts: say('This is the chat with Amma. Shall I send it?', true) });
    const r = await handleUtterance(said('I said Amma', { session, pending: PRESS }), own.deps);
    assert.deepEqual([r.route, r.question, r.pending], ['done', true, { ...PRESS, say: 'This is the chat with Amma. Shall I send it?' }]);
    const yes = world({ answers: confirm('yes', 0.95) });
    assert.equal((await handleUtterance(said("Yes. And don't wait for me.", { session, pending: r.pending }), yes.deps)).route, 'press');
    const run = (thought: string, sorted = 'adjust') => handleUtterance(said('what about it', { pending: PRESS }), world({ answers: confirm('other', 0.9, who(sorted, 0.9)), thoughts: thought }).deps);
    const between = await run(say('It says you go on Saturday.'), 'question');
    assert.deepEqual([between.show, between.question, (between.pending as Press | undefined)?.label], ['It says you go on Saturday. Shall I press Send?', true, 'Send']);
    assert.equal((await run(say('Go ahead.', true))).pending, undefined, 'a new text is coming');
    assert.equal((await run(say('Shall I change it to Sunday and send it?', true))).pending, undefined, 'a yes to that is no yes to the text as it stands');
    assert.equal((await run(say('What should I send to her?', true))).pending, undefined);
  });

  it('sends on a yes to its own question when no press was kept, and never presses nothing', async () => {
    const session = fresh();
    const w = world({ answers: who('adjust', 0.9), thoughts: [say('It is typed. Shall I send it?', true), '{"press":true}', act({ steps: ['Tap Send'], finished: true })] });
    await handleUtterance(said('type it and show me', { session, doing: 'write to Kabir' }), w.deps);
    const r = await handleUtterance(said("Yes. And don't wait for me.", { session, doing: 'write to Kabir' }), w.deps);
    assert.deepEqual(r.job?.steps, ['Tap Send']);
    assert.match(w.thought[2].turn, /No press is waiting: give the steps\./);
    const press = ended({ session, job: r.job!, status: 'needs_you', button: 'Send', x: 1, y: 2 });
    assert.deepEqual([(await handleStep(press, w.deps)).route, (await handleStep(press, w.deps)).route], ['press', 'ask'], 'not asked twice, and good for one press');
  });

  it('needs a clearer yes while the phone is playing sound, and no model gives it', async () => {
    const run = (p: number, media: boolean) => handleUtterance(said('yes', { pending: PRESS, media }), world({ answers: confirm('yes', p, who('ignore', 0.9, meant(0.05))), thoughts: '{"press":true}' }).deps);
    assert.equal((await run(0.8, true)).route, 'ignore');
    assert.equal((await run(0.8, false)).route, 'press');
    assert.equal((await run(0.95, true)).route, 'press');
  });

  it('asks before a press Jev calls final, and presses on a yes with the steps that are left', async () => {
    const job = { goal: 'message Priya', steps: ['Type the message', 'Tap Send', 'Go back'], values: { message: 'hi' }, notes: { message: 'the message' }, plain: ['message'] };
    const r = await handleStep(ended({ heard: 'message Priya', job, status: 'needs_you', why: 'this press may be final', done: ['Type the message'], button: 'Send', x: 900, y: 1800 }), world().deps);
    assert.equal(r.route, 'ask');
    assert.equal('say' in r, false, 'live mode makes no sound at all (operator, 18 Dec 2026)');
    assert.deepEqual((r.pending as Press).rest?.steps, ['Go back']);
    const pressed = await handleUtterance(said('yes send it', { pending: r.pending }), world({ answers: confirm('yes', 0.99) }).deps);
    assert.equal(pressed.route, 'press');
    assert.deepEqual([pressed.press, pressed.job?.steps], [{ x: 900, y: 1800, label: 'Send' }, ['Go back']]);
  });

  it('does not ask again when "send it" was just said about a text that stands in the box', async () => {
    const run = async (text: string, steps: string[], values = {}) => {
      const session = fresh();
      const w = world({ answers: who('adjust', 0.9), thoughts: act({ steps, values, finished: true }) });
      const r = await handleUtterance(said(text, { session, doing: 'write to Kabir' }), w.deps);
      const press = ended({ session, job: r.job!, status: 'needs_you', button: 'Send', x: 1, y: 2, done: steps.slice(0, -1) });
      return [(await handleStep(press, w.deps)).route, (await handleStep(press, w.deps)).route];
    };
    assert.deepEqual(await run('Yes, send it.', ['Tap Send']), ['press', 'ask'], 'one press, no more');
    assert.equal((await run('send it but fix the name first', ['Tap Send']))[0], 'ask');
    assert.equal((await run('send it', ['Type the message', 'Tap Send'], { message: 'write to Kabir' }))[0], 'ask', 'a text they have not seen');
  });

  it('asks before an Enter that may send, and takes no other final move for it', async () => {
    const job = { goal: 'send it', steps: ['Press Enter'], values: {}, notes: {}, plain: [] };
    const r = await handleStep(ended({ heard: 'send it', job, status: 'needs_you', key: 'enter' }), world().deps);
    assert.ok(r.route === 'ask' && (r.pending as Press).key === 'enter');
    assert.equal((await handleUtterance(said('yes', { pending: r.pending }), world({ answers: confirm('yes', 0.99) }).deps)).press?.key, 'enter');
    assert.notEqual((await handleStep(ended({ heard: 'send it', job, status: 'needs_you' }), world().deps)).pending?.kind, 'press', 'a swipe is never turned into a press');
    const search = { goal: 'g', steps: ['Type the name in the search box', 'Tap the chat with Kavita'], values: {}, notes: {}, plain: [] };
    const w = world({ thoughts: act({ steps: ['Tap Kavita'] }) });
    const over = await handleStep(ended({ heard: 'message Kavita hello and send it', job: search, status: 'needs_you', done: [search.steps[0]], key: 'enter' }), w.deps);
    assert.deepEqual(over.job?.steps, ['Tap Kavita'], 'Enter over a search is not a message');
    assert.match(w.thought[0].turn, /never presses Enter in a chat app/);
  });
});

describe('live voice control: what the model gives back', () => {
  const plan = {
    app: 'whatsapp', steps: ['Tap Search', 'Type the name', 'Tap the chat Priya', 'Type the message', 'Tap Send'], finished: true,
    values: { name: { what: 'the contact', text: 'Priya' }, message: { what: 'the message', text: 'I’m running ten minutes late' } },
  };

  it('opens the app first, types what it was given, and ends there when that completes the request', async () => {
    const w = world({ answers: who('planner', 0.98), thoughts: 'Here it is: ' + act(plan) });
    const r = await handleUtterance(said('message Priya that I am running ten minutes late'), w.deps);
    assert.deepEqual([r.route, r.launch, r.job?.steps.length, r.mission], ['job', 'com.whatsapp', 5, undefined]);
    assert.equal(r.job?.values.message, "I'm running ten minutes late");
    assert.deepEqual(r.job?.plain, ['message', 'name']);
    const more = world({ answers: who('planner', 0.98), thoughts: act({ ...plan, finished: false, request: 'Tell Priya that they are late' }) });
    const first = await handleUtterance(said('message Priya that I am running ten minutes late'), more.deps);
    assert.deepEqual([first.mission?.turns, first.mission?.goal, first.doing], [1, 'Tell Priya that they are late', 'Tell Priya that they are late']);
  });

  it('asks once more after a reply nobody can use, then offers it to the assistant', async () => {
    const second = world({ answers: who('planner', 0.98), thoughts: ['sorry', act(plan)] });
    assert.equal((await handleUtterance(said('message Priya that I am running ten minutes late'), second.deps)).route, 'job');
    assert.equal(second.logged[0].kind, 'unusable');
    const none = world({ answers: who('planner', 0.98), thoughts: null });
    const lost = await handleUtterance(said('message Priya'), none.deps);
    assert.deepEqual([lost.route, lost.pending?.kind, lost.pending?.mission?.goal, none.sent.length], ['ask', 'hand', 'message Priya', 0]);
  });

  it('keeps the lines of a list in a note, and none in a name or a search', () => {
    const typed = (values: object) => parsePlan(JSON.stringify({ steps: ['Type it'], values }), 'g', APPS)?.job?.values;
    assert.deepEqual(typed({ body: { what: 'the note', text: '• milk\n \n\n\n• eggs \r\n• rice ' } }), { body: '- milk\n\n- eggs\n- rice' });
    assert.deepEqual(typed({ query: { what: 'search words', text: 'cabs\nhome' } }), { query: 'cabs, home' });
  });

  it('refuses a plan it could not type or run', () => {
    const made = (raw: unknown) => parsePlan(JSON.stringify(raw), 'g', APPS);
    for (const bad of [{ steps: [] }, { steps: ['a'], values: { 'Bad Name': { text: 'x' } } }, { steps: ['a'], values: { msg: { text: 'नमस्ते' } } }, { steps: ['a'], values: { msg: { text: '100%s' } } }, { steps: Array(13).fill('x') }]) assert.equal(made(bad), null);
    assert.equal(made({ app: 'Telegram', steps: ['a'] })?.launch, undefined, 'an app not on the phone is not opened');
  });

  it('drops a first step that only opens the app the phone opens itself', () => {
    const made = (steps: string[], app = 'WhatsApp') => parsePlan(JSON.stringify({ app, steps }), 'g', APPS)?.job?.steps;
    assert.deepEqual(made(['Open WhatsApp', 'Open the chat with Priya']), ['Open the chat with Priya']);
    assert.deepEqual(made(['Open WhatsApp settings', 'Tap Chats']), ['Open WhatsApp settings', 'Tap Chats']);
    assert.deepEqual(made(['Open WhatsApp']), ['Open WhatsApp'], 'never leaves a job without steps');
    assert.deepEqual(made(['Open WhatsApp', 'Tap Calls'], ''), ['Open WhatsApp', 'Tap Calls']);
  });

  it('opens an app on its own results only when that app takes a search', () => {
    const made = (app: string, steps: string[] = []) => parsePlan(JSON.stringify({ app, search: 'lo-fi beats', steps }), 'g', TUBE);
    assert.deepEqual(made('YouTube'), { launch: 'com.google.android.youtube', app: 'YouTube', search: 'lo-fi beats' });
    assert.equal(made('WhatsApp'), null, 'nothing to do is no plan');
    assert.equal(made('WhatsApp', ['Tap Search'])?.search, undefined);
    assert.deepEqual(cleanApps([{ label: 'A', package: 'a.a', search: true }, { label: 'B', package: 'b.b', search: 'yes' }, { label: 'X', package: 'bad pkg' }, { label: 'B2', package: 'b.b' }]), [{ label: 'A', package: 'a.a', search: true }, { label: 'B', package: 'b.b' }]);
  });

  it('reads each kind of reply, and nothing else', () => {
    const read = (raw: unknown) => parseThought(JSON.stringify(raw), 'g', APPS);
    assert.deepEqual(read({ say: 'Canberra.' }), { do: 'say', text: 'Canberra.', listen: false });
    assert.deepEqual([read({ press: true })?.do, read({ ignore: true })?.do, read({ wait: true })?.do, read({ computer: true })?.do], ['press', 'ignore', 'wait', 'computer']);
    const open = read({ note: 'look', app: 'WhatsApp', steps: [] });
    assert.ok(open?.do === 'act' && open.plan.launch === 'com.whatsapp' && open.plan.job === undefined);
    const near = parseThought('{"app":"Google Keep","steps":["Tap New"]}', 'g', [{ label: 'Keep', package: 'a.keep' }]);
    assert.ok(near?.do === 'act' && near.plan.launch === 'a.keep', 'an app named a little differently');
    for (const bad of [{ note: 'x', steps: [] }, {}, { say: '' }]) assert.equal(read(bad), null);
    assert.equal(cleanMission({ goal: 5 }), undefined);
  });

  it('types no words the person did not say, no greeting either, and asks for them', async () => {
    const steps = ['Open the search box', 'Type the name', 'Tap the chat', 'Type the message in the text box', 'Tap Send'];
    const made = (text: string) => act({ app: 'WhatsApp', request: 'Tell Kavita hello and that all is ready', finished: true, steps, values: { person: { what: 'the name', text: 'Kavita' }, msg: { what: 'the message', text } } });
    const r = await handleUtterance(said('Can you message Kavita on WhatsApp?'), world({ answers: who('planner', 0.9), thoughts: made('Hello, all is ready!') }).deps);
    assert.deepEqual([r.job?.steps, Object.keys(r.job?.values ?? {})], [steps.slice(0, 3), ['person']], "the model's own account of it does not count as said");
    assert.ok(r.mission, 'and then it asks what to write');
    const told = await handleUtterance(said('Message Kavita on WhatsApp that I am running late'), world({ answers: who('planner', 0.9), thoughts: made('Hi Kavita, I am running late') }).deps);
    assert.deepEqual([told.job?.steps.length, told.job?.values.msg, told.mission], [5, 'I am running late', undefined]);
    const asks = await handleStep(ended({ frontApp: 'WhatsApp', mission: r.mission }), world({ thoughts: act({ steps: ['Type the message'], values: { msg: 'Hello Kavita!' } }) }).deps);
    assert.deepEqual([asks.route, asks.show, asks.question], ['done', 'It is open. What should I write?', true], 'the app beeps and leaves it on the screen');
    assert.equal(ungreeted('Hi Kabir, we can share it', 'say hi to him and that we can share it'), 'Hi Kabir, we can share it');
    assert.equal(ungreeted('Amma, what is there for food?', ''), 'Amma, what is there for food?');
    const job = { ...NO_JOB, steps: ['Type the note'], values: { note_body: 'Points test changes on 16 December.' }, notes: { note_body: 'the body of the note' } };
    assert.equal(madeUp(job, 'copy the latest news and put it in a Keep note', 'yes do that'), undefined);
    assert.equal(madeUp(job, 'message Kavita', 'message Kavita'), 'note_body');
  });

  it('shows the operator\'s own words for it only when a line meant for it made no sense', async () => {
    const run = async (answers: LiveAnswers) => (await handleUtterance(said('the thing from before'), world({ answers, thoughts: '{"ignore":true}' }).deps)).show;
    assert.equal(await run(who('planner', 0.6, meant(0.7))), "I didn't understand what to do. I heard: “the thing from before”");
    assert.equal(await run(who('ignore', 0.9, meant(0.4))), '');
  });
});

describe('live voice control: working a request out on the phone', () => {
  const look = act({ note: 'Opening YouTube to search', app: 'YouTube', steps: ['Tap Search', 'Type the search words'], values: { query: { what: 'search words', text: 'Australia documentary' } } });
  const pick = act({ note: 'The 45 minute geography film fits best', steps: ['Tap Australia: The Land Down Under'] });

  it('looks after each job, shows its note, and carries the trail on the phone', async () => {
    const session = fresh();
    const w = world({ answers: who('explore', 0.95), thoughts: [look, pick, say('Playing a 45 minute documentary on Australia.')] });
    const first = await handleUtterance(said('I want to watch an educational video on Australia', { session }), w.deps);
    assert.deepEqual([first.route, first.launch, first.show, first.mission?.turns], ['job', 'com.google.android.youtube', 'Opening YouTube to search', 1]);
    const step = (mission: LiveMission | undefined, status: string, why = '') => handleStep(ended({ session, heard: first.heard, mission, job: first.job!, status, why, screen: 'Australia: The Land Down Under 45 min' }), w.deps);
    const second = await step(first.mission, 'done');
    assert.deepEqual([second.route, second.mission?.turns], ['job', 2]);
    assert.match(w.thought[1].turn, /Australia: The Land Down Under 45 min/);
    assert.match(w.thought[1].turn, /- Opening YouTube to search -> opened YouTube, then Tap Search, then Type the search words \(query = "Australia documentary"\) \[done\]\n/);
    const third = await step(second.mission, 'handed_back', 'nothing fits');
    assert.deepEqual([third.route, third.show], ['done', 'Playing a 45 minute documentary on Australia.']);
    assert.match(w.thought[2].turn, /Jev stopped: nothing fits/);
    assert.match(w.thought[2].turn, /Go on with the request in hand\.$/);
  });

  it('ends quietly when a planned job is done, and takes over one Jev handed back', async () => {
    const job = { goal: 'set an alarm for six', steps: ['Tap Alarm', 'Tap +'], values: {}, notes: {}, plain: [] };
    const r = await handleStep(ended({ job }), world().deps);
    assert.deepEqual([r.route, r.question], ['done', undefined]);
    const w = world({ thoughts: pick });
    const back = await handleStep(ended({ job, status: 'handed_back', why: 'several fit', done: ['Tap Alarm'] }), w.deps);
    assert.deepEqual([back.route, back.mission?.turns], ['job', 1]);
    assert.match(w.thought[0].turn, /- Planned: Tap Alarm, then Tap \+\n- Jev stopped after 1 of 2 steps: several fit/);
  });

  it('asks whether the assistant shall have it, once it takes long, goes wrong three times or no model answers', async () => {
    const spent: LiveMission = { goal: 'find deals on Zomato', turns: LIVE_MISSION_TURNS, trail: ['Opened Zomato', 'Scrolled offers'] };
    const w = world();
    const session = fresh();
    const r = await handleStep(ended({ session, heard: spent.goal, mission: spent }), w.deps);
    assert.deepEqual([r.route, r.pending?.kind, r.pending?.mission?.turns, w.sent.length, w.thought.length], ['ask', 'hand', 0, 0, 0]);
    assert.match(r.show, /taking long.*Shall I pass it on\?$/);
    const yes = world({ answers: confirm('yes', 0.95) });
    const given = await handleUtterance(said('Yes, do that.', { session, doing: r.doing, pending: r.pending }), yes.deps);
    assert.equal(given.route, 'assistant');
    assert.match(yes.sent[0], /^find deals on Zomato\n\n\(Live voice mode worked on this on the phone first\. So far: Opened Zomato; Scrolled offers \[done\]\./);
    assert.equal((await handleStep(ended({ mission: { ...spent, turns: 1 } }), world({ thoughts: null }).deps)).route, 'ask');
    const computer = world({ thoughts: COMPUTER });
    const left = await handleStep(ended({ mission: { goal: 'compare three laptops', turns: 2, trail: ['Looked up prices'] } }), computer.deps);
    assert.deepEqual([left.route, left.show, computer.sent.length], ['ask', 'This needs your assistant on the computer: the report is long. Shall I pass it on?', 0]);
  });

  it('goes on here after a no, and does not offer the assistant again by itself', async () => {
    const session = fresh();
    const left = await handleStep(ended({ session, mission: { goal: 'compare three laptops', turns: 12, trail: ['Looked up prices'] } }), world({ thoughts: COMPUTER }).deps);
    for (const [words, sorted] of [['No.', 'stop_job'], ["No. Don't ask the assistant to do it. Cancel it. Do it yourself.", 'stop_job']]) {
      const w = world({ answers: confirm(words === 'No.' ? 'no' : 'other', 0.95, who(sorted, 0.95)), thoughts: [act({ steps: ['Scroll down'] }), COMPUTER] });
      const r = await handleUtterance(said(words, { session, doing: left.doing, pending: left.pending }), w.deps);
      assert.deepEqual([r.route, r.job?.steps, r.mission?.turns, w.sent.length], ['job', ['Scroll down'], 1, 0], words);
      assert.match(w.thought[0].turn, /- Looked up prices[\s\S]*They want it done here/);
      const next = await handleStep(ended({ session, mission: r.mission, job: r.job! }), w.deps);
      assert.deepEqual([next.route, next.show, next.pending], ['done', "I can't do the rest on the phone: the report is long", undefined]);
    }
    const stop = await handleUtterance(said('Stop.', { session, doing: left.doing, pending: left.pending }), world().deps);
    assert.deepEqual([stop.route, stop.show], ['cancelled', 'Okay, I left it.']);
  });


  it('looks again when the screen is still loading', async () => {
    const waited: number[] = [];
    const r = await handleStep(ended({ status: 'opened', screen: 'Loading', mission: { goal: 'g', turns: 1, trail: [] } }), { ...world({ thoughts: '{"wait":true}' }).deps, wait: async (ms) => { waited.push(ms); } });
    assert.deepEqual([r.route, r.launch, r.mission?.turns, waited.length], ['open_app', undefined, 1, 1], 'waiting is no try of its own');
    const w = world({ thoughts: '{"wait":true}' });
    let mission: LiveMission | undefined = { goal: 'g', turns: 1, trail: ['opened Zomato'] };
    let last: LiveReply | undefined;
    for (let i = 0; i < 12 && mission; i++) { last = await handleStep(ended({ status: 'opened', screen: 'Loading', mission }), w.deps); mission = last.mission ?? undefined; }
    assert.deepEqual([last?.route, w.thought.length], ['done', 9], 'a page that never loads ends it');
    assert.match(w.thought[8].turn, /- opened Zomato \[done\]\n- Waited for the screen to load \(8 times\)\n/);
  });

  it('is told when the same trouble came twice, and stops at the third', async () => {
    const trouble = 'Jev stopped after 1 of 2 steps: the last action led to an error on screen';
    const goal = 'put the news in a note. The person added: "why are you asking me"';
    const job = { ...NO_JOB, steps: ['Type the note', 'Tap back'] };
    const step = (trail: string[]) => ended({ mission: { goal, turns: 4, trail }, job, status: 'handed_back', why: 'the last action led to an error on screen', done: ['Type the note'], did: ['tap Button "New"'] });
    const w = world({ thoughts: act({ steps: ['Tap New'] }) });
    assert.equal((await handleStep(step(['opened Keep', trouble]), w.deps)).route, 'job');
    assert.match(w.thought[0].turn, /same trouble came up twice/);
    assert.match(w.thought[0].turn, /error on screen\. It had done: tap Button "New"/);
    const last = await handleStep(step(['opened Keep', trouble, trouble + '. It had done: tap New']), w.deps);
    assert.deepEqual([last.route, last.show, w.thought.length, last.doing], ['ask', 'The same thing went wrong 3 times, so I stopped. Shall I pass it on?', 1, goal]);
  });

  it('passes later words on to the assistant that has the request', async () => {
    const session = fresh();
    const w = world({ answers: who('adjust', 0.9), thoughts: '{"computer":true,"why":"long writing"}' });
    w.deps.toAssistant = async (text, continues) => { w.sent.push((continues ?? 'new') + ': ' + text); return 'vi-1'; };
    const gone = await handleStep(ended({ session, heard: 'my assistant can write the report', mission: { goal: 'write the report', turns: 1, trail: [] } }), w.deps);
    const r = await handleUtterance(said('whatever you are doing, continue it', { session, doing: gone.doing }), w.deps);
    assert.deepEqual([r.route, w.sent[1]], ['assistant', 'vi-1: whatever you are doing, continue it']);
    await handleUtterance(said('make it shorter', { session, doing: 'another request since' }), w.deps);
    assert.equal(w.thought.length, 2, 'words about another request stay on the phone');
  });

  it('takes a request back from the assistant and does it here, or drops it', async () => {
    const session = fresh();
    const give = async (w: World): Promise<LiveReply> => {
      w.deps.toAssistant = async (text) => { w.sent.push(text); return 'vi-7'; };
      w.deps.cancel = async (id) => { w.sent.push('cancel ' + id); return true; };
      return handleStep(ended({ session, heard: 'my assistant can do that', mission: { goal: 'find a cab home', turns: 9, trail: ['Uber asks 240'] } }), w.deps);
    };
    const w = world({ answers: who('stop_job', 0.6, { back: { type: 'noul', noul: 0.9 } }), thoughts: [COMPUTER, act({ app: 'WhatsApp', steps: ['Tap Ola'] })] });
    const gone = await give(w);
    const back = await handleUtterance(said("No. Don't ask the assistant to do it. Cancel it. Do it yourself.", { session, doing: gone.doing }), w.deps);
    assert.deepEqual([back.route, back.job?.steps, w.sent.slice(1)], ['job', ['Tap Ola'], ['cancel vi-7']]);
    assert.match(w.thought[1].turn, /Request in hand: "find a cab home"\nSo far:\n- Uber asks 240 \[done\]\n- The assistant had it, and was stopped/);
    for (const words of ['cancel it', 'cancel that work']) {
      const again = world({ answers: who('stop_job', 0.9, { back: { type: 'noul', noul: 0.9 } }), thoughts: COMPUTER });
      const given = await give(again);
      const r = await handleUtterance(said(words, { session, doing: given.doing }), again.deps);
      assert.deepEqual([r.route, r.show, again.sent[1]], ['cancelled', 'Stopped, and your assistant too.', 'cancel vi-7']);
    }
    assert.equal('back' in sortQuestions(APPS, true), false, 'asked only while the assistant has something');
  });

  it('says when the assistant is done or asks something, and takes them there on a yes', async () => {
    const session = fresh();
    const of: Record<string, LiveOutcome | null> = { 'vi-8': { state: 'working', conversation: 'vi-c8', text: '' } };
    const w = world({ answers: confirm('yes', 0.9), thoughts: COMPUTER });
    w.deps.toAssistant = async () => 'vi-8';
    w.deps.outcome = async (id) => of[id] ?? null;
    const gone = await handleStep(ended({ session, heard: 'my assistant can do that', mission: { goal: 'go through my mails', turns: 1, trail: [] } }), w.deps);
    assert.match(gone.show, /I'll tell you when it is done\.$/);
    assert.deepEqual([(await news(session, w.deps)).route, (await news(session, w.deps)).left], ['ignore', 1]);
    of['vi-8'] = { state: 'asks', conversation: 'vi-c8', text: 'Work or personal' };
    const asks = await news(session, w.deps);
    assert.deepEqual([asks.route, asks.show, asks.left], ['ask', 'Your assistant has a question about “go through my mails”: Work or personal. Shall I take you there?', 1]);
    assert.equal((await news(session, w.deps)).route, 'ignore', 'told once');
    of['vi-8'] = { state: 'done', conversation: 'vi-c8', text: 'Three mails need you.', more: 'Three mails need you. The first is from the bank.' };
    const done = await news(session, w.deps);
    assert.deepEqual([done.show, done.left], ['Your assistant is done with “go through my mails”: Three mails need you. Shall I take you there?', 0]);
    const there = await handleUtterance(said('Yes.', { session, pending: done.pending }), w.deps);
    assert.deepEqual([there.route, there.conversation], ['open_work', 'vi-c8']);
    // Other words are no answer to a question that came up by itself, and what it found is known.
    const other = world({ answers: confirm('other', 0.9, who('jev', 0.95)) });
    assert.deepEqual([(await handleUtterance(said('scroll down', { session, pending: done.pending }), other.deps)).route, other.thought.length], ['job', 0]);
    const q = world({ answers: confirm('other', 0.9, who('question', 0.9)), thoughts: say('The bank wrote first.') });
    const told = await handleUtterance(said('who wrote first?', { session, pending: done.pending }), q.deps);
    assert.match(q.thought[0].turn, /Assistant: Your assistant is done with .* The first is from the bank\./);
    assert.equal(told.pending?.kind, 'open', 'the question stays open after an answer in between');
    assert.equal((await handleUtterance(said('no', { session, pending: done.pending }), world({ answers: confirm('no', 0.9) }).deps)).show, 'Okay. It is in your inbox.');
  });

  const TWO = { open: 'Work', other: 'Personal' };
  const whose = (choice: string, p: number) => (purpose: string): LiveAnswers => (purpose === 'live-whose' ? { whose: { choice, probabilities: { [choice]: p } } } : confirm('yes', 0.95)(purpose));

  it('takes a private request to the assistant of the other profile, by what it is about or by its name', async () => {
    const to = async (goal: string, answers: (purpose: string) => LiveAnswers, two: typeof TWO | null = TWO) => {
      const assistants = two ?? undefined;
      const session = fresh();
      const w = world({ answers, thoughts: COMPUTER });
      const asks = await handleStep(ended({ session, heard: goal, mission: { goal, turns: 1, trail: [] }, assistants }), w.deps);
      const yes = await handleUtterance(said('Yes.', { session, doing: asks.doing, pending: asks.pending, assistants }), w.deps);
      return { asks, yes, w, session };
    };
    const own = await to('plan the family trip', whose('other', 0.9));
    assert.match(own.asks.show, /Shall I pass it on to your personal assistant\?$|your personal assistant on the computer.*Shall I pass it on\?$/);
    assert.deepEqual([own.yes.route, own.yes.give?.goal, own.w.sent.length], ['give', 'plan the family trip', 0]);
    const job = await to('sum up the customer calls', whose('open', 0.9));
    assert.deepEqual([job.yes.route, job.w.sent.length], ['assistant', 1]);
    assert.match(job.yes.show, /^Your work assistant has it now/);
    assert.equal((await to('plan the trip', whose('other', 0.5))).yes.route, 'assistant', 'unsure: it stays with the open profile');
    const named = await to('my personal assistant can do that', whose('open', 0.99));
    assert.equal((await to('have my work assistant sum up the calls', whose('other', 0.99))).asks.route, 'assistant', 'said outright: not asked again');
    assert.equal(named.yes.route === 'give' || named.asks.route === 'give', true, 'a name settles it');
    const one = await to('plan the family trip', whose('other', 0.99), null);
    assert.deepEqual([one.yes.route, one.w.asked.some((a) => a.purpose === 'live-whose')], ['assistant', false], 'one profile: nothing to ask');
    // Later words go the same way, and it can be taken back.
    const later = world({ answers: who('adjust', 0.9), thoughts: COMPUTER });
    const more = await handleUtterance(said('only in the south', { session: own.session, doing: own.yes.doing, assistants: TWO, told: ['Your personal assistant has it now'] }), later.deps);
    assert.deepEqual([more.route, more.give], ['give', { goal: 'plan the family trip', text: 'only in the south', more: true }]);
    const back = await handleUtterance(said('cancel it', { session: own.session, doing: own.yes.doing, assistants: TWO }), world({ answers: who('stop_job', 0.9, { back: { type: 'noul', noul: 0.9 } }) }).deps);
    assert.deepEqual([back.route, back.back], ['cancelled', true]);
  });

  it('gets a request from live mode of the other profile, tells what came of it, and stops it', async () => {
    const session = fresh();
    const w = world();
    w.deps.toAssistant = async (text, continues) => { w.sent.push((continues ?? 'new') + ': ' + text); return 'vi-p1'; };
    w.deps.outcome = async () => ({ state: 'done', conversation: 'vi-cp', text: 'Two trains fit.' });
    w.deps.cancel = async (id) => { w.sent.push('cancel ' + id); return true; };
    const has = await receive(session, { goal: 'find a train', text: 'find a train' }, w.deps, 'Personal');
    assert.deepEqual([has.route, has.show], ['assistant', "Your personal assistant has it now: find a train. I'll tell you when it is done."]);
    assert.equal((await receive(session, { goal: 'find a train', text: 'a morning one', more: true }, w.deps, 'Personal')).show, 'I passed this on to your personal assistant too.');
    assert.equal((await news(session, w.deps, false, 'Personal')).show, 'Your personal assistant is done with “find a train”: Two trains fit. Shall I take you there?');
    await receive(session, { goal: 'find a bus', text: 'find a bus' }, w.deps, 'Personal');
    assert.equal(await giveBack(session, w.deps), true);
    assert.deepEqual(w.sent, ['new: find a train', 'vi-p1: a morning one', 'new: find a bus', 'cancel vi-p1']);
    w.deps.toAssistant = async () => false;
    assert.equal((await receive(session, { goal: 'x', text: 'x' }, w.deps, 'Personal')).route, 'failed');
  });

  it('brings up nothing that ended before live mode was switched on', async () => {
    const session = fresh();
    const w = world({ thoughts: COMPUTER });
    w.deps.toAssistant = async () => 'vi-9';
    w.deps.outcome = async () => ({ state: 'done', conversation: 'vi-c9', text: 'Done.' });
    await handleStep(ended({ session, heard: 'my assistant can do that', mission: { goal: 'sort the files', turns: 1, trail: [] } }), w.deps);
    const started = await news(fresh(), w.deps, true);
    assert.deepEqual([started.route, started.left], ['ignore', 0]);
  });

  it('keeps the larger request in hand over a quick press about it', async () => {
    // Real phone, 18 Dec 2026: "pause the video", then "instead of Hindi, show me one in English" was lost.
    const request = 'find a video on Australia';
    const pause = await handleUtterance(said('pause the video', { doing: request }), world({ answers: who('jev', 0.97) }).deps);
    assert.deepEqual([pause.job?.goal, pause.job?.about, pause.doing], ['pause the video', request, request]);
    const w = world({ thoughts: look });
    const changed = await handleStep(ended({ job: pause.job, steer: ['one in English'] }), w.deps);
    assert.match(changed.mission?.trail[1] ?? '', /Jev did it/);
    assert.match(w.thought[0].turn, /Request in hand: "find a video on Australia\. The person added: \\"one in English\\""/);
  });
});

describe('live voice control: what is said while it works', () => {
  const request = 'I want to watch an educational video on Australia';
  const added = "specifically the geography, I'm not a kid";
  const search = act({ note: 'Searching YouTube', app: 'YouTube', search: 'Australia geography documentary' });
  const busy = { busy: true, doing: request };

  it('takes a change in, and gives it to the model with the next result', async () => {
    const w = world({ answers: who('adjust', 0.9) });
    const r = await handleUtterance(said(added, busy), w.deps);
    assert.deepEqual([r.route, r.heard, r.doing, w.thought.length], ['adjust', added, undefined, 0]);
    assert.match(r.show, /^Noted: “specifically the geography/, 'the person sees it was taken in');
    const state = w.asked[0].request.state as Record<string, unknown>;
    assert.deepEqual([state.request_in_hand, state.request_is], [request, 'being worked on now']);
    const led = world({ thoughts: search });
    const next = await handleStep(ended({ apps: TUBE, mission: { goal: request, turns: 2, trail: ['Found a video for kids'] }, steer: [added] }), led.deps);
    assert.match(led.thought[0].turn, /- The person said: "specifically the geography, I'm not a kid"/);
    assert.match(led.thought[0].turn, /The person just said: "specifically the geography, I'm not a kid"$/);
    assert.deepEqual([next.route, next.launch, next.search, next.doing], ['open_app', 'com.google.android.youtube', 'Australia geography documentary', next.mission?.goal]);
    assert.match(next.mission?.goal ?? '', /The person added/);
  });

  it('looks again instead of asking for a final press, and after a plain job, when something was added', async () => {
    const job = { goal: 'x', steps: ['Tap Send'], values: {}, notes: {}, plain: [] };
    const press = { job, status: 'needs_you', button: 'Send', x: 1, y: 2, apps: TUBE };
    assert.equal((await handleStep(ended(press), world().deps)).route, 'ask');
    assert.equal((await handleStep(ended({ ...press, steer: ['no, the other one'] }), world({ thoughts: search }).deps)).route, 'open_app');
    assert.ok((await handleStep(ended({ job, apps: TUBE, steer: ['and make it full screen'] }), world({ thoughts: search }).deps)).mission);
  });

  it('goes on with the last request when nothing is running any more', async () => {
    const r = await handleUtterance(said(added, { doing: request, apps: TUBE }), world({ answers: who('adjust', 0.9), thoughts: search }).deps);
    assert.equal(r.route, 'open_app');
    assert.match(r.doing ?? '', /^I want to watch an educational video on Australia\. The person added: "specifically the geography, I'm not a kid"$/);
    const pending: LivePending = { ...PRESS, label: 'Play', mission: { goal: 'find a film', turns: 3, trail: ['Saw three films'] } };
    const other = world({ answers: confirm('other', 0.9), thoughts: search });
    await handleUtterance(said('the longer one', { doing: 'find a film', apps: TUBE, pending }), other.deps);
    assert.match(other.thought[0].turn, /Saw three films/, 'what it found before the question is not lost');
  });

  it('keeps a second request for next, and drops the running one only when told to', async () => {
    const opens = (p: number, m: number, instead = 0.1, thoughts = '{"ignore":true}') => world({ answers: who('open_app', p, { app: { choice: 'a0', probabilities: { a0: 0.97 } }, ...meant(m), instead: { type: 'noul', noul: instead } }), thoughts }).deps;
    const next = await handleUtterance(said('open WhatsApp', busy), opens(0.99, 0.95));
    assert.deepEqual([next.route, next.show, next.doing], ['next', 'Next: “open WhatsApp”', undefined]);
    assert.equal((await handleUtterance(said('open WhatsApp', busy), opens(0.77, 0.72))).route, 'next', 'torn between two helpers, yet plainly for the phone');
    const instead = await handleUtterance(said('forget that, open WhatsApp', busy), opens(0.55, 0.97, 0.95));
    assert.deepEqual([instead.route, instead.doing], ['open_app', 'forget that, open WhatsApp']);
    const both = world({ answers: who('stop_job', 0.61, { instead: { type: 'noul', noul: 0.99 } }), thoughts: search });
    assert.equal((await handleUtterance(said('no leave it, play some music instead', { ...busy, apps: TUBE }), both.deps)).route, 'open_app', 'a stop and a request in one');
    assert.equal((await handleUtterance(said('scroll down a bit', busy), world({ answers: who('jev', 0.9) }).deps)).route, 'adjust', 'a press said meanwhile belongs to the request');
    assert.equal((await handleUtterance(said('open WhatsApp', { agreed: true }), opens(0.5, 0.5))).route, 'open_app', 'once its turn comes it is not doubted again');
    assert.equal((await handleUtterance(said('open WhatsApp', { ...busy, media: true }), opens(0.99, 0.4))).route, 'ignore', 'a video talking does not take over');
  });

  it('answers a question without disturbing what runs', async () => {
    const w = world({ answers: who('question', 0.95), thoughts: [say('Canberra.'), act({ app: 'YouTube' })] });
    const r = await handleUtterance(said('What is the capital of Australia?', busy), w.deps);
    assert.deepEqual([r.route, r.show], ['busy', 'Canberra.'], 'only shown');
    assert.match(w.thought[0].turn, /Request in hand, being worked on right now: "I want to watch/);
    assert.equal((await handleUtterance(said('will it rain today?', busy), w.deps)).route, 'adjust', 'what has to be looked up goes along with the next result');
    assert.deepEqual((await handleUtterance(said('Are you listening to me?'), world({ answers: who('there', 0.9) }).deps)).show, "Yes, I'm listening");
  });

  it('answers a question about a playing video, not the talk in it', async () => {
    const media = { media: true, apps: TUBE };
    assert.equal((await handleUtterance(said("Hey. What's this video?", media), world({ answers: who('explore', 0.8, meant(0.82)), thoughts: search }).deps)).route, 'open_app');
    const torn: LiveAnswers = { who: { choice: 'ignore', probabilities: { ignore: 0.53, question: 0.45 } }, ...meant(0.35) };
    const video = world({ answers: torn, thoughts: say('x') });
    assert.deepEqual([(await handleUtterance(said('what happens next?', media), video.deps)).route, video.thought.length], ['ignore', 0]);
    assert.equal((await handleUtterance(said('Go back.', media), world({ answers: who('jev', 0.94, meant(0.55)) }).deps)).route, 'job', 'nobody has to say it twice');
  });

  it('knows a misheard name by its sound, and one that was spelled out', async () => {
    const names = ['Kavita', 'Kavita Example', 'Praveen', 'Rajeev', 'Groq', 'Turing', 'Sonnet'];
    assert.equal(misheard('Can you message Kaveeta on WhatsApp?', names), 'Can you message Kavita on WhatsApp?');
    assert.equal(misheard('call Rajiv', names), 'call Rajeev');
    for (const fine of ['Can you message Praveen on WhatsApp?', 'Can you message Kavita', 'Open YouTube and play a video around architecture', 'Turning it on', 'message Sunita']) assert.equal(misheard(fine, names), fine);
    assert.equal(spelled('Not Meet. K a b I r.'), 'Not Meet. Kabir.');
    assert.equal(spelled('open the U P I app, I said'), 'open the UPI app, I said');
    const w = world({ answers: who('planner', 0.9), thoughts: act({ app: 'WhatsApp' }) });
    const r = await handleUtterance(said('Can you message Kaveeta on WhatsApp?'), { ...w.deps, names: () => names });
    assert.equal(r.heard, 'Can you message Kavita on WhatsApp?');
    assert.equal(w.logged[0].kind, 'name');
  });
});

describe('live voice control: what it keeps its hands off', () => {
  const PAY = [...APPS, { label: 'BHIM', package: 'in.org.npci.upiapp' }, { label: 'Google Pay', package: 'com.gpay' }];

  it('takes a PIN, a password or a code out of what was said, and leaves other numbers', () => {
    assert.equal(hideSecrets('Use the PIN 1234.'), 'Use the PIN ****.');
    assert.equal(hideSecrets('the pin is one two three four'), 'the pin is ****');
    assert.equal(hideSecrets('my OTP is 48 29 13, hurry'), 'my OTP is ****, hurry');
    assert.equal(hideSecrets('1234 is my UPI PIN'), '**** is my UPI PIN');
    assert.equal(hideSecrets('my password is mango7'), 'my password is ****');
    for (const plain of ['pay 5000 rupees to Ravi', 'PIN code 560038', 'the password is wrong', 'pin this chat', 'call 98450 12345', 'set an alarm for 6 30']) assert.equal(hideSecrets(plain), plain);
  });

  it('never passes a spoken PIN on: not to a model, the log, the screen or the assistant', async () => {
    const session = fresh();
    const w = world({ answers: who('adjust', 0.96) });
    const paying = { session, busy: true, doing: 'pay Ravi', screen: '' };
    const r = await handleUtterance(said('Use the PIN 1234.', paying), w.deps);
    assert.equal(r.route, 'busy', 'it is not added to the request either');
    assert.match(r.show, /type it yourself/i);
    assert.equal((await handleUtterance(said('5 6 7 8', paying), w.deps)).heard, '****', 'digits over a hidden screen');
    const parted = fresh();
    await handleUtterance(said('the PIN is', { session: parted, seq: 1, since: 1 }), w.deps);
    assert.doesNotMatch((await handleUtterance(said('5 6 7 8', { session: parted, seq: 2, since: 1 }), w.deps)).heard, /5 6/, 'the name in one piece, the digits in the next');
    const long = world({ answers: who('assistant', 0.9) });
    await handleUtterance(said('log in to the office portal on the computer with the password mango and the pin 1234'), long.deps);
    const step = world({ thoughts: say('ok') });
    await handleStep(ended({ heard: 'use the pin 1234', steer: ['the pin is 1234'], mission: { goal: 'pay. The person added: "use the pin 1234"', turns: 1, trail: [] } }), step.deps);
    assert.doesNotMatch(JSON.stringify([w.asked, w.thought, w.logged, long.asked, long.sent, long.logged, step.thought, step.logged]), /1234|5 6 7 8/);
  });

  it('opens the payment app for a payment and leaves the rest to the person', async () => {
    const money = { money: { type: 'noul', noul: 0.95 }, ...meant(0.9) };
    const w = world({ answers: who('assistant', 0.5, money) });
    const r = await handleUtterance(said('I want you to pay 50 rupees to Kavita on BHIM', { apps: PAY }), w.deps);
    assert.deepEqual([r.route, r.launch, w.sent.length, w.thought.length], ['open_app', 'in.org.npci.upiapp', 0, 0]);
    assert.match(String(r.after), /BHIM is open.*finish the payment yourself/);
    const more = world({ answers: who('adjust', 0.8) });
    const again = await handleUtterance(said('it is on the pin screen', { apps: PAY, frontApp: 'BHIM', doing: r.doing }), more.deps);
    assert.deepEqual([again.route, again.launch, more.thought.length], ['done', undefined, 0], 'it does not open it again and again');
    assert.equal((await handleUtterance(said('order a pizza on Zomato', { apps: PAY }), world({ answers: who('planner', 0.9, money) }).deps)).pending?.kind, 'hand');
    const led = world({ thoughts: act({ app: 'BHIM', steps: ['Tap Send'] }) });
    const into = await handleStep(ended({ mission: { goal: 'settle up with Ravi', turns: 1, trail: [] }, apps: PAY }), led.deps);
    assert.deepEqual([into.route, into.job], ['open_app', undefined], 'a model cannot lead Jev in there');
    assert.ok(aboutPaying('transfer 200 rupees') && !aboutPaying('pay attention to the road') && !aboutPaying('tell him I paid'));
  });

  it('stops at a screen it cannot see, says why, and goes on from there', async () => {
    const session = fresh();
    const step = ended({ session, mission: { goal: 'check my leave balance', turns: 2, trail: ['opened the HR app'] }, status: 'opened', frontApp: 'HR', screen: '' });
    const w = world({ answers: who('adjust', 0.9), thoughts: act({ steps: ['Tap Leave'] }) });
    const locked = await handleStep({ ...step, hidden: 'password' }, w.deps);
    assert.deepEqual([locked.route, w.thought.length], ['done', 0]);
    assert.match(locked.show, /PIN or password box/);
    await handleUtterance(said('go on', { session, doing: locked.doing, screen: 'Leave' }), w.deps);
    assert.match(w.thought[0].turn, /opened the HR app/);
    assert.match((await handleStep({ ...step, hidden: 'private', frontApp: 'BHIM' }, w.deps)).show, /can't see inside BHIM/);
    let r = await handleStep(step, w.deps);
    for (let i = 0; i < 2; i++) r = await handleStep({ ...step, mission: r.mission }, w.deps);
    assert.match(r.show, /can't read this screen/, 'an older app does not say why');
  });

  it('holds a restart off for three minutes, and never shortens a longer hold', () => {
    const dir = mkdtempSync(join(tmpdir(), 'live-hold-'));
    try {
      const marker = join(dir, 'watchdog-pause');
      const now = Date.now();
      holdRestart(marker, now);
      assert.ok(Math.abs(statSync(marker).mtimeMs - (now - 27 * 60_000)) < 2000);
      utimesSync(marker, new Date(now), new Date(now));
      holdRestart(marker, now);
      assert.ok(Math.abs(statSync(marker).mtimeMs - now) < 2000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('reads the person\'s own notes, each file once, and leaves a member\'s out', () => {
    const home = mkdtempSync(join(tmpdir(), 'live-brain-'));
    try {
      for (const [lane, text] of [['0_0', 'own notes'], ['0_1.t-1700000000001', 'of a member']]) {
        mkdirSync(join(home, 'topic-brains', lane), { recursive: true });
        writeFileSync(join(home, 'topic-brains', lane, 'BRAIN.md'), text);
      }
      mkdirSync(join(home, 'topic-brains', '0_1'));
      mkdirSync(join(home, 'memory'));
      writeFileSync(join(home, 'memory', 'MEMORY.md'), 'remembered');
      assert.equal(brainNotes(home, () => join(home, 'memory')), 'remembered\n\nown notes');
      assert.equal(brainNotes(join(home, 'none'), () => ''), '');
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe('live voice control: the real world behind it', () => {
  const withKeys = async (run: (dir: string) => Promise<void>): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), 'live-'));
    const before = { DEEPGRAM_API_KEY: process.env.DEEPGRAM_API_KEY, GROQ_API_KEY: process.env.GROQ_API_KEY };
    process.env.DEEPGRAM_API_KEY = 'd'; process.env.GROQ_API_KEY = 'g';
    try { await run(dir); } finally {
      for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('takes the reading with app names only where it turns words into an app name', () => {
    const apps = ['Swiggy', 'Blinkit', 'AskHR', 'Google Pay'];
    assert.equal(withNames('Can you open, sweetie? So, yeah, you also', 'Can you open Swiggy? So, yeah, you also', apps), 'Can you open Swiggy? So, yeah, you also');
    assert.equal(withNames('Open blanket.', 'Open Blinkit.', apps), 'Open Blinkit.');
    assert.equal(withNames('Pay with Google pay', 'Pay with Google Pay', apps), null, 'nothing changed');
    assert.equal(withNames('Tell him I said so', 'Tell Swiggy I said', apps), null, 'a word lost keeps the plain reading');
    assert.equal(withNames('Close the app', 'Clock the app', apps), null, 'a word that is no app name keeps the plain reading');
    assert.equal(withNames('Open it', 'Open Swiggy it', apps), null, 'a word only added keeps the plain reading');
  });

  it('splits the app names into requests Deepgram takes, at most four', () => {
    const many = Array.from({ length: 400 }, (_, i) => 'App number ' + i);
    const groups = nameGroups(many);
    assert.equal(groups.length, 4);
    for (const group of groups) assert.ok(group.reduce((n, name) => n + Math.ceil(name.length / 3) + 1, 0) <= 450);
    assert.deepEqual(nameGroups(['Swiggy', ' Swiggy ', 'x']), [['Swiggy']]);
    assert.deepEqual(nameGroups([]), []);
  });

  it('hears with the app names beside the plain request and keeps a name it heard', async () => withKeys(async (dir) => {
    const urls: string[] = [];
    const fake = (async (url: string) => {
      urls.push(String(url));
      const said = String(url).includes('keyterm=Swiggy') ? 'Can you open Swiggy?' : 'Can you open, sweetie?';
      return new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: said }] }] } }));
    }) as unknown as typeof fetch;
    const deps = defaultLiveDeps(dir, { toAssistant: async () => true }, fake);
    assert.equal(await deps.transcribe(Buffer.alloc(100), false, ['Zomato', 'Swiggy']), 'Can you open Swiggy?');
    assert.equal(urls.filter((u) => /keyterm/.test(u)).length, 1);
    urls.length = 0;
    assert.equal(await deps.transcribe(Buffer.alloc(100), true, ['Swiggy']), 'Can you open, sweetie?');
    assert.equal(urls.filter((u) => /keyterm/.test(u)).length, 0, 'over a PIN page no names go along');
  }));

  it('hears through Deepgram first, with no names given, and Groq only when that fails', async () => withKeys(async (dir) => {
    const urls: string[] = [];
    let fine = true;
    const fake = (async (url: string) => {
      urls.push(String(url));
      if (!String(url).includes('deepgram')) return new Response(JSON.stringify({ text: 'open zomato' }));
      return fine ? new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: 'Open Zomato.' }] }] } })) : new Response('', { status: 503 });
    }) as unknown as typeof fetch;
    const deps = defaultLiveDeps(dir, { toAssistant: async () => true }, fake);
    assert.equal(await deps.transcribe(Buffer.alloc(100)), 'Open Zomato.');
    assert.match(urls[0], /model=nova-3&language=en-IN&smart_format=true/);
    assert.doesNotMatch(urls[0], /key(word|term)/);
    await deps.transcribe(Buffer.alloc(100), true);
    assert.doesNotMatch(urls[1], /smart_format|numerals/, 'over a PIN page numbers stay the words that were said');
    fine = false;
    assert.equal(await deps.transcribe(Buffer.alloc(100)), 'open zomato');
    assert.match(urls[3], /groq/);
  }));

  it('thinks with the model that stands ready, and with the free ones behind it, which get no names and no keys', async () => withKeys(async (dir) => {
    const bodies: Array<{ model: string; max_tokens: number; messages: Array<{ content: string }> }> = [];
    const fake = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return bodies.length === 1 ? new Response('', { status: 429, headers: { 'retry-after': '5' } }) : new Response(JSON.stringify({ choices: [{ message: { content: say('Fine') } }] }));
    }) as unknown as typeof fetch;
    const turn = 'Now: x\nNames they use: Kabir, Kavita\nwrite to a@b.c, key ' + 'ghp_' + 'abcdefghijklmnopqrstuvwxyz0123456789';
    const heard: string[] = [];
    let ready: string | null = 'to a(at)b.c';
    const warm = { start: async () => undefined, ask: async (text: string) => { heard.push(text); return ready === null ? null : { text: ready, ms: 5 }; } };
    const deps = defaultLiveDeps(dir, { toAssistant: async () => true }, fake, warm);
    try {
      assert.equal((await deps.think({ stable: 's', turn }))?.text, 'to a@b.c');
      assert.equal(bodies.length, 0);
      assert.match(heard[0], /Names they use: Kabir, Kavita\nwrite to a\(at\)b\.c/, 'the CLI would read @b.c as a file');
      ready = null;
      assert.deepEqual(await deps.think({ stable: 's', turn }), { text: say('Fine'), by: 'Groq' });
      assert.notEqual(bodies[0].model, bodies[1].model, 'one that refuses rests, the other one goes on');
      assert.ok(!bodies.some((b) => b.model.includes('gpt-oss-20b')), "the dictation clean-up's allowance is left alone");
      assert.ok(bodies[0].max_tokens >= 1000);
      assert.doesNotMatch(JSON.stringify([bodies, heard]), /ghp_abcdefghijkl/);
      assert.doesNotMatch(JSON.stringify(bodies), /Kabir/);
      assert.match(readFileSync(join(dir, 'log.jsonl'), 'utf8'), /"kind":"model".*"ok":false/);
    } finally { for (const model of ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b']) groqAnswered(model, true); }
  }));

  it("asks Devin's free model before Groq, with the rules in the message and no names, and rests it when it refuses", async () => withKeys(async (dir) => {
    const asked: Array<{ url: string; body: { model: string; system?: string; messages: Array<{ content: string }> } }> = [];
    let devin: 'fine' | 'limit' = 'limit';
    const fake = (async (url: string, init: { body: string }) => {
      asked.push({ url: String(url), body: JSON.parse(init.body) });
      if (String(url).includes('groq')) return new Response('', { status: 503 });
      return devin === 'fine' ? new Response(JSON.stringify({ content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: say('Done') }] }))
        : new Response(JSON.stringify({ error: { message: 'resource_exhausted: Reached free model rate limit. Your limit will reset in 24 seconds' } }), { status: 500 });
    }) as unknown as typeof fetch;
    const warm = { start: async () => undefined, ask: async () => null };
    const deps = defaultLiveDeps(dir, { toAssistant: async () => true }, fake, warm);
    devinAnswered(true); // earlier tests' fakes do not answer as Devin, so it may be resting
    try {
      assert.equal(await deps.think({ stable: 'RULES', turn: 'Now: x\nNames they use: Kabir\nhi' }), null);
      const first = asked.filter((a) => a.url.includes(':8765/v1/messages'));
      assert.equal(first.length, 1);
      assert.equal(first[0].body.system, undefined, 'the proxy drops a system prompt');
      assert.match(first[0].body.messages[0].content, /^RULES\n/);
      assert.doesNotMatch(first[0].body.messages[0].content, /Kabir/);
      for (const model of ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b']) groqAnswered(model, true);
      devin = 'fine';
      assert.equal(await deps.think({ stable: 'RULES', turn: 'hi' }), null, 'it rests as long as the refusal said');
      devinAnswered(true);
      for (const model of ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b']) groqAnswered(model, true);
      const before = asked.length;
      assert.deepEqual(await deps.think({ stable: 'RULES', turn: 'hi' }), { text: say('Done'), by: 'Devin' });
      assert.equal(asked.slice(before).filter((a) => a.url.includes('groq')).length, 0, 'Groq waits behind Devin');
      assert.equal(devinAnswered(false, 1000, 24_000), 25_000);
      assert.equal(devinAnswered(false, 1000), 61_000);
    } finally {
      devinAnswered(true);
      for (const model of ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b']) groqAnswered(model, true);
    }
  }));

  it('rests a free model after a refusal, longer each time, until it answers again', () => {
    const [first, second] = groqReady(1000);
    assert.equal(groqAnswered(first, false, 1000), 61_000);
    assert.equal(groqAnswered(first, false, 1000), 121_000);
    assert.deepEqual(groqReady(2000), [second], 'the other one goes on');
    assert.equal(groqAnswered(first, false, 1000, 7_000), 8_000, 'as long as it asked for');
    for (let i = 0; i < 12; i++) groqAnswered(first, false, 1000);
    assert.equal(groqAnswered(first, false, 1000), 3_601_000);
    assert.equal(groqAnswered(first, true, 1000), 0);
    assert.deepEqual(groqReady(2000), [first, second]);
  });

  it('keeps processes started ahead, one message each, and none once live mode is over', async () => {
    // Stands in for the claude CLI: answers the one message it gets with that message and its own number.
    const script = 'process.stdin.on("data", (d) => { const text = JSON.parse(d).message.content; if (text === "hang") return; if (text === "long") { let n = 0; const go = setInterval(() => { console.log(JSON.stringify({ type: "stream_event" })); if (++n === 8) { clearInterval(go); console.log(JSON.stringify({ type: "result", result: "a long note" })); } }, 60); return; }'
      + ' console.log("not json"); console.log(JSON.stringify({ type: "result", is_error: text === "bad", result: text + " " + process.pid, usage: { output_tokens: 3 } })); });';
    let started = 0;
    const model = new WarmModel(async () => { started++; return { command: process.execPath, args: ['-e', script], env: process.env, cwd: tmpdir() }; });
    try {
      await Promise.all([model.start(), model.start()]);
      assert.equal(started, 2, 'asked for twice, started once');
      const soon = { quiet: 10_000, most: 10_000 };
      const [one, two] = [await model.ask('hello', soon), await model.ask('hello', soon)];
      assert.match(one?.text ?? '', /^hello \d+$/);
      assert.equal(one?.out, 3);
      assert.notEqual(one?.text, two?.text, 'no turn sees another');
      assert.equal(await model.ask('bad', soon), null);
      assert.equal(await model.ask('hang', { quiet: 50, most: 10_000 }), null, 'late is no answer');
      // 18 Dec 2026: 16 answers were cut off while they were being written.
      assert.equal((await model.ask('long', { quiet: 2_000, most: 10_000 }))?.text, 'a long note', 'it may go on as long as it writes');
      assert.equal(await model.ask('long', { quiet: 2_000, most: 200 }), null, 'but not for ever');
    } finally { await model.start(); model.end(); }
    assert.equal(await new WarmModel(async () => undefined).ask('x', { quiet: 50, most: 50 }), null, 'not on a machine where it cannot be started ahead');
  });

  // Stands in for Antigravity (agy), whose stream-json has an `event` on every line. The first line it gets is the warm-up
  // turn, which fails with FAIL_FIRST set (out of quota). What it was told is written to SEEN_FILE. A turn that says "bad"
  // ends as a failed one does there: with the last good answer still under "response".
  const agyScript = 'const fs = require("fs"), nl = String.fromCharCode(10); let last = ""; let first = true; process.stdin.setEncoding("utf8"); let rest = "";'
    + 'process.stdin.on("data", (d) => { rest += d; for (let at = rest.indexOf(nl); at >= 0; at = rest.indexOf(nl)) { const line = rest.slice(0, at); rest = rest.slice(at + 1);'
    + ' if (line === "") continue; const m = JSON.parse(line); const c = m.message.content; const bad = String(typeof c === "string" ? c : "").includes("bad") || (first && process.env.FAIL_FIRST === "1");'
    + ' fs.appendFileSync(process.env.SEEN_FILE, JSON.stringify([m.event, m.message.role, typeof c === "string" ? "text" : c.map((b) => b.type).join("+"), process.env.MARK || ""]) + nl);'
    + ' if (!first) process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "" } }) + nl);'
    + ' const out = first ? "READY" : bad ? last : c + " " + process.pid; if (!bad) last = out; first = false;'
    + ' process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "DONE" } }) + nl);'
    + ' process.stdout.write(JSON.stringify({ event: "result", result: { status: bad ? "ERROR" : "SUCCESS", response: out, usage: { output_tokens: 3 } } }) + nl); } });'
    + ' setInterval(() => {}, 1000);';
  const settled = (ms = 400): Promise<void> => new Promise((done) => setTimeout(done, ms));
  it('reads what each model writes: Claude Code\'s lines and Antigravity\'s', () => {
    assert.deepEqual(parseWarmLine('not json', 'agy'), null);
    assert.deepEqual(parseWarmLine('null'), null);
    assert.deepEqual(parseWarmLine(JSON.stringify({ type: 'system', subtype: 'init' })), null);
    assert.deepEqual(parseWarmLine(JSON.stringify({ type: 'result', result: 'ok', usage: { output_tokens: 7 } })), { kind: 'result', text: 'ok', isError: false, out: 7 });
    assert.deepEqual(parseWarmLine(JSON.stringify({ type: 'result', is_error: true, result: 'API Error' })), { kind: 'result', text: 'API Error', isError: true, out: undefined });
    assert.deepEqual(parseWarmLine(JSON.stringify({ type: 'stream_event', event: { delta: { text: 'he' } } })), { kind: 'delta', text: 'he' });
    assert.deepEqual(parseWarmLine(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'thinking_delta' } } })), { kind: 'delta', text: '' }, 'alive, no words');
    assert.deepEqual(parseWarmLine(JSON.stringify({ event: 'init', init: { tools: [] } }), 'agy'), null);
    assert.deepEqual(parseWarmLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE' } }), 'agy'), { kind: 'delta', text: '' });
    assert.deepEqual(parseWarmLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'OPEN' } }), 'agy'), { kind: 'delta', text: 'OPEN' });
    assert.deepEqual(parseWarmLine(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '{"do": "plan"}', usage: { output_tokens: 12 } } }), 'agy'), { kind: 'result', text: '{"do": "plan"}', isError: false, out: 12 });
    // 20 Dec 2026: a turn that ran out of quota ended with the answer of the turn before it.
    assert.deepEqual(parseWarmLine(JSON.stringify({ event: 'result', result: { status: 'ERROR', response: '{"do": "plan"}', error: 'Individual quota reached.', usage: { output_tokens: 0 } } }), 'agy'), { kind: 'result', text: '{"do": "plan"}', isError: true, out: 0 });
    assert.equal(formatWarmInput('hello'), JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }) + '\n');
    assert.equal(formatWarmInput('hello', 'agy'), JSON.stringify({ event: 'user', message: { role: 'user', content: 'hello' } }) + '\n');
  });

  it('a model that is slowest on its first answer is warmed up first, takes no picture, and a failed turn is never taken for an answer', async () => {
    const home = mkdtempSync(join(tmpdir(), 'live-agy-'));
    const seen = join(home, 'seen.txt');
    let started = 0;
    const model = new WarmModel(async () => {
      started++;
      return { command: process.execPath, args: ['-e', agyScript], env: { ...process.env, SEEN_FILE: seen, MARK: 'p' + started }, cwd: home, dialect: 'agy', primer: 'Nothing to decide yet. Reply READY.', noPictures: true };
    });
    try {
      await model.start();
      assert.equal(started, 2, 'two started ahead');
      await settled();
      const soon = { quiet: 10_000, most: 10_000 };
      const one = await model.ask('hello', soon, 'a picture of the screen');
      assert.match(one?.text ?? '', /^hello \d+$/, 'only the answer to what was asked, never the warm-up');
      assert.equal(one?.out, 3);
      await settled();
      const two = await model.ask('hello', soon);
      assert.notEqual(one?.text, two?.text, 'no turn sees another');
      assert.equal(await model.ask('that was bad', soon), null, 'a failed turn repeats the last answer: not taken');
      await settled(150);
      const lines = readFileSync(seen, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
      for (const name of ['p1', 'p2']) assert.deepEqual(lines.filter((line) => line[3] === name).map((line) => line[2]), ['text', 'text'], name + ' gave its warm-up first, then one message');
      for (const [event, role, kind] of lines) {
        assert.equal(event, 'user', 'the line Antigravity reads');
        assert.equal(role, 'user');
        assert.equal(kind, 'text', 'the picture was left out');
      }
    } finally { model.end(); rmSync(home, { recursive: true, force: true }); }
  });

  it('a model that says how long to keep it is kept that long once live mode is quiet', async () => {
    let started = 0;
    const model = new WarmModel(async () => { started++; return { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000);'], env: process.env, cwd: tmpdir(), idleMs: 150 }; });
    try {
      await model.start();
      await settled(400);
      assert.equal(started, 2);
      await model.start();
      assert.equal(started, 4, 'the two that were kept for 150 ms were let go, and two new ones stand ready');
    } finally { model.end(); }
  });

  it('a model that did not answer its first turn is left alone for a while', async () => {
    let started = 0;
    const model = new WarmModel(async () => {
      started++;
      return { command: process.execPath, args: ['-e', 'process.stdin.on("data", () => process.exit(3));'], env: process.env, cwd: tmpdir(), primer: 'Nothing to decide yet. Reply READY.' };
    });
    try {
      // A message that comes while the first turn of the ones started ahead is still failing (20 Dec 2026: Antigravity took 10 s to say so).
      const early = model.ask('open YouTube', { quiet: 10_000, most: 10_000 });
      await model.start();
      assert.equal(started, 3, 'one more for the message waiting');
      assert.equal(await early, null, 'none at once once the model is known to be down, not after a second try');
      assert.equal(await model.ask('open YouTube', { quiet: 50, most: 50 }), null, 'at once: nothing is started that would only fail');
      await model.start();
      assert.equal(started, 3, 'not started again so soon');
    } finally { model.end(); }
    await model.start();
    assert.equal(started, 5, 'after the model was replaced, it is tried again');
    model.end();
  });

  // Claude Code's lines, as the master reads them: one JSON decision per message; one that says "bad" ends in an error.
  const claudeScript = 'const nl = String.fromCharCode(10); process.stdin.setEncoding("utf8"); let rest = "";'
    + 'process.stdin.on("data", (d) => { rest += d; for (let at = rest.indexOf(nl); at >= 0; at = rest.indexOf(nl)) { const line = rest.slice(0, at); rest = rest.slice(at + 1); if (line === "") continue;'
    + ' const c = JSON.parse(line).message.content; process.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { text: "{" } } }) + nl);'
    + ' process.stdout.write(JSON.stringify(c.includes("bad") ? { type: "result", is_error: true, result: "API Error: 402" } : { type: "result", result: JSON.stringify({ do: "answer", text: c, why: "the session" }) }) + nl); } });'
    + ' setInterval(() => {}, 1000);';
  it('the master speaks both, and a model that fails a conversation\'s first turn is left alone for a while', async () => {
    // Only the last 40 characters matter: what went before is the session riding along, and it names the bad turn.
    const agy = agyScript.replace('").includes("bad")', '").slice(-40).includes("bad")')
      .replace('const out = first ? "READY" : bad ? last : c + " " + process.pid;', 'const out = first ? "READY" : bad ? last : JSON.stringify({ do: "answer", text: c, why: "the session" });');
    assert.notEqual(agy, agyScript, 'both changes took');
    let started = 0;
    let kind: 'agy' | 'claude' | 'out of quota' = 'agy';
    const logged: Array<Record<string, unknown>> = [];
    const master = new LiveMaster(async () => {
      started++;
      return {
        name: 'test ' + kind, command: process.execPath, cwd: tmpdir(), env: { ...process.env, SEEN_FILE: join(tmpdir(), 'live-agy-master-seen.txt'), MARK: 'm' + started, FAIL_FIRST: kind === 'out of quota' ? '1' : '' },
        args: ['-e', kind === 'claude' ? claudeScript : agy], ...(kind === 'claude' ? {} : { dialect: 'agy' as const, primer: 'Nothing to decide yet: reply {"do": "ignore"}.' }),
      };
    }, (entry) => logged.push(entry));
    const none = (made: MasterDecision | null): unknown => made?.do ?? null;
    try {
      master.start('one');
      const made = await master.decide('one', 'Person: "what is it?"');
      assert.equal(made?.do, 'answer');
      assert.equal(made?.text, 'DECIDE Person: "what is it?"');
      assert.equal(made?.by, 'test agy', 'warmed up first, then asked');
      assert.equal(none(await master.decide('one', 'a bad one')), null, 'a failed turn is no decision, whatever it repeats');
      assert.equal((await master.decide('one', 'what else?'))?.do, 'answer', 'a conversation that answered before is started again at once');
      // Claude Code's lines, no warm-up: its first turn ends in an error, as with no credit left.
      kind = 'claude';
      assert.equal(none(await master.decide('two', 'a bad start')), null);
      const had = started;
      assert.equal(none(await master.decide('two', 'and now?')), null);
      assert.equal(started, had, 'not started again so soon');
      assert.deepEqual(logged.filter((entry) => entry.rest === true).map((entry) => [entry.do, entry.by]), [[null, 'test claude']], 'and the log says so');
      master.endAll();
      assert.equal((await master.decide('three', 'what is it?'))?.by, 'test claude', 'a new pick starts it again');
      // Antigravity out of quota: its warm-up fails.
      kind = 'out of quota';
      assert.equal(none(await master.decide('four', 'what is it?')), null);
      const again = started;
      assert.equal(none(await master.decide('four', 'and now?')), null);
      assert.equal(started, again, 'not started again so soon');
      assert.deepEqual(logged.filter((entry) => entry.rest === true).map((entry) => entry.by), ['test claude', 'test out of quota']);
    } finally { master.endAll(); }
  });

  it('which model live mode thinks with: Antigravity while it is switched on and installed, then DeepSeek, API credits, the plan', () => {
    const home = mkdtempSync(join(tmpdir(), 'live-kind-'));
    const had = { home: process.env.PA_HOME, path: process.env.PATH };
    try {
      process.env.PA_HOME = home;
      mkdirSync(join(home, 'live-mode'));
      assert.equal(liveKind({ DEEPSEEK_API_KEY: 'a key' }, home), 'deepseek');
      writeFileSync(join(home, 'live-mode', 'api-credit-claude.on'), '');
      assert.equal(liveKind({}, home), 'credit');
      assert.equal(liveKind({ DEEPSEEK_API_KEY: 'a key' }, home), 'deepseek', 'a DeepSeek key comes first');
      writeFileSync(agySwitch(), '');
      assert.equal(liveKind({ DEEPSEEK_API_KEY: 'a key' }, home), 'deepseek', 'switched on where Antigravity is not installed');
      const bin = join(home, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
      assert.equal(liveKind({ DEEPSEEK_API_KEY: 'a key', PATH: bin }, home), 'agy', 'ahead of a DeepSeek key while it is on');
      assert.equal(agyModel(), AGY_DEFAULT_MODEL);
      writeFileSync(agySwitch(), 'gemini-4-hydrogen-low\r\n\n');
      assert.equal(agyModel(), 'gemini-4-hydrogen-low', 'the first line may name another model');
      writeFileSync(agySwitch(), 'gemini-x; rm -rf /');
      assert.equal(agyModel(), AGY_DEFAULT_MODEL, 'anything else is the default: it goes on a command line');
      assert.equal(agyModel(join(home, 'not-there')), AGY_DEFAULT_MODEL);
    } finally {
      if (had.home === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = had.home;
      process.env.PATH = had.path ?? '';
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('live voice control: full access, off until they switch it on', () => {
  const PAY = [...APPS, { label: 'BHIM', package: 'in.org.npci.upiapp' }];
  const money = { money: { type: 'noul', noul: 0.95 }, ...meant(0.9) };
  const kept = (w: World): string => JSON.stringify([w.asked, w.thought, w.logged, w.sent]);

  it('reads the PIN out of what was said, and which PIN it is', () => {
    const of = (text: string) => takeSecrets(text).said;
    assert.deepEqual(of('Use the PIN 1234.'), [{ value: '1234', kind: 'pin' }]);
    assert.deepEqual(of('my UPI PIN is four eight, double one'), [{ value: '4811', kind: 'upi' }]);
    assert.deepEqual(of('48 29 13 is the OTP'), [{ value: '482913', kind: 'code' }]);
    assert.deepEqual(of('the password is mango7'), [{ value: 'mango7', kind: 'password' }]);
    assert.deepEqual(of('the phone PIN is 2468 and the UPI PIN is 1357'), [{ value: '2468', kind: 'pin' }, { value: '1357', kind: 'upi' }]);
    assert.deepEqual([of('the MPIN is 1234')[0].kind, of('password 45678')[0].kind, of('one time password 4567')[0].kind], ['upi', 'password', 'code']);
    assert.deepEqual([of('pay 5000 rupees to Ravi'), of('the password is ****')], [[], []]);
  });

  it('gives a PIN to the phone and to nobody else', async () => {
    const w = world({ answers: who('planner', 0.9) });
    const at = { full: true, asksPin: 'pin' as const, busy: true, since: 1 };
    const r = await handleUtterance(said('it is two four six eight', { ...at, seq: 1 }), w.deps);
    assert.deepEqual([r.route, r.heard, r.pins, r.quiet], ['pin', 'it is ****', [{ value: '2468', kind: 'pin' }], LIVE_PIN_QUIET.four]);
    assert.deepEqual((await handleUtterance(said('1 3 5 7', { ...at, asksPin: 'upi' }), w.deps)).pins, [{ value: '1357', kind: 'upi' }], 'the one that moves money is marked');
    assert.deepEqual([w.asked.length, w.thought.length], [0, 0]);
    assert.doesNotMatch(kept(w), /2468|two four|1 ?3 ?5 ?7/);

    const session = fresh();
    await handleUtterance(said('1234', { ...at, session, seq: 1 }), w.deps);
    const whole = await handleUtterance(said('56', { ...at, session, seq: 2 }), w.deps);
    assert.deepEqual([whole.route, whole.pins, whole.quiet], ['pin', [{ value: '123456', kind: 'pin' }], LIVE_PIN_QUIET.more], 'said in two breaths');
    assert.deepEqual((await handleUtterance(said('the password is 4321', { ...at, seq: 1 }), w.deps)).pins, [{ value: '4321', kind: 'pin' }], 'an answer to the page, whatever they call it');

    const off = await handleUtterance(said('2468', { asksPin: 'pin', busy: true }), w.deps);
    assert.deepEqual([off.route, off.pins], ['busy', undefined]);
    assert.match(off.show, /unless you switch on full access.*type it yourself/i);
  });

  it('reads a PIN that was said in pairs', async () => {
    const of = (text: string) => takeSecrets(text).said.map((pin) => pin.value).join();
    const said4 = { 'My PIN is twenty four sixty eight.': '2468', 'the PIN is eleven twelve': '1112', 'PIN is twenty-four, double one': '2411', 'My PIN is thirty thirty.': '3030', 'My pain is forty eight eleven.': '4811',
      'the PIN is twelve thirty four fifty six': '123456', 'PIN is 20 468.': '2468', 'PIN is 70 three twenty five': '7325', 'PIN is 80 one zero zero': '8100', 'PIN is 70 seventy one': '7071', 'PIN is 20468': '20468', 'PIN is 20 46': '2046' };
    for (const [text, pin] of Object.entries(said4)) assert.equal(of(text), pin, text);
    for (const text of ['the PIN page shows twenty four apps', 'the pain is bad, call twenty people', 'OTP in 24 hours']) assert.equal(of(text), '', text);
    assert.equal(of('the password is mango seven'), 'mango7');

    const asWords: unknown[] = [];
    const w = world({ answers: who('adjust', 0.9) });
    w.deps.transcribe = async (_, words) => { asWords.push(words); return 'Fifty six seventy eight.'; };
    const heard = (more: object) => handleUtterance({ ...said('', { full: true, busy: true, seq: 1, since: 1 }), text: undefined, audio: Buffer.alloc(100), ...more }, w.deps);
    assert.deepEqual((await heard({ asksPin: 'upi' })).pins, [{ value: '5678', kind: 'upi' }]);
    await heard({});
    assert.deepEqual(asWords, [true, false]);
  });

  it('waits for the other half of a PIN, and never takes an amount for one', async () => {
    const w = world({ answers: who('adjust', 0.9) });
    const at = { full: true, asksPin: 'upi' as const, busy: true, since: 1, session: fresh() };
    const half = await handleUtterance(said('Twenty four.', { ...at, seq: 1 }), w.deps);
    assert.deepEqual([half.route, half.quiet, half.pins], ['busy', LIVE_QUIET.goesOn, undefined]);
    assert.match(half.show, /part of your UPI PIN/);
    const whole = await handleUtterance(said('Sixty eight.', { ...at, seq: 2 }), w.deps);
    assert.deepEqual([whole.route, whole.pins], ['pin', [{ value: '2468', kind: 'upi' }]]);
    assert.deepEqual([w.asked.length, w.thought.length], [0, 0]);
    assert.doesNotMatch(kept(w), /twenty|sixty|24|68/i);
    assert.equal((await handleUtterance(said('it is 24', { ...at, session: fresh(), full: false, seq: 1 }), w.deps)).quiet, undefined, 'switched off, it is told at once to type it');
    for (const text of ['no, make it 1250 rupees', 'send ₹1250 instead', 'Oh.', 'not this one', 'leave it and open the clock at five']) {
      const r = await handleUtterance(said(text, { ...at, session: fresh(), seq: 1 }), w.deps);
      assert.deepEqual([r.route === 'pin' || r.route === 'busy', r.pins], [false, undefined], text);
    }
  });

  it('presses what needs no question, and asks about what spends, sends or deletes', async () => {
    const w = world({ thoughts: say('What now?') });
    const step = (more: object) => handleStep(ended({ status: 'needs_you', why: 'this press may be final', x: 5, y: 6, job: { ...NO_JOB, steps: ['Tap it', 'Type dish into the search box'] }, ...more }), w.deps);
    const clear = await step({ button: ' / Double tap to clear text' });
    assert.deepEqual([clear.route, clear.press?.x, clear.job?.steps], ['press', 5, ['Type dish into the search box']], 'emptying a search box came up as a question three times on 18 Dec 2026');
    assert.equal((await step({ button: 'Allow', full: true })).route, 'press');
    for (const ask of [{ button: 'Allow' }, { button: 'Send', full: true }, { button: 'Approve payment', full: true }, { button: 'Clear all chats', full: true }, { button: 'Continue', full: true }]) assert.equal((await step(ask)).route, 'ask', JSON.stringify(ask));

    const reaching = async (reaches: number, more: object) => {
      const jev = world({ answers: { reaches: { type: 'noul', noul: reaches } } });
      return [(await handleStep(ended({ status: 'needs_you', x: 5, y: 6, frontApp: 'Gemini', job: { ...NO_JOB, steps: ['Tap Send'] }, button: 'Send', full: true, ...more }), jev.deps)).route, jev.asked.filter((a) => a.purpose === 'live-press').length];
    };
    assert.deepEqual(await reaching(0.1, {}), ['press', 1], '"You don\'t need to ask me ... on Gemini. Yes on WhatsApp"');
    assert.deepEqual(await reaching(0.6, { frontApp: 'WhatsApp' }), ['ask', 1]);
    assert.deepEqual(await reaching(0.1, { full: false }), ['ask', 0], 'without full access every final press is asked');
    assert.deepEqual(await reaching(0.1, { button: 'Pay 500' }), ['ask', 0], 'nobody is asked whether money is spent');

    const enter = (frontApp: string, line: string) => step({ key: 'enter', x: undefined, y: undefined, why: 'pressing Enter here may send', frontApp, job: { ...NO_JOB, steps: [line] } });
    const run = await enter('Gmail', 'Press Enter on the keyboard to run the search');
    assert.deepEqual([run.route, run.press?.key], ['press', 'enter'], 'his mail search never ran');
    assert.notEqual((await enter('WhatsApp', 'Press Enter to search')).route, 'press');
    assert.equal((await enter('Gmail', 'Press Enter to send it')).route, 'ask');
  });

  it('stops opening an app on a search that the app shuts', async () => {
    const shuts = [...APPS, { label: 'Gmail', package: 'com.google.android.gm', search: true as const }, { label: 'Shop', package: 'com.shop', search: true as const }];
    assert.deepEqual(cleanApps(shuts).filter((app) => app.search).map((app) => app.label).includes('Gmail'), false);
    const session = fresh();
    const w = world({ thoughts: act({ app: 'Shop', search: 'red shoes' }) });
    const mission = { goal: 'find red shoes', turns: 1, trail: ['Looking -> searched Shop for "red shoes"'] };
    const opened = { session, status: 'opened', apps: shuts, mission };
    assert.equal((await handleStep(ended({ ...opened, frontApp: 'Shop', screen: 'Red shoes, 40 found' }), w.deps)).search, 'red shoes');
    const again = await handleStep(ended({ ...opened, frontApp: 'WhatsApp' }), w.deps);
    assert.match(w.thought[w.thought.length - 1].turn, /did not stay open on a search/);
    assert.deepEqual([again.launch, again.search], ['com.shop', undefined]);
  });

  it('takes a PIN along that was said with the request', async () => {
    const session = fresh();
    const w = world({ answers: who('explore', 0.9), thoughts: act({ app: 'BHIM', steps: ['Tap Meera'] }) });
    await handleUtterance(said('Open BHIM, my phone PIN is 2468', { session, full: true, apps: PAY, seq: 1, since: 1 }), w.deps);
    const r = await handleUtterance(said('and open the page of Meera', { session, full: true, apps: PAY, seq: 2, since: 1 }), w.deps);
    assert.deepEqual([r.route, r.launch, r.pins], ['job', 'in.org.npci.upiapp', [{ value: '2468', kind: 'pin' }]], 'the app acts on the last answer only');
    const next = await handleUtterance(said('open the history', { session, full: true, apps: PAY, seq: 3, since: 3 }), w.deps);
    assert.equal(next.pins, undefined, 'given once');
    assert.doesNotMatch(kept(w), /2468/);
  });

  it('works a payment out on the phone, and names the sum before the last press', async () => {
    for (const sorted of ['assistant', 'jev', 'planner', 'ignore']) {
      const w = world({ answers: who(sorted, 0.9, money), thoughts: act({ app: 'BHIM', steps: ['Tap Meera'] }) });
      const r = await handleUtterance(said('pay twenty rupees to Meera on BHIM', { full: true, apps: PAY }), w.deps);
      assert.deepEqual([r.route, r.launch, r.after, w.sent.length, w.thought.length], ['job', 'in.org.npci.upiapp', undefined, 0, 1], sorted);
      assert.match(w.thought[0].turn, /They allow payments/);
    }
    const off = world({ thoughts: act({ steps: ['Tap x'] }) });
    await handleUtterance(said('show my messages'), off.deps);
    assert.doesNotMatch(off.thought[0].turn, /They allow/);
    const trail = ['Looking for Meera -> opened BHIM', 'Entering ₹20 for Meera. -> done: Type the sum'];
    const last = { status: 'needs_you', why: 'final', x: 5, y: 6, apps: PAY, full: true, mission: { goal: 'pay twenty rupees to Meera', turns: 2, trail } };
    const asks = await handleStep(ended({ ...last, button: 'Proceed to pay' }), world().deps);
    assert.deepEqual([asks.route, asks.show], ['ask', 'Entering ₹20 for Meera. Proceed to pay in YouTube? Say yes or no.'], 'with nothing read off the screen, the line of what was done names the sum');
    assert.equal((await handleStep(ended({ ...last, button: 'Send' }), world().deps)).show, 'Send in YouTube? Say yes or no.');
  });

  it('fills in a password after the model, and asks again for one it no longer has', async () => {
    const session = fresh();
    const w = world({ answers: who('explore', 0.9), thoughts: act({ steps: ['Type the password'], values: { password: 'x****' } }) });
    const r = await handleUtterance(said('Sign in here, the password is mango7', { session, full: true }), w.deps);
    assert.deepEqual([r.pins, r.job?.values.password, r.job?.plain], [[{ value: 'mango7', kind: 'password' }], 'xmango7', []], 'and no model reads it on the screen');
    const asks = await handleUtterance(said('Sign in to the office portal here as Asha, my phone PIN is 2468, the password is 1234567', { full: true, asksPin: 'pin', busy: true }), w.deps);
    assert.deepEqual(asks.pins, [{ value: '2468', kind: 'pin' }, { value: '1234567', kind: 'password' }], 'a password for a site never goes into the lock of the phone');
    assert.doesNotMatch(kept(w), /mango7/);
    w.later(LIVE_SECRET_MS + 1);
    const late = await handleStep(ended({ session, full: true, mission: { goal: 'sign in', turns: 1, trail: [] } }), w.deps);
    assert.deepEqual([late.route, late.job, late.question], ['done', undefined, true]);
  });

  it('goes on with the request when the PIN comes after it stopped, and waits on while it answers', async () => {
    const session = fresh();
    const w = world({ answers: who('adjust', 0.9), thoughts: say('Your PIN.') });
    const stopped = await handleStep(ended({ session, full: true, asksPin: 'pin', mission: { goal: 'show my balance', turns: 2, trail: ['opened BHIM'] } }), w.deps);
    assert.deepEqual([stopped.route, w.thought.length], ['done', 0]);
    assert.match(stopped.show, /still wants your PIN/);
    const r = await handleUtterance(said('2468', { session, full: true, asksPin: 'pin', doing: stopped.doing }), w.deps);
    assert.deepEqual([r.route, r.mission?.goal, r.mission?.trail[0]], ['pin', 'show my balance', 'opened BHIM [done]']);
    assert.equal((await handleUtterance(said('2468', { full: true, asksPin: 'pin' }), w.deps)).mission, undefined, 'a page they opened themselves');
    const waits = { full: true, asksPin: 'pin' as const, busy: true, doing: 'show my balance' };
    assert.deepEqual([(await handleUtterance(said('What are you waiting for?', waits), w.deps)).route, (await handleUtterance(said('use the other account', waits), w.deps)).route], ['busy', 'adjust']);
    const off = world({ thoughts: act({ app: 'WhatsApp' }) });
    const left = { mission: { goal: 'sign in', turns: 1, trail: [] }, status: 'handed_back', why: 'the person said something about it', screen: '', hidden: 'password' as const };
    assert.equal((await handleStep(ended({ ...left, steer: ['No, leave that, open WhatsApp'] }), off.deps)).launch, 'com.whatsapp', 'words said meanwhile count, also with the switch off');
  });
});

describe('live voice control: what only the picture shows', () => {
  it('gives the model the screen as a picture, and takes a place in it as a step', async () => {
    const w = world({ answers: who('planner', 0.95), thoughts: act({ steps: ['Touch 180,420: the account Work'] }) });
    const r = await handleUtterance(said('switch to the Work account', { full: true, picture: 'AAAA', pictureSize: '360x800' }), w.deps);
    assert.deepEqual([r.route, r.job?.steps], ['job', ['Touch 180,420: the account Work']]);
    assert.equal(w.thought[0].picture, 'AAAA');
    assert.match(w.thought[0].turn, /The picture shows the same screen, 360x800 pixels\./);
    const blind = world({ answers: who('planner', 0.95), thoughts: act({ steps: ['Tap Account'] }) });
    await handleUtterance(said('switch to the Work account'), blind.deps);
    assert.equal('picture' in blind.thought[0], false);
    assert.doesNotMatch(blind.thought[0].turn, /picture/);
  });

  it('goes on by the picture where a screen has no text, and stops there without one', async () => {
    const mission: LiveMission = { goal: 'switch the account', turns: 1, trail: ['Tapped the round picture'] };
    const w = world({ thoughts: act({ steps: ['Touch 180,420: the account Work'] }) });
    const r = await handleStep(ended({ mission, screen: '', hidden: 'private', full: true, picture: 'AAAA' }), w.deps);
    assert.deepEqual([r.route, w.thought.length], ['job', 1]);
    const blind = world({ thoughts: act({ steps: ['Tap Account'] }) });
    assert.equal((await handleStep(ended({ mission, screen: '', hidden: 'private', full: true }), blind.deps)).route, 'done');
    assert.equal(blind.thought.length, 0);
  });

  it('asks before a touch that may be final, and presses that place after the yes', async () => {
    const asked = await handleStep(ended({ status: 'needs_you', why: 'this press may be final', button: 'Pay now', x: 540, y: 1260, touch: true, full: true }), world().deps);
    assert.deepEqual([asked.route, (asked.pending as Press).touch], ['ask', true]);
    const pressed = await handleUtterance(said('yes', { pending: asked.pending, full: true }), world({ answers: confirm('yes', 0.95) }).deps);
    assert.deepEqual(pressed.press, { x: 540, y: 1260, label: 'Pay now', touch: true });
  });
});

describe('live voice control: the sessions of 19 Dec 2026', () => {
  const full = (button: string, more: Record<string, unknown> = {}) => ended({ status: 'needs_you', why: 'may be final', button, x: 5, y: 6, full: true, job: { ...NO_JOB, goal: 'log in', steps: ['Tap ' + button] }, mission: { goal: 'log in', turns: 2, trail: [] }, ...more });

  it('presses by itself what reaches nobody, whatever it is called, and always asks before money', async () => {
    const at = (noul: number) => world({ answers: { reaches: { type: 'noul', noul } } });
    for (const button of ['Send OTP', 'Login', 'Verify', 'Weiter']) assert.equal((await handleStep(full(button), at(0.1).deps)).route, 'press', button);
    for (const button of ['Pay', 'Buy now', 'Transfer']) assert.equal((await handleStep(full(button), at(0.1).deps)).route, 'ask', button);
    assert.equal((await handleStep(full('Send'), at(0.9).deps)).route, 'ask');
    assert.equal((await handleStep(full('Login', { full: false }), at(0.1).deps)).route, 'ask', 'only with full access');
  });

  it('leaves a remark out of the running request, and keeps a hint for it', async () => {
    const busy = { busy: true, doing: 'compare cab fares' };
    const remark = world({ answers: who('ignore', 0.94, meant(0.82)) });
    assert.deepEqual([(await handleUtterance(said('I never used this one before', busy), remark.deps)).route, remark.thought.length], ['ignore', 0]);
    // A doubtful hint no longer steers the running work (operator, 19 Dec 2026): it is kept as overheard for the model's next look.
    assert.equal((await handleUtterance(said('He might be asking there', busy), world({ answers: who('ignore', 0.84, meant(0.71)) }).deps)).route, 'ignore');
  });

  it('gives a long mixed line to the model, not to Jev word for word', async () => {
    const w = world({ answers: who('jev', 0.34), thoughts: act({ steps: ['Tap Pause'] }) });
    await handleUtterance(said("That's good, that's fine. Now send a mail to Ravi. Pause this video first. Pause this music."), w.deps);
    assert.equal(w.thought.length, 1);
  });

  it('waits for minutes for what the model names, looks again when the screen changes, then asks', async () => {
    const w = world({ thoughts: '{"wait": true, "for": "the link to be made"}' });
    const waited: number[] = [];
    w.deps.wait = async (ms) => { waited.push(ms); };
    let mission: LiveMission | undefined = { goal: 'share the video', turns: 1, trail: ['Made the link'] };
    const session = fresh();
    let r: LiveReply | undefined;
    for (let i = 0; i < 200 && mission; i++) {
      r = await handleStep(ended({ session, status: 'opened', screen: 'Lien en cours ' + i + '%', mission }), w.deps);
      mission = r.mission;
    }
    assert.deepEqual([r?.route, r?.show], ['done', 'Nothing yet: the link to be made. Shall I keep waiting?']);
    assert.equal(w.thought.length, 1 + Math.floor(LIVE_WAITS_LONG / LIVE_LOOK_ANYWAY), 'the same screen needs no model');
    assert.ok(waited.reduce((a, b) => a + b, 0) > 500_000, 'minutes, not seconds');
    const before = w.thought.length;
    const seen = { goal: 'tell me when it is done', turns: 1, trail: ['Waited for the screen to load (3 times)'] };
    await handleStep(ended({ session, status: 'opened', screen: 'Something new', mission: seen }), w.deps);
    assert.equal(w.thought.length, before + 1, 'a changed screen is looked at');
  });

  it('keeps what was seen when the list of what was done gets long', () => {
    let trail: string[] = [];
    for (let i = 0; i < 90; i++) trail = remembered([...trail, 'Seen on page ' + i + ': Anna is free -> Touch 10,20: Next [done]', 'Waited for the screen to load']);
    assert.ok(trail.length <= LIVE_TRAIL_MOST);
    assert.equal(trail[0], 'Seen on page 0: Anna is free');
    assert.equal(trail.filter((line) => line.startsWith('Seen on page')).length, 90);
    assert.match(trail[trail.length - 2], /^Seen on page 89.* -> Touch/);
  });
});

describe('live voice control: the route', () => {
  const req = (body: unknown) => ({ body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) }) as unknown as Parameters<typeof handleVoiceLiveRoute>[0];
  const post = (path: string, body: unknown, deps: LiveDeps, role = 'operator', method = 'POST') => handleVoiceLiveRoute(req(body), method, ['voice-live', path], role, deps);

  it('is for the operator only and takes only what it knows', async () => {
    const { deps, logged } = world({ answers: who('jev', 0.99) });
    const session = fresh();
    const status = async (path: string, body: unknown, role?: string, method?: string) => (await post(path, body, deps, role, method)).status;
    assert.deepEqual([await status('utterance', {}, 'member'), await status('utterance', {}, 'operator', 'GET'), await status('other', {})], [403, 405, 404]);
    for (const bad of ['nope', { session: 'x' }, { session }]) assert.equal(await status('utterance', bad), 400);
    assert.equal(await status('send', { session }), 400);
    assert.equal(await status('utterance', { session, audio: 'A'.repeat(2_100_000) }), 413);
    const ok = await post('utterance', { session, text: 'go back', front_app: 'Chrome', apps: APPS }, deps);
    assert.deepEqual([ok.status, (ok.body as LiveReply).route, logged.length, logged[0].kind], [200, 'job', 1, 'utterance']);
  });

  it('shows the words at once and gives the answer when it is asked for', async () => {
    const session = fresh();
    let free: () => void = () => undefined;
    const w = world({ answers: who('explore', 0.95) });
    const deps = { ...w.deps, think: () => new Promise<{ text: string; by: string }>((resolve) => { free = () => resolve({ text: act({ app: 'WhatsApp' }), by: 'model' }); }) };
    const first = (await post('utterance', { session, seq: 1, since: 1, text: 'find my ticket', apps: APPS }, deps)).body as LiveReply;
    assert.deepEqual([first.route, first.show], ['thinking', '“find my ticket”']);
    const answer = post('answer', { session, seq: 1 }, deps);
    free();
    assert.equal(((await answer).body as LiveReply).route, 'open_app');
    assert.equal(((await post('answer', { session, seq: 1 }, deps)).body as LiveReply).route, 'failed', 'given once');
    const old = { ...w.deps, think: async () => ({ text: act({ app: 'WhatsApp' }), by: 'model' }) };
    assert.equal(((await post('utterance', { session, text: 'find my ticket', apps: APPS }, old)).body as LiveReply).route, 'open_app', 'an app that numbers nothing waits for the answer');
  });

  it('says what is being written while an answer takes long, and goes on or stops as they say', async () => {
    const session = fresh();
    let write: (text: string) => void = () => undefined;
    let free: () => void = () => undefined;
    const w = world({ answers: who('explore', 0.95) });
    const deps: LiveDeps = { ...w.deps, think: (parts) => { write = parts.onText!; return new Promise((resolve) => { free = () => resolve({ text: act({ app: 'WhatsApp' }), by: 'model' }); }); } };
    const get = async (body: Record<string, unknown>): Promise<LiveReply> => (await post('answer', { session, ...body }, deps)).body as LiveReply;
    await post('utterance', { session, seq: 1, since: 1, text: 'write the long note', apps: APPS }, deps);
    const first = get({ seq: 1, had: '' });
    while (write.length === 0) await new Promise((r) => { setImmediate(r); });
    write('{"note":"Writing your note",');
    assert.deepEqual([(await first).route, (await first).show], ['thinking', 'Writing your note']);
    // "Shall I go on?" "Yes": the same answer is fetched under the newer piece.
    const pending = { kind: 'wait', say: 'This takes longer than usual. Shall I go on?' };
    assert.equal(((await post('utterance', { session, seq: 2, since: 1, text: 'Yes.', pending, apps: APPS }, deps)).body as LiveReply).route, 'thinking');
    const second = get({ seq: 2, had: '' });
    await new Promise((r) => { setImmediate(r); });
    write('{"note":"Writing your note","values":{"text":"' + 'word '.repeat(60));
    assert.equal((await second).show, 'Writing: 50 words so far');
    const last = get({ seq: 2, had: 'Writing: 50 words so far' });
    free();
    assert.equal((await last).route, 'open_app');
    assert.equal((await handleUtterance(said('No, stop.', { pending: { kind: 'wait', say: 'x' }, busy: true }), world().deps)).route, 'stop_job');
    assert.equal((await handleUtterance(said('Yes, go on', { pending: { kind: 'wait', say: 'x' }, busy: true }), world().deps)).show, 'Okay, still on it.');
  });

  it('gives a ticket for the end of a job that takes thought, to an app that asks for one', async () => {
    const session = fresh();
    let write: (text: string) => void = () => undefined;
    let free: () => void = () => undefined;
    const w = world();
    const deps: LiveDeps = { ...w.deps, think: (parts) => { write = parts.onText!; return new Promise((resolve) => { free = () => resolve({ text: say('Found it.'), by: 'model' }); }); } };
    const body = { session, heard: 'find it', mission: { goal: 'find it', turns: 1, trail: [] }, status: 'done', front_app: 'Chrome', screen: 'x', apps: APPS };
    const step = post('step', { ...body, waits: true }, deps);
    while (write.length === 0) await new Promise((r) => { setImmediate(r); });
    write('{"note":"Reading the page",');
    const first = (await step).body as LiveReply;
    assert.deepEqual([first.route, first.show, typeof first.ticket], ['thinking', 'Reading the page', 'string']);
    free();
    assert.equal(((await post('answer', { session, ticket: first.ticket, had: first.show }, deps)).body as LiveReply).show, 'Found it.');
    const old = post('step', { ...body, session: fresh() }, deps);
    await new Promise((r) => { setTimeout(r, 20); });
    free();
    assert.equal(((await old).body as LiveReply).show, 'Found it.', 'an older app waits for the answer');
  });

  it('takes a request, news and a stop from the app for the profile that live mode does not work with', async () => {
    const session = fresh();
    const w = world();
    assert.equal((await post('give', { session, named: 'Personal', goal: 'x', text: ' ' }, w.deps)).status, 400);
    assert.equal((await post('give', { session, named: 'Personal', goal: 'x', text: 'x' }, w.deps, 'member')).status, 403);
    assert.equal(((await post('give', { session, named: 'Personal', goal: 'find a train', text: 'find a train' }, w.deps)).body as LiveReply).show, 'Your personal assistant has it now: find a train');
    assert.equal(((await post('news', { session, named: 'Personal' }, w.deps)).body as LiveReply).route, 'ignore');
    assert.deepEqual((await post('back', { session, named: 'Personal' }, w.deps)).body, { ok: true, stopped: false });
  });

  it('reads the line for the person out of half an answer', () => {
    assert.deepEqual(['', '{"no', '{"note":"Look', '{"note":"Looking \\"here\\"","app":"'].map(soFar), ['', '', '', 'Looking "here"']);
    assert.equal(soFar('{"note":"On it","values":{"text":"' + 'a '.repeat(120)), 'Writing: 100 words so far');
  });

  it('passes a request on when the app says the person is done', async () => {
    const session = fresh();
    const w = world({ answers: confirm('yes', 0.95) });
    const pending = { kind: 'hand', why: '', say: 'Shall your assistant do it?', mission: { goal: 'write the report', turns: 0, trail: [] } };
    assert.equal(((await post('utterance', { session, seq: 4, since: 4, text: 'yes', pending, apps: APPS }, w.deps)).body as LiveReply).hand, true);
    assert.equal(w.sent.length, 0);
    assert.equal(((await post('send', { session, seq: 4 }, w.deps)).body as LiveReply).show, 'Your assistant has it now: write the report');
    assert.deepEqual(w.sent, ['write the report']);
  });

  it('gets ready when live mode is switched on, and notes how loud a sentence was', async () => {
    const w = world({ answers: who('jev', 0.99) });
    let ready = 0;
    const deps = { ...w.deps, ready: async () => { ready++; throw new Error('no line'); } };
    assert.equal((await post('ready', { session: fresh() }, deps)).status, 200, 'a line that does not open never stops live mode');
    assert.equal(ready, 1);
    assert.equal((await post('ready', { session: fresh() }, deps, 'member')).status, 403);
    for (const mic of ['recognition level=812 room=60', '<script>']) await post('utterance', { session: fresh(), text: 'go back', mic, apps: APPS }, w.deps);
    assert.deepEqual(w.logged.map((entry) => entry.mic), ['recognition level=812 room=60', undefined]);
  });

  it('notes how loud a session was, and keeps the sound of one that heard nothing', async () => {
    const w = world();
    const kept: Buffer[] = [];
    let used = 0;
    const deps = { ...w.deps, keepUnheard: (_session: string, wav: Buffer) => { kept.push(wav); return 'one.wav'; }, inUse: () => { used++; } };
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(100)]);
    const stats = { seconds: 150, pieces: 0, room: 612.4, room_most: 1300, loud_seconds: 140, hinted: true };
    assert.equal((await post('noise', { session: fresh(), ...stats, audio: wav.toString('base64') }, deps)).status, 200);
    assert.equal(kept.length, 1);
    assert.deepEqual(w.logged.at(-1), { kind: 'noise', session: w.logged.at(-1)!.session, ...stats, room: 612, sound: 'one.wav' });
    await post('noise', { session: fresh(), pieces: 3, audio: Buffer.from('not a wav file').toString('base64') }, deps);
    await post('noise', { session: fresh(), audio: Buffer.concat([wav, Buffer.alloc(LIVE_UNHEARD_BYTES)]).toString('base64') }, deps);
    assert.equal(kept.length, 1, 'only a sound file, and no longer than 30 s');
    assert.equal(w.logged.at(-2)!.pieces, 3);
    assert.equal(used, 0, 'an ended session does not count as live mode in use');
    assert.equal((await post('noise', { session: fresh(), seconds: 5 }, deps, 'member')).status, 403);
  });

  it('keeps the sound of every piece it hears, and a failing keep never stops live mode', async () => {
    const w = world();
    const heard: Buffer[] = [];
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(100)]);
    const deps = { ...w.deps, keepHeard: (_session: string, sound: Buffer) => { heard.push(sound); } };
    assert.equal((await post('utterance', { session: fresh(), audio: wav.toString('base64'), apps: APPS }, deps)).status, 200);
    await post('utterance', { session: fresh(), text: 'go back', apps: APPS }, deps);
    assert.deepEqual(heard, [wav], 'only pieces that came as sound');
    const broken = { ...w.deps, keepHeard: () => { throw new Error('disk full'); } };
    assert.equal((await post('utterance', { session: fresh(), audio: wav.toString('base64'), apps: APPS }, broken)).status, 200);
  });

  it('takes full access and a page that asks for a PIN from the app, and gives the PIN back to it', async () => {
    const { deps } = world();
    const pin = async (more: Record<string, unknown>) => {
      const r = (await post('utterance', { session: fresh(), text: '2468', busy: true, asks_pin: 'upi', apps: APPS, ...more }, deps)).body as LiveReply;
      return [r.route, r.pins];
    };
    assert.deepEqual(await pin({ full: true }), ['pin', [{ value: '2468', kind: 'upi' }]]);
    for (const full of [undefined, 'yes', 1]) assert.deepEqual(await pin({ full }), ['busy', undefined], 'off unless the app says so');
    const r = await post('step', { session: fresh(), heard: 'x', mission: { goal: 'x', turns: 1, trail: [] }, status: 'handed_back', front_app: 'BHIM', screen: 'x', full: true, asks_pin: 'pin', apps: APPS }, deps);
    assert.match((r.body as LiveReply).show, /still wants your PIN/);
    assert.deepEqual(await pin({ full: true, asks_pin: 'toString' }), ['pin', [{ value: '2468', kind: 'pin' }]], 'a word it does not know is no kind');
  });

  it('takes a picture only with full access, and only one', async () => {
    const seen = async (more: Record<string, unknown>) => {
      const w = world({ answers: who('planner', 0.95), thoughts: say('Yes.') });
      await post('utterance', { session: fresh(), text: 'is my name on this page', front_app: 'Chrome', screen: 'x', apps: APPS, ...more }, w.deps);
      return [w.thought[0].picture, /360x800/.test(w.thought[0].turn)];
    };
    assert.deepEqual(await seen({ full: true, picture: 'AAAA', picture_size: '360x800' }), ['AAAA', true]);
    assert.deepEqual(await seen({ full: true, picture: 'AAAA', picture_size: 'big' }), ['AAAA', false]);
    for (const more of [{ picture: 'AAAA' }, { full: true, picture: 'no picture' }, { full: true, picture: 7 }, { full: true, picture: 'A'.repeat(800_004) }]) {
      assert.deepEqual(await seen(more), [undefined, false]);
    }
  });

  it('makes a touch only for a live mode with full access that is in use', async () => {
    const w = world({ answers: who('jev', 0.99) });
    const made: unknown[] = [];
    const deps: LiveDeps = { ...w.deps, finger: async (f) => { made.push(f); return 'done'; } };
    const session = fresh();
    const tap = { kind: 'tap', x1: 540, y1: 1260 };
    assert.equal((await post('finger', { session, full: true, ...tap }, deps)).status, 403, 'nobody is talking to it');
    await post('utterance', { session, text: 'go back', apps: APPS }, deps);
    assert.equal((await post('finger', { session, ...tap }, deps)).status, 403, 'no full access');
    assert.equal((await post('finger', { session, full: true, ...tap }, deps, 'member')).status, 403);
    const r = await post('finger', { session, full: true, ...tap, text: 'a secret' }, deps);
    assert.deepEqual([r.status, (r.body as { made: string }).made, made.length], [200, 'done', 1]);
    assert.doesNotMatch(JSON.stringify(w.logged), /a secret/);
    assert.equal(((await post('finger', { session, full: true, ...tap }, w.deps)).body as { made: string }).made, 'no-link', 'no phone is set up');
  });

  it('takes a job result and a pending press back in the shape it gave them', async () => {
    const asked = await post('step', {
      session: fresh(), heard: 'send it', job: { goal: 'send it', steps: ['Tap Send'], values: {}, notes: {}, plain: [] },
      status: 'needs_you', why: 'final', done: [], button: 'Send', x: 10, y: 20, front_app: 'WhatsApp', screen: '', apps: APPS,
    }, world().deps);
    const { pending } = asked.body as LiveReply;
    const pressed = await post('utterance', { session: fresh(), text: 'yes', pending, apps: APPS }, world({ answers: confirm('yes', 0.9) }).deps);
    assert.deepEqual((pressed.body as LiveReply).press, { x: 10, y: 20, label: 'Send' });
    const yes = (more: object) => post('utterance', { session: fresh(), text: 'yes', pending: { say: 'Shall I?', ...more }, apps: APPS }, world({ answers: confirm('yes', 0.9) }).deps);
    const hand = (await yes({ kind: 'hand', why: 'long', mission: { goal: 'write it up', turns: 0, trail: [] } })).body as LiveReply;
    assert.equal(hand.route, 'assistant');
    assert.equal(((await yes({ kind: 'open', conversation: 'vi-abc123' })).body as LiveReply).conversation, 'vi-abc123');
    assert.notEqual(((await yes({ kind: 'open', conversation: '../x' })).body as LiveReply).route, 'open_work');
    assert.deepEqual((await post('news', { session: fresh() }, world().deps)).status, 200);
  });
});

describe('live voice control: the abilities and checks of 19 Dec 2026 evening', () => {
  it('reads a move of what plays, or of the sound, by code', () => {
    assert.deepEqual(mediaMove('go to 1:30'), { seek: { to: 90_000 } });
    // 20 Dec 2026: a change from where the sound is now, and a count of notches over "a bit".
    assert.deepEqual(mediaMove("Even quieter. Bring it to about half of what it's currently at."), { volume: { times: 0.5, by: -2 } });
    assert.deepEqual(mediaMove('Get the volume down a bit more two three notches more'), { volume: { by: -3 } });
    assert.deepEqual(mediaMove('volume to half'), { volume: { to: 0.5 } });
    assert.ok(Math.abs((relativeVolume('make the sound a third lower') ?? NaN) - 2 / 3) < 1e-12);
    assert.equal(relativeVolume('double the volume'), 2);
    assert.equal(relativeVolume('volume to half'), undefined);
    assert.deepEqual(screenNames('X', 'Text "Paul Graham" Button "Follow" Text "Y Combinator"').slice(0, 3), ['X', 'Paul Graham', 'Follow']);
    assert.deepEqual(mediaMove('skip 30 seconds'), { seek: { by: 30_000 } });
    assert.deepEqual(mediaMove('go back 10 seconds'), { seek: { by: -10_000 } });
    assert.deepEqual(mediaMove('take it to the middle'), { seek: { share: 0.5 } });
    assert.deepEqual(mediaMove('go to one minute 20'), { seek: { to: 80_000 } });
    assert.deepEqual(mediaMove('volume down'), { volume: { by: -2 } });
    assert.deepEqual(mediaMove('volume to half'), { volume: { to: 0.5 } });
    assert.deepEqual(mediaMove('set the volume to 40%'), { volume: { to: 0.4 } });
    assert.deepEqual(mediaMove('mute it'), { volume: { mute: true } });
    assert.equal(mediaMove('play the next song'), undefined);
    assert.equal(mediaMove('go to settings'), undefined);
  });

  it('moves what plays at once when sure, and by the model otherwise', async () => {
    const quick = await handleUtterance(said('go to 1:30', { player: 'playing', media: true }), world({ answers: { player: { choice: 'seek', probabilities: { seek: 0.9 } } } }).deps);
    assert.deepEqual([quick.route, quick.key, quick.move, quick.show], ['player', 'seek', { seek: { to: 90_000 } }, 'To 1:30']);
    const loud = await handleUtterance(said('volume down'), world({ answers: { player: { choice: 'volume', probabilities: { volume: 0.9 } } } }).deps);
    assert.deepEqual([loud.route, loud.key, loud.move], ['player', 'volume', { volume: { by: -2 } }]);
    const w = world({ answers: who('planner', 0.9), thoughts: '{"request": "skip the intro", "player": "forward 45 seconds"}' });
    const slow = await handleUtterance(said('skip the intro of this'), w.deps);
    assert.deepEqual([slow.route, slow.move], ['player', { seek: { by: 45_000 } }]);
  });

  it('opens the app whose whole name was said over one that only sounds like it', () => {
    const apps = [{ label: 'Wipro Next Smart Home', package: 'com.wipro' }, { label: 'X', package: 'com.twitter.android' }, { label: 'Google Maps', package: 'maps' }, { label: 'Maps', package: 'm2' }];
    assert.equal(spokenApp('Open X.', apps, apps[0])?.label, 'X');
    assert.equal(spokenApp('open next smart home', apps, apps[0])?.label, 'Wipro Next Smart Home');
    assert.equal(spokenApp('open google maps', apps, undefined)?.label, 'Google Maps');
    assert.equal(spokenApp('open the lights', apps, apps[0])?.label, 'Wipro Next Smart Home');
  });

  it('writes the question before a last press from the screen: what, how much, which app', async () => {
    const answers = { what: { choice: 'l1', probabilities: { l1: 0.9 } }, price: { choice: 'p0', probabilities: { p0: 0.9 } } };
    const w = world({ answers: (purpose) => (purpose === 'live-asks' ? answers : null) });
    const asks = await handleStep(ended({ status: 'needs_you', why: 'final', x: 5, y: 6, button: 'Confirm pickup', frontApp: 'Uber', screen: 'Choose a ride\nUber Auto\n₹195\nConfirm pickup', mission: { goal: 'book the cheapest cab', turns: 3, trail: ['compared Uber, Ola and Rapido'] } }), w.deps);
    assert.deepEqual([asks.route, asks.show, asks.pending?.say], ['ask', 'Confirm pickup in Uber: Uber Auto, ₹195? Say yes or no.', 'Confirm pickup in Uber: Uber Auto, ₹195?']);
  });

  it('holds a last press back when the request is not met yet, and the model goes on', async () => {
    const w = world({ answers: (purpose) => (purpose === 'live-ready' ? { met: { type: 'noul', noul: 0.05 } } : null), thoughts: act({ app: 'Ola', steps: ['Look at the fares'] }) });
    const r = await handleStep(ended({ status: 'needs_you', why: 'final', x: 5, y: 6, button: 'Book Auto', frontApp: 'Uber', mission: { goal: 'book the cheapest cab on any app', turns: 2, trail: ['opened Uber'] } }), w.deps);
    assert.equal(r.route, 'job');
    assert.match(w.thought[0].turn, /A check held this press back/);
    const ok = world({ answers: (purpose) => (purpose === 'live-ready' ? { met: { type: 'noul', noul: 0.8 } } : null) });
    assert.equal((await handleStep(ended({ status: 'needs_you', why: 'final', x: 5, y: 6, button: 'Book Auto', frontApp: 'Uber', mission: { goal: 'book an auto', turns: 2, trail: ['opened Uber'] } }), ok.deps)).route, 'ask');
  });

  it('checks a done against the request once, and goes on when it is not met', async () => {
    const w = world({ answers: (purpose) => (purpose === 'live-met' ? { met: { type: 'noul', noul: 0.05 } } : null), thoughts: [say('Done, the note is made.'), act({ steps: ['Type the rest of the list'] })] });
    const r = await handleStep(ended({ status: 'done', job: { ...NO_JOB, goal: 'make a note with milk, eggs, bread' }, mission: { goal: 'make a note with milk, eggs, bread', turns: 2, trail: ['opened Keep'] } }), w.deps);
    assert.equal(r.route, 'job');
    assert.match(w.thought[1].turn, /may not be met yet/);
    const planned = world({ answers: (purpose) => (purpose === 'live-met' ? { met: { type: 'noul', noul: 0.05 } } : null), thoughts: act({ steps: ['Tap Save'] }) });
    const went = await handleStep(ended({ status: 'done', job: { ...NO_JOB, goal: 'save the note', steps: ['Tap Save'] } }), planned.deps);
    assert.equal(went.route, 'job', 'a planned job that left the request unmet is looked at again');
  });

  it('takes a yes with more after it as the yes and the more', async () => {
    const session = fresh();
    const pending = { kind: 'press' as const, x: 1, y: 2, label: 'Send', say: 'Send in WhatsApp: Prerana?', mission: { goal: 'message Prerana', turns: 2, trail: ['typed it'] } };
    const w = world({ answers: { confirm: { choice: 'other', probabilities: { other: 0.8 } } }, thoughts: '{"press": true, "request": "after sending, pause the song"}' });
    const r = await handleUtterance(said('Go ahead and send it, and then pause the song', { session, pending, doing: 'message Prerana' }), w.deps);
    assert.deepEqual([r.route, r.press?.label, r.mission?.goal], ['press', 'Send', 'after sending, pause the song']);
  });

  it('gives the model the notes of the app in front and of the apps named, and no others', async () => {
    const w = world({ answers: who('planner', 0.9), thoughts: act({ steps: ['Tap x'] }) });
    w.deps.appNotes = (app) => ({ Uber: "Cancel sits in the ride's own menu.", 'Google Pay': 'Refuses while live mode is on.', WhatsApp: 'Chats.' } as Record<string, string>)[app] ?? '';
    await handleUtterance(said('cancel my ride', { frontApp: 'Uber', apps: [...APPS, { label: 'Uber', package: 'com.ubercab' }, { label: 'Google Pay', package: 'gpay' }] }), w.deps);
    assert.match(w.thought[0].turn, /About Uber: Cancel sits/);
    assert.doesNotMatch(w.thought[0].turn, /Google Pay: Refuses/);
    assert.doesNotMatch(TALK_STABLE, /Uber|Google Pay|Keep/);
  });
});


describe('live voice control: the session master (19 Dec 2026)', () => {
  const boss = (made: Partial<MasterDecision> | null) => {
    const told: string[] = [];
    const events: string[] = [];
    const master = {
      tell: (_s: string, line: string) => { told.push(line); },
      decide: async (_s: string, event: string) => { events.push(event); return made && { do: 'plan' as const, text: '', brief: '', then: [], why: '', by: 'master', ms: 1, ...made }; },
    };
    return { told, events, master };
  };
  const busy = { busy: true, doing: 'Open Hotstar and play the live match', frontApp: 'JioHotstar' };

  it('decides talk over a running job: noted, next, left alone, stopped or answered', async () => {
    const cases: Array<[Partial<MasterDecision>, string, string]> = [
      [{ do: 'note' }, 'adjust', 'Noted: “the English one”'], [{ do: 'next' }, 'next', 'Next: “the English one”'], [{ do: 'ignore' }, 'ignore', ''],
      [{ do: 'stop' }, 'stop_job', 'Stopped'], [{ do: 'answer', text: 'It is the second half.' }, 'busy', 'It is the second half.'],
    ];
    for (const [made, route, show] of cases) {
      const w = world({ answers: who('adjust', 0.5, meant(0.5)), thoughts: act({ steps: ['Tap X'] }) });
      const b = boss(made);
      const r = await handleUtterance(said('the English one', busy), { ...w.deps, master: b.master });
      assert.deepEqual([r.route, r.show], [route, show], made.do);
      assert.equal(w.thought.length, 0, 'no planner for ' + made.do);
      assert.match(b.events[0], /a job runs: .Open Hotstar/);
    }
  });

  it('drops the running job when the master says instead, and the planner gets its brief', async () => {
    const w = world({ answers: who('adjust', 0.5, meant(0.6)), thoughts: act({ app: 'WhatsApp', steps: ['Open the chat'] }) });
    const b = boss({ do: 'instead', brief: 'Close JioHotstar, then open Gmail.' });
    const r = await handleUtterance(said('close this and move to Gmail', busy), { ...w.deps, master: b.master });
    assert.equal(r.route, 'job', 'the phone takes over from the running job');
    assert.match(w.thought[0].turn, /From earlier in this session: Close JioHotstar, then open Gmail\./);
  });

  it('never wakes the master for plain room talk; it rides along with the next event', async () => {
    const w = world({ answers: who('ignore', 0.95, meant(0.05)) });
    const b = boss({ do: 'plan' });
    const r = await handleUtterance(said('what time is dinner', busy), { ...w.deps, master: b.master });
    assert.equal(r.route, 'ignore');
    assert.equal(b.events.length, 0);
    assert.deepEqual(b.told, ['Overheard: "what time is dinner"']);
  });

  it('reads a borderline piece with the session instead of dropping it', async () => {
    const take = async (made: Partial<MasterDecision>) => {
      const w = world({ answers: who('ignore', 0.6, meant(0.2)), thoughts: act({ app: 'WhatsApp', steps: ['Add the line'] }) });
      const b = boss(made);
      const r = await handleUtterance(said('some small line, one line'), { ...w.deps, master: b.master });
      return { r, w, b };
    };
    const kept = await take({ do: 'plan', brief: 'Add one short line to the Keep note they asked for just before.' });
    assert.equal(kept.r.route, 'job');
    assert.match(kept.w.thought[0].turn, /Keep note they asked for/);
    const left = await take({ do: 'ignore' });
    assert.deepEqual([left.r.route, left.w.thought.length], ['ignore', 0]);
    const asks = await take({ do: 'ask', text: 'Did you mean me: add a line?' });
    assert.deepEqual([asks.r.route, asks.r.show, asks.r.question], ['done', 'Did you mean me: add a line?', true]);
  });

  it('keeps what was said in the same breath and does it once the first is done', async () => {
    const w = world({ answers: who('planner', 0.9), thoughts: [act({ app: 'WhatsApp', steps: ['Close it'], finished: true }), act({ app: 'WhatsApp', steps: ['Open Gmail'] })] });
    const b = boss({ do: 'plan', then: ['move to Gmail'] });
    const session = fresh();
    const deps = { ...w.deps, master: b.master };
    await handleUtterance(said('close this and move to Gmail', { session }), deps);
    const r = await handleStep(ended({ session, job: { ...NO_JOB, goal: 'close this', steps: [] } }), deps);
    assert.equal(r.route, 'job');
    assert.match(r.show, /Next: /);
    assert.match(w.thought[1].turn, /move to Gmail/);
    assert.ok(b.told.some((line) => /^Job .close this. ended: done/.test(line)), 'the master hears how the job ended');
  });

  it('drops a saved next request the master calls done, and new work replaces it (19 Dec 2026, a second song played)', async () => {
    const decisions: Array<Partial<MasterDecision>> = [{ do: 'plan', then: ['play a song they like'] }, { do: 'ignore', why: 'already done with Chopin' }];
    const events: string[] = [];
    const master = { tell: () => {}, decide: async (_s: string, event: string) => { events.push(event); return { do: 'plan' as const, text: '', brief: '', then: [], why: '', by: 'master', ms: 1, ...decisions.shift() }; } };
    const w = world({ answers: who('planner', 0.9), thoughts: [act({ app: 'YT Music', steps: ['Go home'], finished: true }), act({ app: 'YT Music', steps: ['Tap Come On Eileen'] })] });
    const session = fresh();
    const deps = { ...w.deps, master };
    await handleUtterance(said('minimize it and play me a song', { session }), deps);
    const r = await handleStep(ended({ session, job: { ...NO_JOB, goal: 'minimize it', steps: [] } }), deps);
    assert.equal(r.route, 'done', 'the saved request the master dropped is not done');
    assert.doesNotMatch(r.show, /Next: /);
    assert.match(events[1], /^Your saved next request comes up/);

    const w2 = world({ answers: who('planner', 0.9), thoughts: [act({ app: 'YT Music', steps: ['Go home'], finished: true }), act({ app: 'YT Music', steps: ['Open History'], finished: true }), act({ app: 'YT Music', steps: ['Tap X'] })] });
    const plans: Array<Partial<MasterDecision>> = [{ do: 'plan', then: ['play a song they like'] }, { do: 'plan', brief: 'Pick a song from their history and play it.' }];
    const m2 = { tell: () => {}, decide: async () => ({ do: 'plan' as const, text: '', brief: '', then: [], why: '', by: 'master', ms: 1, ...plans.shift() }) };
    const s2 = fresh();
    const d2 = { ...w2.deps, master: m2 };
    await handleUtterance(said('minimize it and play me a song', { session: s2 }), d2);
    await handleUtterance(said('no, look into my history and pick one', { session: s2 }), d2);
    const r2 = await handleStep(ended({ session: s2, job: { ...NO_JOB, goal: 'pick from history', steps: [] } }), d2);
    assert.doesNotMatch(r2.show, /Next: /, 'the newer request replaced the saved one');
  });

  it('never joins a new piece to one that was already answered', async () => {
    const w = world({ answers: (p) => (p === 'live-sort' ? who('question', 0.9) : null), thoughts: say("It's Toccata and Fugue by Bach.") });
    const session = fresh();
    const first = await handleUtterance(said("What's the song?", { session, seq: 1, since: 1 }), w.deps);
    assert.equal(first.route, 'done');
    const w2 = { ...w.deps, ask: async () => who('jev', 0.9) };
    const next = await handleUtterance(said('Pause the song.', { session, seq: 2, since: 1 }), w2);
    assert.equal(next.heard, 'Pause the song.');
  });

  it('opens the app whose longer name was said, also by the words of its package', () => {
    const apps = [{ label: 'YouTube', package: 'com.google.android.youtube' }, { label: 'YT Music', package: 'com.google.android.apps.youtube.music' }, { label: 'JioHotstar', package: 'in.startv.hotstar' }];
    assert.equal(spokenApp('Open YouTube Music', apps, apps[0])?.label, 'YT Music');
    assert.equal(spokenApp('Open YouTube', apps, apps[0])?.label, 'YouTube');
    assert.equal(spokenApp('open hotstar', apps, undefined)?.label, 'JioHotstar');
    assert.deepEqual(spokenNames(apps[1]), ['yt music', 'youtube music']);
  });

  it('takes only a well-formed decision from the master', () => {
    assert.equal(parseDecision('{"do": "jump"}'), null);
    assert.equal(parseDecision('{"do": "answer"}'), null, 'an answer needs words');
    assert.deepEqual(parseDecision('ok {"do": "next", "then": ["a", 3, ""]}'), { do: 'next', text: '', brief: '', then: ['a'], why: '' });
    assert.equal(parseDecision('{"do": "stop", "why": " said to the phone mid-job "}')?.why, 'said to the phone mid-job', 'it keeps its reason');
    assert.match(masterEvent({ busy: false, frontApp: '', media: true }, 'hi', '', 'ignore', 0.2), /State: nothing runs; app in front: unknown; the phone plays sound.*meant for the phone 20%/);
  });
});

describe('live voice control: a page that already shows what was asked', () => {
  it('stops looking after two looks once the check is sure it is done', async () => {
    const w = world({ thoughts: '{"wait":true}', answers: (p) => (p === 'live-met' ? { met: { type: 'noul', noul: 0.9 } } : null) });
    let mission: LiveMission | undefined = { goal: 'play the live match on JioHotstar', turns: 1, trail: ['opened JioHotstar, then Tap LIVE'] };
    let last: LiveReply | undefined;
    for (let i = 0; i < 6 && mission; i++) { last = await handleStep(ended({ status: 'opened', screen: 'Match player 1:02', mission, frontApp: 'JioHotstar' }), w.deps); mission = last.mission ?? undefined; }
    assert.deepEqual([last?.route, last?.show, w.thought.length], ['done', 'Done: play the live match on JioHotstar', 3]);
  });
});
