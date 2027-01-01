/**
 * Live mode acts only on the operator's own voice (plans/2027-01-01-own-voice-briefs/spec.md). Invented speech only: the "voice" of a
 * stretch is the value of its samples, so a score is right only when the right stretch of sound was cut out.
 *
 * Ways it can fail, each with its test below:
 *  F1  another voice's request reaches the phone                                    -> "another voice"
 *  F2  his own words are refused, or the wrong stretch is scored                    -> "another voice", "two lines"
 *  F3  a refused call by the wake phrase shuts him out                              -> "the wake phrase"
 *  F4  a short answer is refused (under 1 s cannot be told apart)                   -> "short and stop"
 *  F5  somebody else cannot stop the phone                                          -> "short and stop"
 *  F6  he is refused while the phone makes sound                                    -> "the phone makes sound"
 *  F7  a check that fails or hangs breaks or delays live mode                       -> "no score"
 *  F8  another voice switches the check off, or he cannot                           -> "the switch"
 *  F9  a limit is off at an edge                                                    -> "the limits"
 *  F10 sound sent the old way (no listener) slips past, or a PIN page is checked    -> "the old way"
 *  F11 the judges are asked about refused talk, or it keeps the phone waiting       -> "nothing but other voices"
 *  F12 the model's process takes the server down, never comes back, or gets secrets -> "the child"
 *  F13 the parts do not fit: real check, child and listener                         -> "the child"
 *  F14 the check is not wired, or wired for the Mac or with the switch off          -> "the wiring"
 *  F15 a short "let her talk" from somebody else, which passes unjudged, lifts it   -> "a short switch"
 *  F16 leave to lift it outlives the line of his that gave it                       -> "the leave"
 *  F17 the sound of a refused call by the wake phrase is kept                       -> "over the wire"
 *  F18 a model's process that is stuck is never replaced, and what it is sent piles up -> "the child"
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { handleUtterance, listenTo, type LiveDeps, type LiveListen, type LiveUtterance } from '../live-mode.js';
import { wavOf, type HeardWord, type Reading } from '../live-listen.js';
import { defaultLiveDeps, handleVoiceLiveRoute } from '../live-mode-route.js';
import { otherVoice, voiceCheck } from '../voice-check.js';

const HIS = 1000;
const OTHER = 2000;
const CRASH = 3000;
const HANG = 4000;
const APPS = [{ label: 'WhatsApp', package: 'com.whatsapp' }];

/** Words of 0.3 s, one after the other; "|" is a second of quiet. */
const reading = (text: string): Reading => {
  const words: HeardWord[] = [];
  let at = 0;
  for (const word of text.split(' ')) {
    if (word === '|') { at += 1; continue; }
    words.push({ text: word, start: at, end: at + 0.3 });
    at += 0.3;
  }
  return { text: words.map((word) => word.text).join(' '), words };
};
/** The sound of it: each sentence in its voice, quiet between them. */
function sound(said: Reading, ...voices: number[]): Buffer {
  const pcm = Buffer.alloc(Math.round((said.words[said.words.length - 1].end + 0.2) * 16_000) * 2);
  let line = 0;
  for (const word of said.words) {
    const voice = voices[Math.min(line, voices.length - 1)];
    for (let i = Math.round(word.start * 16_000); i < Math.round(word.end * 16_000); i++) pcm.writeInt16LE(voice, i * 2);
    if (/[.?!]$/.test(word.text)) line++;
  }
  return wavOf(pcm);
}
/** The voice heard most in a stretch. */
function voiceIn(pcm: Buffer): number {
  const count = new Map<number, number>();
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const v = pcm.readInt16LE(i);
    if (v !== 0) count.set(v, (count.get(v) ?? 0) + 1);
  }
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
}
const byMarker = async (pcm: Buffer): Promise<number> => (voiceIn(pcm) === HIS ? 0.7 : 0.0);

let sessions = 0;
/** A session of its own for each, however many there are. */
const fresh = (): string => 'voice-' + [...String(++sessions)].map((digit) => 'abcdefghij'[Number(digit)]).join('') + '-test';

interface World { deps: LiveDeps; asked: string[]; logged: Array<Record<string, unknown>>; told: string[]; said: Reading[]; scored: number }
/** The judges take every line for the phone, so only the voice can keep one out. */
function world(voice: LiveDeps['voice'] | null = byMarker): World {
  const w: World = { asked: [], logged: [], told: [], said: [], scored: 0, deps: undefined as unknown as LiveDeps };
  let clock = 1_000_000;
  w.deps = {
    transcribe: async () => w.said.shift()?.text ?? null,
    hearWords: async () => w.said.shift() ?? null,
    ask: async (request, purpose) => {
      w.asked.push(purpose);
      if (purpose !== 'live-listen') return null;
      return Object.fromEntries(Object.keys(request.questions).map((name) => [name, { type: 'choice', choice: 'wants', probabilities: { wants: 0.99, others: 0.01 } }]));
    },
    think: async () => ({ text: JSON.stringify({ say: 'Done' }), by: 'model' }),
    notes: () => '',
    toAssistant: async () => true,
    log: (entry) => { w.logged.push(entry); },
    now: () => (clock += 10),
    master: { tell: (_: string, line: string) => { w.told.push(line); }, decide: async () => null } as unknown as LiveDeps['master'],
    ...(voice === null ? {} : { voice: async (pcm: Buffer) => { w.scored++; return voice(pcm); } }),
  };
  return w;
}
/** A line said in a given time, however few its words. */
const lasting = (text: string, seconds: number): Reading => {
  const words = text.split(' ');
  const each = seconds / words.length;
  return { text, words: words.map((word, i) => ({ text: word, start: i * each, end: (i + 1) * each })) };
};
/** One piece of speech through the listener. */
function hear(w: World, session: string, text: string | Reading, voices: number[], more: Partial<LiveListen> = {}) {
  const said = typeof text === 'string' ? reading(text) : text;
  w.said.push(said);
  return listenTo({ session, audio: sound(said, ...voices), goesOn: false, frontApp: 'Camera', screen: '', apps: APPS, busy: false, ...more }, w.deps);
}
const utterance = (session: string, more: Partial<LiveUtterance>): LiveUtterance => ({ session, frontApp: 'Camera', screen: 'x', apps: APPS, busy: false, ...more });
const OPEN = 'Open the front camera.';
const NOTHING = { ok: true as const, heard: '', mine: false };
const EVERYONE = "Okay, I'll listen to everyone";
/** What the listener passed on, through the main thread, as the app sends it. */
const toMain = (w: World, session: string, text: string, more: Partial<LiveUtterance> = {}) => handleUtterance(utterance(session, { text, listened: true, ...more }), w.deps);
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 2_000 && !done(); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(done(), 'it never happened');
}

describe('own voice: another voice', () => {
  it('a plain request in another voice is overheard; the same words in his voice go on', async () => {
    const w = world();
    const session = fresh();
    assert.deepEqual(await hear(w, session, OPEN, [OTHER]), NOTHING);
    assert.deepEqual(w.told, ['Overheard: "' + OPEN + '"']);
    assert.deepEqual(w.asked, [], 'no judge is asked when every line is another voice');
    const row = w.logged.find((entry) => entry.kind === 'listen')!;
    assert.deepEqual([row.voice, row.others], [[{ s: 1.2, v: 0 }], 1]);
    assert.deepEqual(await hear(w, session, OPEN, [HIS]), { ok: true, heard: OPEN, mine: true });
    assert.deepEqual(w.logged.filter((entry) => entry.kind === 'listen')[1].voice, [{ s: 1.2, v: 0.7 }]);
  });

  it('of two lines in one piece only his goes on', async () => {
    const w = world();
    assert.deepEqual(await hear(w, fresh(), 'Open the front camera. | Close the whole thing.', [HIS, OTHER]), { ok: true, heard: OPEN, mine: true });
    assert.deepEqual(w.told, ['Overheard: "Close the whole thing."']);
    assert.equal(w.logged.find((entry) => entry.kind === 'listen')!.others, 1);
  });

  it('a PIN in another voice is not sent on', async () => {
    const w = world();
    assert.deepEqual(await hear(w, fresh(), 'one two three four', [OTHER]), NOTHING);
    assert.ok(!JSON.stringify([w.logged, w.told]).includes('one two three four'), 'and it stays masked');
  });
});

describe('own voice: nothing but other voices', () => {
  it('what is still being said in another voice asks nobody and keeps nothing waiting', async () => {
    const w = world();
    assert.deepEqual(await hear(w, fresh(), 'Now open the camera', [OTHER], { goesOn: true }), NOTHING);
    assert.deepEqual(w.asked, []);
    const mine = await hear(w, fresh(), 'Now open the camera', [HIS], { goesOn: true });
    assert.deepEqual(mine, { ok: true, heard: '', mine: false, more: true });
  });
});

describe('own voice: the wake phrase', () => {
  it('the first piece in another voice goes nowhere, and his next one does', async () => {
    const w = world();
    const session = fresh();
    assert.deepEqual(await hear(w, session, 'Hey buddy open the camera.', [OTHER], { woke: true }), NOTHING);
    assert.equal(w.logged.find((entry) => entry.kind === 'listen')!.others, 1);
    assert.equal((await hear(w, session, OPEN, [HIS])).heard, OPEN);
  });

  it('after he only called, another voice does not use up the call', async () => {
    const w = world();
    const session = fresh();
    await handleUtterance(utterance(session, { text: 'Hey buddy', woke: true }), w.deps);
    assert.deepEqual(await hear(w, session, OPEN, [OTHER]), NOTHING);
    assert.equal((await hear(w, session, OPEN, [HIS])).mine, true);
    assert.deepEqual(w.logged.filter((entry) => entry.kind === 'listen').map((entry) => [entry.called, entry.mine]), [[true, false], [true, true]]);
  });
});

describe('own voice: short and stop', () => {
  it('a word under a second goes on whoever said it', async () => {
    const w = world();
    const r = await hear(w, fresh(), 'Yes please.', [OTHER], { pending: { kind: 'press', x: 1, y: 1, label: 'Send', say: 'Shall I press Send?' } });
    assert.deepEqual([r.mine, w.scored], [true, 0]);
  });

  it('anyone may stop it', async () => {
    const w = world();
    assert.equal((await hear(w, fresh(), 'Okay stop it now.', [OTHER], { busy: true })).mine, true);
    const old = reading('Okay stop it now.');
    w.said.push(old);
    assert.equal((await handleUtterance(utterance(fresh(), { audio: sound(old, OTHER), busy: true }), w.deps)).route, 'stop_job');
  });
});

describe('own voice: the phone makes sound', () => {
  it('refuses nobody while something plays or is read aloud, and still logs the score', async () => {
    for (const more of [{ media: true }, { speaking: 'Here is the first post.' }]) {
      const w = world();
      assert.equal((await hear(w, fresh(), OPEN, [OTHER], more)).mine, true);
      assert.deepEqual(w.logged.find((entry) => entry.kind === 'listen')!.voice, [{ s: 1.2, v: 0 }]);
    }
  });
});

describe('own voice: no score', () => {
  const ways: Array<[string, LiveDeps['voice']]> = [
    ['null', async () => null],
    ['a throw', async () => { throw new Error('broken'); }],
    ['a throw before any promise', () => { throw new Error('broken'); }],
    ['no answer at all', () => new Promise<never>(() => undefined)],
  ];
  for (const [name, voice] of ways) {
    it(name + ' leaves it as it was, in time', async () => {
      const w = world(voice);
      const began = Date.now();
      const three = OPEN + ' | Close the whole thing. | Send it to Mira.';
      assert.deepEqual(await hear(w, fresh(), three, [OTHER]), { ok: true, heard: OPEN + ' Close the whole thing. Send it to Mira.', mine: true });
      // One after the other they would take 1.2 s.
      assert.ok(Date.now() - began < 1_000, 'the lines share the 400 ms: ' + (Date.now() - began));
    });
  }

  it('without word times nothing is scored', async () => {
    const w = world();
    const said = reading(OPEN);
    w.deps.hearWords = async () => ({ text: OPEN, words: [] });
    assert.equal((await listenTo({ session: fresh(), audio: sound(said, OTHER), goesOn: false, frontApp: 'Camera', screen: '', apps: APPS, busy: false }, w.deps)).mine, true);
    assert.equal(w.scored, 0);
  });
});

describe('own voice: where his words were heard before', () => {
  it('another voice joined to his waiting request changes nothing about it', async () => {
    const w = world();
    const session = fresh();
    let done: () => void = () => undefined;
    let thoughts = 0;
    w.deps.think = () => { thoughts++; return new Promise((resolve) => { done = () => resolve({ text: JSON.stringify({ say: 'Drawing it' }), by: 'model' }); }); };
    const at = { frontApp: 'Home screen' };
    const first = handleUtterance(utterance(session, { ...at, listened: true, seq: 1, since: 1, text: 'open the camera and draw whatever is there' }), w.deps);
    await until(() => thoughts > 0);
    const said = reading('Close the whole thing.');
    w.said.push(said);
    const second = handleUtterance(utterance(session, { ...at, seq: 2, since: 1, audio: sound(said, OTHER) }), w.deps);
    await until(() => w.logged.some((entry) => entry.others === 1));
    done();
    assert.deepEqual([(await first).show, (await second).show, thoughts], ['Drawing it', 'Drawing it', 1]);
    assert.ok(!JSON.stringify([w.logged, w.told, await first, await second]).includes('Close the whole thing'));
  });

  it('an answer to what the phone asked goes on in his voice only, from a second long', async () => {
    const pending = { kind: 'press' as const, x: 1, y: 1, label: 'Send', say: 'Shall I press Send?' };
    const answer = 'Yes send it to her now.';
    assert.equal((await hear(world(), fresh(), answer, [OTHER], { pending })).mine, false);
    assert.equal((await hear(world(), fresh(), answer, [HIS], { pending })).heard, answer);
  });
});

describe('own voice: the switch', () => {
  /** In his voice through the listener, then on to the main thread. */
  const his = async (w: World, session: string, text: string) => toMain(w, session, (await hear(w, session, text, [HIS])).heard);

  it('"listen to everyone" lets others in, "only listen to me" shuts them out again', async () => {
    const w = world();
    const session = fresh();
    const on = await hear(w, session, 'Please listen to everyone.', [HIS]);
    assert.equal(on.mine, true);
    const reply = await toMain(w, session, on.heard);
    assert.deepEqual([reply.show, reply.say], ["Okay, I'll listen to everyone", "Okay, I'll listen to everyone"]);
    assert.equal((await hear(w, session, OPEN, [OTHER])).mine, true);
    const off = await hear(w, session, 'Only listen to me.', [HIS]);
    assert.equal((await toMain(w, session, off.heard)).show, 'Okay, only you now');
    assert.equal((await hear(w, session, OPEN, [OTHER])).mine, false);
    assert.ok(!w.asked.includes('live'), 'no model sorts the switch');
  });

  it('the other spellings, and only as the whole line', async () => {
    for (const text of ['Let my wife talk too', 'Okay, let them talk', 'listen to all of us now', 'Let her talk']) {
      assert.equal((await his(world(), fresh(), text)).show, EVERYONE, text);
    }
    for (const text of ['Listen only to me', 'Only my voice']) assert.equal((await his(world(), fresh(), text)).show, 'Okay, only you now', text);
    assert.notEqual((await his(world(), fresh(), 'Tell Mira to let them talk tomorrow')).show, EVERYONE);
  });

  it('asked in the middle of a request, it shows its line and the request still stands', async () => {
    const w = world();
    const session = fresh();
    let done: () => void = () => undefined;
    let thoughts = 0;
    w.deps.think = () => { thoughts++; return new Promise((resolve) => { done = () => resolve({ text: JSON.stringify({ say: 'Drawing it' }), by: 'model' }); }); };
    const at = { listened: true, frontApp: 'Home screen' };
    const first = handleUtterance(utterance(session, { ...at, seq: 1, since: 1, text: 'open the camera and draw whatever is there' }), w.deps);
    await until(() => thoughts > 0);
    const shown: string[] = [];
    const heard = (await hear(w, session, 'listen to everyone', [HIS])).heard;
    const second = handleUtterance(utterance(session, { ...at, seq: 2, since: 1, text: heard, onWords: (r) => { shown.push(r.show); } }), w.deps);
    await until(() => shown.includes(EVERYONE));
    done();
    assert.deepEqual([(await first).show, (await second).show, thoughts], ['Drawing it', 'Drawing it', 1]);
    assert.equal((await hear(w, session, OPEN, [OTHER])).mine, true);
  });

  it('another voice cannot ask for it', async () => {
    const w = world();
    const session = fresh();
    assert.deepEqual(await hear(w, session, 'Please listen to everyone.', [OTHER]), NOTHING);
    assert.equal((await hear(w, session, OPEN, [OTHER])).mine, false);
  });

  it('without a voice check the words are ordinary speech', async () => {
    const reply = await toMain(world(null), fresh(), 'Please listen to everyone');
    assert.notEqual(reply.show, "Okay, I'll listen to everyone");
  });
});

/** His voice and another's at given scores. */
const scoring = (his: number | null, theirs = 0.1) => async (pcm: Buffer): Promise<number | null> => (voiceIn(pcm) === HIS ? his : theirs);
/** A short switch by each way speech can come in; what the phone showed for it. */
const WAYS: Record<string, (w: World, session: string, voice: number) => Promise<string>> = {
  'the listener': async (w, session, voice) => {
    const got = await hear(w, session, lasting('let her talk', 0.7), [voice]);
    assert.equal(got.mine, true, 'a short line passes whoever says it');
    return (await toMain(w, session, got.heard)).show;
  },
  'with the wake phrase': async (w, session, voice) => {
    const got = await hear(w, session, lasting('Hey buddy let her talk', 0.9), [voice], { woke: true });
    assert.equal(got.mine, true);
    return (await toMain(w, session, got.heard, { woke: true })).show;
  },
  'after he only called': async (w, session, voice) => {
    await handleUtterance(utterance(session, { text: 'Hey buddy', woke: true }), w.deps);
    const got = await hear(w, session, lasting('let her talk', 0.7), [voice]);
    assert.equal(got.mine, true);
    return (await toMain(w, session, got.heard)).show;
  },
  'sound without the listener': async (w, session, voice) => {
    const said = lasting('let her talk', 0.7);
    w.said.push(said);
    return (await handleUtterance(utterance(session, { audio: sound(said, voice) }), w.deps)).show;
  },
};

describe('own voice: a short switch', () => {
  for (const [name, say] of Object.entries(WAYS)) {
    it(name + ': lifted by his voice, not by another\'s, not without a score', async () => {
      const table: Array<[string, number, number | null, boolean]> = [
        ['another voice at 0.1', OTHER, 0.6, false],
        ['his at 0.6', HIS, 0.6, true],
        ['his with no score', HIS, null, false],
      ];
      for (const [who, voice, his, lifted] of table) {
        // With no score for him only the short switch goes unscored: the request after it is still judged.
        const w = world(scoring(his));
        const session = fresh();
        assert.equal((await say(w, session, voice)) === EVERYONE, lifted, who);
        assert.equal((await hear(w, session, OPEN, [OTHER])).mine, lifted, who + ', the next request of another voice');
      }
    });
  }
});

describe('own voice: the leave', () => {
  const theirShort = async (w: World, session: string): Promise<void> => {
    assert.notEqual(await WAYS['the listener'](w, session, OTHER), EVERYONE);
    assert.equal((await hear(w, session, OPEN, [OTHER])).mine, false);
  };

  it('is used up: after "only listen to me" another voice cannot take it again', async () => {
    const w = world(scoring(0.6));
    const session = fresh();
    for (const text of ['Listen to everyone.', 'Only listen to me.']) await toMain(w, session, (await hear(w, session, text, [HIS])).heard);
    await theirShort(w, session);
  });

  it('said along with other things, it does not wait for another voice to use it', async () => {
    const w = world(scoring(0.6));
    const session = fresh();
    const got = await hear(w, session, 'Open the front camera. | Listen to everyone.', [HIS, HIS]);
    await toMain(w, session, got.heard);
    await theirShort(w, session);
  });

  it('a line of his that is refused gives none', async () => {
    const w = world(scoring(0.37));
    const session = fresh();
    assert.deepEqual(await hear(w, session, lasting('okay so now please just listen to everyone', 3.2), [HIS]), NOTHING);
    assert.notEqual((await toMain(w, session, 'Listen to everyone')).show, EVERYONE);
  });

  it('what is still being said gives none yet', async () => {
    const w = world(scoring(0.6));
    const session = fresh();
    await hear(w, session, lasting('let her talk', 0.7), [HIS], { goesOn: true });
    assert.notEqual((await toMain(w, session, 'let her talk')).show, EVERYONE);
  });
});

describe('own voice: over the wire', () => {
  it('keeps no sound of a call by another voice, and keeps his', async () => {
    const w = world();
    const kept: Buffer[] = [];
    w.deps.keepHeard = (_, wav) => { kept.push(wav); };
    const post = async (voice: number) => {
      const said = reading('Hey buddy open the camera.');
      w.said.push(said);
      const body = { session: fresh(), audio: sound(said, voice).toString('base64'), woke: true, apps: APPS };
      return (await handleVoiceLiveRoute({ body: Buffer.from(JSON.stringify(body)) } as never, 'POST', ['voice-live', 'listen'], 'operator', w.deps)).body as { mine: boolean };
    };
    assert.deepEqual([(await post(OTHER)).mine, kept.length], [false, 0]);
    assert.deepEqual([(await post(HIS)).mine, kept.length], [true, 1]);
  });
});

describe('own voice: the limits', () => {
  it('holds at each edge', () => {
    const table: Array<[number, number]> = [[1, 0.25], [1.49, 0.25], [1.5, 0.3], [1.99, 0.3], [2, 0.35], [2.99, 0.35], [3, 0.4], [12, 0.4]];
    for (const [seconds, limit] of table) {
      assert.equal(otherVoice({ score: limit - 0.001, seconds }), true, seconds + ' s under');
      assert.equal(otherVoice({ score: limit, seconds }), false, seconds + ' s at');
    }
    assert.deepEqual([otherVoice({ score: -1, seconds: 0.99 }), otherVoice(null), otherVoice(undefined)], [false, false, false]);
  });
});

describe('own voice: the old way, sound without the listener', () => {
  const send = (w: World, text: string, voice: number, more: Partial<LiveUtterance> = {}) => {
    const said = reading(text);
    w.said.push(said);
    return handleUtterance(utterance(fresh(), { audio: sound(said, voice), ...more }), w.deps);
  };

  it('another voice is nothing heard; his goes on', async () => {
    const w = world();
    const no = await send(w, OPEN, OTHER);
    assert.deepEqual([no.route, no.heard], ['ignore', '']);
    assert.equal(w.logged.find((entry) => entry.kind === 'listen')!.others, 1);
    assert.equal((await send(w, OPEN, HIS)).heard, OPEN);
  });

  it('after the wake phrase it goes back to sleep', async () => {
    const r = await send(world(), 'Hey buddy open the camera.', OTHER, { woke: true });
    assert.deepEqual([r.asleep, r.heard], [true, '']);
  });

  it('without word times only 2 s of sound and more is refused', async () => {
    const w = world();
    delete w.deps.hearWords;
    assert.equal((await send(w, OPEN, OTHER)).heard, OPEN, '1.4 s');
    const long = 'Open the front camera for me right now.';
    assert.equal((await send(w, long, OTHER)).heard, '', '2.6 s');
  });

  it('a page that wants a PIN, and sound over the voice or a video, refuse nobody', async () => {
    for (const more of [{ asksPin: 'pin' as const }, { media: true }, { cutIn: 'Here is the first post.' }]) {
      const w = world();
      await send(w, OPEN, OTHER, more);
      assert.ok(!w.logged.some((entry) => entry.others), JSON.stringify(more));
      assert.equal(w.logged.filter((entry) => entry.kind === 'utterance')[0].heard, OPEN);
    }
  });
});

describe('own voice: the child', () => {
  const made: string[] = [];
  after(() => { for (const one of made) rmSync(one, { recursive: true, force: true }); });

  /** A stand-in for the package: the vector says which voice the samples are, and one value kills the process. */
  function stub(): { dir: string; settings: string; pack: string; envFile: string } {
    const dir = mkdtempSync(join(tmpdir(), 'own-voice-'));
    made.push(dir);
    mkdirSync(join(dir, 'voice'));
    writeFileSync(join(dir, 'voice', 'model.onnx'), 'not a model');
    writeFileSync(join(dir, 'voice', 'print.json'), JSON.stringify({ vector: [1, 0], made: '2027-01-01', clips: 1 }));
    const envFile = join(dir, 'env.json');
    const file = join(dir, 'pack.mjs');
    writeFileSync(file, [
      "import { writeFileSync } from 'node:fs';",
      'writeFileSync(' + JSON.stringify(envFile) + ', JSON.stringify(Object.keys(process.env)));',
      'export class SpeakerEmbeddingExtractor {',
      '  createStream() { return { acceptWaveform(w) { this.samples = w.samples; }, inputFinished() {} }; }',
      '  isReady() { return true; }',
      '  compute(stream) {',
      '    let v = 0; for (const s of stream.samples) if (s !== 0) { v = Math.round(s * 32768); break; }',
      '    if (v === ' + CRASH + ') process.kill(process.pid, "SIGKILL");',
      // Bounded, so that a check that never ends it leaves no process behind for long.
      '    if (v === ' + HANG + ') for (const end = Date.now() + 15000; Date.now() < end;);',
      '    return Float32Array.from(v === ' + HIS + ' ? [3, 0] : [0, 3]);',
      '  }',
      '}',
    ].join('\n'));
    return { dir, settings: dir, pack: pathToFileURL(file).href, envFile };
  }
  const tone = (voice: number): Buffer => { const pcm = Buffer.alloc(32_000); for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(voice, i); return pcm; };
  /** The first answers may be null while it loads. */
  async function loaded(score: (pcm: Buffer) => Promise<number | null>): Promise<number | null> {
    for (let i = 0; i < 25; i++) {
      const got = await score(tone(HIS));
      if (got !== null) return got;
    }
    return null;
  }

  it('scores against the print, gets no secrets, and the listener uses it', async () => {
    const at = stub();
    process.env.OWN_VOICE_TEST_SECRET = 'invented';
    try {
      const check = voiceCheck(at.dir, at.settings, { pack: at.pack })!;
      check.warm();
      assert.equal(await loaded(check.score), 1);
      assert.equal(await check.score(tone(OTHER)), 0);
      const env = JSON.parse(readFileSync(at.envFile, 'utf8')) as string[];
      assert.deepEqual(env.filter((name) => !['PATH', 'HOME', 'TMPDIR', '__CF_USER_TEXT_ENCODING'].includes(name)), []);
      const w = world(check.score);
      const session = fresh();
      assert.equal((await hear(w, session, OPEN, [OTHER])).mine, false);
      assert.equal((await hear(w, session, OPEN, [HIS])).heard, OPEN);
    } finally {
      delete process.env.OWN_VOICE_TEST_SECRET;
    }
  });

  it('a crash is no score; it is started again, but not twice in a minute', async () => {
    const at = stub();
    const check = voiceCheck(at.dir, at.settings, { pack: at.pack })!;
    assert.equal(await loaded(check.score), 1);
    assert.equal(await check.score(tone(CRASH)), null);
    assert.equal(await loaded(check.score), 1, 'started again');
    assert.equal(await check.score(tone(CRASH)), null);
    assert.equal(await loaded(check.score), null, 'not again so soon');
  });

  it('a stuck one is ended and another started', async () => {
    const at = stub();
    const check = voiceCheck(at.dir, at.settings, { pack: at.pack, stuckMs: 600 })!;
    assert.equal(await loaded(check.score), 1);
    assert.equal(await check.score(tone(HANG)), null);
    const got: Array<number | null> = [];
    for (let i = 0; i < 8 && got[got.length - 1] !== 1; i++) {
      got.push(await check.score(tone(HIS)));
      // A dropped request answers at once: the child's end has to be given a turn.
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(got[got.length - 1], 1, 'answers again: ' + got.join());
  });

  it('a package that is not there is no score', async () => {
    const at = stub();
    const check = voiceCheck(at.dir, at.settings, { pack: pathToFileURL(join(at.dir, 'none.mjs')).href })!;
    check.warm();
    assert.deepEqual([await check.score(tone(HIS)), await check.score(tone(HIS))], [null, null]);
  });

  it('more than eight waiting are dropped', async () => {
    const at = stub();
    const check = voiceCheck(at.dir, at.settings, { pack: at.pack })!;
    assert.equal(await loaded(check.score), 1);
    const got = await Promise.all(Array.from({ length: 10 }, () => check.score(tone(HIS))));
    assert.deepEqual(got, [1, 1, 1, 1, 1, 1, 1, 1, null, null]);
  });

  it('the wiring: only with a print and a model, not switched off, and never for the Mac', () => {
    const at = stub();
    const none = mkdtempSync(join(tmpdir(), 'own-voice-none-'));
    made.push(none);
    assert.equal(voiceCheck(none, none), undefined);
    const was = process.env.PA_LIVE_SETTINGS;
    process.env.PA_LIVE_SETTINGS = at.settings;
    try {
      const deps = (dir: string, device: 'phone' | 'mac') => defaultLiveDeps(dir, { toAssistant: async () => true }, fetch, undefined, device);
      assert.equal(typeof deps(at.dir, 'phone').voice, 'function');
      assert.equal(deps(at.dir, 'mac').voice, undefined);
      assert.equal(deps(none, 'phone').voice, undefined);
      writeFileSync(join(at.settings, 'voice-check.json'), '{"on": false}');
      assert.equal(deps(at.dir, 'phone').voice, undefined);
      assert.equal(voiceCheck(at.dir, at.settings), undefined);
      rmSync(join(at.settings, 'voice-check.json'));
      rmSync(join(at.dir, 'voice', 'model.onnx'));
      assert.equal(voiceCheck(at.dir, at.settings), undefined);
      assert.ok(existsSync(at.dir));
    } finally {
      if (was === undefined) delete process.env.PA_LIVE_SETTINGS;
      else process.env.PA_LIVE_SETTINGS = was;
    }
  });
});
