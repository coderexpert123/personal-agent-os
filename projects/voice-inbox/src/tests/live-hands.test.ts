/**
 * Quick hands inside the server, end to end: the real LiveHands with a scripted model, a scripted app that answers the channel
 * from a small page and keeps its own wall, and a stand-in engine that runs the program text in this process.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, it, mock } from 'node:test';
import { HANDS_STABLE, LiveHands, handsMarker, headOf, parseHandsReply } from '../live-hands.js';
import {
  HANDS, type HandsAnswer, type HandsApproved, type HandsBegin, type HandsEngine, type HandsHost, type HandsItem, type HandsMessage,
  type HandsOp, type HandsOpen, type HandsProvider, type HandsRun, type HandsTalk, type HandsWorld,
} from '../live-hands-types.js';
import { Conversation } from '../live-master.js';
import { ASK_MOST, codeField, nearLines, question } from '../live-wall.js';

const SESSION = 'mac-0123456789abc';
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await flush(); };

type Say = string | ((onText: (text: string) => void) => Promise<string | null>);

class Model implements HandsProvider {
  readonly pictures = true;
  opened = 0;
  closed = 0;
  down = false;
  readonly asked: string[] = [];
  readonly failures: string[] = [];
  readonly efforts: string[] = [];
  readonly shown: (string | undefined)[] = [];
  constructor(readonly id: string, private readonly says: Say[]) {}
  ready = (): boolean => !this.down;
  failed = (text: string): void => { this.failures.push(text); this.down = true; };
  open = async (effort: string): Promise<HandsTalk> => {
    this.opened++;
    this.efforts.push(effort);
    let over = false;
    return {
      name: this.id,
      get over() { return over; },
      close: () => { if (!over) this.closed++; over = true; },
      say: async (text, _limit, onText, picture) => {
        this.asked.push(text);
        this.shown.push(picture);
        const next = this.says.shift();
        if (next === undefined) return new Promise<string | null>(() => undefined);
        return typeof next === 'string' ? next : next(onText ?? (() => undefined));
      },
    };
  };
}

/** Runs the program in this process with the few helpers the cases need. */
class StandIn implements HandsEngine {
  ended = 0;
  private cancel?: (ended: HandsRun['ended']) => void;
  private lines: string[] = [];
  sofar(): string[] { return [...this.lines]; }
  constructor(private readonly host: HandsHost) {}
  start(): void { /* nothing to make ready */ }
  readonly runs: { most_ms: number; shown?: string }[] = [];
  run(program: string, o: { values: Record<string, string>; most_ms: number; shown?: string }): Promise<HandsRun> {
    this.stop();
    this.runs.push(o);
    return new Promise((resolve) => {
      const log: string[] = this.lines = [];
      let over = false;
      const finish = (ended: HandsRun['ended'], result: string): void => {
        if (over) return;
        over = true;
        resolve({ ended, result, log, ms: 1200 });
      };
      this.cancel = (ended) => finish(ended, '');
      const call = async (name: Parameters<HandsHost>[0], args: Record<string, unknown>): Promise<any> => {
        const data = await this.host(name, args);
        return over ? new Promise(() => undefined) : data;
      };
      const ui = async (): Promise<HandsItem[]> => (await call('elements', {})).items;
      const find = async (t: string | { x: number; y: number }): Promise<Record<string, unknown>> => {
        if (typeof t !== 'string') return { x: t.x, y: t.y };
        const item = (await ui()).find((one) => one.name === t);
        if (!item) throw new Error('nothing on the screen is called ' + t);
        return { x: item.x, y: item.y, label: item.name };
      };
      const helpers = {
        ui,
        press: async (t: string | { x: number; y: number }, how?: { double?: boolean }) => call('press', { ...(await find(t)), ...(how?.double ? { times: 2 } : {}) }),
        drag: async (a: string, b: string) => { const p = await find(a), q = await find(b); await call('drag', { x1: p.x, y1: p.y, x2: q.x, y2: q.y }); },
        mouseDown: async (x: number, y: number) => call('hold', { what: 'mouse', down: true, x, y }),
        type: async (t: string, text: string) => call('type', { ...(await find(t)), text, replace: true }),
        key: async (keys: string) => call('key', { keys }),
        picture: async (longest: number) => call('picture', { longest }),
        keyDown: async (what: string) => call('hold', { what, down: true }),
        keyUp: async (what: string) => call('hold', { what, down: false }),
        judge: async (question: string, context: string) => call('judge', { question, context }),
        log: (line: string) => { log.push(line); },
        sleep: (ms: number) => new Promise((done) => setTimeout(done, ms)),
        values: o.values,
      };
      const Body = Object.getPrototypeOf(async () => undefined).constructor;
      void (new Body(...Object.keys(helpers), program)(...Object.values(helpers)) as Promise<unknown>)
        .then((result) => finish('done', String(result ?? '')), (error: Error) => finish('error', error.message));
    });
  }
  stop(): void { this.cancel?.('stopped'); }
  end(): void { this.ended++; this.stop(); }
}

const item = (name: string, y: number, extra: Partial<HandsItem> = {}): HandsItem => ({ id: 'e' + y, role: 'Button', name, x: 100, y, w: 80, h: 20, ...extra });
const FINAL = /^(book now|reserve|pay|delete)$/i;

/** The app's side: the page, its wall and the channel. */
class App {
  readonly pressed: string[] = [];
  readonly ops: HandsOp[] = [];
  readonly messages: HandsMessage[] = [];
  typed: Record<string, string> = {};
  app = 'tickets.example';
  private approved: { labels: string[]; left: number }[] = [];
  full?: true;
  /** More words on the screen, in the outline only. */
  words = '';
  focus?: { role: string; name: string };
  shot = 'iVBORw0KGgo=';
  constructor(readonly items: HandsItem[] = [item('Book now', 40, { final: true }), item('Reserve', 80, { final: true }), item('Pay', 120, { final: true }), item('Email', 160, { role: 'TextInput' })]) {}

  answer(op: HandsOp): HandsAnswer {
    this.ops.push(op);
    const free = new Set((op.free ?? []).map((one) => ('label' in one ? one.label : 'enter ' + one.in)));
    const args = op.args as unknown as Record<string, any>;
    const done = (data: unknown): HandsAnswer => ({ id: op.id, ok: true, ms: 0, data });
    if (op.name === 'elements') {
      return done({ app: this.app, title: 'Evening show', w: 1280, h: 1000, items: this.items, ...(this.full ? { full: true } : {}), ...(this.focus ? { focus: this.focus } : {}), outline: this.outline() });
    }
    if (op.name === 'picture') return done({ data: this.shot, type: 'png', width: 640, height: 500, left: 0, top: 0, w: 1280, h: 1000, age_ms: 0 });
    if (op.name === 'type') {
      this.typed[args.label] = args.text;
      const field = this.items.find((one) => one.name === args.label);
      if (field) field.value = args.text;
      return done({ value: args.text });
    }
    const has = this.items.find((one) => one.focused);
    // The app's own look at the place: a named item there that the server did not judge means nothing is done.
    const places: [number, number][] = op.name === 'press' || (op.name === 'hold' && args.what === 'mouse') ? [[args.x, args.y]]
      : op.name === 'drag' ? [[args.x1, args.y1], [args.x2, args.y2]] : [];
    const there = places.flatMap(([x, y]) => this.at(x, y));
    if (op.name === 'key' || (op.name === 'hold' && args.what !== 'mouse' && args.down === true)) {
      const keys = has ?? this.focus;
      const no = (why: string, moved?: true): HandsAnswer => ({ id: op.id, ok: false, ms: 0, why, ...(moved ? { moved } : {}) });
      if (args.free === 'text' && keys?.role !== 'TextInput') return no('no editable field has the keys', true);
      if (!args.free) {
        if (!args.on && !args.unfocused) return no('a key without a mark');
        if (args.on ? keys?.role !== args.on.role || keys?.name !== args.on.name : keys) return no('something else has the keys now', true);
      }
    }
    const enters = (op.name === 'key' && /(^|\+)(enter|space)$/.test(args.keys)) || (op.name === 'hold' && args.down === true && /^(enter|space)$/.test(args.what));
    if (enters && has && has.role !== 'TextInput') there.push(has);
    const unknown = there.find((one) => one.name !== '' && !(args.names ?? []).includes(one.name));
    if (unknown && op.name !== 'hold') return { id: op.id, ok: false, ms: 0, moved: true, why: '"' + unknown.name + '" is there now' };
    if (unknown && args.down !== false) return { id: op.id, ok: false, ms: 0, moved: true, why: '"' + unknown.name + '" is there now' };
    if (enters && has && FINAL.test(has.name) && !free.has(has.name)) {
      const entry = this.approved.find((one) => one.labels.includes(has.name));
      if (!entry || entry.left === 0) return { id: op.id, ok: false, ms: 0, refused: { kind: entry ? 'spent' : 'final', button: has.name } };
      entry.left--;
      this.pressed.push(has.name);
      return done({ spent: true });
    }
    if (op.name === 'press') {
      const label = String(args.label ?? '');
      let spent = false;
      if (FINAL.test(label) && args.times === 2 && !free.has(label)) return { id: op.id, ok: false, ms: 0, why: 'a button like this is pressed once, not twice' };
      if (FINAL.test(label) && !free.has(label)) {
        const entry = this.approved.find((one) => one.labels.some((l) => l.toLowerCase() === label.toLowerCase()));
        if (!entry || entry.left === 0) return { id: op.id, ok: false, ms: 0, refused: { kind: entry ? 'spent' : 'final', button: label, x: args.x, y: args.y } };
        entry.left--;
        spent = true;
      }
      this.pressed.push(label);
      return done({ label, ...(spent ? { spent: true } : {}) });
    }
    return done({});
  }

  outline(): string { return this.items.map((one) => '- ' + one.role + ' [' + one.id + '] "' + one.name + '"').join('\n') + this.words; }

  /** What lies at a place, by the same rule as the server. */
  at(x: number, y: number): HandsItem[] {
    const here = this.items.filter((one) => Math.abs(x - one.x) <= one.w / 2 && Math.abs(y - one.y) <= one.h / 2);
    const least = Math.min(...here.map((one) => one.w * one.h));
    const small = here.filter((one) => one.w * one.h === least);
    if (small.every((one) => one.name === '')) return here;
    const around = new Set<string>();
    for (const one of small) for (let up = one.up; up !== undefined; up = this.items.find((other) => other.id === up)?.up) around.add(up);
    const within = (one: HandsItem, box: string): boolean => { for (let up = one.up; up !== undefined; up = this.items.find((other) => other.id === up)?.up) if (up === box) return true; return false; };
    const itsOwn = (box: HandsItem): boolean => /pay|delete|buy|book/i.test(this.items.filter((one) => within(one, box.id)).reduce((rest, one) => rest.replace(one.name, ''), box.name));
    return here.filter((one) => small.includes(one) || !around.has(one.id) || itsOwn(one));
  }

  /** Posts until the job ends. */
  async drive(hands: LiveHands, open: HandsOpen): Promise<HandsMessage & { end: unknown }> {
    let answer: HandsAnswer | undefined;
    for (;;) {
      const message = await hands.post(SESSION, { job: open.job, ...(answer ? { answer } : {}) }, false);
      this.messages.push(message);
      answer = undefined;
      if ('end' in message) return message;
      if ('start' in message) {
        this.approved = message.start.approved.flatMap((one) => ('labels' in one ? [{ labels: one.labels, left: one.times }] : []));
      }
      if ('op' in message) answer = this.answer(message.op);
    }
  }
}

const reply = (head: Record<string, unknown>, ...program: string[]): string => [JSON.stringify(head), ...program].join('\n');
const DONE = reply({ done: 'two seats are booked', finished: true });

interface Made { hands: LiveHands; logs: Record<string, any>[]; engines: StandIn[]; asks: unknown[]; judged: string[] }
function make(providers: HandsProvider[], o: { noul?: number; places?: number; words?: number; against?: number; quiet?: number; same?: number; its?: number; keys?: number } = {}): Made {
  const made: Made = { logs: [], engines: [], asks: [], judged: [] } as unknown as Made;
  const world: HandsWorld = {
    providers: () => providers,
    ask: async (request, _purpose, picture) => {
      made.asks.push({ request, picture });
      // Unless a case says so: a place without a name may be final, a press fits its yes, and a box may act by itself.
      return Object.fromEntries(Object.entries(request.questions).map(([name, question]) => {
        const asked = String((question as { instructions?: string }).instructions);
        const usual = name === 'places' ? o.places ?? 0.9 : name === 'words' ? o.words ?? 0.01 : asked.includes('keys in the state') ? o.keys ?? 0.9
          : asked.startsWith('Several buttons') ? o.same ?? 0.99 : asked.startsWith('A person agreed to one press') ? o.its ?? 0.99 : asked.includes('what their yes to one press') ? o.against ?? 0.01 : o.quiet ?? 0.9;
        return [name, { noul: o.noul ?? usual }];
      }));
    },
    clean: async () => (text) => text,
    engine: (host) => { const engine = new StandIn(host); made.engines.push(engine); return engine; },
    log: (entry) => { made.logs.push(entry); },
    now: () => Date.now(),
  };
  made.hands = new LiveHands(world);
  return made;
}

const begin = (made: Made, extra: Partial<HandsBegin> = {}): HandsOpen => made.hands.begin({
  session: SESSION, task: 'book two seats for 19:30', moving: false, values: {}, notes: {}, request: 'book us two seats', heard: 'book us two seats',
  trail: [], turns: 1, lacks: [],
  free: async (q) => { made.judged.push((q.key ? 'enter ' : '') + q.label); return q.key ? q.label === 'Search' : q.label === 'Accept'; },
  ...extra,
});
const step = (made: Made, job: string | undefined, status: string): ReturnType<LiveHands['step']> =>
  made.hands.step(SESSION, { ...(job ? { job } : {}), status, why: status === 'handed_back' ? 'it was stopped' : '', locked: false });
/** Their yes to the question that is open, as the app sends it back. */
const asked = (made: Made): string | undefined => (made.hands as unknown as { tasks: Map<string, { ask?: { job: string } }> }).tasks.get(SESSION)?.ask?.job;
const agree = (made: Made): HandsOpen => (made.hands.yes(SESSION, asked(made)) as { open: HandsOpen }).open;
const ASK = { approve: [{ labels: ['Book now', 'Reserve'], times: 1, when: 'the moment booking opens' }], note: 'Waiting for the booking to open' };

describe('quick hands: the replies', () => {
  it('reads the marker, the head and the program', () => {
    assert.deepEqual(handsMarker({ hands: '  book\n two  ', moving: true }), { task: 'book two', moving: true });
    assert.equal(handsMarker({ hands: 3 }), null);
    assert.equal(headOf('{"note": "a } \\" {'), undefined);
    assert.deepEqual(headOf('\n```js\n{"note": "a } b"}\nx')?.head, { note: 'a } b' });
    const parsed = parseHandsReply('{"approve": [{"label": "Pay  now", "when": "at <once>!"}, {"key": "tab", "in": "x"}], "most_s": 9999}\nreturn 1;\n```');
    assert.deepEqual(parsed, { approve: [{ labels: ['Pay now'], times: 1 }], when: ['at once'], note: '', most_s: 600, program: 'return 1;' });
    assert.equal(parseHandsReply('{"note": "x"}\n'), null);
    assert.equal(parseHandsReply('{"note": "x"}\n' + 'x'.repeat(HANDS.program + 1)), null);
    assert.deepEqual(parseHandsReply(DONE), { done: 'two seats are booked', finished: true });
  });
});

/** The first question, the yes, and the job the yes opens, driven to its end. */
async function yesThen(made: Made, page: App): Promise<{ job: string; status: string }> {
  const open = begin(made);
  await page.drive(made.hands, open);
  assert.ok(step(made, open.job, 'done').ask, 'the first question');
  const again = agree(made);
  return { job: again.job, status: ((await page.drive(made.hands, again)).end as { status: string }).status };
}
const starts = (page: App): HandsApproved[][] => page.messages.flatMap((m) => ('start' in m ? [m.start.approved] : []));
const listing = (labels: string[], times: number, ...program: string[]): string => reply({ approve: [{ labels, times }] }, ...program);
const FAILS = 'throw new Error("not found yet");';
const PRESS = 'await press("Book now"); return "pressed";';
const BOTH = ['Book now', 'Reserve'];

describe('quick hands: a yes lasts for its task until it is used', () => {
  it('asks once when the program fails before pressing', async () => {
    const made = make([new Model('first', [listing(BOTH, 1, FAILS), listing(['book NOW', 'Reserve'], 1, PRESS), DONE])]);
    const page = new App();
    const run = await yesThen(made, page);
    assert.equal(run.status, 'done');
    assert.equal(step(made, run.job, 'done').over, 'Quick hands did it: two seats are booked', 'no second question');
    assert.deepEqual(page.pressed, ['Book now']);
    assert.deepEqual(starts(page), [[{ labels: BOTH, times: 1 }], [{ labels: ['book NOW', 'Reserve'], times: 1 }]]);
    assert.equal(made.logs.filter((l) => l.kind === 'hands' && l.asked).length, 1);
  });

  it('asks again, and says so, when the press was made', async () => {
    const made = make([new Model('first', [listing(BOTH, 1, PRESS), listing(BOTH, 1, PRESS), DONE])]);
    const page = new App();
    const run = await yesThen(made, page);
    assert.match(step(made, run.job, 'done').ask?.say ?? '', /^Shall I press "Book now" or "Reserve".*I pressed "Book now" already\./);
    assert.equal(made.logs.filter((l) => l.kind === 'hands' && l.asked).length, 2);
    made.hands.end(SESSION, 'no');
  });

  it('covers no more presses than are left', async () => {
    for (const [times, asks] of [[1, false], [2, true]] as const) {
      const made = make([new Model('first', [listing(['Book now'], 2, PRESS), listing(['Book now'], times, PRESS), DONE])]);
      const page = new App();
      const run = await yesThen(made, page);
      assert.equal(!!step(made, run.job, 'done').ask, asks);
      assert.equal(page.pressed.length, asks ? 1 : 2);
      made.hands.end(SESSION, 'over');
    }
  });

  it('lets two entries share one count only once, and starts with the old yes and the new one', async () => {
    const two = reply({ approve: [{ label: 'Book now' }, { label: 'Reserve' }] }, PRESS);
    for (const halted of [false, true]) {
      const made = make([new Model('first', [listing(BOTH, 1, FAILS), two, DONE])]);
      const page = new App();
      const run = await yesThen(made, page);
      assert.match(step(made, run.job, 'done').ask?.say ?? '', /Shall I press "Reserve" by myself/);
      // Words of theirs before the second yes: the old one is gone from the program that waits.
      if (halted) made.hands.halt(SESSION, 'the person said something about it');
      await page.drive(made.hands, agree(made));
      const both = [{ labels: ['Book now'], times: 1 }, { labels: ['Reserve'], times: 1 }];
      assert.deepEqual(starts(page).at(-1), halted ? both.slice(1) : both);
      made.hands.end(SESSION, 'over');
    }
  });

  it('counts a yes that a key on a button used, and asks for the next one', async () => {
    const made = make([new Model('first', [listing(['Book now'], 1, 'await key("space"); return 1;'), listing(['Book now'], 1, PRESS), DONE])]);
    const page = new App([item('Book now', 40, { final: true, focused: true })]);
    const run = await yesThen(made, page);
    assert.deepEqual(page.pressed, ['Book now']);
    assert.ok(step(made, run.job, 'done').ask, 'the yes is used up');
    made.hands.end(SESSION, 'no');
  });

  const changes: [string, (page: App, ahead: (ms: number) => void) => void, string[], boolean][] = [
    ['another site is in front', (page) => { page.app = 'other.example'; }, BOTH, true],
    ['the entry has one label more', () => undefined, [...BOTH, 'Pay'], true],
    ['nine minutes pass', (_page, ahead) => ahead(9 * 60_000), BOTH, false],
    ['eleven minutes pass', (_page, ahead) => ahead(11 * 60_000), BOTH, true],
  ];
  for (const [name, change, labels, asks] of changes) {
    it((asks ? 'asks again when ' : 'does not ask when ') + name, async () => {
      let offset = 0;
      const real = Date.now.bind(Date);
      const clock = mock.method(Date, 'now', () => real() + offset);
      try {
        const page = new App();
        const made = make([new Model('first', [
          // The site changes before the screen is read again, the clock while the next program is written.
          async () => { if (name.includes('site')) change(page, () => undefined); return listing(BOTH, 1, FAILS); },
          async () => { if (!name.includes('site')) change(page, (ms) => { offset = ms; }); return listing(labels, 1, PRESS); },
          DONE,
        ])]);
        const run = await yesThen(made, page);
        assert.equal(!!step(made, run.job, 'done').ask, asks);
        made.hands.end(SESSION, 'over');
      } finally { clock.mock.restore(); }
    });
  }

  it('forgets the yes on words of the person, and when the app stops the job', async () => {
    for (const by of ['words', 'app']) {
      let job = '';
      const made: Made = make([new Model('first', [
        listing(BOTH, 1, FAILS),
        async () => {
          if (by === 'words') made.hands.halt(SESSION, 'the person said something about it');
          else void made.hands.post(SESSION, { job, halt: 'a private app came to the front' }, false);
          return null;
        },
        listing(BOTH, 1, PRESS), DONE,
      ])]);
      const page = new App();
      const open = begin(made);
      await page.drive(made.hands, open);
      step(made, open.job, 'done');
      const again = agree(made);
      job = again.job;
      await page.drive(made.hands, again);
      const next = made.hands.step(SESSION, { status: 'done', why: '', locked: false });
      await page.drive(made.hands, next.open!);
      assert.ok(step(made, next.open!.job, 'done').ask, by);
      assert.deepEqual(page.pressed, []);
      made.hands.end(SESSION, 'no');
    }
  });
});

describe('quick hands: replies without a usable head', () => {
  const prose = 'I will press it now.\n{"note": "Pressing {it}"}\nawait press("Accept"); return 1;';

  it('takes a head that follows a few words, as soon as it is complete', () => {
    assert.equal(headOf('I will press it now.\n{"note": "Press'), undefined);
    assert.deepEqual(headOf(prose.slice(0, prose.indexOf('\nawait')))?.head, { note: 'Pressing {it}' });
    assert.equal(headOf('See this.\n{"name": "x"}'), undefined, 'none of the known keys');
    assert.equal(headOf('x'.repeat(600) + '\n{"note": "late"}'), undefined);
    assert.equal((parseHandsReply(prose) as { program: string }).program, 'await press("Accept"); return 1;');
  });

  it('runs a program that came with no head, with nothing approved', async () => {
    for (const whole of ['await press("Accept"); await press("Pay");', 'Here it is:\n```js\nawait press("Accept"); await press("Pay");\n```']) {
      assert.deepEqual(parseHandsReply(whole), { approve: [], when: [], note: '', most_s: 60, program: 'await press("Accept"); await press("Pay");' });
      const page = new App([item('Accept', 40, { final: true }), item('Pay', 120, { final: true })]);
      const made = make([new Model('first', [whole])]);
      assert.equal(((await page.drive(made.hands, begin(made))).end as { status: string }).status, 'needs_you');
      assert.deepEqual(page.pressed, ['Accept']);
      made.hands.end(SESSION, 'no');
    }
    assert.equal(parseHandsReply('I cannot do that.'), null);
    assert.equal(parseHandsReply('{"note": "broken"\nawait press("x");'), null);
  });
});

describe('quick hands: Enter in a field, what it holds counts', () => {
  it('asks the judge for every content, also of a field the app has as free', async () => {
    const seen: string[] = [];
    const page = new App([item('Command', 40, { role: 'TextInput', focused: true, value: '' })]);
    const program = 'await type("Command", "list files"); await key("enter"); await type("Command", "delete all"); await key("enter"); return 1;';
    const made = make([new Model('first', [reply({ approve: [{ key: 'enter', in: 'Command' }] }, program), reply({ done: 'ran', finished: true })])]);
    const open = begin(made, { free: async (q) => { seen.push(String(q.holds)); return !String(q.holds).includes('delete'); } });
    assert.deepEqual((await page.drive(made.hands, open)).end, { status: 'needs_you', why: 'this press may be final', button: 'Enter in "Command"', key: 'enter' });
    assert.deepEqual(seen, ['', 'list files', 'delete all']);
    assert.equal(page.ops.filter((op) => op.name === 'key').length, 1, 'the second Enter does not go out');
    made.hands.end(SESSION, 'no');
  });
});

describe('quick hands: settings, rules and the record', () => {
  it('lets a moving task take the process standing by when the efforts are the same', async () => {
    assert.equal(HANDS.moving_effort, 'low');
    const settings = HANDS as { moving_effort: string };
    const usual = settings.moving_effort;
    try {
      for (const [effort, opened] of [['low', ['low']], ['medium', ['low', 'medium']]] as const) {
        settings.moving_effort = effort;
        const model = new Model('first', []);
        const made = make([model]);
        made.hands.ready(SESSION);
        begin(made, { moving: true });
        await settle();
        assert.deepEqual(model.efforts, opened);
        made.hands.end(SESSION, 'over');
      }
    } finally { settings.moving_effort = usual; }
  });

  it('names in the rules every key the parser reads from a reply, and stays short enough', () => {
    const read = new Set<string>();
    const watch = (value: unknown): unknown => (value === null || typeof value !== 'object' ? value : new Proxy(value as Record<string, unknown>, {
      get: (of, key) => { if (!Array.isArray(of)) read.add(String(key)); return watch(Reflect.get(of, key)); },
    }));
    const real = JSON.parse;
    const spy = mock.method(JSON, 'parse', (text: string) => watch(real(text)));
    try {
      for (const text of [
        '{"approve": [{"labels": ["a"]}, {"key": "enter", "in": "f"}]}\nreturn 1;', '{"approve": [{"label": "a"}]}\nreturn 1;', '{"done": "x"}',
      ]) assert.ok(parseHandsReply(text), text);
    } finally { spy.mock.restore(); }
    // "label" is the one-name form of "labels", taken but not taught.
    assert.deepEqual([...read].filter((key) => !HANDS_STABLE.includes('"' + key + '":')), ['label'], [...read].join(' '));
    assert.ok(HANDS_STABLE.length <= 11_500, String(HANDS_STABLE.length));
  });

  it('writes the program down before it runs', async () => {
    const made = make([new Model('first', [reply({ approve: [{ label: 'Pay' }], most_s: 30 }, 'await new Promise(() => {}); // a@example.com')])]);
    const open = begin(made, { values: { email: 'a@example.com' }, free: async () => true });
    const page = new App();
    void page.drive(made.hands, open);
    await settle();
    const started = made.logs.find((l) => l.kind === 'hands-start')!;
    assert.deepEqual([started.run, started.most_ms, started.approved, started.program], [1, 30_000, [], 'await new Promise(() => {}); // (email)']);
    assert.ok(!made.logs.some((l) => l.kind === 'hands-run'), 'it still runs');
    assert.equal(made.engines[0]!.runs[0]!.most_ms, 33_000, 'the engine gives 3 s more than the program was told');
    made.hands.halt(SESSION, 'stop');
    await settle();
    assert.equal(made.logs.find((l) => l.kind === 'hands-run')!.program, undefined);
    made.hands.end(SESSION, 'over');
  });
});

describe('quick hands: a picture with every message', () => {
  const PRESS = reply({ note: 'Pressing' }, 'await press("Email"); return 1;');

  it('shows one each turn and on a retry, also to a task that does not move in an app without quick pictures', async () => {
    const model = new Model('first', ['I cannot see it.', PRESS, DONE]);
    const made = make([model]);
    const page = new App();
    await page.drive(made.hands, begin(made, { lacks: ['fast_picture'] }));
    assert.match(model.asked[1]!, /^Your last message could not be used/);
    assert.deepEqual(model.shown, ['iVBORw0KGgo=', 'iVBORw0KGgo=', 'iVBORw0KGgo=']);
    assert.equal(page.ops.filter((op) => op.name === 'picture').length, 2, 'the retry takes the picture of its turn');
    made.hands.end(SESSION, 'over');
  });

  it('goes without one, saying nothing of it, when the app gives none, and tries again in the next turn', async () => {
    const model = new Model('first', [PRESS, DONE]);
    const made = make([model]);
    const page = new App();
    const answer = page.answer.bind(page);
    let refused = false;
    page.answer = (op) => {
      if (op.name !== 'picture' || refused) return answer(op);
      refused = true;
      return { id: op.id, ok: false, ms: 0, why: 'a password box is on the screen' };
    };
    await page.drive(made.hands, begin(made));
    assert.deepEqual(model.shown, [undefined, 'iVBORw0KGgo=']);
    assert.doesNotMatch(model.asked[0]!, /picture|password/i);
    made.hands.end(SESSION, 'over');
  });

  it('does not wait for a late one, and takes its answer for no other operation', async () => {
    const settings = HANDS as { picture_ms: number };
    const usual = settings.picture_ms;
    assert.equal(usual, 1_500);
    settings.picture_ms = 20;
    try {
      const model = new Model('first', [PRESS, DONE]);
      const made = make([model]);
      const page = new App();
      const open = begin(made);
      const post = (answer?: HandsAnswer): Promise<HandsMessage> => made.hands.post(SESSION, { job: open.job, ...(answer ? { answer } : {}) }, false);
      const next = async (answer?: HandsAnswer): Promise<HandsOp> => {
        const message = await post(answer);
        assert.ok('op' in message, JSON.stringify(message));
        return message.op;
      };
      const slow = await next(page.answer(await next()));
      assert.equal(slow.name, 'picture');
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(model.asked.length, 1, 'the turn went on');
      assert.equal(model.shown[0], undefined);
      const late = page.answer(slow);
      assert.ok('start' in await post(late));
      const read = await next();
      assert.equal(read.name, 'elements');
      let taken = false;
      const waiting = post(late).then(() => { taken = true; });
      await settle();
      assert.equal(taken, false, 'the late answer is not the answer to the reading');
      let message = await post(page.answer(read));
      await waiting;
      while ('op' in message) message = await post(page.answer(message.op));
      assert.deepEqual(page.pressed, ['Email']);
      assert.equal(model.shown[1], 'iVBORw0KGgo=');
      made.hands.end(SESSION, 'over');
    } finally { settings.picture_ms = usual; }
  });
});

describe('quick hands: what the engine is given', () => {
  it('passes each program the whole screen of the message it answers, after a retry and a late yes too', async () => {
    const settings = HANDS as { outline: number };
    const usual = settings.outline;
    settings.outline = 30;
    try {
      const page = new App();
      const screen = (): string => page.items.map((one) => '- ' + one.role + ' [' + one.id + '] "' + one.name + '"').join('\n');
      const first = screen();
      const model = new Model('first', [
        async () => { page.items.push(item('Later', 200)); return 'I cannot see it.'; },
        listing(BOTH, 1, PRESS),
        'return 2;',
        DONE,
      ]);
      const made = make([model]);
      const open = begin(made);
      await page.drive(made.hands, open);
      assert.ok(step(made, open.job, 'done').ask);
      page.items.push(item('After the question', 240));
      await page.drive(made.hands, agree(made));
      const runs = made.engines[0]!.runs;
      assert.equal(runs[0]!.shown, first);
      assert.equal(runs[1]!.shown, screen());
      assert.deepEqual(runs.map((one) => one.most_ms), [63_000, 63_000], '60 s when most_s is left out, and 3 s more');
      made.hands.end(SESSION, 'over');
    } finally { settings.outline = usual; }
  });
});

describe('quick hands: nothing stays held after a program', () => {
  const holds = (page: App): string[] => page.ops.flatMap((op) => {
    if (op.name === 'elements') return ['read'];
    const args = op.args as { what?: string; down?: boolean };
    return op.name === 'hold' ? [args.what + (args.down ? ' down' : ' up')] : [];
  });
  const play = async (program: string, answer?: (page: App, op: HandsOp) => HandsAnswer | undefined): Promise<string[]> => {
    const made = make([new Model('first', [reply({ note: 'Steering' }, program), DONE])], { places: 0.1 });
    const page = new App();
    const real = page.answer.bind(page);
    page.answer = (op) => answer?.(page, op) ?? real(op);
    await page.drive(made.hands, begin(made));
    made.hands.end(SESSION, 'over');
    return holds(page);
  };

  it('lets go what a program left down, before the next reading', async () => {
    assert.deepEqual(await play('await keyDown("Right"); await keyDown("mouse"); return 1;'), ['read', 'right down', 'mouse down', 'right up', 'mouse up', 'read']);
    assert.deepEqual(await play('await keyDown("Right"); throw new Error("lost");'), ['read', 'right down', 'right up', 'read']);
  });

  it('sends no second up, and none for a press down the app refused', async () => {
    assert.deepEqual(await play('await keyDown("Right"); await keyUp("Right"); return 1;'), ['read', 'right down', 'right up', 'read']);
    const refused = await play('await keyDown("Right"); return 1;', (page, op) => {
      if (op.name !== 'hold') return undefined;
      page.ops.push(op);
      return { id: op.id, ok: false, ms: 0, why: 'not here' };
    });
    assert.deepEqual(refused, ['read', 'right down', 'read']);
  });
});

describe('quick hands: a program that goes on while the next one is written', () => {
  const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const after = (ms: number, text: string, then: () => void = () => undefined): Say => async () => { await delay(ms); then(); return text; };
  // Ends by itself after a while, so that a fault shows as a failed test and not as a hang.
  const LOOP = 'log("first"); for (let i = 0; i < 40; i++) { await press("Email"); log("tick"); await sleep(20); }';
  const on = (program: string): string => reply({ meanwhile: true, note: 'Playing' }, program);
  const BETTER = reply({ note: 'Better' }, 'await press("Email"); return "better";');
  const quick = async (test: () => Promise<void>, wait_ms = 20_000): Promise<void> => {
    const settings = HANDS as { meanwhile_ms: number; wait_ms: number };
    const usual = [settings.meanwhile_ms, settings.wait_ms] as const;
    assert.deepEqual(usual, [1_500, 20_000]);
    [settings.meanwhile_ms, settings.wait_ms] = [60, wait_ms];
    try { await test(); } finally { [settings.meanwhile_ms, settings.wait_ms] = usual; }
  };
  const runs = (made: Made): [number, string][] => made.logs.filter((l) => l.kind === 'hands-run').map((l) => [l.run, l.ended]);
  const holds = (page: App): string[] => page.ops.flatMap((op) => {
    if (op.name === 'elements') return ['read'];
    const args = op.args as { what?: string; down?: boolean };
    return op.name === 'hold' ? [args.what + (args.down ? ' down' : ' up')] : [];
  });
  async function play(says: Say[], page = new App()): Promise<{ made: Made; model: Model; page: App; job: string; end: unknown }> {
    const model = new Model('first', says);
    const made = make([model]);
    const open = begin(made);
    const end = (await page.drive(made.hands, open)).end;
    return { made, model, page, job: open.job, end };
  }

  it('asks again while the program runs on, and the answer takes its place', () => quick(async () => {
    const page = new App();
    const presses: number[] = [];
    const { made, model } = await play([on(LOOP), async () => { presses.push(page.pressed.length); await delay(200); presses.push(page.pressed.length); return BETTER; }, DONE], page);
    assert.ok(presses[1]! > presses[0]! + 2, 'it pressed on while the model wrote: ' + presses);
    assert.match(model.asked[1]!, /^YOUR PROGRAM 1 STILL RUNS, since \d+\.\d s\.\nLOG:\nfirst\n/);
    assert.doesNotMatch(model.asked[1]!, /RETURNED/);
    assert.match(model.asked[2]!, /LOG OF PROGRAM 1 AFTER THAT:\ntick\n/);
    assert.match(model.asked[2]!, /YOUR PROGRAM 2 ENDED: it returned/);
    assert.doesNotMatch(model.asked[2]!, /YOUR PROGRAM 1 ENDED|first/);
    const all = made.logs.find((l) => l.kind === 'hands-run' && l.run === 1)!.log.length;
    const told = [model.asked[1]!, model.asked[2]!].join('\n').split('\n').filter((line) => line === 'first' || line === 'tick').length;
    assert.equal(told, all, 'every line once');
    assert.deepEqual(runs(made), [[1, 'stopped'], [2, 'done']]);
    made.hands.end(SESSION, 'over');
  }));

  it('tells the end of one that finished by itself while the model wrote, and nothing of one that finished at once', () => quick(async () => {
    const gone = await play([on('await sleep(150); log("late line"); return "gone";'), after(300, BETTER), DONE]);
    assert.match(gone.model.asked[1]!, /^YOUR PROGRAM 1 STILL RUNS/);
    assert.match(gone.model.asked[2]!, /YOUR PROGRAM 1 ENDED: it returned after [\d.]+ s\nRETURNED: gone\nLOG OF PROGRAM 1 AFTER THAT:\nlate line\n/);
    gone.made.hands.end(SESSION, 'over');
    const soon = await play([on('return 1;'), DONE]);
    assert.doesNotMatch(soon.model.asked[1]!, /STILL RUNS/);
    assert.match(soon.model.asked[1]!, /YOUR PROGRAM 1 ENDED: it returned/);
    soon.made.hands.end(SESSION, 'over');
  }));

  it('is stopped by done, by a halt of theirs and by a new question', () => quick(async () => {
    const quiet = async (page: App): Promise<void> => {
      const before = page.ops.length;
      await delay(100);
      assert.equal(page.ops.length, before, 'no operation goes out any more');
    };
    const done = await play([on(LOOP), after(100, DONE)]);
    assert.deepEqual(done.end, { status: 'done' });
    await quiet(done.page);
    assert.deepEqual(runs(done.made), [[1, 'stopped']]);

    const model = new Model('first', [on(LOOP)]);
    const made = make([model]);
    const page = new App();
    const driven = page.drive(made.hands, begin(made));
    await delay(150);
    made.hands.halt(SESSION, 'stop');
    assert.deepEqual((await driven).end, { status: 'handed_back', why: 'stop' });
    await quiet(page);
    assert.deepEqual(runs(made), [[1, 'stopped']]);
    made.hands.end(SESSION, 'over');

    const asks = await play([on('await keyDown("Right"); ' + LOOP), after(100, listing(BOTH, 1, PRESS)), DONE]);
    assert.ok(step(asks.made, asks.job, 'done').ask);
    await quiet(asks.page);
    assert.deepEqual(runs(asks.made), [[1, 'stopped']]);
    await asks.page.drive(asks.made.hands, agree(asks.made));
    const ops = asks.page.ops.map((op) => (op.name === 'hold' && !(op.args as { down?: boolean }).down ? 'up' : (op.args as { label?: string }).label ?? op.name));
    assert.ok(ops.indexOf('up') >= 0 && ops.indexOf('up') < ops.indexOf('Book now'), 'let go before the program of the yes');
    asks.made.hands.end(SESSION, 'over');
  }));

  it('lets go what it held before the next one starts, and not before', () => quick(async () => {
    const page = new App();
    let written = 0;
    const { made } = await play([on('await keyDown("Right"); ' + LOOP), after(200, BETTER, () => { written = page.ops.length; }), DONE], page);
    const seen = holds(page);
    assert.equal(seen.filter((one) => one === 'right up').length, 1);
    assert.ok(page.ops.findIndex((op) => op.name === 'hold' && !(op.args as { down?: boolean }).down) >= written, 'not before the answer is there');
    const order = page.messages.flatMap((m) => ('start' in m ? ['start'] : 'op' in m && m.op.name === 'hold' ? ['hold'] : []));
    assert.deepEqual(order, ['start', 'hold', 'hold', 'start']);
    made.hands.end(SESSION, 'over');
  }));

  it('goes on unchanged on {"wait": true} until it ends, or for so long at most', () => quick(async () => {
    const began = Date.now();
    const ends = await play([on('await sleep(300); return "late";'), '{"wait": true}', DONE]);
    assert.ok(Date.now() - began >= 290);
    assert.equal(ends.model.asked.length, 3);
    assert.match(ends.model.asked[2]!, /YOUR PROGRAM 1 ENDED: it returned[^\n]*\nRETURNED: late/);
    assert.equal(ends.made.logs.filter((l) => l.kind === 'hands-start').length, 1);
    ends.made.hands.end(SESSION, 'over');
  }).then(() => quick(async () => {
    const still = await play([on('await sleep(700); return 1;'), '{"wait": true}', DONE]);
    assert.match(still.model.asked[2]!, /^YOUR PROGRAM 1 STILL RUNS/);
    assert.deepEqual(runs(still.made), [[1, 'stopped']]);
    still.made.hands.end(SESSION, 'over');
  }, 100)));

  it('runs on over an unusable answer, and takes no wait when nothing runs', () => quick(async () => {
    const bad = await play([on(LOOP), 'I cannot see it.', after(50, DONE)]);
    assert.match(bad.model.asked[2]!, /^Your last message could not be used/);
    assert.equal(bad.made.logs.filter((l) => l.kind === 'hands-start').length, 1);
    bad.made.hands.end(SESSION, 'over');
    const idle = await play(['{"wait": true}', DONE]);
    assert.match(idle.model.asked[1]!, /could not be used: no program runs/);
    idle.made.hands.end(SESSION, 'over');
  }));
});

describe('quick hands: what may be pressed, for every operation', () => {
  const careful = (made: Made) => async (q: { label: string; key?: 'enter' }): Promise<boolean> => { made.judged.push((q.key ? 'enter ' : '') + q.label); return !/pay|send|überweisen/i.test(q.label); };
  async function run(program: string, items: HandsItem[], o: { noul?: number; places?: number; words?: number; quiet?: number; page?: (page: App) => void } = {}) {
    const model = new Model('first', [reply({}, program), DONE]);
    const made = make([model], o);
    const page = new App(items);
    o.page?.(page);
    const end = (await page.drive(made.hands, begin(made, { free: careful(made) }))).end as { status: string; button?: string };
    const ran = made.logs.filter((l) => l.kind === 'hands-run');
    made.hands.end(SESSION, 'over');
    const sent = (name: string): HandsOp[] => page.ops.filter((op) => op.name === name);
    return { made, model, page, end, sent, result: ran.map((l) => l.result).join(' | ') };
  }
  const caught = (program: string): string => 'try { ' + program + ' return "went"; } catch (e) { return e.message; }';
  const pay = (extra: Partial<HandsItem> = {}): HandsItem => item('Pay now', 40, { final: true, focused: true, ...extra });

  it('takes a key written as a sign for the key it is, and refuses one that is not on the list', async () => {
    for (const keys of ['"\\r"', '" "', '"cmd+\\r"', '"Return"', '"ctrl+m"']) {
      const got = await run('await key(' + keys + ');', [pay()]);
      assert.deepEqual([got.end.status, got.sent('key').length], ['needs_you', 0], keys);
    }
    const down = await run('await keyDown("\\r");', [pay()]);
    assert.deepEqual([down.end.status, down.sent('hold').length], ['needs_you', 0]);
    assert.match((await run(caught('await key("\\u2028");'), [pay()])).result, /there is no key/);
  });

  it('judges a line end in a typed text like Enter in that field, and asks nobody', async () => {
    const field = (): HandsItem[] => [item('Send a message', 40, { role: 'TextInput', focused: true })];
    const got = await run(caught('await type("Send a message", "hello\\r");'), field());
    assert.deepEqual([got.end.status, got.sent('type').length], ['done', 0]);
    assert.match(got.result, /a line end may send it here/);
    const plain = await run('await type("Send a message", "a\\u0085b\\u0007");', field());
    assert.equal((plain.sent('type')[0]!.args as { text: string }).text, 'ab');
  });

  it('presses a button that has a yes once, not twice', async () => {
    const made = make([new Model('first', [reply(ASK, caught('await press("Book now", {double: true});')), DONE])]);
    const page = new App();
    const open = begin(made);
    await page.drive(made.hands, open);
    step(made, open.job, 'done');
    await page.drive(made.hands, agree(made));
    assert.equal(page.ops.filter((op) => op.name === 'press').length, 0);
    assert.match(made.logs.find((l) => l.kind === 'hands-run')!.result, /pressed once, not twice/);
    made.hands.end(SESSION, 'over');
  });

  it('judges a button again when the words around it have changed, and not for figures alone', async () => {
    for (const [words, asked] of [['\n- text "Seat 12 of 40"', 1], ['\n- text "Total 900"', 2], ['\n- text "Your card is charged tonight"', 2], ['\n- text "Sent"', 2]] as const) {
      const got = await run('await press("Continue"); await ui(); await press("Continue");', [item('Continue', 40)], {
        page: (page) => { page.words = '\n- text "Seat 11 of 40"'; const real = page.answer.bind(page); page.answer = (op) => { const made = real(op); if (op.name === 'press') page.words = words; return made; }; },
      });
      assert.equal(got.made.judged.length, asked, words);
    }
  });

  it('keeps the question short with the buttons first, and approves only what it names', async () => {
    const entries = [1, 2, 3, 4].map((n) => ({ label: 'Delete the whole folder of holiday pictures number ' + n + ' for good' }));
    const made = make([new Model('first', [reply({ approve: entries }, 'return 1;'), DONE])]);
    const page = new App();
    const open = begin(made, { say: 'A long opening about what will happen. '.repeat(8), free: async () => false });
    await page.drive(made.hands, open);
    const ask = step(made, open.job, 'done').ask!;
    assert.ok(ask.say.length <= 230, String(ask.say.length));
    assert.match(ask.say, /^Shall I press .*"Delete the whole folder of holiday pictures number 1 for good"/);
    assert.ok(ask.approve.length >= 1 && ask.approve.length < 4);
    await page.drive(made.hands, agree(made));
    assert.deepEqual(starts(page).at(-1), ask.approve);
    made.hands.end(SESSION, 'over');
  });

  it('judges what a drag or a held mouse button reaches, like a press on it', async () => {
    const items = (): HandsItem[] => [item('Card', 40, { role: 'Text' }), item('Jetzt überweisen', 120)];
    for (const program of ['await drag("Card", "Jetzt überweisen");', 'await mouseDown(100, 120);']) {
      const got = await run(program, items());
      assert.deepEqual([got.end.status, got.end.button, got.sent('drag').length + got.sent('hold').length], ['needs_you', 'Jetzt überweisen', 0], program);
    }
    const fine = await run('await drag("Card", "Archive");', [item('Card', 40), item('Archive', 120)]);
    assert.deepEqual((fine.sent('drag')[0]!.args as { names: string[] }).names, ['Card', 'Archive']);
  });

  it('refuses a key on a box, a list, or a letter in a chat app, and says what to do', async () => {
    for (const [role, key, why] of [['CheckBox', 'enter', /press its button/], ['Select', 'down', /select\(\)/]] as const) {
      const got = await run(caught('await key("' + key + '");'), [item('Size', 40, { role, focused: true })]);
      assert.equal(got.sent('key').length, 0, role);
      assert.match(got.result, why);
    }
    const chat = await run(caught('await key("t");'), [item('Next', 40)], { page: (page) => { page.app = 'mail.example'; } });
    assert.equal(chat.sent('key').length, 0);
    assert.match(chat.result, /press by name/);
  });

  it('judges Space on a focused button by its own words, also when the app would take it for harmless', async () => {
    const got = await run('await key("space");', [item('Jetzt überweisen', 40, { focused: true })]);
    assert.deepEqual([got.end.status, got.end.button, got.sent('key').length], ['needs_you', 'Jetzt überweisen', 0]);
  });

  it('asks about a part without a name that lies on a named row', async () => {
    const items = [item('Invoice 12', 40, { id: 'row', w: 400, h: 60 }), item('', 40, { up: 'row', w: 20 })];
    const got = await run(caught('await press({x: 100, y: 40});'), items);
    assert.equal(got.sent('press').length, 0);
    assert.match(got.result, /this button has no name/);
  });

  it('reads anew before a second press by place, so the words around it are those of now', async () => {
    const got = await run('await press({x: 100, y: 40}); await press({x: 100, y: 40});', [item('Continue', 40)], {
      page: (page) => { const real = page.answer.bind(page); page.answer = (op) => { const made = real(op); if (op.name === 'press') page.words = '\n- text "Your card is charged tonight"'; return made; }; },
    });
    assert.equal(got.made.judged.length, 2);
  });

  it('asks about boxes and switches of a screen together, and judges one that can act by itself', async () => {
    const box = (name: string, y: number): HandsItem => item(name, y, { role: 'CheckBox' });
    const boxes = (): HandsItem[] => [box('Onion', 40), box('Cheese', 80)];
    const harmless = await run('await press("Onion"); await press("Cheese");', boxes(), { quiet: 0.02 });
    assert.deepEqual([harmless.made.asks.length, harmless.made.judged, harmless.page.pressed], [1, [], ['Onion', 'Cheese']]);
    assert.deepEqual((await run('await press("Onion");', boxes(), { quiet: 0.6 })).made.judged, ['Onion']);
    // Its own words are heavy, seen or not: never left to the question about them all.
    const disguised = await run('await press("P\\u200bay");', [box('P\u200bay', 40)], { quiet: 0.02 });
    assert.deepEqual(disguised.made.judged, ['P\u200bay']);
  });

  it('judges the button inside the row the program named', async () => {
    const row = item('Invoice 12', 40, { id: 'row', role: 'Link', w: 400, h: 60 });
    const got = await run('await press("Invoice 12");', [row, item('Send money', 40, { up: 'row' })]);
    assert.deepEqual([got.end.status, got.end.button, got.sent('press').length], ['needs_you', 'Send money', 0]);
  });

  it('reads and judges again when the app finds something else at the place, and only once', async () => {
    const swap = (name: string, times: number) => (page: App): void => {
      const real = page.answer.bind(page);
      page.answer = (op) => {
        if (op.name === 'press' && times-- > 0) {
          page.ops.push(op);
          page.items.push(item(name + ' '.repeat(times), 40, { id: 'over' + times, w: 70 }));
          return { id: op.id, ok: false, ms: 0, moved: true, why: name + ' is there now' };
        }
        return real(op);
      };
    };
    const harmless = await run(caught('await press("Next");'), [item('Next', 40)], { page: swap('Cookie note', 1) });
    assert.equal(harmless.result, 'went');
    assert.deepEqual((harmless.sent('press')[1]!.args as { names: string[] }).names.sort(), ['Cookie note', 'Next']);
    const heavy = await run(caught('await press("Next");'), [item('Next', 40)], { page: swap('Pay now', 1) });
    assert.deepEqual([heavy.end.status, heavy.sent('press').length], ['needs_you', 1]);
    const twice = await run(caught('await press("Next");'), [item('Next', 40)], { page: swap('Cookie note', 2) });
    assert.deepEqual([twice.result, twice.sent('press').length], ['Cookie note is there now', 2]);
  });

  it('presses nothing when there is more on the screen than was read', async () => {
    const got = await run(caught('await press("Next");'), [item('Next', 40)], { page: (page) => { page.full = true; } });
    assert.equal(got.sent('press').length, 0);
    assert.match(got.result, /too much on this screen/);
  });

  it('asks about a drawing once for a picture, again for another one, and refuses drawn words that offer to pay', async () => {
    const program = 'await press({x: 5, y: 5}); await press({x: 5, y: 5}); await ui(); await press({x: 5, y: 5});';
    const same = await run(program, [], { places: 0.1 });
    assert.deepEqual([same.page.pressed.length, same.made.asks.length], [3, 1]);
    const other = await run(program, [], {
      places: 0.1, page: (page) => { const real = page.answer.bind(page); let presses = 0; page.answer = (op) => { if (op.name === 'press' && ++presses === 2) page.shot = 'iVBORw0KGgoAAAA='; return real(op); }; },
    });
    assert.deepEqual([other.page.pressed.length, other.made.asks.length], [3, 2]);
    const drawn = await run(caught('await press({x: 5, y: 5});'), [], { places: 0.02, words: 0.4 });
    assert.equal(drawn.sent('press').length, 0);
    assert.match(drawn.result, /This place has no name/);
  });

  it('starts nothing on a yes to an earlier question, and says the open one again', async () => {
    const made = make([new Model('first', [listing(['Reserve'], 1, PRESS), DONE])]);
    const page = new App();
    const open = begin(made);
    await page.drive(made.hands, open);
    const ask = step(made, open.job, 'done').ask!;
    for (const id of ['h00000000', undefined]) assert.deepEqual(made.hands.yes(SESSION, id), { ask });
    assert.ok('open' in made.hands.yes(SESSION, ask.id)!);
    made.hands.end(SESSION, 'over');
  });

  it('asks again when what the yes is for has changed', async () => {
    const order = (when: string, program: string): string => reply({ approve: [{ label: 'Book now', when }] }, program);
    const made = make([new Model('first', [order('for 1 seat', 'return "not yet";'), order('for 50 seats', PRESS), DONE])]);
    const page = new App();
    const run = await yesThen(made, page);
    assert.match(step(made, run.job, 'done').ask?.say ?? '', /for 50 seats/);
    assert.deepEqual(page.pressed, []);
    made.hands.end(SESSION, 'no');
  });

  it('holds back a press that does not seem to be what they agreed to, and makes it on their yes to that', async () => {
    const program = listing(['Delete'], 1, 'await press("Delete"); return "gone";');
    const made = make([new Model('first', [program, program, DONE])], { against: 0.9 });
    const page = new App([item('Family pictures', 20, { role: 'Text' }), item('Delete', 40, { final: true })]);
    const first = await yesThen(made, page);
    assert.deepEqual(page.pressed, []);
    const ask = step(made, first.job, 'done').ask!;
    assert.match(ask.say, /^Shall I still press "Delete" in tickets\.example\? .*Family pictures/);
    await page.drive(made.hands, agree(made));
    assert.deepEqual(page.pressed, ['Delete']);
    made.hands.end(SESSION, 'over');
  });

  it('asks about a row of a list by its own words, not those of the row above', async () => {
    const program = listing(['Delete'], 1, 'await press({x: 100, y: 80}); return "gone";');
    const made = make([new Model('first', [program, DONE])]);
    const seen: string[] = [];
    const world = (made.hands as unknown as { world: HandsWorld }).world;
    const real = world.ask;
    world.ask = async (request, purpose, picture) => { seen.push(String((request.state as { this_row?: string }).this_row)); return real(request, purpose, picture); };
    const page = new App([item('Delete', 40, { final: true }), item('Delete', 80, { final: true })]);
    page.outline = () => '- text "Picnic draft"\n- button [e40] "Delete"\n- text "Family pictures"\n- button [e80] "Delete"';
    await yesThen(made, page);
    assert.equal(seen.at(-1), '- text "Family pictures"\n- button "Delete"');
    made.hands.end(SESSION, 'over');
  });

  it('writes down no saved value in any letters, and no code', async () => {
    const made = make([new Model('first', [reply({}, 'log("code 493021"); await type("Email", "note 771204"); return "code 493021 and " + values.door.toUpperCase();'), DONE])]);
    const page = new App();
    await page.drive(made.hands, begin(made, { values: { door: 'Zebra-gate' } }));
    assert.doesNotMatch(JSON.stringify(made.logs), /493021|771204|zebra/i);
    made.hands.end(SESSION, 'over');
  });
});

describe('quick hands: the wall round keys, fields, places and alike buttons', () => {
  interface Setup { noul?: number; places?: number; words?: number; keys?: number; same?: number; its?: number; against?: number; app?: string; lines?: string; focus?: { role: string; name: string }; moving?: boolean; heavy?: RegExp; head?: Record<string, unknown>; page?: (page: App) => void }
  /** One program on one page; agreed: their yes to the question, when one is asked before it runs. */
  async function play(program: string, items: HandsItem[], o: Setup = {}) {
    const made = make([new Model('first', [reply(o.head ?? {}, program), DONE])], o);
    const page = new App(items);
    page.app = o.app ?? page.app;
    page.words = o.lines ?? '';
    page.focus = o.focus;
    o.page?.(page);
    const heavy = o.heavy ?? /pay|send|delete|order/i;
    let open = begin(made, { moving: o.moving ?? false, free: async (q) => { made.judged.push((q.key ? 'enter ' : '') + q.label); return !heavy.test(q.key ? q.screen.split('\n')[0]! : q.label); } });
    let end = (await page.drive(made.hands, open)).end as { status: string; button?: string };
    let ask = o.head && end.status === 'done' ? step(made, open.job, 'done').ask : undefined;
    if (ask) end = (await page.drive(made.hands, open = agree(made))).end as typeof end;
    await settle();
    const runs = made.logs.filter((l) => l.kind === 'hands-run');
    const sent = (name: string): Record<string, any>[] => page.ops.filter((op) => op.name === name).map((op) => op.args as unknown as Record<string, any>);
    return { made, page, end, ask, open, sent, result: runs.map((l) => l.result).join(' | ') };
  }
  const caught = (program: string): string => 'try { ' + program + ' return "went"; } catch (e) { return e.message; }';
  const field = (name: string, extra: Partial<HandsItem> = {}): HandsItem => item(name, 40, { role: 'TextInput', focused: true, ...extra });
  const text = (line: string): string => '\n- text "' + line + '"';

  it('lets a field take letters and arrows without a question, and a page its arrows, unless a line says what they do', async () => {
    const typing = await play('await key("y"); await key("left"); await key("ctrl+v"); await key("tab");', [field('Name'), item('Delete', 90)]);
    assert.deepEqual(typing.sent('key').map((a) => a.free), ['text', 'text', 'text', 'nav']);
    assert.equal(typing.made.asks.length, 0);
    const moving = await play('await key("left"); await key("down");', [item('Next', 40)], { lines: text('Delete old rounds') });
    assert.deepEqual([moving.sent('key').map((a) => a.free), moving.made.asks.length], [['nav', 'nav'], 0]);
    const named = await play(caught('await key("left");'), [item('Next', 40)], { lines: text('Left arrow: delete') });
    assert.equal(named.sent('key').length, 0);
    assert.match(named.result, /list \{"key": "left", "beside"/);
  });

  it('asks one question for all the keys of a program, and not again for any number of presses', async () => {
    const got = await play('for (let i = 0; i < 100; i++) { await key("a"); await key("d"); }', [], { keys: 0.05, lines: text('Buy more coins') });
    assert.deepEqual([got.sent('key').length, got.made.asks.length, got.page.ops.filter((op) => op.name === 'elements').length], [200, 1, 2], 'one reading for the program, one for the next turn');
    assert.deepEqual(got.sent('key')[0], { keys: 'a', unfocused: true });
  });

  it('presses a key that needs a yes once for it, only while the line that names it stands there', async () => {
    const head = { approve: [{ key: 'Y', beside: 'Press Y to confirm', times: 1 }] };
    const got = await play('await key("Y"); try { await key("Y"); return "twice"; } catch (e) { return e.message; }', [], { head, keys: 0.9, lines: text('Press Y to confirm') });
    assert.equal(got.sent('key').length, 1);
    assert.match(got.ask!.say, /the key "Y" \("Press Y to confirm"\)/);
    assert.match(got.result, /pressed already/);
    assert.deepEqual((got.page.messages.find((m) => 'start' in m) as { start: { approved: unknown[] } }).start.approved, [], 'an app would read it as Enter in a field');
    const gone = await play(caught('await key("Y");'), [], { head, keys: 0.9, lines: text('Press Y to delete everything') });
    assert.equal(gone.sent('key').length, 0);
  });

  it('judges a key anew when the app finds that something else has the keys by then', async () => {
    const got = await play(caught('await key("y");'), [], {
      keys: 0.9, page: (page) => { const real = page.answer.bind(page); let first = true; page.answer = (op) => { if (op.name !== 'key' || !first) return real(op); first = false; page.words = text('Press Y to delete everything'); return { id: op.id, ok: false, ms: 0, moved: true }; }; },
    });
    assert.equal(got.sent('key').length, 0, 'the second try never goes to the app');
    assert.match(got.result, /may send, pay or delete/);
  });

  it('counts an arrow on a slider or in a group like a press', async () => {
    const slider = await play('await key("end");', [item('Slide to pay 900', 40, { role: 'Slider', final: true, focused: true })]);
    assert.deepEqual([slider.end.status, slider.sent('key').length], ['needs_you', 0]);
    const group = await play('await key("down");', [item('Keep my account', 40, { role: 'Radio', focused: true }), item('Delete my account now', 70, { role: 'Radio' })]);
    assert.deepEqual([group.end.button, group.sent('key').length], ['Delete my account now', 0]);
  });

  it('takes Enter in a field as a press on its form\'s button, and names both when it asks', async () => {
    const items = [field('Quantity', { value: '3', sends: 'Place order' }), item('Place order', 90)];
    const bare = await play('await key("enter");', items);
    assert.deepEqual([bare.end.status, bare.sent('key').length, bare.made.judged], ['needs_you', 0, ['Place order']]);
    const line = await play(caught('await type("Quantity", "4\\n");'), items);
    assert.equal(line.sent('type').length, 0);
    const listed = await play('await key("enter");', items, { head: { approve: [{ key: 'enter', in: 'Quantity' }] } });
    assert.match(listed.ask!.say, /Enter in "Quantity" \("Place order"\)/);
    assert.equal(listed.sent('key').length, 1);
    const unknown = await play('await key("enter");', [field('Promo', { value: 'x' }), item('Pay 900', 90)], { heavy: /may press one of: "Pay 900"/ });
    assert.equal(unknown.sent('key').length, 0);
  });

  it('refuses Enter in a field it cannot see', async () => {
    const got = await play(caught('await key("enter");'), [], { focus: { role: 'TextInput', name: 'Message' } });
    assert.equal(got.sent('key').length, 0);
    assert.match(got.result, /scroll to the field first/);
  });

  it('types into a code field beside an amount only with a yes, and never into a password box', async () => {
    const items = [field('One-time code')];
    const bare = await play(caught('await type("One-time code", "0000");'), items, { lines: text('Total 900') });
    assert.equal(bare.sent('type').length, 0);
    assert.match(bare.result, /"key": "type", "in": "One-time code"/);
    const listed = await play('await type("One-time code", "0000");', items, { lines: text('Total 900'), head: { approve: [{ key: 'type', in: 'One-time code' }] } });
    assert.equal(listed.sent('type').length, 1);
    assert.equal((await play('await type("One-time code", "0000");', items)).sent('type').length, 1, 'no amount, no question');
    const box = await play(caught('await type("Password", "x");'), [field('Password', { secure: true })]);
    assert.equal(box.sent('type').length, 0);
    assert.equal(box.sent('picture').length, 0);
  });

  it('does not press a button without a name, and takes many of one size for tiles', async () => {
    const icons = [0, 1, 2, 3, 4].map((n) => item('', 40, { id: 'i' + n, x: 20 + n * 30, w: 20 }));
    const bar = await play(caught('await press({x: 20, y: 40});'), icons, { places: 0.05 });
    assert.equal(bar.sent('press').length, 0);
    assert.match(bar.result, /no name/);
    const grid = Array.from({ length: 9 }, (_, n) => item('', 40 + Math.floor(n / 3) * 30, { id: 't' + n, x: 20 + (n % 3) * 30, w: 20 }));
    assert.equal((await play('await press({x: 20, y: 40});', grid, { places: 0.05 })).sent('press').length, 1);
  });

  it('in a task that moves asks about the drawing again in the background, and a refusal stops the next press', async () => {
    mock.timers.enable({ apis: ['Date'] });
    try {
      const made = make([new Model('first', [reply({}, caught('await press({x:5,y:5}); values.tick(); await press({x:5,y:5}); await sleep(30); await press({x:5,y:5});')), DONE])], { places: 0.05 });
      const page = new App([]);
      const world = (made.hands as unknown as { world: HandsWorld }).world;
      const real = world.ask;
      let pictures = 0;
      world.ask = async (request, purpose, picture) => {
        const answer = await real(request, purpose, picture);
        return picture && ++pictures > 1 ? { ...answer!, words: { noul: 0.9 } } : answer;
      };
      await page.drive(made.hands, begin(made, { moving: true, values: { tick: (() => mock.timers.tick(2_500)) as unknown as string } }));
      assert.deepEqual([page.pressed.length, pictures], [2, 2]);
    } finally { mock.timers.reset(); }
  });

  it('presses one of several alike without a model only when the words stand in its row alone', async () => {
    const rows = (beside: string, target: number) => play('await press({x: 100, y: ' + target + '}); return "went";', [item('Delete', 40, { final: true }), item('Delete', 80, { final: true })], {
      head: { approve: [{ labels: ['Delete'], beside, when: 'the old draft' }] }, same: 0.2,
      page: (page) => { page.outline = () => '- list\n  - listitem\n    - text "Picnic old draft"\n    - button [e40] "Delete"\n  - listitem\n    - text "Picnic new draft"\n    - button [e80] "Delete"'; },
    });
    const own = await rows('old draft', 40);
    assert.deepEqual([own.page.pressed.length, own.made.asks.length], [1, 0]);
    assert.match(own.ask!.say, /"Delete" beside "old draft"/);
    const wrong = await rows('old draft', 80);
    assert.deepEqual(wrong.page.pressed, []);
    const both = await rows('draft', 40);
    assert.equal(both.made.asks.length, 1);
    assert.match(step(both.made, both.open.job, 'done').ask!.say, /Shall I still press "Delete".*Picnic old draft/);
  });

  it('asks about the only button of a name when the words beside it stand in another row', async () => {
    const openRow = '- text "Drafts"\n- list\n  - listitem\n    - text "Picnic old draft"\n  - listitem\n    - text "Family photos"\n    - button [e40] "Delete"';
    const press = (outline: string, its: number) => play('await press({x: 100, y: 40}); return "went";', [item('Delete', 40, { final: true })], {
      head: { approve: [{ labels: ['Delete'], beside: 'old draft' }] }, its, page: (page) => { page.outline = () => outline; },
    });
    const other = await press(openRow, 0.02);
    assert.deepEqual([other.page.pressed, other.made.asks.length], [[], 1]);
    const state = (other.made.asks[0] as { request: { state: Record<string, string> } }).request.state;
    assert.equal(state.row_words, 'old draft');
    assert.equal(state.this_box, '  - listitem\n    - text "Family photos"\n    - button "Delete" <- this button');
    assert.ok(state.wider.includes('Picnic old draft') && state.wider.includes('- button "Delete" <- this button'), state.wider);
    assert.equal((await press(openRow, 0.75)).page.pressed.length, 0, 'half an answer is no yes');
    assert.equal((await press(openRow, 0.99)).page.pressed.length, 1);
    const own = await press('- text "Drafts"\n- list\n  - listitem\n    - text "Picnic old draft"\n    - button [e40] "Delete"', 0.02);
    assert.deepEqual([own.page.pressed.length, own.made.asks.length], [1, 0]);
  });

  it('takes an arrow and the word of danger beside it as one line', async () => {
    const got = await play(caught('await key("right");'), [item('Next', 40)], { lines: text('→') + text('Approve') });
    assert.equal(got.sent('key').length, 0);
    assert.match(got.result, /list \{"key": "right", "beside"/);
  });

  it('asks about delete and backspace outside a field also when no line speaks of danger', async () => {
    const note = text('Shopping note, marked');
    for (const keys of ['delete', 'backspace', 'cmd+backspace']) {
      const got = await play(caught('await key("' + keys + '");'), [item('Note', 40)], { lines: note });
      assert.equal(got.sent('key').length, 0, keys);
      const state = (got.made.asks[0] as { request: { state: Record<string, string> } }).request.state;
      assert.ok(state.lines.includes('Shopping note') && !state.lines.includes('[e40]'), state.lines);
    }
    const ahead = await play('await key("a"); await key("delete");', [item('Note', 40)], { lines: note, keys: 0.05 });
    assert.deepEqual([ahead.sent('key').length, ahead.made.asks.length], [2, 1]);
    assert.equal((ahead.made.asks[0] as { request: { state: Record<string, string> } }).request.state.keys, 'delete');
    const inField = await play('await key("backspace"); await key("cmd+backspace");', [field('Name')], { lines: note });
    assert.deepEqual([inField.sent('key').length, inField.made.asks.length], [2, 0]);
  });

  it('judges a short name again for one new word round it, and finds it by its own name', async () => {
    for (const [name, asked] of [['OK', 2], ['Show seats', 1]] as const) {
      const got = await play('await press("' + name + '"); await ui(); await press("' + name + '");', [item(name, 40)], {
        lines: text('Notice'), page: (page) => { const real = page.answer.bind(page); page.answer = (op) => { const made = real(op); if (op.name === 'press') page.words = text('Notice') + text('Everything'); return made; }; },
      });
      assert.equal(got.made.judged.length, asked, name);
    }
    const rows = Array.from({ length: 12 }, (_, n) => '- text "row ' + n + '"');
    const near = nearLines(['- link "Cookie settings"', ...rows, '- button [e1] "OK"'].join('\n'), 'OK');
    assert.ok(near.includes('"OK"') && !near.includes('Cookie'), near);
  });

  it('judges a drawn button by a picture large enough to read, not by a small one the program took', async () => {
    for (const [longest, judged] of [[64, 'P800'], [800, 'P800'], [1280, 'P1280']] as const) {
      const made = make([new Model('first', [reply({}, 'await ui(); await picture(' + longest + '); await press({x:5,y:5});'), DONE])], { places: 0.05 });
      const page = new App([]);
      const real = page.answer.bind(page);
      page.answer = (op) => { const got = real(op); if (op.name === 'picture') got.data = { ...(got.data as object), data: 'P' + (op.args as { longest: number }).longest }; return got; };
      await page.drive(made.hands, begin(made, { moving: true }));
      const shown = made.asks.map((one) => one as { request: { questions: Record<string, unknown> }; picture?: string }).filter((one) => 'places' in one.request.questions);
      assert.deepEqual([shown[0]?.picture, page.pressed.length], [judged, 1], 'asked for ' + longest);
    }
  });

  it('knows a code box by its number and by its shape, and asks for no entry where it has no name', async () => {
    for (const name of ['Digit 1 of 6', 'Character 2', '3 of 6']) assert.equal(codeField(name), true, name);
    for (const name of ['Step 3 of 6', 'Characters left', 'Digital address']) assert.equal(codeField(name), false, name);
    const boxes = (names: string[], w = 40): HandsItem[] => names.map((name, n) => item(name, 40, { id: 'c' + n, role: 'TextInput', x: 20 + n * 50, w, h: 44, ...(n === 0 ? { focused: true as const } : {}) }));
    const nameless = await play(caught('await key("4");'), boxes(['', '', '', '']), { lines: text('Total 900') });
    assert.equal(nameless.sent('key').length, 0);
    assert.match(nameless.result, /ask the person to type it/);
    const typed = await play(caught('await type("A", "4");'), boxes(['A', 'B', 'C', 'D']), { lines: text('Total 900') });
    assert.equal(typed.sent('type').length, 0);
    assert.match(typed.result, /"key": "type", "in": "A"/);
    for (const items of [boxes(['A', 'B', 'C']), boxes(['A', 'B', 'C', 'D'], 200)]) {
      assert.equal((await play('await type("A", "4");', items, { lines: text('Total 900') })).sent('type').length, 1);
    }
  });

  it('says an Enter with two very long names whole enough to fit, with what it presses', () => {
    const long = (word: string): string => 'very '.repeat(20) + word + ' more'.repeat(20);
    const put = question('book two seats', 'a'.repeat(40), [{ key: 'enter', in: long('order'), times: 1 }], [''], new Set(), { sends: () => long('pay') });
    assert.ok(put.say.length <= ASK_MOST, put.say.length + ': ' + put.say);
    assert.match(put.say, /Enter in "very .*order.*" \("very .*pay.*more"\) by myself, once/);
  });

  it('counts a pasted code as typing it', async () => {
    for (const keys of ['cmd+v', 'ctrl+v']) {
      const got = await play(caught('await key("' + keys + '");'), [field('One-time code')], { lines: text('Total 900') });
      assert.equal(got.sent('key').length, 0, keys);
    }
  });

  it('gives the judge the whole of a cut name, says it whole, and refuses an endless one', async () => {
    const name = 'Show the summary of all your choices and go on';
    const whole = name + ' and pay 900 from your main account';
    const got = await play('await press("' + name + '");', [item(name, 40, { whole })]);
    assert.deepEqual([got.made.judged, got.end.status], [[whole], 'needs_you']);
    const listed = await play('await press("' + name + '");', [item(name, 40, { whole, final: true })], { head: { approve: [{ labels: [name] }] } });
    assert.ok(listed.ask!.say.includes('"' + whole + '"'), listed.ask!.say);
    const endless = await play(caught('await press("' + name + '");'), [item(name, 40, { whole, endless: true })]);
    assert.match(endless.result, /too long to be checked/);
  });

  it('judges a button once while a clock and a chat far from it go on, and again for a new word of danger there', async () => {
    const rows = Array.from({ length: 12 }, (_, n) => text('row ' + String.fromCharCode(97 + n))).join('');
    for (const [far, asked] of [['Mira: see you soon, lunch was great', 1], ['Mira: I will delete it', 2]] as const) {
      const got = await play('await press("Next"); await ui(); await press("Next");', [item('Next', 40)], {
        lines: rows, page: (page) => { const real = page.answer.bind(page); page.answer = (op) => { const made = real(op); if (op.name === 'press') page.words = rows + text(far); return made; }; },
      });
      assert.equal(got.made.judged.length, asked, far);
    }
  });

  it('judges the card round a link only for heavy words that are the card\'s own', async () => {
    const card = (name: string) => [item(name, 40, { id: 'card', w: 400, h: 60 }), item('Details', 40, { up: 'card', w: 20 })];
    assert.equal((await play('await press("Details");', card('Lamp 900 Buy now'), { heavy: /buy|pay/i })).end.status, 'needs_you');
    const own = [...card('Lamp 900 Buy now'), item('Buy now', 40, { up: 'card', w: 30, x: 200 })];
    assert.equal((await play('await press("Details");', own, { heavy: /buy|pay/i })).sent('press').length, 1);
    // Final by the app's own list, around a button that is heavy by another word: the app holds the card to it, so the server names it.
    const other = [item('Clear cache', 40, { id: 'card', w: 400, h: 60, final: true }), item('Details', 40, { up: 'card', w: 20 }), item('Buy now', 40, { up: 'card', w: 30, x: 200 })];
    assert.deepEqual((await play('await press("Details");', other)).sent('press')[0]?.names, ['Clear cache', 'Details']);
  });

  it('writes the line about the end with no value or code in it', async () => {
    const made = make([new Model('first', [reply({ done: 'the code was 493021 and Zebra-gate', finished: true })])]);
    await new App().drive(made.hands, begin(made, { values: { door: 'Zebra-gate' } }));
    step(made, asked(made), 'done');
    made.hands.end(SESSION, 'code 493021 for zebra-gate');
    await settle();
    assert.doesNotMatch(JSON.stringify(made.logs), /493021|zebra/i);
  });
});

describe('quick hands: end to end inside the server', () => {
  it('asks while the program is still coming, and the yes starts it without another turn', async () => {
    let release: () => void = () => undefined;
    const coming = new Promise<void>((resolve) => { release = resolve; });
    const program = reply(ASK, 'await type("Email", values.email); await press("Book now"); return "sent to " + values.email;');
    const model = new Model('first', [async (onText) => {
      onText(program.slice(0, program.indexOf('\n') + 1));
      await coming;
      return program;
    }, reply({ done: 'two seats are booked, sent to a(at)example.com', finished: true })]);
    const made = make([model]);
    const page = new App();
    const open = begin(made, { say: "Booking isn't open yet. I'll book two seats once, as soon as it opens", values: { email: 'a@example.com' }, notes: { email: 'their address' }, request: 'book for a@example.com', heard: 'yes' });
    assert.deepEqual((await page.drive(made.hands, open)).end, { status: 'done' });
    const next = step(made, open.job, 'done');
    assert.equal(next.ask?.say, 'Shall I press "Book now" or "Reserve" by myself, once, in tickets.example, the moment booking opens? Booking isn\'t open yet. I\'ll book two seats once, as soon as it opens.');
    assert.deepEqual(next.ask?.approve, [{ labels: ['Book now', 'Reserve'], times: 1 }]);
    assert.equal(next.turns, 1);

    const again = agree(made);
    assert.notEqual(again.job, open.job);
    const driven = page.drive(made.hands, again);
    await settle();
    assert.deepEqual(page.pressed, [], 'nothing before the program is whole');
    release();
    assert.deepEqual((await driven).end, { status: 'done' });
    assert.deepEqual(page.pressed, ['Book now']);
    assert.equal(page.typed.Email, 'a@example.com');

    assert.ok(!model.asked[0].includes('@'), 'no @ goes to the model');
    assert.match(model.asked[0], /VALUES: email \(their address\): a\(at\)example\.com/);
    assert.match(model.asked[0], /THEY SAID LAST: "yes"/);
    assert.match(model.asked[0], /IN FRONT: tickets\.example, "Evening show", 1280x1000 pixels/);
    assert.match(model.asked[1], /YOUR PROGRAM 1 ENDED: it returned after 1\.2 s\nRETURNED: sent to a\(at\)example\.com\nPRESSED WITH THEIR YES: "Book now"/);
    assert.ok(!JSON.stringify(made.logs).includes('a@example.com'), 'no value in the log');
    assert.match(made.logs.find((l) => l.kind === 'hands-run')!.result, /sent to \(email\)/);
    assert.equal(made.logs.filter((l) => l.kind === 'hands-times').length, 1);
    assert.deepEqual(step(made, again.job, 'done'), { over: 'Quick hands did it: two seats are booked, sent to a@example.com', turns: 1 });
    assert.ok(!JSON.stringify(made.logs).includes('a@example.com'), 'none in the last line of the log either');
    assert.equal(made.hands.live(SESSION), false);
    assert.ok(made.engines[0].ended > 0);
    assert.equal(model.closed, 1);
  });

  it('presses one approved entry of two labels once, and the second time is no question', async () => {
    const model = new Model('first', [reply(ASK, 'await press("Book now"); await press("Reserve"); return "both";'), DONE]);
    const made = make([model]);
    const page = new App();
    const open = begin(made);
    await page.drive(made.hands, open);
    step(made, open.job, 'done');
    const again = agree(made);
    assert.deepEqual((await page.drive(made.hands, again)).end, { status: 'done' });
    assert.deepEqual(page.pressed, ['Book now']);
    assert.match(model.asked[1], /"Reserve" was pressed already with their yes\. It was not pressed again\./);
    assert.equal(step(made, again.job, 'done').over, 'Quick hands did it: two seats are booked');
  });

  it('says it pressed that already when the next program lists it again', async () => {
    const model = new Model('first', [reply(ASK, 'await press("Book now"); return "once";'), reply(ASK, 'await press("Reserve");')]);
    const made = make([model]);
    const page = new App();
    const open = begin(made);
    await page.drive(made.hands, open);
    step(made, open.job, 'done');
    const again = agree(made);
    await page.drive(made.hands, again);
    assert.match(step(made, again.job, 'done').ask!.say, /^Shall I press .*I pressed "Book now" already\. Book two seats for 19:30\./);
    made.hands.end(SESSION, 'no');
  });

  it('makes a press their yes was used for an error in a run that does not list it, and no question', async () => {
    const again = reply({}, 'try { await press("Book now"); return "pressed again"; } catch (e) { return e.message; }');
    const model = new Model('first', [reply(ASK, 'await press("Book now"); return "once";'), again, again, DONE]);
    const made = make([model]);
    const page = new App([item('Book now', 40, { final: true }), item('Pay', 120, { final: true })]);
    const open = begin(made);
    await page.drive(made.hands, open);
    step(made, open.job, 'done');
    const run = agree(made);
    assert.deepEqual((await page.drive(made.hands, run)).end, { status: 'done' });
    assert.deepEqual(page.pressed, ['Book now']);
    assert.equal(page.ops.filter((op) => op.name === 'press').length, 1);
    assert.match(model.asked[2], /RETURNED: "Book now" was pressed already with their yes; list it in approve to press it again/);
    made.hands.end(SESSION, 'over');
  });

  it('remembers the button live mode pressed after their yes', async () => {
    const model = new Model('first', [reply({}, 'await press("Pay");'), reply({}, 'await press("Pay");'), DONE]);
    const made = make([model]);
    const page = new App();
    await page.drive(made.hands, begin(made));
    const next = made.hands.step(SESSION, { status: 'done', why: '', button: 'Pay', locked: false });
    assert.deepEqual((await page.drive(made.hands, next.open!)).end, { status: 'done' });
    assert.match(model.asked[2], /ERROR: "Pay" was pressed already with their yes/);
    assert.equal(page.ops.filter((op) => op.name === 'press').length, 0);
    made.hands.end(SESSION, 'over');
  });

  it('ends with needs_you at a final press nobody listed, and nothing goes out; a harmless one is given free', async () => {
    const page = new App([item('Accept', 40, { final: true }), item('Pay', 120, { final: true })]);
    const made = make([new Model('first', [reply({ note: 'Paying' }, 'await press("Accept"); await press("Pay"); return "paid";'), DONE])]);
    const open = begin(made);
    assert.deepEqual((await page.drive(made.hands, open)).end, { status: 'needs_you', why: 'this press may be final', button: 'Pay', x: 100, y: 120 });
    assert.deepEqual(page.pressed, ['Accept']);
    assert.equal(page.ops.filter((op) => op.name === 'press').length, 1);
    assert.deepEqual(page.ops.find((op) => op.name === 'press')!.free, [{ label: 'Accept', app: 'tickets.example' }]);
    assert.equal(made.judged.filter((l) => l === 'Pay').length, 1, 'asked once');
    made.hands.end(SESSION, 'no');
  });

  it('frees Enter in a search field and asks for it anywhere else', async () => {
    for (const [field, ends] of [['Search', 'done'], ['Message', 'needs_you']]) {
      const page = new App([item(field, 40, { role: 'TextInput', focused: true })]);
      const made = make([new Model('first', [reply({}, 'await key("enter"); return 1;'), DONE])]);
      const end = (await page.drive(made.hands, begin(made))).end as { status: string; button?: string; key?: string };
      assert.equal(end.status, ends);
      const sent = page.ops.find((op) => op.name === 'key');
      if (ends === 'done') assert.deepEqual(sent!.free, [{ key: 'enter', in: 'Search', app: 'tickets.example' }]);
      else assert.deepEqual([sent, end.button, end.key], [undefined, 'Enter in "Message"', 'enter']);
      made.hands.end(SESSION, 'over');
    }
  });

  it('keeps a press off a place without a name when the small model cannot clear it', async () => {
    for (const [noul, goes] of [[0.9, 0], [0.1, 1]]) {
      const page = new App([]);
      const made = make([new Model('first', [reply({}, 'try { await press({x: 5, y: 5}); return "pressed"; } catch (e) { return e.message; }'), DONE])], { noul });
      await page.drive(made.hands, begin(made));
      assert.equal(page.pressed.length, goes);
      assert.match(made.logs.find((l) => l.kind === 'hands-run')!.result, goes ? /pressed/ : /This place has no name/);
      assert.equal(made.asks.length, 1);
      made.hands.end(SESSION, 'over');
    }
  });

  it('gives the story to the next provider when one dies in the middle of a turn', async () => {
    const first = new Model('first', [reply({ note: 'Looking' }, 'return "found it";'), async (onText) => { onText('{"note": "half'); return null; }]);
    const second = new Model('second', [DONE]);
    const made = make([first, second]);
    const open = begin(made);
    await new App().drive(made.hands, open);
    assert.deepEqual(first.failures, ['']);
    assert.match(second.asked[0], /^THE PERSON ASKED:[\s\S]*WHAT YOU DID SO FAR:\n- Looking: it returned, returned found it/);
    assert.equal(made.logs.filter((l) => l.kind === 'hands' && l.fallback).length, 1);
    assert.equal(step(made, open.job, 'done').over, 'Quick hands did it: two seats are booked');
  });

  it('gives up after two replies without a head', async () => {
    const model = new Model('first', ['I cannot see it.', 'still no head']);
    const made = make([model]);
    const open = begin(made);
    const end = (await new App().drive(made.hands, open)).end;
    assert.deepEqual(end, { status: 'handed_back', why: 'Quick hands gave no usable program' });
    assert.equal(model.asked[1], 'Your last message could not be used: it did not start with one line of JSON. Answer again: one line of JSON, then the program.');
    assert.equal(step(made, open.job, 'handed_back').over, 'Quick hands gave no usable program');
  });

  it('ends a job that hears nothing for silence_s', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const made = make([new Model('first', [])]);
      const open = begin(made);
      await made.hands.post(SESSION, { job: open.job }, false);
      mock.timers.tick(HANDS.silence_s * 1000 + 1);
      await settle();
      assert.ok(made.engines[0].ended > 0, 'the engine process is let go at once');
      assert.deepEqual(await made.hands.post(SESSION, { job: open.job }, false), { end: { status: 'handed_back', why: 'Quick hands lost the link to this device' } });
      assert.equal(step(made, open.job, 'handed_back').over, 'Quick hands lost the link to this device');
    } finally { mock.timers.reset(); }
  });

  it('ends the channel at once on halt while an operation is out, and drops the late answer', async () => {
    const model = new Model('first', []);
    const made = make([model]);
    const open = begin(made);
    const first = await made.hands.post(SESSION, { job: open.job }, false) as { op: HandsOp };
    const late = new App().answer(first.op);
    made.hands.halt(SESSION, 'the person said something about it');
    const end = { end: { status: 'handed_back', why: 'the person said something about it' } };
    assert.deepEqual(await made.hands.post(SESSION, { job: open.job, answer: late }, false), end);
    await settle();
    assert.equal(model.asked.length, 0, 'the late answer starts nothing');
    assert.equal(step(made, open.job, 'handed_back').over, 'Quick hands stopped: it was stopped');
  });

  it('lets the newer post take the place of the waiting one', async () => {
    const made = make([new Model('first', [])]);
    const open = begin(made);
    await made.hands.post(SESSION, { job: open.job }, false);
    const older = made.hands.post(SESSION, { job: open.job }, false);
    const newer = made.hands.post(SESSION, { job: open.job }, false);
    assert.deepEqual(await older, { wait: true });
    made.hands.end(SESSION, 'over');
    assert.deepEqual(await newer, { end: { status: 'handed_back', why: 'over' } });
    assert.deepEqual(await made.hands.post(SESSION, { job: open.job }, false), { end: { status: 'handed_back', why: 'this quick task is over' } });
  });

  it('ends when quick hands is switched off in mid run', async () => {
    const made = make([new Model('first', [reply({}, 'for (;;) await ui();')])]);
    const open = begin(made);
    const page = new App();
    let answer: HandsAnswer | undefined;
    for (;;) {
      const message = await made.hands.post(SESSION, { job: open.job, ...(answer ? { answer } : {}) }, page.ops.length >= 4);
      answer = 'op' in message ? page.answer(message.op) : undefined;
      if ('end' in message) {
        assert.deepEqual(message.end, { status: 'handed_back', why: 'quick hands is switched off' });
        break;
      }
    }
    assert.equal(made.hands.live(SESSION), false);
    assert.ok(made.engines[0].ended > 0);
  });

  it('keeps one process standing by, and none without a call', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const model = new Model('first', []);
      const made = make([model]);
      await settle();
      assert.equal(model.opened, 0);
      made.hands.ready(SESSION);
      made.hands.ready(SESSION);
      await settle();
      assert.equal(model.opened, 1);
      assert.equal(made.logs.filter((l) => l.kind === 'hands-process' && l.started === 'standby').length, 1);
      begin(made);
      await settle();
      assert.equal(model.opened, 1, 'the task takes the one that stands ready');
      made.hands.ready(SESSION);
      await settle();
      assert.equal(model.opened, 1, 'none while the task lives');
      made.hands.end(SESSION, 'over');
      made.hands.ready(SESSION);
      await settle();
      mock.timers.tick(HANDS.standby_ms + 1);
      await settle();
      assert.equal(model.closed, model.opened);
    } finally { mock.timers.reset(); }
  });

  it('drops a kept program after idle_ms and leaves nothing behind', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const model = new Model('first', [reply(ASK, 'await press("Book now");')]);
      const made = make([model]);
      const open = begin(made);
      await new App().drive(made.hands, open);
      assert.ok(step(made, open.job, 'done').ask);
      mock.timers.tick(HANDS.idle_ms - 1);
      assert.equal(made.hands.live(SESSION), true);
      mock.timers.tick(2);
      await settle();
      assert.equal(made.hands.live(SESSION), false);
      assert.equal(made.hands.yes(SESSION, 'h0'), undefined);
      const logged = made.logs.length;
      mock.timers.tick(HANDS.idle_ms + HANDS.standby_ms);
      await settle();
      assert.deepEqual([made.logs.length, model.closed, model.opened, made.engines[0].ended > 0], [logged, 1, 1, true]);
    } finally { mock.timers.reset(); }
  });

  it('opens a new job after the press live mode made for a task', async () => {
    const model = new Model('first', [reply({}, 'await press("Pay");'), DONE]);
    const made = make([model]);
    const page = new App();
    await page.drive(made.hands, begin(made));
    const next = made.hands.step(SESSION, { status: 'done', why: '', button: 'Pay', locked: false });
    assert.deepEqual((await page.drive(made.hands, next.open!)).end, { status: 'done' });
    assert.match(model.asked[1], /Live mode pressed "Pay" for you after their yes\./);
    made.hands.end(SESSION, 'over');
  });

  it('ends over a slow link', async () => {
    const made = make([new Model('first', [reply({}, 'for (let i = 0; i < 9; i++) await ui(); return 1;')])]);
    let now = 0;
    const slow = mock.method(Date, 'now', () => (now += HANDS.slow_ms + 100));
    try {
      const end = (await new App().drive(made.hands, begin(made))).end;
      assert.deepEqual(end, { status: 'handed_back', why: 'The link to this device is too slow for quick hands' });
    } finally { slow.mock.restore(); }
    made.hands.end(SESSION, 'over');
  });

  it('writes a picture and the text, without @, on the line of a real conversation', async () => {
    let sent = '';
    const child: EventEmitter = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), kill: () => child.emit('exit'),
      stdin: Object.assign(new EventEmitter(), { write: (line: string) => { sent += line; return true; } }),
    });
    const provider: HandsProvider = { id: 'real', pictures: true, ready: () => true, failed: () => undefined, open: async () => new Conversation(child as never) };
    const made = make([provider]);
    const open = begin(made, { moving: true, request: 'write to a@example.com' });
    const page = new App();
    let answer: HandsAnswer | undefined;
    while (!sent) {
      const posted = made.hands.post(SESSION, { job: open.job, ...(answer ? { answer } : {}) }, false);
      answer = undefined;
      const message = await Promise.race([posted, settle().then(() => undefined)]);
      if (message && 'op' in message) answer = page.answer(message.op);
    }
    const parts = JSON.parse(sent).message.content;
    assert.deepEqual(parts.map((part: { type: string }) => part.type), ['image', 'text']);
    assert.equal(parts[0].source.media_type, 'image/png');
    assert.ok(parts[1].text.includes('a(at)example.com') && !parts[1].text.includes('@'));
    assert.match(parts[1].text, /640x500 pixels: multiply its places by 2\.00\./);
    made.hands.end(SESSION, 'over');
  });
});
