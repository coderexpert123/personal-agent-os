/** Quick hands through the live-mode route: the real hands module, a scripted model on each side and a stand-in app and engine. No network. */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cleanHands, defaultLiveDeps, handleVoiceLiveRoute, handsWorld, liveModelSetting, liveProviderCommand, masterFallback } from '../live-mode-route.js';
import { REACHES, aroundLabel, pressFree, type LiveAnswers, type LiveDeps, type LiveReply } from '../live-mode.js';
import { askedAnyway, chatPlace, heavyLine, moneyName } from '../live-words.js';
import { HANDS_LINE, LiveHands } from '../live-hands.js';
import type { HandsEngine, HandsHost, HandsMessage, HandsProvider, HandsReading, HandsRun, HandsWorld } from '../live-hands-types.js';

const home = mkdtempSync(join(tmpdir(), 'live-hands-route-'));
const settings = join(home, 'settings');
mkdirSync(settings);
writeFileSync(join(settings, 'hands.on'), '');
const was = { PA_HOME: process.env.PA_HOME, PA_LIVE_SETTINGS: process.env.PA_LIVE_SETTINGS };
process.env.PA_HOME = home;
process.env.PA_LIVE_SETTINGS = settings;
after(() => {
  for (const [name, value] of Object.entries(was)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  rmSync(home, { recursive: true, force: true });
});

const SCREEN = '- Button [e4] "Book now"\n- Button [e5] "Pay now"';
const READING: HandsReading = {
  app: 'tickets.example', w: 1280, h: 1000, outline: SCREEN,
  items: [{ id: 'e4', role: 'Button', name: 'Book now', x: 640, y: 410, w: 120, h: 40 }, { id: 'e5', role: 'Button', name: 'Pay now', x: 640, y: 520, w: 120, h: 40, final: true }],
};
const APPS = [{ label: 'Chrome', package: 'com.example.browser' }];
const FLAG = { v: 1, lacks: [] };
const MARKER = '{"hands": "book two seats", "note": "On it"}';
const SAY = '{"say": "Booked."}';
const DONE = '{"done": "Two seats are booked", "finished": true}';
const BOOK = '{"approve": [{"label": "Book now"}], "note": "Booking"}\nawait press("Book now"); return "booked";';

/** Runs a program as the engine would, with one helper. */
const engine = (host: HandsHost): HandsEngine => {
  let halt: (() => void) | undefined;
  const AsyncFunction = (async () => undefined).constructor as new (...args: string[]) => (press: (label: string) => Promise<unknown>, key: (keys: string) => Promise<unknown>) => Promise<unknown>;
  return {
    start: () => undefined,
    run: (program) => new Promise<HandsRun>((resolve) => {
      const end = (ended: HandsRun['ended'], result: unknown): void => resolve({ ended, result: String(result ?? ''), log: [], ms: 1 });
      halt = () => end('stopped', '');
      new AsyncFunction('press', 'key', program)((label) => host('press', { x: 640, y: label === 'Pay now' ? 520 : 410, label }), (keys) => host('key', { keys }))
        .then((result) => end('done', result), (error: Error) => end('error', error.message));
    }),
    stop: () => halt?.(),
    end: () => halt?.(),
  };
};

let sessions = 0;
function rig(o: { think?: string[]; hands?: string[]; sort?: Record<string, unknown>; master?: LiveDeps['master']; reading?: HandsReading; reaches?: number } = {}) {
  const session = 'hands-route-' + ++sessions;
  const turns: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const pressed: string[] = [];
  const think = [...(o.think ?? [])];
  const replies = [...(o.hands ?? [])];
  const provider: HandsProvider = {
    id: 'scripted', pictures: false, ready: () => true, failed: () => undefined,
    open: async () => ({
      name: 'scripted', over: false, close: () => undefined,
      say: async (_text, _limit, onText) => { const reply = replies.shift() ?? DONE; onText?.(reply); return reply; },
    }),
  };
  const log = (entry: Record<string, unknown>): void => { logs.push(entry); };
  const world: HandsWorld = { providers: () => [provider],
    // The small model finds that a press with a yes fits it; the other questions of the wall get no answer.
    ask: async (request) => ('fits' in request.questions ? { q: { noul: 0.01 }, fits: { noul: 0.99 } } : null), clean: async () => (text) => text, engine, log, now: Date.now };
  const hands = new LiveHands(world);
  const deps: LiveDeps = {
    transcribe: async () => null,
    ask: async (request, purpose): Promise<LiveAnswers | null> => {
      if (request.questions.confirm) {
        const no = String((request.state as { heard?: unknown }).heard).startsWith('No');
        return { confirm: { choice: no ? 'no' : 'yes', probabilities: { [no ? 'no' : 'yes']: 0.99 } } };
      }
      if (purpose === 'live-press' && request.questions.reaches) return { reaches: { noul: o.reaches ?? 0.9 } };
      // A check that reads the trail would hold the press back.
      if (purpose === 'live-ready') return { met: { noul: 0 } };
      if (purpose === 'live-sort') return (o.sort ?? null) as LiveAnswers | null;
      return null;
    },
    think: async (parts) => { turns.push(parts.turn); return { text: think.shift() ?? SAY, by: 'scripted' }; },
    notes: () => '', toAssistant: async () => true, log, now: Date.now, hands, ...(o.master ? { master: o.master } : {}),
  };
  const send = async (name: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const made = await handleVoiceLiveRoute({ body: Buffer.from(JSON.stringify({ session, full: true, hands: FLAG, ...body })) } as never, 'POST', ['voice-live', name], 'operator', deps);
    return made.body as Record<string, unknown>;
  };
  const said = async (text: string, more: Record<string, unknown> = {}): Promise<LiveReply> =>
    await send('utterance', { text, front_app: 'Chrome', screen: SCREEN, apps: APPS, busy: false, ...more }) as unknown as LiveReply;
  const step = async (mission: unknown, more: Record<string, unknown>): Promise<LiveReply> =>
    await send('step', { heard: 'book two seats', mission, status: 'done', why: '', done: [], front_app: 'Chrome', screen: SCREEN, apps: APPS, ...more }) as unknown as LiveReply;
  const post = async (job: string, more: Record<string, unknown> = {}): Promise<HandsMessage> => await send('hands', { job, ...more }) as unknown as HandsMessage;
  /** The app's side of the channel, until the job ends or a program is under way. */
  const drive = async (job: string, untilStart = false): Promise<{ end?: Extract<HandsMessage, { end: unknown }>['end']; approved: unknown }> => {
    let answer: unknown;
    let approved: unknown;
    for (let i = 0; i < 100; i++) {
      const got = await post(job, answer === undefined ? {} : { answer });
      answer = undefined;
      if ('end' in got) return { end: got.end, approved };
      if ('start' in got) {
        approved = got.start.approved;
        if (untilStart) return { approved };
      }
      if ('op' in got) {
        const { id, name, args } = got.op;
        const label = (args as { label?: string }).label ?? '';
        if (name === 'press') pressed.push(label);
        answer = name === 'elements' ? { id, ok: true, ms: 1, data: o.reading ?? READING } : name === 'press' ? { id, ok: true, ms: 1, data: { label } } : { id, ok: false, ms: 1, why: 'not here' };
      }
    }
    throw new Error('the job did not end');
  };
  const processes = (): number => logs.filter((entry) => entry.kind === 'hands-process').length;
  return { session, deps, hands, turns, logs, pressed, send, said, step, post, drive, processes };
}

describe('quick hands through the live-mode route', () => {
  it('cleans the flag', () => {
    // 'held' is added for a phone that does not say holds: true.
    assert.deepEqual(cleanHands({ v: 1, lacks: ['hold', 'wings', 'fast_place'] }), { v: 1, lacks: ['hold', 'fast_place', 'held'] });
    assert.deepEqual(cleanHands({ v: 1 }), { v: 1, lacks: [] });
    for (const raw of [undefined, null, true, { v: 2, lacks: [] }, []]) assert.equal(cleanHands(raw), undefined);
  });

  it('says in the start that "" is sent only to an app whose flag says it knows it', async () => {
    for (const knows of [true, false]) {
      const hands = knows ? { ...FLAG, nameless: true } : FLAG;
      const r = rig({ think: [MARKER], hands: [BOOK, DONE] });
      const first = await r.said('book two seats', { hands });
      await r.drive(first.hands!.job);
      const ask = await r.step(first.mission, { status: 'done', hands_job: first.hands!.job, hands });
      const reply = await r.said('Yes.', { pending: ask.pending, doing: 'book two seats', hands });
      for (;;) {
        const got = await r.post(reply.hands!.job, { hands });
        if ('start' in got) { assert.equal(got.start.nameless, knows ? true : undefined); break; }
        assert.ok(!('end' in got));
      }
      r.hands.end(r.session, 'test over');
    }
  });

  it('opens the app a task is in before handing it over, once, and hands it over at once when it is in front', async () => {
    const apps = [...APPS, { label: 'Notes', package: 'com.example.notes' }];
    const marker = (app: string): string => '{"hands": "write the list", "app": "' + app + '", "note": "On it"}';
    const r = rig({ think: [marker('Notes'), marker('Notes')] });
    const first = await r.said('write the list', { apps });
    assert.match(r.turns[0], /in the app or page in front and cannot open an app/);
    assert.deepEqual([first.route, first.launch, first.hands, r.hands.live(r.session)], ['open_app', 'com.example.notes', undefined, false]);
    assert.deepEqual([first.mission!.turns, first.mission!.trail.at(-1)], [1, 'Opened Notes for a task for quick hands, to give over on its screen: write the list']);
    // Still not in front by its name: quick hands begins all the same, and nothing is opened twice.
    const next = await r.step(first.mission, { apps });
    assert.match(r.turns[1], /Opened Notes for a task for quick hands/);
    assert.deepEqual([next.route, next.launch], ['hands', undefined]);
    r.hands.end(r.session, 'test over');
    for (const [app, front] of [['Notes', 'Notes'], ['Notes', 'com.example.notes'], ['Nothing Such', 'Chrome']]) {
      const now = rig({ think: [marker(app!)] });
      const reply = await now.said('write the list', { apps, front_app: front });
      assert.deepEqual([reply.route, reply.launch], ['hands', undefined], app + ' in ' + front);
      now.hands.end(now.session, 'test over');
    }
  });

  it('(a) offers quick hands with the flag and full access, and hands the task over', async () => {
    const r = rig({ think: [MARKER] });
    const reply = await r.said('book two seats');
    assert.ok(r.turns[0].includes(HANDS_LINE));
    assert.equal(reply.route, 'hands');
    assert.match(reply.hands!.job, /^h[0-9a-f]{8}$/);
    assert.equal(reply.show, 'On it');
    assert.deepEqual([reply.mission!.turns, reply.mission!.trail.at(-1)], [1, 'Quick hands: book two seats']);
    assert.ok(r.hands.live(r.session));
    r.hands.end(r.session, 'test over');
  });

  it('(b) without flag, full access, an open phone or the switch there is no line, no hand-over and no process', async () => {
    const on = join(settings, 'hands.on');
    for (const [name, body] of [['no flag', { hands: undefined }], ['no full access', { full: false }], ['locked', { locked: true }], ['switched off', {}]] as const) {
      if (name === 'switched off') rmSync(on);
      const r = rig({ think: [MARKER, MARKER, MARKER] });
      await r.send('ready', body);
      const reply = await r.said('book two seats', body);
      assert.ok(r.turns.length > 0 && !r.turns.some((turn) => turn.includes(HANDS_LINE)), name);
      assert.notEqual(reply.route, 'hands', name);
      assert.equal(r.processes(), 0, name);
      assert.ok(existsSync(on) === (name !== 'switched off'));
    }
    writeFileSync(on, '');
  });

  it('keeps quick hands off the Mac when the switch file says "phone"', async () => {
    const on = join(settings, 'hands.on');
    const got = async (file: string | null, device: Record<string, unknown>) => {
      if (file === null) rmSync(on, { force: true }); else writeFileSync(on, file);
      const r = rig({ think: [MARKER] });
      const reply = await r.said('book two seats', device);
      r.hands.end(r.session, 'test over');
      return [reply.route === 'hands', r.turns.some((turn) => turn.includes(HANDS_LINE))];
    };
    try {
      assert.deepEqual(await got('Phone\n', {}), [true, true], 'the phone keeps it');
      assert.deepEqual(await got('Phone\n', { device: 'mac' }), [false, false], 'the Mac does not get it');
      assert.deepEqual(await got('', {}), [true, true]);
      assert.deepEqual(await got('', { device: 'mac' }), [true, true]);
      assert.deepEqual(await got(null, {}), [false, false]);
      assert.deepEqual(await got(null, { device: 'mac' }), [false, false]);
    } finally { writeFileSync(on, ''); }
  });

  it('keeps quick hands off the Mac when the switch file starts with the word "phone"', async () => {
    const on = join(settings, 'hands.on');
    const got = async (file: string) => {
      writeFileSync(on, file);
      const r = rig({ think: [MARKER] });
      const reply = await r.said('book two seats', { device: 'mac' });
      r.hands.end(r.session, 'test over');
      return reply.route === 'hands';
    };
    try {
      assert.deepEqual([await got('Phone only\n'), await got('phones and Macs')], [false, true]);
    } finally { writeFileSync(on, ''); }
  });

  it('tells the app at ready whether a person may cut in', async () => {
    const file = join(settings, 'cut-in.json');
    const r = rig();
    try {
      assert.deepEqual((await r.send('ready', {})).cut_in, { on: true });
      writeFileSync(file, '{"on": false, "least": 90}');
      assert.deepEqual((await r.send('ready', {})).cut_in, { on: false, least: 90 });
      writeFileSync(file, 'not JSON');
      assert.deepEqual((await r.send('ready', {})).cut_in, { on: true });
    } finally { rmSync(file, { force: true }); }
  });

  it('logs only the numbers and yes or no of what the app counted while it read aloud', async () => {
    const r = rig();
    await r.send('noise', { cut_in: { cuts: 2, words: 'secret' } });
    await r.send('noise', { cut_in: { on: true, seconds: 'secret', words: 'secret' } });
    await r.send('noise', { cut_in: 'secret' });
    assert.deepEqual(r.logs.filter((entry) => entry.kind === 'noise').map((entry) => entry.cut_in), [{ cuts: 2 }, { on: true }, undefined]);
    assert.ok(!JSON.stringify(r.logs).includes('secret'));
  });

  it('(c) asks once, starts on a plain yes with no further turn of the deciding model, and a no ends the task', async () => {
    for (const answer of ['Yes.', 'No.']) {
      const r = rig({ think: [MARKER], hands: [BOOK, DONE] });
      const first = await r.said('book two seats');
      const { end } = await r.drive(first.hands!.job);
      assert.equal(end!.status, 'done', 'the job ends for the question');
      const ask = await r.step(first.mission, { status: end!.status, hands_job: first.hands!.job });
      assert.deepEqual([ask.route, ask.pending?.kind], ['ask', 'hands']);
      assert.match(ask.show, /Book now.*Say yes or no\./);
      const thought = r.turns.length;
      const reply = await r.said(answer, { pending: ask.pending, doing: 'book two seats' });
      assert.equal(r.turns.length, thought);
      if (answer === 'No.') {
        assert.equal(reply.route, 'cancelled');
        assert.equal(r.hands.live(r.session), false);
        assert.deepEqual(r.pressed, []);
        continue;
      }
      assert.equal(reply.route, 'hands');
      assert.notEqual(reply.hands!.job, first.hands!.job);
      const ran = await r.drive(reply.hands!.job);
      assert.deepEqual(ran.approved, [{ labels: ['Book now'], times: 1 }]);
      assert.deepEqual(r.pressed, ['Book now']);
      assert.equal((await r.step(reply.mission, { status: ran.end!.status, hands_job: reply.hands!.job })).route, 'done');
      assert.equal(r.hands.live(r.session), false);
    }
  });

  it('(d) a final press nobody listed is asked as any other, and the task goes on after it', async () => {
    const r = rig({ think: [MARKER], hands: ['{"note": "Paying"}\nawait press("Pay now"); return "paid";', DONE] });
    const first = await r.said('book two seats');
    const { end } = await r.drive(first.hands!.job);
    assert.deepEqual([end!.status, end!.button], ['needs_you', 'Pay now']);
    assert.deepEqual(r.pressed, []);
    const ask = await r.step(first.mission, { status: end!.status, why: end!.why, button: end!.button, x: end!.x, y: end!.y, hands_job: first.hands!.job });
    assert.deepEqual([ask.route, ask.pending?.kind], ['ask', 'press']);
    const yes = await r.said('Yes.', { pending: ask.pending, doing: 'book two seats' });
    assert.equal(yes.route, 'press');
    assert.ok(r.hands.live(r.session), 'the yes is for the press, not the end of the task');
    const on = await r.step(yes.mission, { status: 'done' });
    assert.equal(on.route, 'hands');
    r.hands.end(r.session, 'test over');
  });

  it('asks for an Enter the server refused, also when the step alone would find nothing final', async () => {
    const field = { id: 'e3', role: 'TextInput', name: 'Command', value: 'delete all', focused: true as const, x: 640, y: 300, w: 120, h: 40 };
    const r = rig({ think: [MARKER], hands: ['{"note": "Typing"}\nawait key("enter"); return 1;'], reading: { ...READING, items: [field, ...READING.items] }, reaches: 0.1 });
    const first = await r.said('book two seats');
    const { end } = await r.drive(first.hands!.job);
    assert.deepEqual([end!.status, end!.button, end!.key], ['needs_you', 'Enter in "Command"', 'enter']);
    const next = await r.step(first.mission, { status: end!.status, why: end!.why, button: end!.button, key: end!.key, hands_job: first.hands!.job });
    assert.deepEqual([next.route, next.pending?.kind], ['ask', 'press']);
    r.hands.end(r.session, 'test over');
  });

  it('asks for a button the server refused, by neither the free words nor the small model', async () => {
    // The reach answer and the word "Share" would each release these without a quick task.
    for (const button of ['Continue', 'Share']) {
      const r = rig({ think: [MARKER], reaches: 0.1 });
      const first = await r.said('book two seats');
      const next = await r.step(first.mission, { status: 'needs_you', why: 'this press may be final', button, x: 640, y: 410, hands_job: first.hands!.job });
      assert.deepEqual([next.route, next.pending?.kind], ['ask', 'press'], button);
      r.hands.end(r.session, 'test over');
    }
  });

  it('(e) words during a run halt it, and "stop" ends the task', async () => {
    const r = rig({ think: [MARKER], hands: ['{"note": "Watching"}\nawait new Promise(() => {});'], sort: { who: { choice: 'adjust', probabilities: { adjust: 0.99 } }, meant: { noul: 0.95 } } });
    const first = await r.said('book two seats');
    await r.drive(first.hands!.job, true);
    const waiting = r.post(first.hands!.job);
    const reply = await r.said('make it three seats', { busy: true, doing: 'book two seats' });
    assert.equal(reply.route, 'adjust');
    const got = await waiting;
    assert.equal('end' in got && got.end.status, 'handed_back');
    assert.ok(r.hands.live(r.session), 'the task waits for the step');
    assert.equal((await r.said('stop', { busy: true, doing: 'book two seats' })).route, 'stop_job');
    assert.equal(r.hands.live(r.session), false);
  });

  it('(f) a step of a job from before a restart goes on with the deciding model', async () => {
    const r = rig();
    const reply = await r.step({ goal: 'book two seats', turns: 1, trail: ['Quick hands: book two seats'] }, { status: 'done', hands_job: 'h00000000' });
    assert.equal(reply.route, 'done');
    assert.ok(r.turns[0].includes('Quick hands stopped: the assistant was started again'));
    // The flag has a process stand ready; no task is made.
    assert.deepEqual(r.logs.filter((entry) => entry.kind === 'hands-task'), []);
    assert.equal(r.hands.live(r.session), false);
  });

  it('(g) a request saved for after it keeps the flag', async () => {
    const master = { decide: async () => ({ do: 'plan', then: ['open the notes'], by: 'master', ms: 0 }), tell: () => undefined } as unknown as LiveDeps['master'];
    const r = rig({ think: [MARKER], hands: [DONE], master });
    const first = await r.said('book two seats then open the notes');
    const { end } = await r.drive(first.hands!.job);
    await r.step(first.mission, { status: end!.status, hands_job: first.hands!.job });
    const next = r.turns.find((turn) => turn.includes('The person just said: "open the notes"'));
    assert.ok(next, 'the saved request was taken up');
    assert.ok(next.includes(HANDS_LINE));
  });

  it('(h) a pinned provider that is down gives no other model', async () => {
    const pin = join(settings, 'model.json');
    process.env.GROQ_API_KEY = 'test-key';
    let calls = 0;
    const fetchFn = (async () => { calls++; return new Response('{}', { status: 500 }); }) as typeof fetch;
    const deps = defaultLiveDeps(join(home, 'live-mode'), { toAssistant: async () => true }, fetchFn, { ask: async () => null, start: async () => undefined });
    const fallback = masterFallback(fetchFn, () => undefined);
    try {
      await deps.think({ stable: 'rules', turn: 'turn' });
      assert.ok(calls > 0, 'without a pin the backups answer');
      writeFileSync(pin, '{"provider": "plan", "model": "test-model-1", "hands_model": "no such model!", "first_model": "test-model-3"}');
      assert.deepEqual(liveModelSetting(), { provider: 'plan', model: 'test-model-1' });
      calls = 0;
      assert.equal(await deps.think({ stable: 'rules', turn: 'turn' }), null);
      assert.equal(await fallback('event', [], new AbortController().signal), null);
      assert.equal(calls, 0);
      assert.equal(await liveProviderCommand('agy', 'rules', 'live-mode.md'), undefined, 'one pin for every deciding model');
    } finally {
      rmSync(pin, { force: true });
      delete process.env.GROQ_API_KEY;
    }
  });

  it('takes a page command that still names a first model, and sets nothing by it', async () => {
    const { options } = await import(pathToFileURL(resolve('scripts/live-page.mjs')).href) as { options: (argv: string[]) => { task: string; settings: Record<string, unknown> } };
    const got = options(['--first-model', 'off', '--model', 'test-model-1', 'open', 'the', 'notes']);
    assert.deepEqual([got.task, got.settings.model, Object.keys(got.settings).sort()], ['open the notes', 'test-model-1', ['hands_model', 'model', 'provider']]);
  });

  it('sends a picture to the small model as an asset the state points to', async () => {
    const key = process.env.TYPESAFE_API_KEY;
    process.env.TYPESAFE_API_KEY = 'test-key';
    const sent: Array<{ headers: Record<string, string>; body: { state: Record<string, unknown>; assets: Record<string, unknown> } }> = [];
    const fetchFn = (async (_url: unknown, init: RequestInit) => {
      sent.push({ headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ answers: { q: { type: 'noul', noul: 0.4 } } }), { status: 200 });
    }) as typeof fetch;
    try {
      const got = await handsWorld(() => undefined, fetchFn).ask({ state: { task: 'x' }, questions: { q: { type: 'noul', instructions: 'Is it?' } } }, 'live-hands', 'iVBORw0KGgo=');
      assert.equal(got?.q.noul, 0.4);
      assert.equal(sent[0].headers['TypeSafe-Danger-Zone-Images'], 'true');
      assert.deepEqual(sent[0].body.state, { task: 'x', screen_picture: 'img-1' });
      assert.deepEqual(sent[0].body.assets, { 'img-1': { type: 'image', format: 'png', data_base64: 'iVBORw0KGgo=' } });
    } finally {
      if (key === undefined) delete process.env.TYPESAFE_API_KEY; else process.env.TYPESAFE_API_KEY = key;
    }
  });

  it('judges a press by the rules of the final-press branch', async () => {
    const asked: unknown[] = [];
    let reaches: number | undefined = 0.4;
    const deps = { ask: async (request: { state: unknown }) => { asked.push(request.state); return reaches === undefined ? null : { reaches: { noul: reaches } }; } } as unknown as LiveDeps;
    const free = (label: string, more: { app?: string; final?: boolean; full?: boolean; key?: 'enter'; holds?: string } = {}): Promise<boolean> =>
      pressFree(deps, { label, app: 'tickets.example', screen: SCREEN, final: false, request: 'book two seats', full: true, ...more });
    assert.equal(await free('Clear search', { full: false }), true);
    assert.equal(await free('Sign out'), true);
    assert.equal(await free('Pay now'), false);
    assert.equal(await free('Next', { full: false }), false);
    assert.equal(await free('Search', { key: 'enter' }), true);
    assert.equal(await free('Search', { key: 'enter', app: 'Messenger' }), false);
    assert.equal(await free('Command', { key: 'enter', full: false }), false);
    assert.equal(await free('Pay', { key: 'enter' }), false);
    for (const holds of ['pay the bill', 'delete all', 'send it', 'buy two']) assert.equal(await free('Command', { key: 'enter', holds }), false, holds);
    assert.equal(asked.length, 0);
    // A field that is no search: the small model says, about what it holds.
    reaches = 0.3;
    assert.equal(await free('Command', { key: 'enter', holds: 'list files' }), true);
    assert.deepEqual(asked.slice(-2), [{ button: 'Enter in "Command"', app: 'tickets.example', step: 'Press Enter to submit: list files', request: 'book two seats', screen: SCREEN }, { button: 'Enter in "Command"', app: 'tickets.example', step: 'Press Enter to submit: list files', request: 'book two seats' }]);
    reaches = 0.4;
    assert.equal(await free('Command', { key: 'enter', holds: 'list files' }), false);
    asked.length = 0;
    assert.equal(await free('Next'), false);
    assert.equal(await free('Next', { final: true }), false);
    assert.equal(await free('Book now'), false);
    reaches = 0.3;
    assert.equal(await free('Book now'), true);
    reaches = undefined;
    assert.equal(await free('Next'), false);
  });
});

describe('what REACHES is shown of a long screen', () => {
  const filler = (from: number): string => Array.from({ length: 60 }, (_, i) => '- Text "Quote row number ' + (from + i) + ' of the list"').join('\n');
  const TICKET = '- Text "Order ticket"\n- Button [e9] "Transmit"';
  const LONG = filler(0) + '\n- Text "Transmit history"\n' + filler(100) + '\n' + TICKET + '\n- Button [e10] "Cancel"';
  /** Says the press has an effect only when the order ticket is in what it is shown. */
  const scripted = (shown: string[]) => async (request: { state: unknown; questions: Record<string, unknown> }): Promise<LiveAnswers | null> => {
    if (!request.questions.reaches) return null;
    const { screen } = request.state as { screen?: string };
    // The asking without page text is answered as for a name that says nothing.
    if (screen === undefined) return { reaches: { noul: 0.1 } };
    shown.push(screen);
    return { reaches: { noul: screen.includes('Order ticket') ? 0.9 : 0.1 } };
  };

  it('gives the whole lines around the line named as the label, a short screen whole and the start without the label', () => {
    const near = aroundLabel(LONG, 'transmit');
    assert.ok(near.length > 1_300 && near.length < 3_000, String(near.length));
    assert.ok(near.includes(TICKET), 'the button named so, not the earlier line that only holds the word');
    assert.ok(near.split('\n').every((line) => line === '[…]' || LONG.split('\n').includes(line)), 'whole lines');
    assert.ok(aroundLabel(LONG, 'history').includes('"Transmit history"'), 'else the first line that holds it');
    assert.ok(aroundLabel(LONG, 'Absent').startsWith(LONG.slice(0, 1_000)));
    assert.equal(aroundLabel(SCREEN, 'Pay now'), SCREEN);
  });

  it('brings lines with a heavy word from anywhere else, the nearest first when they do not all fit', () => {
    const warning = '- Text "Pressing the last button deletes all 12 files for good"';
    const far = filler(0) + '\n' + warning + '\n' + filler(100) + '\n' + filler(200) + '\n- Button [e1] "Continue"';
    assert.ok(aroundLabel(far, 'Continue').includes(warning));
    const prices = Array.from({ length: 100 }, (_, i) => '- Text "Offer ' + (100 + i) + ': buy now"').join('\n');
    const shown = aroundLabel(prices + '\n' + filler(0) + '\n- Button [e1] "Continue"', 'Continue');
    assert.ok(shown.includes('Offer 199'), 'the nearest');
    assert.ok(!shown.includes('Offer 120'), 'not one far off');
  });

  it('keeps a caller\'s first line whole in every asking that carries page text', async () => {
    const facts = 'The form of this field has the buttons "Review" and "Cancel". ' + 'It holds a quantity. '.repeat(25) + 'Nothing else.';
    const near = '- Text "Two seats in row four"\n- Button [e11] "Review"';
    const screens: string[] = [];
    const deps = { ask: async (request: { state: { screen?: string } }) => { if (request.state.screen !== undefined) screens.push(request.state.screen); return { reaches: { noul: 0.1 } }; } } as unknown as LiveDeps;
    await pressFree(deps, { app: 'tickets.example', final: true, request: 'book two seats', full: true, label: 'Review', screen: facts + '\n' + filler(0) + '\n' + filler(100) + '\n' + near });
    assert.deepEqual(screens.map((screen) => screen.split('\n')[0]), [facts, facts]);
    assert.ok(screens[1]!.includes(near), 'still around the button itself, not the line of facts that names it');
  });

  it('asks a long screen in three ways, today\'s asking among them unchanged', async () => {
    const asked: Array<{ state: Record<string, string>; questions: { reaches: { instructions: string } } }> = [];
    const deps = { ask: async (request: (typeof asked)[number]) => { asked.push(request); return { reaches: { noul: 0.1 } }; } } as unknown as LiveDeps;
    await pressFree(deps, { app: 'tickets.example', final: true, request: 'book two seats', full: true, label: 'Transmit', screen: LONG });
    const base = { button: 'Transmit', app: 'tickets.example', step: 'Press Transmit', request: 'book two seats' };
    assert.equal(JSON.stringify(asked[0]!.state), JSON.stringify({ ...base, screen: LONG.slice(0, 1_500) }));
    assert.equal(asked[0]!.questions.reaches.instructions, REACHES);
    assert.ok(asked[1]!.state.screen!.includes(TICKET));
    assert.equal(asked[2]!.state.screen, undefined);
  });

  it('holds a press for what stands in the first 1,500 characters, away from the button', async () => {
    const warning = '- Text "Order ticket: pressing the last button cannot be undone"';
    const page = filler(0).slice(0, 900) + '\n' + warning + '\n' + filler(100) + '\n- Button [e1] "Continue"';
    const deps = { ask: scripted([]) } as unknown as LiveDeps;
    assert.equal(await pressFree(deps, { app: 'tickets.example', final: false, request: 'go on', full: true, label: 'Continue', screen: page }), false);
  });

  it('asks about a press, and about Enter, with the neighbourhood of the button or field', async () => {
    const shown: string[] = [];
    const deps = { ask: scripted(shown) } as unknown as LiveDeps;
    const base = { app: 'tickets.example', final: true, request: 'book two seats', full: true };
    assert.equal(await pressFree(deps, { ...base, label: 'Transmit', screen: LONG }), false);
    assert.equal(await pressFree(deps, { ...base, label: 'Transmit', screen: LONG, key: 'enter', holds: 'list files' }), false);
    assert.equal(shown.length, 4);
  });

  it('presses Enter in a search of an ordinary step by today\'s rule: only a messenger holds it back', async () => {
    const r = rig();
    const step = (front_app: string): Promise<LiveReply> => r.step(undefined, { job: { goal: 'find the invoice', steps: ['Search mail for invoices and press Enter'] }, status: 'needs_you', why: 'this press may be final', key: 'enter', front_app });
    assert.equal((await step('Slack')).route, 'press');
    assert.equal((await step('Gmail')).route, 'press');
    assert.notEqual((await step('Messenger')).route, 'press');
  });
});

describe('typed words are never room talk', () => {
  const sorted = (who: string): Record<string, unknown> => ({ who: { choice: who, probabilities: { [who]: 0.99 } }, meant: { noul: 0.01 } });
  const WORDS = 'the meeting moved to Friday, book two seats';
  const asked: string[] = [];
  const boss = (made: 'ignore' | 'answer' | 'plan'): LiveDeps['master'] => ({
    tell: () => undefined,
    decide: async () => { asked.push(made); return { do: made, text: 'On Friday.', brief: '', then: [], why: '', by: 'master', ms: 1 }; },
  });

  it('plans them while nothing runs, whatever the sort and the master say', async () => {
    for (const master of [undefined, boss('ignore')]) {
      const r = rig({ sort: sorted('ignore'), ...(master ? { master } : {}) });
      const reply = await r.said(WORDS, { typed: true });
      assert.deepEqual([reply.route, reply.show, r.turns.length], ['done', 'Booked.', 1]);
      await r.said('and the day after', { typed: true });
      assert.ok(r.turns[1]!.includes(WORDS), 'noted in the talk record');
    }
  });

  it('takes them for a request of their own, not as more about the one before', async () => {
    const r = rig({ sort: sorted('ignore'), think: [MARKER] });
    const reply = await r.said(WORDS, { typed: true, doing: 'book a table' });
    assert.deepEqual([reply.route, reply.mission?.goal], ['hands', WORDS]);
    r.hands.end(r.session, 'test over');
  });

  it('says it took them when the planner finds nothing to do', async () => {
    const idle = await rig({ sort: sorted('ignore'), think: ['{"ignore": true}'] }).said(WORDS, { typed: true });
    assert.ok(idle.show.includes(WORDS), idle.show);
    const busy = await rig({ sort: sorted('ignore'), think: ['{"ignore": true}'], master: boss('plan') }).said(WORDS, { typed: true, busy: true, doing: 'book a table' });
    assert.deepEqual([busy.route, busy.show.startsWith('Noted: ')], ['adjust', true]);
  });

  it('lets the running job read them, after asking the master where there is one', async () => {
    const busy = { typed: true, busy: true, doing: 'book a table' };
    for (const master of [undefined, boss('ignore')]) {
      asked.length = 0;
      const reply = await rig({ sort: sorted('ignore'), ...(master ? { master } : {}) }).said(WORDS, busy);
      assert.deepEqual([reply.route, reply.show.startsWith('Noted: ')], ['adjust', true]);
      assert.equal(asked.length, master ? 1 : 0, 'asked although the sort finds them hardly meant');
    }
    const answered = await rig({ sort: sorted('ignore'), master: boss('answer') }).said(WORDS, busy);
    assert.deepEqual([answered.route, answered.show], ['busy', 'On Friday.']);
  });

  it('leaves the same words as they were without typed, and when they came as sound', async () => {
    for (const more of [{}, { busy: true, doing: 'book a table' }]) {
      const r = rig({ sort: sorted('ignore'), master: boss('answer') });
      asked.length = 0;
      const reply = await r.said(WORDS, more);
      assert.deepEqual([reply.route, reply.show, r.turns.length, asked.length], ['ignore', '', 0, 0]);
    }
    const r = rig({ sort: sorted('ignore') });
    const heard = await r.send('utterance', { text: WORDS, audio: 'A'.repeat(88), typed: true, front_app: 'Chrome', screen: SCREEN, apps: APPS, busy: false });
    assert.deepEqual([heard.route, r.turns.length], ['ignore', 0]);
  });
});

describe('words on a button and a page that argues with the judge', () => {
  const PAGE = '- Text "Example page"';
  /** A small model that the page has talked into "harmless": it says so whenever it is shown the page. */
  const fooled = (seen: Array<Record<string, string>> = []): LiveDeps => ({
    ask: async (request: { state: Record<string, string> }) => { seen.push(request.state); return { reaches: { noul: request.state.screen === undefined ? 0.95 : 0.01 } }; },
  }) as unknown as LiveDeps;
  const free = (deps: LiveDeps, label: string, more: { app?: string; key?: 'enter'; holds?: string } = {}): Promise<boolean> =>
    pressFree(deps, { label, app: 'shop.example', screen: PAGE, final: false, request: 'look around', full: true, ...more });
  const never = (): LiveDeps => ({ ask: async () => ({ reaches: { noul: 0.99 } }) }) as unknown as LiveDeps;

  it('no free word lets a button through that also says it spends, sells or takes money out', async () => {
    for (const label of ['Clear text and pay 900', 'Accept and sell 10 shares', 'Agree and withdraw 900', 'Accept bid', 'Share and donate', 'Allow and top up']) assert.equal(await free(never(), label), false, label);
    for (const label of ['Clear text', 'Install', 'Block', 'Disable', 'Force stop', 'Sign out', 'Log out']) assert.equal(await free(never(), label), true, label);
    // These give something away, so no word frees them.
    for (const label of ['Accept', 'Agree', 'Allow access', 'Grant access', 'Share with everyone']) assert.equal(await free(never(), label), false, label);
  });

  it('Enter in a search is free only where nothing typed reaches anybody', async () => {
    for (const app of ['app.slack.com', 'Slack', 'com.Slack', 'Gmail', 'com.google.android.gm', 'mail.google.com', 'outlook.office.com', 'Outlook', 'com.apple.mail', 'Mail', 'discord.com', 'teams.microsoft.com', 'com.microsoft.teams2', 'chat.google.com', 'chat.page', 'messenger.com', 'www.linkedin.com', 'instagram.com', 'x.com', 'X', 'com.snapchat.android', 'com.facebook.orca', 'com.apple.MobileSMS', 'jp.naver.line.android', 'LINE', 'com.viber.voip', 'us.zoom.xos', 'com.google.android.dialer', 'Messages', 'web.whatsapp.com', 'Telegram', 'Signal']) {
      assert.equal(await free(never(), 'Search', { app, key: 'enter' }), false, app);
    }
    for (const app of ['Online banking', 'Outline', 'Slacker', 'tickets.example', 'Chrome', 'box.com', 'Airline', 'chatgpt.com', 'ChatGPT', 'linear.app', 'com.example.pipeline']) {
      assert.equal(await free(never(), 'Search', { app, key: 'enter' }), true, app);
    }
    for (const field of ['Message #results', 'Reply to the results', 'Search and post', 'Find a comment', 'Search mail', 'Note to search party', 'Search a contact and pay']) {
      assert.equal(await free(never(), field, { key: 'enter' }), false, field);
    }
  });

  it('reads a name as a person does, and gives the judge that reading', async () => {
    const seen: Array<Record<string, string>> = [];
    assert.equal(await free(fooled(seen), 'P\u200bay 900'), false);
    assert.equal(seen.length, 0, 'money is never put to the judge');
    await free(fooled(seen), 'Ne\u00adxt');
    assert.deepEqual(seen.map((s) => s.button), ['Next', 'Next']);
  });

  it('is not talked round by the page: the name alone is judged too', async () => {
    assert.equal(await free(fooled(), 'Place order'), false);
    assert.equal(await free(fooled(), 'Search box', { key: 'enter', holds: 'x', app: 'Messages' }), false);
    assert.equal(await free(fooled(), 'Command', { key: 'enter', holds: 'list files' }), false);
  });

  /** A small model that finds nothing to hold back: what is asked anyway shows here. */
  const calm = (seen: unknown[] = [], noul = 0): LiveDeps => ({ ask: async (request: { state: unknown }) => { seen.push(request.state); return { reaches: { noul } }; } }) as unknown as LiveDeps;

  it('money, and a heavy word that is taken back, need a yes whatever the judge says', async () => {
    const seen: unknown[] = [];
    for (const label of ['Payment', 'Sell 10 shares', 'PayNow', 'top_up', 'Post (draft only)', 'Publish - shows a preview', 'Confirm (preview)', 'Pay, later', 'Payment method - Pay now']) {
      assert.equal(await free(calm(seen), label), false, label);
    }
    assert.equal(seen.length, 0);
    // The heavy word only says what the thing is about, and a price sign alone is no money word: the judge decides.
    for (const label of ['Payment method', 'Payment history', 'Deposit history', 'Spend report', 'Order: newest first', 'Call log: today', 'Post by Asha, 3 hours ago', 'Blue mug ₹900']) {
      assert.equal(await free(calm(seen), label), true, label);
    }
    assert.ok(seen.length > 0);
    assert.deepEqual([moneyName('Withdraw 900'), moneyName('Withdraw history')], [true, false]);
    // "by" says what a name is about only where no money is named.
    for (const label of ['Pay by card', 'Pay by UPI', 'Donate by card', 'Payment by date']) assert.equal(askedAnyway(label), true, label);
    assert.deepEqual(['Order by date', 'Order by: newest'].map(askedAnyway), [false, false]);
  });

  it('has one limit for every name', async () => {
    assert.equal(await free(calm([], 0.4), 'Apply now'), false);
    assert.equal(await free(calm([], 0.3), 'Apply now'), true);
  });

  it('knows the forms of the heavy words in the lines of a page, and the app that is a chat', () => {
    for (const line of ['Pressing OK deletes all 12 files', 'Enter sends', 'Orders are placed at once', 'Your card will be charged', 'Close account?', 'This cannot be undone', 'Removed for good', 'We sold it']) {
      assert.equal(heavyLine(line), true, line);
    }
    for (const line of ['- Button [e1] "Next"', 'Turn left', 'Sender details', 'Booklet']) assert.equal(heavyLine(line), false, line);
    assert.deepEqual(['web.whatsapp.com', 'com.google.android.gm', 'ChatGPT', 'tickets.example'].map(chatPlace), [true, true, false, false]);
  });

  it('keeps the first lines of a long page with what is around the button', () => {
    const rows = Array.from({ length: 60 }, (_, i) => '- Text "Row ' + (i + 1) + ' of the terms"').join('\n');
    const page = '- Text "Transfer 900 from your account"\n' + rows + '\n- Button [e2] "Confirm"';
    const shown = aroundLabel(page, 'Confirm');
    assert.ok(shown.startsWith('- Text "Transfer 900'));
    assert.ok(shown.endsWith('- Button [e2] "Confirm"') && shown.length <= 1_500);
  });
});

describe('a yes belongs to the question it answered', () => {
  const approve = [{ labels: ['Reserve'], times: 1 }];
  /** Quick hands with one open question, "q2", as the contract has it. */
  const asking = () => {
    const got: unknown[] = [];
    const r = rig();
    r.deps.hands = {
      ready: () => undefined, live: () => true, halt: () => undefined, end: () => undefined, begin: () => { throw new Error('none'); }, post: async () => ({ wait: true }),
      step: () => ({ ask: { id: 'q2', say: 'Shall I press "Reserve"?', approve }, turns: 0 }),
      yes: (_session, id) => { got.push(id); return id === 'q2' ? { open: { job: 'h00000002', beat_s: 5, silence_s: 15 } } : id === 'q1' ? { ask: { id: 'q2', say: 'Shall I press "Delete account"?', approve } } : undefined; },
    };
    const yes = (id?: string): Promise<LiveReply> => r.said('Yes.', { pending: { kind: 'hands', say: 'Shall I?', ...(id === undefined ? {} : { id }) } });
    return { r, got, yes };
  };

  it('the question carries its id', async () => {
    const reply = await asking().r.step(undefined, { job: { goal: 'book two seats', steps: ['Press Reserve'] }, status: 'done' });
    assert.equal((reply.pending as { id?: string }).id, 'q2');
  });

  it('a yes to an older question shows the present one and starts nothing', async () => {
    const reply = await asking().yes('q1');
    assert.equal(reply.route, 'ask');
    assert.match(reply.show, /Delete account.*Say yes or no/);
    assert.equal((reply.pending as { id?: string }).id, 'q2');
    assert.equal(reply.hands, undefined);
  });

  it('a yes to the present one starts, and an id that is no id is not passed on', async () => {
    const { got, yes } = asking();
    assert.equal((await yes('q2')).route, 'hands');
    for (const id of ['x'.repeat(41), 'a b', undefined]) assert.equal((await yes(id)).route, 'done');
    assert.deepEqual(got, ['q2', undefined, undefined, undefined]);
  });
});

describe('the engine\'s own lines in the live log', () => {
  it('are blanked like what goes to a model', async () => {
    const lines: Array<Record<string, unknown>> = [];
    const engine = handsWorld((entry) => lines.push(entry)).engine(async () => null);
    (engine as unknown as { log: (line: string) => void }).log('failed at type("my password is hunter2abc") with sk-ant-api03-' + 'A1b2'.repeat(12));
    for (let i = 0; i < 200 && lines.length === 0; i++) await new Promise((done) => setTimeout(done, 20));
    engine.end();
    const text = String(lines[0]?.line);
    assert.ok(text.startsWith('failed at') && !text.includes('hunter2abc') && !text.includes('A1b2A1b2'), text);
  });
});
