/**
 * Floating notes (operator, 27 Dec 2026). The ways it can fail, listed first:
 *  1. an app without notes gets a changed reply or changed planner text;
 *  2. a long answer stays a cut caption; a question, a PIN or error line, or a short answer wrongly becomes a note;
 *  3. the planner's note is lost, flattened, or missing after a look-up, a web search or the talk of the day;
 *  4. a number names the wrong note, or "close the note" is pressed on the app behind;
 *  5. a secret lands on a note, or the next sentence cannot speak of what the note says;
 *  6. Save makes two cards, two conversations, or says it saved when it did not;
 *  7. a chart overlaps itself, or a model's drawing brings script or an outside address with it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleStep, handleUtterance, hideSecrets, news, soFar, parseThought, TALK_STABLE, WEAK_BACKUP_PREFIX, type LiveAnswers, type LiveDeps, type LiveReply } from '../live-mode.js';
import { weatherDigest } from '../live-mode-route.js';
import { defaultLiveDeps, handleVoiceLiveRoute } from '../live-mode-route.js';
import { aboutNotes, captionLine, cardBody, claimsUndone, joinDos, keepPanel, panelSays, parsePanel, parsePanelDos, PANEL_MARK, titleOf, type LiveCard, type LivePanelOpen } from '../live-panels.js';
import { cleanSvg, flowLayout, pictureOf, tableLayout, textWidth, wrap, type FlowLayout } from '../live-visual.js';
import { MASTER_STABLE } from '../live-master.js';
import { openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { createRouter, type RouteDeps } from '../routes.js';
import { createSession } from '../identity.js';
import { noteLines } from '../live-panels.js';

const APPS = [{ label: 'WhatsApp', package: 'com.whatsapp' }];
const LONG = 'The three cheapest cabs right now are Uber at 240 rupees, Ola at 265 rupees and Rapido at 190 rupees for the same trip to the airport.';
const NOTES: LivePanelOpen[] = [{ id: 'p3', title: 'Cab prices', state: 'open', saved: false }, { id: 'p4', title: 'Packing', state: 'small', saved: true }];

interface World { deps: LiveDeps; turns: string[]; told: string[]; logged: Array<Record<string, unknown>> }
function world(thoughts: string[] = [], more: Partial<LiveDeps> = {}, answers: LiveAnswers | null = null): World {
  let clock = 1_000_000;
  const queue = [...thoughts];
  const w: World = { turns: [], told: [], logged: [], deps: undefined as unknown as LiveDeps };
  w.deps = {
    transcribe: async () => 'x', ask: async () => answers,
    think: async (parts) => { w.turns.push(parts.turn); clock += 500; const text = queue.shift(); return text === undefined ? null : { text, by: 'model' }; },
    notes: () => 'Chats are on WhatsApp.', toAssistant: async () => 'vi-abc',
    outcome: async () => ({ state: 'done', conversation: 'vi-1', text: 'Three flights found.', more: 'Indigo 6am\nAir India 9am' }),
    log: (entry) => { w.logged.push(entry); }, now: () => clock, ...more,
  };
  return w;
}
let sessions = 0;
const fresh = (): string => 'panel-test-' + String(++sessions).replace(/\d/g, (d) => 'abcdefghij'[Number(d)]);
const heard = (text: string, more: Partial<Parameters<typeof handleUtterance>[0]> = {}) => ({ session: fresh(), text, frontApp: 'Home screen', screen: 'x', apps: APPS, busy: false, ...more });
const say = (text: string, more: Record<string, unknown> = {}): string => JSON.stringify({ say: text, ...more });
const NOW = /^Now: .*\n/;

describe('floating notes: an app without them is served as before', () => {
  it('the same replies and planner text as before this change, whatever the model adds', async () => {
    const before = {"say":{"reply":{"ok":true,"heard":"which cab is cheapest","doing":"which cab is cheapest","planner":"model","route":"done","show":"The three cheapest cabs right now are Uber at 240 rupees, Ola at 265 rupees and Rapido at 190 rupees for the same trip to the airport.","who":"planner","sure":0,"quiet":2500,"ms":{"sort":0,"think":500,"total":500}},"turn":"About the person: Chats are on WhatsApp.\nApp in front: Home screen\nApps on the phone: WhatsApp\nScreen now:\nx\nThe person just said: \"which cab is cheapest\" (perhaps to somebody else)","stable":true},"step":{"reply":{"ok":true,"heard":"find cabs","doing":"find cabs","planner":"model","route":"done","show":"The three cheapest cabs right now are Uber at 240 rupees, Ola at 265 rupees and Rapido at 190 rupees for the same trip to the airport.","ms":{"think":500,"total":500}},"turn":"About the person: Chats are on WhatsApp.\nRequest in hand: \"find cabs\"\nSo far:\n- Planned: Tap x\n- Jev stopped: no\nApp in front: WhatsApp\nApps on the phone: WhatsApp\nScreen now:\nx\nGo on with the request in hand."},"news":{"ok":true,"heard":"","route":"ask","show":"Your assistant is done with “find flights”: Three flights found. Shall I take you there?","pending":{"kind":"open","conversation":"vi-1","say":"Shall I take you to what your assistant did?"},"left":0}};
    let w = world([say(LONG, { panel: { title: 'Cabs', text: 'x' }, panel_do: { do: 'close', which: 'all' } })]);
    const said = await handleUtterance(heard('which cab is cheapest', { session: 'snap-a' }), w.deps);
    assert.deepEqual(said, before.say.reply);
    assert.equal(w.turns[0].replace(NOW, ''), before.say.turn);
    w = world([say(LONG)]);
    const step = await handleStep({ session: 'snap-b', heard: 'find cabs', job: { goal: 'find cabs', steps: ['Tap x'], values: {}, notes: {}, plain: [] }, status: 'failed', why: 'no', done: [], frontApp: 'WhatsApp', screen: 'x', apps: APPS }, w.deps);
    assert.deepEqual(step, before.step.reply);
    assert.equal(w.turns[0].replace(NOW, ''), before.step.turn);
    w = world([JSON.stringify({ computer: true, why: 'long' })]);
    await handleUtterance(heard('ask my assistant to find flights', { session: 'snap-c' }), w.deps);
    assert.deepEqual(await news('snap-c', w.deps), before.news);
  });
});

describe('floating notes: what becomes one', () => {
  const ask = async (text: string, more: Record<string, unknown> = {}): Promise<LiveReply> => handleUtterance(heard('which cab is cheapest', { panels: [] }), world([say(text, more)]).deps);

  it('a long answer goes on a note and the caption gets one line', async () => {
    const r = await ask(LONG);
    assert.deepEqual(r.panel, { title: 'Which cab is cheapest', text: LONG });
    assert.equal(r.show, 'It is on your screen: Which cab is cheapest');
    assert.equal('answer' in r, false);
    const two = await ask('Rapido is cheapest. ' + LONG);
    assert.equal(two.show, 'Rapido is cheapest.');
    assert.equal(captionLine('No ending at all ' + 'x'.repeat(100), 'T'), 'It is on your screen: T');
  });

  it('keeps an answer of exactly 90 characters and a question as they are', async () => {
    assert.equal((await ask('a'.repeat(89) + '.')).panel, undefined);
    assert.equal((await ask('a'.repeat(90) + '.')).panel?.text.length, 91);
    const question = 'There are three cabs, Uber, Ola and Rapido, and each takes about twenty minutes from here. Which one?';
    const asked = await ask(question);
    assert.deepEqual([asked.panel, asked.show], [undefined, question]);
    assert.equal((await ask(LONG, { listen: true })).panel, undefined);
  });

  it('a caption longer than the model may say is whole on the note, lines kept', async () => {
    const list = Array.from({ length: 12 }, (_, i) => '- item number ' + i + ' with a few more words beside it').join('\n');
    const r = await ask(list);
    assert.equal(r.panel?.text, list);
    assert.ok(r.show.length <= 90);
  });

  it('server lines about PINs stay captions, and the backup notice stays on the caption', async () => {
    const pins = await handleUtterance(heard('type my password here', { panels: [] }), world([JSON.stringify({ note: 'Typing', steps: ['Type ****'], values: { password: { what: 'password', text: '****' } } })]).deps);
    assert.ok(pins.show.length > 90);
    assert.equal(pins.panel, undefined);
    const w = world([say(LONG)], { think: async () => ({ text: say(LONG), by: 'Groq' }) });
    const weak = await handleUtterance(heard('which cab is cheapest', { panels: [] }), w.deps);
    assert.ok(weak.show.startsWith(WEAK_BACKUP_PREFIX));
    assert.equal(weak.panel?.text, LONG);
  });

  it("the master's answer goes the same way, and it is told what such words mean", async () => {
    const w = world([], { master: { tell: (_, line) => w.told.push(line), decide: async () => ({ do: 'answer', text: LONG, brief: '', then: [], why: 'w', by: 'claude', ms: 1 }) } });
    const r = await handleUtterance(heard('what did you find', { panels: [], busy: true, doing: 'find cabs' }), w.deps);
    assert.deepEqual([r.route, r.panel?.text], ['busy', LONG]);
    assert.ok(w.told.some((line) => line.startsWith('Note on the screen, "Find cabs": The three')));
    assert.match(MASTER_STABLE, /a note on the screen to be brought back, made small, saved or closed, is "plan"/);
  });
});

describe('floating notes: the planner', () => {
  const panel = { title: 'Cab prices', text: '- Rapido 190\n- Uber 240\n\n**Rapido** is cheapest' };

  it("gets the block only then, and its note comes back whole beside the one line", async () => {
    const w = world([say('Here are the prices.', { panel })]);
    const r = await handleUtterance(heard('make a note of the cab prices', { panels: [] }), w.deps);
    assert.ok(w.turns[0].includes('\n' + PANEL_MARK));
    assert.ok(!TALK_STABLE.includes('panel'));
    assert.deepEqual([r.route, r.show, r.panel], ['done', 'Here are the prices.', panel]);
    assert.equal(w.logged.find((e) => e.kind === 'utterance')!.panel, panel.text.length);
  });

  it('may give a note and nothing else', async () => {
    const r = await handleUtterance(heard('put the cab prices on the screen', { panels: [] }), world([JSON.stringify({ panel })]).deps);
    assert.deepEqual([r.show, r.panel?.title], ['It is on your screen: Cab prices', 'Cab prices']);
  });

  it('still has the block after a look-up, a web search and the talk of the day', async () => {
    for (const [first, more] of [
      [JSON.stringify({ lookup: 'Who is Ravi?' }), { brain: async () => 'A friend.' }],
      [JSON.stringify({ web: 'cab prices' }), { webSearch: async () => 'Rapido 190' }],
      [JSON.stringify({ said: 'cab' }), { findTalk: () => '10:00 Person: cab' }],
    ] as Array<[string, Partial<LiveDeps>]>) {
      const w = world([first, say('Here.', { panel })], more);
      const r = await handleUtterance(heard('make a note of it', { panels: [] }), w.deps);
      assert.equal(w.turns.length, 2, first);
      assert.ok(w.turns[1].includes('\n' + PANEL_MARK), first);
      assert.equal(r.panel?.title, 'Cab prices', first);
    }
  });

  it('a note from a step of a job', async () => {
    const w = world([say('Here are the prices.', { panel })]);
    const r = await handleStep({ session: fresh(), heard: 'find cabs', job: { goal: 'find cabs', steps: ['Tap x'], values: {}, notes: {}, plain: [] }, status: 'failed', why: 'no', done: [], frontApp: 'WhatsApp', screen: 'x', apps: APPS, panels: [] }, w.deps);
    assert.equal(r.panel?.text, panel.text);
    assert.ok(w.turns[0].includes('\n' + PANEL_MARK));
  });

  it('brings back, shrinks, saves and closes notes by number or all of them; an unknown number is dropped', () => {
    const read = (raw: unknown) => parseThought(JSON.stringify(raw), 'x', APPS, false, NOTES);
    assert.deepEqual(read({ panel_do: { do: 'show', which: [4] } })!.panelDo, { do: 'show', ids: ['p4'] });
    assert.deepEqual(read({ say: 'Closing.', panel_do: { do: 'close', which: 'all' } })!.panelDo, { do: 'close', ids: ['p3', 'p4'] });
    assert.deepEqual(read({ panel_do: { do: 'save', which: [3, 9] } })!.panelDo, { do: 'save', ids: ['p3'] });
    const unknown = read({ panel_do: { do: 'close', which: [9] } })!;
    assert.deepEqual([unknown.panelDo, unknown.do === 'say' && unknown.text], [undefined, 'I have no note like that on the screen.']);
    assert.equal(parseThought(JSON.stringify({ panel_do: { do: 'close', which: 'all' } }), 'x', APPS), null);
  });

  it('"close the note" is decided by the planner with a note there, and pressed as before without one', async () => {
    const jev: LiveAnswers = { who: { type: 'choice', choice: 'jev', probabilities: { jev: 0.95 } }, meant: { type: 'noul', noul: 0.95 }, money: { type: 'noul', noul: 0 } };
    const none = await handleUtterance(heard('close the note', { panels: [] }), world([], {}, jev).deps);
    assert.deepEqual([none.route, none.planner, none.panel_do], ['job', 'jev', undefined]);
    for (const busy of [false, true]) {
      const w = world([JSON.stringify({ panel_do: { do: 'close', which: [3] } })], {}, jev);
      const r = await handleUtterance(heard('close the note', { panels: NOTES, busy, ...(busy ? { doing: 'order dinner' } : {}) }), w.deps);
      assert.deepEqual([r.route, r.job, r.panel_do], [busy ? 'busy' : 'done', undefined, { do: 'close', ids: ['p3'] }]);
      assert.match(w.turns[0], /Notes on the screen now: 3 "Cab prices" \(open\); 4 "Packing" \(small, saved\)/);
    }
    const stop: LiveAnswers = { ...jev, who: { type: 'choice', choice: 'stop_job', probabilities: { stop_job: 0.95 } } };
    assert.equal((await handleUtterance(heard('stop', { panels: NOTES, busy: true }), world([], {}, stop).deps)).route, 'stop_job');
  });

  it('a secret never reaches a note, and the next sentence reads what the note says', async () => {
    const w = world([say('Here.', { panel: { title: 'Door', text: 'The door PIN is 4821.\nSecond: the blue one' } }), say('The blue one.')]);
    const session = fresh();
    const r = await handleUtterance(heard('write it down', { session, panels: [] }), w.deps);
    assert.ok(!r.panel!.text.includes('4821') && r.panel!.text.includes('****'));
    await handleUtterance(heard('what about the second one', { session, panels: NOTES }), w.deps);
    assert.match(w.turns[1], /Phone: Note on the screen, "Door": .*Second: the blue one/);
    assert.ok(!w.turns[1].includes('4821'));
  });

  it('shows that it is drawing while a picture is written, and counts words for a long note', () => {
    assert.equal(soFar('{"say":"Here.","panel":{"title":"Way","flow":{"nodes":[{"id":"a","text":"Go'), 'Drawing it on your screen');
    assert.equal(soFar('{"say":"Here.","panel":{"title":"T","text":"' + 'word '.repeat(60)), 'Writing: 50 words so far');
  });
});

describe('floating notes: talking to them without the word "note"', () => {
  const sorted = (choice: string): LiveAnswers => ({ who: { type: 'choice', choice, probabilities: { [choice]: 0.95 } }, meant: { type: 'noul', noul: 0.95 }, money: { type: 'noul', noul: 0 } });
  const close = JSON.stringify({ panel_do: { do: 'close', which: 'all' } });

  it('knows what is said of a note and what of the app behind', () => {
    for (const text of ['make it small', 'Make this smaller.', 'bring back the cab one', 'bring back the first one', 'save this', 'save that one please', 'close it', 'close them all', 'close all of them', 'hide that',
      'minimise them', 'show it again', 'open the cab one again', 'get rid of it', 'put that away', 'show me the cab prices again', 'hide packing']) assert.equal(aboutNotes(text, NOTES), true, text);
    for (const text of ['open YouTube', 'scroll down', 'pause', 'stop', 'close that tab', 'save this photo', 'open the first one', 'go back', 'make it louder', 'close all tabs', 'hide the keyboard',
      'show me my messages', 'bring up the volume', 'call a cab', 'what are the cab prices', 'pause it']) assert.equal(aboutNotes(text, NOTES), false, text);
    assert.equal(aboutNotes('close it', []), false);
    assert.equal(aboutNotes('close it', undefined), false);
  });

  it('reaches the planner, whatever the sorting makes of it, and never a press, a stop, the end or the master', async () => {
    for (const [text, choice] of [['close it', 'jev'], ['make it small', 'jev'], ['bring back the cab one', 'open_app'], ['close them all', 'stop_job'], ['close them all', 'end_session'], ['hide that', 'jev'], ['save this', 'there']]) {
      const w = world([close], { master: { tell: () => undefined, decide: async () => ({ do: 'ignore', text: '', brief: '', then: [], why: 'w', by: 'claude', ms: 1 }) } }, sorted(choice));
      const r = await handleUtterance(heard(text, { panels: NOTES }), w.deps);
      assert.deepEqual([r.route, r.job, r.panel_do], ['done', undefined, { do: 'close', ids: ['p3', 'p4'] }], text + ' as ' + choice);
    }
  });

  it('leaves plain phone commands as fast as before with notes open', async () => {
    for (const text of ['scroll down', 'close that tab', 'save this photo']) {
      const w = world([], {}, sorted('jev'));
      const r = await handleUtterance(heard(text, { panels: NOTES }), w.deps);
      assert.deepEqual([r.route, r.planner, w.turns.length], ['job', 'jev', 0], text);
    }
  });

  it('"save this" beside "Shall I take you there?" is for the note, and a plain yes still opens it', async () => {
    const pending = { kind: 'open' as const, conversation: 'vi-1', say: 'Shall I take you to what your assistant did?' };
    const yes = { confirm: { type: 'choice', choice: 'yes', probabilities: { yes: 0.99 } } };
    const w = world([JSON.stringify({ panel_do: { do: 'save', which: [3] } })]);
    w.deps.ask = async (_, tag) => (tag === 'live-confirm' ? yes : null);
    const kept = await handleUtterance(heard('save this', { panels: NOTES, pending }), w.deps);
    assert.deepEqual([kept.route, kept.panel_do], ['done', { do: 'save', ids: ['p3'] }]);
    assert.equal((await handleUtterance(heard('yes', { panels: NOTES, pending }), w.deps)).route, 'open_work');
  });

  it('tells the planner how to choose between a note and the app behind', async () => {
    const w = world([close]);
    await handleUtterance(heard('close it', { panels: NOTES }), w.deps);
    assert.match(w.turns[0], /means a note when one is open .* it means the app behind when/);
    // The listener passes some talk with these verbs; without this the real planner saved the note for it.
    assert.match(w.turns[0], /Do one of these only for an instruction to you/);
    assert.match(w.turns[0], /get \{"ignore": true\}/);
  });

  it('talk in the room that only sounds like a note command closes nothing; a quiet real command still arrives', async () => {
    const at = (meant: number): LiveAnswers => ({ who: { type: 'choice', choice: 'ignore', probabilities: { ignore: 0.9 } }, meant: { type: 'noul', noul: meant }, money: { type: 'noul', noul: 0 } });
    const room = world([close], {}, at(0.2));
    // These words are read as said of a note, so only how little they were meant keeps them off it.
    assert.equal(aboutNotes('close it', NOTES), true);
    const r = await handleUtterance(heard('close it', { panels: NOTES }), room.deps);
    assert.deepEqual([r.route, r.panel_do, room.turns.length], ['ignore', undefined, 0]);
    // The real sorter gives "put that away" 0.27 and calls it talk (measured 27 Dec 2026).
    const w = world([close], {}, at(0.27));
    assert.deepEqual((await handleUtterance(heard('put that away', { panels: NOTES, media: true }), w.deps)).panel_do, { do: 'close', ids: ['p3', 'p4'] });
  });

  it('a note asked for in a piece that a newer one overtook comes once, and is not remembered twice', async () => {
    const note = say('Here.', { panel: { title: 'Cabs', text: 'Uber 240, Ola 265' } });
    const told: string[] = [];
    const w = world([], { master: { tell: (_, line) => { told.push(line); }, decide: async () => ({ do: 'plan', text: '', brief: '', then: [], why: '', by: 'claude', ms: 1 }) } });
    let release: () => void = () => undefined;
    let calls = 0;
    w.deps.think = async (parts) => {
      w.turns.push(parts.turn);
      if (++calls === 1) await new Promise<void>((done) => { release = done; });
      return { text: note, by: 'model' };
    };
    const session = fresh();
    const first = handleUtterance(heard('write down the cab prices', { session, seq: 1, since: 1, panels: [] }), w.deps);
    while (calls === 0) await new Promise((done) => setTimeout(done, 5));
    const second = await handleUtterance(heard('for the airport', { session, seq: 2, since: 1, panels: [] }), w.deps);
    release();
    const dropped = await first;
    assert.deepEqual([dropped.route, dropped.panel], ['ignore', undefined]);
    assert.equal(second.panel?.title, 'Cabs');
    await handleUtterance(heard('thanks', { session, seq: 3, since: 3, panels: [] }), w.deps);
    assert.equal(w.turns.at(-1)!.split('Note on the screen, "Cabs"').length - 1, 1, w.turns.at(-1));
  });

  it('the note of a finished job and of the next request both arrive', async () => {
    const note = (title: string, text: string) => say('Here.', { panel: { title, text } });
    const w = world([say('Right.'), note('First', 'first answer'), note('Second', 'second answer')],
      { master: { tell: () => undefined, decide: async () => ({ do: 'plan', text: '', brief: '', then: ['also list the second'], why: '', by: 'claude', ms: 1 }) } });
    const session = fresh();
    await handleUtterance(heard('list the first and also the second', { session, panels: [] }), w.deps);
    const r = await handleStep({ session, heard: 'x', job: { goal: 'list the first', steps: ['Tap x'], values: {}, notes: {}, plain: [] }, status: 'failed', why: 'no', done: [], frontApp: 'WhatsApp', screen: 'x', apps: APPS, panels: [] }, w.deps);
    assert.deepEqual(r.panel, { title: 'First', text: 'first answer\n\n**Second**\n\nsecond answer' });
  });
});

describe('floating notes: what must not get through', () => {
  const hide = (text: string): string => text.replace(/(\bpin\b[^\d]{0,24}?)\d{3,}/gi, '$1****');

  it('a PIN split between a column head and its cell, and a written password', () => {
    const table = parsePanel({ title: 'Cards', table: { head: ['Card', 'ATM PIN'], rows: [['Travel', '4821']] } }, hide)!;
    assert.ok(!panelSays(table).includes('4821') && !table.svg!.includes('4821'));
    const rows = parsePanel({ title: 'Cards', table: { head: ['What', 'Value'], rows: [['ATM PIN', '4821']] } }, hide)!;
    assert.ok(!rows.svg!.includes('4821'));
    assert.equal(parsePanel({ title: 'Wifi', text: 'Wifi password: mango7\nName: home' }, hide)!.text, 'Wifi password: ****\nName: home');
  });

  it('a password written with marks, a dash or in a password column, and what is masked stays as it is', () => {
    const text = (raw: string) => parsePanel({ text: raw }, hideSecrets)!.text;
    for (const raw of ['Password: mango7x', '**Password:** mango7x', '**Password**: mango7x', 'Password: **mango7x**', '**Wifi password:** mango7x', 'Wifi password - mango7x', 'Password — mango7x',
      'pwd: mango7x', 'password (wifi): mango7x', 'Wifi key: mango7x', '__Password__: mango7x', 'पासवर्ड: mango7x']) assert.doesNotMatch(text(raw), /mango7x/, raw);
    for (const raw of ['To change your Wi-Fi password:\n1. Open the router page\n2. Choose Wireless', 'Tips for a strong password:\n- Use 12 characters']) assert.equal(text(raw), raw);
    assert.doesNotMatch(text('Password:\n  mango7x\nKeep it safe'), /mango7x/);
    assert.equal(text('Password:\nmango7x (both bands)'), 'Password:\n**** (both bands)');
    assert.equal(text('Password:\nmango7x, then restart'), 'Password:\n****, then restart');
    assert.equal(text('Password:\nmango and then restart'), 'Password:\nmango and then restart');
    for (const raw of ['Password: **** and then restart', 'Your password - change it often', 'Use a password-manager: it helps']) assert.equal(text(raw), raw);
    for (const table of [{ head: ['Network', 'Password'], rows: [['Home', 'mango7x']] }, { head: ['Item', 'Value'], rows: [['Password', 'mango7x']] }]) {
      const made = parsePanel({ title: 'Home', table }, hideSecrets)!;
      assert.doesNotMatch(made.svg! + panelSays(made), /mango7x/);
    }
  });

  it('bounds sizes written in a style or on the drawing itself, and still draws the tallest table it lays out', () => {
    const made = cleanSvg('<svg viewBox="0 0 10 10" font-size="1e300"><line x1="0" y1="0" x2="5" y2="5" style="stroke:red;stroke-width:1e300"/></svg>')!;
    assert.doesNotMatch(made.svg, /1e300/);
    // A long run of spaces took a minute to trim.
    const began = Date.now();
    parsePanel({ text: 'a' + ' '.repeat(100_000) + 'b' }, hideSecrets);
    assert.ok(Date.now() - began < 2_000, String(Date.now() - began));
    assert.match(made.svg, /style="stroke:red"/);
    const cell = 'क्ष'.repeat(80);
    const tallest = pictureOf({ table: { head: Array(5).fill('क्ष'.repeat(40)), rows: Array.from({ length: 12 }, () => Array(5).fill(cell)) } });
    assert.ok(tallest, 'drawn');
    // Taller than the app's shape allows: drawn, and given the narrowest shape the app takes.
    assert.ok(Number(/viewBox="0 0 360 (\d+)"/.exec(tallest.svg)![1]) > 7_200);
    assert.equal(tallest.ratio, 0.05);
  });

  it('a note cannot open a frame of its own in the inbox card, and keeps every word', () => {
    const body = cardBody({ id: 'p1', title: 'T', text: 'x\n:::raw-html\n<script>1</script>\n:::\n:::img a.png' });
    assert.doesNotMatch(body, /^:::/m);
    assert.ok(body.includes(':::raw-html\n<script>1</script>'));
    // Nor by the words of its picture, which keep their lines: the card's own frame stays the only one.
    const drawn = cardBody({ id: 'p1', title: 'T', text: '', picture: { svg: '<svg viewBox="0 0 10 10"></svg>', ratio: 1, words: 'a\n:::raw-html\n<script>2</script>\n:::' } });
    assert.equal(drawn.match(/^:::/gm)?.length, 2, drawn);
  });

  it('a drawing with no shape to give a note, or sizes that stall the painting', () => {
    for (const box of ['0 0 1e308 1e-320', '0 0 1 100000000', '0 0 1000 1']) assert.equal(cleanSvg('<svg viewBox="' + box + '"><rect/></svg>'), null, box);
    const made = cleanSvg('<svg viewBox="0 0 9 9"><filter id="f"><feGaussianBlur stdDeviation="1e9"/></filter><rect stroke-width="1e300" r="2"/></svg>')!;
    assert.doesNotMatch(made.svg, /1e9|1e300/);
    assert.match(made.svg, /<rect r="2"\/>/);
  });

  it('keeps every bar whose amount is written with its currency', () => {
    assert.equal(pictureOf({ bars: { rows: [{ label: 'a', value: '₹1,200' }, { label: 'b', value: 'Rs 900' }] } })!.words.replace(/\n/g, ' '), '- a: 1200 - b: 900');
  });
});

describe('floating notes: what the assistant brings back', () => {
  it('comes as a note, masked, and the question stays', async () => {
    const w = world([JSON.stringify({ computer: true, why: 'long' })], { outcome: async () => ({ state: 'done', conversation: 'vi-1', text: 'Done.', more: 'Flights:\n- Indigo 6am\nThe wifi password is mango' }) });
    const session = fresh();
    await handleUtterance(heard('ask my assistant to find flights', { session }), w.deps);
    const r = await news(session, w.deps, false, '', []);
    assert.equal(r.panel?.title, 'Find flights');
    assert.equal(r.panel?.text, 'Flights:\n- Indigo 6am\nThe wifi password is ****');
    assert.match(r.show, /Shall I take you there\?$/);
  });
});

describe('floating notes: saving', () => {
  const made: Array<Parameters<LiveCard>[0]> = [];
  const card: LiveCard = async (one) => { made.push(one); await new Promise((done) => setTimeout(done, 5)); return { task: 'vi-' + made.length, conversation: one.origin ? 'vi-root' : 'vi-root' }; };
  const note = (id: string) => ({ id, title: 'T ' + id, text: 'words of ' + id });

  it('one card for one note, one conversation for one session, also when two are saved at once', async () => {
    made.length = 0;
    const session = fresh();
    const [a, b, again] = await Promise.all([keepPanel(session, note('p1'), card, 0), keepPanel(session, note('p2'), card, 0), keepPanel(session, note('p1'), card, 0)]);
    assert.deepEqual([a, b, again], [1, 2, 3].map(() => ({ ok: true, conversation: 'vi-root' })));
    assert.deepEqual(made.map((one) => [one.key, one.origin]), [['live-note:' + session + ':p1', undefined], ['live-note:' + session + ':p2', 'vi-1']]);
    assert.equal(made[0].title, made[1].title);
    assert.equal(made[0].body, '### T p1\n\nwords of p1');
  });

  it('says no when the card is not made or takes too long, and may be asked again', async () => {
    const session = fresh();
    let tries = 0;
    const flaky: LiveCard = async () => { if (++tries === 1) return null; if (tries === 2) throw new Error('disk'); return { task: 'vi-9', conversation: 'vi-9' }; };
    assert.deepEqual(await keepPanel(session, note('p1'), flaky, 0), { ok: false });
    assert.deepEqual(await keepPanel(session, note('p1'), flaky, 0), { ok: false });
    assert.deepEqual(await keepPanel(session, note('p1'), flaky, 0), { ok: true, conversation: 'vi-9' });
    let finish: () => void = () => undefined;
    let asked = 0;
    const slow: LiveCard = () => { asked++; return new Promise((done) => { finish = () => done({ task: 'vi-s', conversation: 'vi-s' }); }); };
    const late = fresh();
    assert.deepEqual(await keepPanel(late, note('p1'), slow, 0, 10), { ok: false });
    finish();
    assert.deepEqual(await keepPanel(late, note('p1'), slow, 0, 10), { ok: true, conversation: 'vi-s' });
    assert.equal(asked, 1);
  });

  it("a kept chart's words keep their lines, one for each box, bar or row", () => {
    const words = (raw: Record<string, unknown>): string[] => {
      const panel = parsePanel({ title: 'T', ...raw }, hideSecrets)!;
      // As the route does with what the app sends back.
      const picture = cleanSvg(panel.svg)!;
      return cardBody({ id: 'p1', title: panel.title, text: panel.text, picture }).split(/\n:::\n\n/)[1].split('\n');
    };
    assert.deepEqual(words({ table: { head: ['City', 'Fare'], rows: [['Pune', '1200'], ['Delhi', '4500']] } }), ['City | Fare', 'Pune | 1200', 'Delhi | 4500']);
    assert.deepEqual(words({ bars: { unit: 'Rs', rows: [{ label: 'Uber', value: 300 }, { label: 'Ola', value: 250 }] } }), ['- Uber: 300 Rs', '- Ola: 250 Rs']);
    assert.deepEqual(words({ flow: { nodes: [{ id: 'a', text: 'Apply', kind: 'start' }, { id: 'b', text: 'Pay' }], links: [{ from: 'a', to: 'b' }] } }), ['- Apply', '- Pay', 'Apply -> Pay']);
  });

  it('a kept picture stands in the card on a dark ground, with its words', () => {
    const picture = pictureOf({ bars: { unit: 'rs', rows: [{ label: 'Rapido', value: 190 }] } })!;
    const body = cardBody({ id: 'p1', title: 'Cabs', text: '', picture });
    assert.match(body, /^### Cabs\n\n:::raw-html\n\n<svg width="100%" [^\n]*fill="#0B1220"[^\n]*<\/svg>\n\n:::\n\n- Rapido: 190 rs$/);
  });
});

function apart(layout: FlowLayout): void {
  const { boxes, arrows, width, height } = layout;
  for (const [i, a] of boxes.entries()) {
    assert.ok(a.x >= 0 && a.x + a.w <= width && a.y >= 0 && a.y + a.h <= height, 'inside');
    assert.ok(a.size >= 12);
    for (const line of a.lines) assert.ok(textWidth(line, a.size) <= a.w - 10, line);
    for (const b of boxes.slice(i + 1)) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, a.id + ' on ' + b.id);
  }
  for (const arrow of arrows) {
    const from = boxes.find((box) => box.id === arrow.from)!;
    const to = boxes.find((box) => box.id === arrow.to)!;
    const [sx, sy] = arrow.points[0];
    const [tx, ty] = arrow.points[arrow.points.length - 1];
    assert.ok(Math.abs(sy - (from.y + from.h)) < 0.2 && sx >= from.x && sx <= from.x + from.w, 'leaves ' + arrow.from);
    assert.ok(Math.abs(ty - to.y) < 0.2 && tx >= to.x && tx <= to.x + to.w, 'ends on ' + arrow.to);
    for (let i = 1; i < arrow.points.length; i++) {
      const [[x1, y1], [x2, y2]] = [arrow.points[i - 1], arrow.points[i]];
      assert.ok(x1 === x2 || y1 === y2, 'straight');
      for (const box of boxes) {
        const through = Math.max(x1, x2) > box.x + 0.2 && Math.min(x1, x2) < box.x + box.w - 0.2 && Math.max(y1, y2) > box.y + 0.2 && Math.min(y1, y2) < box.y + box.h - 0.2;
        assert.ok(!through, arrow.from + ' -> ' + arrow.to + ' crosses ' + box.id);
      }
    }
  }
}

describe('floating notes: pictures', () => {
  const link = (from: string, to: string, text = '') => ({ from, to, text });

  it('lays out a flow with a choice and a loop, and drops a link to nothing', () => {
    const flow = { nodes: ['Start', 'Is the water hot?', 'Heat it', 'Add tea', 'Drink'].map((text, i) => ({ id: 'n' + i, text, kind: i === 0 ? 'start' : i === 1 ? 'choice' : 'step' })),
      links: [link('n0', 'n1'), link('n1', 'n2', 'No'), link('n1', 'n3', 'Yes'), link('n2', 'n1'), link('n3', 'n4'), link('n0', 'n4'), link('n4', 'zz')] };
    const layout = flowLayout(flow)!;
    assert.equal(layout.arrows.length, 6);
    apart(layout);
    const picture = pictureOf({ flow })!;
    assert.match(picture.svg, />No<\/text>/);
    assert.match(picture.words, /Is the water hot\? -> Add tea \(Yes\)/);
  });

  it('16 nodes with long labels, in a chain and all from one', () => {
    const nodes = Array.from({ length: 18 }, (_, i) => ({ id: 'n' + i, text: 'A rather long label number ' + i + ' that has to wrap over several lines of a box' }));
    for (const links of [nodes.slice(1, 16).map((n, i) => link('n' + i, n.id, 'then')), nodes.slice(1, 16).map((n) => link('n0', n.id, 'or'))]) {
      const layout = flowLayout({ nodes, links: [...links, link('n15', 'n0', 'again'), link('n3', 'n3')] })!;
      assert.equal(layout.boxes.length, 16);
      apart(layout);
      assert.ok(pictureOf({ flow: { nodes, links } })!.svg.length <= 60_000);
    }
  });

  it('takes out everything that could run or reach outside', () => {
    const made = cleanSvg('<?xml version="1.0"?><svg viewBox="0 0 10 20" onload="x()" width="9"><script>alert(1)</script><style>@import "http://a.b/c.css";</style>'
      + '<foreignObject><body onclick="y()">hi</body></foreignObject><image href="http://a.b/c.png"/><a xlink:href="https://a.b"><rect/></a><use href="data:image/svg+xml,x"/>'
      + '<rect x="1" onclick="z()" fill="url(http://a.b/c)" stroke="url(#g)" style="fill:url(//a.b);stroke-width:2;background:red;mask:u\\72l(x)"/>'
      + '<circle r="1" fill="u&#114;l(https://a.b)" filter="url(data:x)"/><text x="1">a &amp; &lt;b&gt;</text><animate attributeName="href"/></svg>')!;
    assert.doesNotMatch(made.svg, /script|alert|@import|foreignObject|image|href|onload|onclick|data:|https?:\/\/a|\/\/a\.b|background|animate /);
    assert.match(made.svg, /<rect x="1" stroke="url\(#g\)" style="stroke-width:2"\/><circle r="1"\/>/);
    assert.match(made.svg, />a &amp; &lt;b&gt;<\/text>/);
    assert.equal(made.ratio, 0.5);
    assert.deepEqual(cleanSvg(made.svg)!.svg, made.svg);
    for (const broken of ['<svg viewBox="0 0 1 1"><g></svg>', '<svg><rect/></svg>', '<!DOCTYPE svg [<!ENTITY a "b">]><svg viewBox="0 0 1 1"/>', '<svg viewBox="0 0 1 1">&a;</svg>', 'text', '<svg viewBox="0 0 1 1"><rect x=1/></svg>']) {
      assert.equal(cleanSvg(broken), null, broken);
    }
    assert.equal(pictureOf({ svg: '<svg viewBox="0 0 1 1">' + ' '.repeat(12_001) + '</svg>' }), null);
  });

  it('a broken drawing keeps the words; a drawing alone may be bare', async () => {
    const kept = parseThought(say('Here.', { panel: { title: 'T', text: 'words', svg: '<svg><g>' } }), 'x', APPS, false, [])!;
    assert.deepEqual(kept.panel, { title: 'T', text: 'words' });
    const bare = parseThought(say('Here.', { panel: { title: 'T', svg: '<svg viewBox="0 0 4 2"><path d="M0 0L4 2"/></svg>', bare: true } }), 'x', APPS, false, [])!;
    assert.deepEqual([bare.panel!.bare, bare.panel!.ratio, bare.panel!.text], [true, 2, '']);
  });

  it('a table of five long columns becomes a block for each row', () => {
    const head = ['Name', 'Description', 'Where it is', 'What it costs', 'Remarks'];
    const rows = [head.map((h) => h + ' with a great many words that would never fit a narrow column on a phone screen')];
    assert.equal(tableLayout({ head, rows })!.widths, undefined);
    const small = tableLayout({ head: ['Cab', 'Price'], rows: [['Uber', '240'], ['Ola', '265']] })!;
    assert.ok(small.widths && Math.abs(small.widths.reduce((a, b) => a + b, 0) - 352) < 0.5);
    assert.ok(pictureOf({ table: { head, rows } })!.words.includes('Remarks'));
  });

  it('wraps Hindi and Gujarati without cutting a cluster', () => {
    const clusters = (text: string) => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map((one) => one.segment);
    for (const word of ['क्षत्रियस्वास्थ्यसंस्थानविद्यालय', 'વિદ્યાર્થીઓનીપ્રવૃત્તિઓસ્વાસ્થ્ય']) {
      const lines = wrap(word, 60, 14);
      assert.ok(lines.length > 1);
      assert.deepEqual(lines.flatMap(clusters), clusters(word));
      for (const line of lines) assert.ok(textWidth(line, 14) <= 60);
    }
  });
});

describe('floating notes: a reply fetched later keeps its note', () => {
  const post = async (path: string, body: unknown, deps: LiveDeps) => (await handleVoiceLiveRoute({ body: Buffer.from(JSON.stringify(body)) } as unknown as Parameters<typeof handleVoiceLiveRoute>[0], 'POST', ['voice-live', path], 'operator', deps)).body as Record<string, unknown>;
  const jev: LiveAnswers = { who: { type: 'choice', choice: 'planner', probabilities: { planner: 0.95 } }, meant: { type: 'noul', noul: 0.95 } };
  const slow: LiveDeps['think'] = async (parts) => {
    parts.onText?.('{"note":"Working on it","panel":{"title":"Cabs","text":"');
    await new Promise((done) => setTimeout(done, 30));
    return { text: say(LONG), by: 'model' };
  };

  it('from "answer", for words and for the ticket of a step', async () => {
    const deps = world([], { think: slow }, jev).deps;
    const session = fresh();
    const common = { session, apps: APPS, screen: 'x', front_app: 'Home screen', panels: true, panels_open: [] };
    const first = await post('utterance', { ...common, seq: 1, text: 'which cab is cheapest' }, deps);
    assert.equal(first.route, 'thinking');
    let got = first;
    while (got.route === 'thinking') got = await post('answer', { session, seq: 1, had: String(got.show) }, deps);
    assert.equal((got.panel as { text: string }).text, LONG);
    let step = await post('step', { ...common, waits: true, job: { goal: 'find cabs', steps: ['Tap x'] }, status: 'failed', why: 'no', done: [] }, deps);
    assert.equal(step.route, 'thinking');
    const ticket = step.ticket;
    while (step.route === 'thinking') step = await post('answer', { session, ticket, had: String(step.show) }, deps);
    assert.equal((step.panel as { text: string }).text, LONG);
  });
});

describe('floating notes: through the route, to a real card', () => {
  const home = mkdtempSync(join(tmpdir(), 'live-panels-'));
  const post = async (path: string, body: unknown, deps: LiveDeps) => (await handleVoiceLiveRoute({ body: Buffer.from(JSON.stringify(body)) } as unknown as Parameters<typeof handleVoiceLiveRoute>[0], 'POST', ['voice-live', path], 'operator', deps)).body as Record<string, unknown>;

  it('an app that does not say it has notes gets none, also when it lists some', async () => {
    const w = world([say(LONG, { panel: { title: 'Cabs', text: 'x' }, panel_do: { do: 'close', which: 'all' } })]);
    const reply = await post('utterance', { session: fresh(), text: 'which cab is cheapest', apps: APPS, screen: 'x', front_app: 'Home screen', panels_open: NOTES }, w.deps);
    assert.equal(reply.show, LONG, JSON.stringify(reply));
    assert.deepEqual(['panel', 'panel_do', 'panel_dos'].filter((name) => name in reply), []);
    assert.ok(!w.turns[0].includes(PANEL_MARK));
  });

  it('a drawing sent back to be kept is cleaned again: the phone may send anything', async () => {
    const cards: string[] = [];
    const svg = '<svg viewBox="0 0 10 10"><script>steal()</script><a href="https://evil.example"><rect width="1" height="1"/></a><rect width="2" height="2" onload="steal()" style="fill:url(https://evil.example/x)"/></svg>';
    await post('keep', { session: fresh(), id: 'p1', title: 'T', text: 'words', svg, ratio: 1 }, { ...world().deps, card: async (card) => { cards.push(card.body); return { task: 't', conversation: 'vi-k' }; } });
    assert.equal(cards.length, 1);
    assert.doesNotMatch(cards[0], /steal|evil|onload/);
  });

  it('heard, answered on a note, saved twice and once more: one conversation, one card for each note', async () => {
    const db = openLedger(join(home, 'voice-inbox', 'ledger.sqlite'));
    const tenant = upsertTenant(db, { telegramUserId: 4242, telegramChatId: 4242 }).tenant_id;
    db.prepare("UPDATE tenants SET role = 'operator' WHERE tenant_id = ?").run(tenant);
    const was = process.env.PA_VOICE_INBOX_TENANT;
    process.env.PA_VOICE_INBOX_TENANT = tenant;
    try {
      const real = defaultLiveDeps(join(home, 'voice-inbox', 'live-mode'), { toAssistant: async () => false }, undefined, { ask: (async () => null) as never, start: async () => undefined });
      const w = world([say('Here are the prices.', { panel: { title: 'Cab prices', text: '- Rapido 190\n- Uber 240' } })]);
      const deps: LiveDeps = { ...w.deps, card: real.card };
      const session = fresh();
      const reply = await post('utterance', { session, text: 'note the cab prices', apps: APPS, screen: 'x', front_app: 'Home screen', panels: true, panels_open: [{ id: 'bad', title: 'x' }] }, deps) as unknown as LiveReply;
      const first = { session, id: 'p1', title: reply.panel!.title, text: reply.panel!.text };
      const kept = await post('keep', first, deps);
      assert.equal(kept.ok, true, JSON.stringify(w.logged));
      assert.deepEqual(await post('keep', first, deps), kept);
      const way = pictureOf({ flow: { nodes: [{ id: 'a', text: 'Home' }, { id: 'b', text: 'Airport' }], links: [{ from: 'a', to: 'b' }] } })!;
      assert.deepEqual(await post('keep', { session, id: 'p2', title: 'The way', text: '', svg: way.svg, ratio: way.ratio }, deps), kept);
      const rows = db.prepare("SELECT task_id, conversation_id, result_summary, skill, state FROM tasks ORDER BY rowid").all() as Array<Record<string, string>>;
      assert.equal(rows.length, 2);
      assert.deepEqual(rows.map((row) => [row.conversation_id, row.skill, row.state]), rows.map(() => [kept.conversation, 'live-notes', 'done']));
      assert.equal(rows[0].result_summary, '### Cab prices\n\n- Rapido 190\n- Uber 240');
      assert.match(rows[1].result_summary, /:::raw-html/);
      // Words that a completion's gates would refuse are a note like any other, and arrive whole.
      const wall = 'I will follow up and send the link below. This duplicate is already covered and closed out. '.repeat(40).trim() + '\n:::raw-html\n<script>x</script>';
      assert.equal((await post('keep', { session, id: 'p4', title: ':::raw-html', text: wall }, deps)).ok, true, JSON.stringify(w.logged));
      const last = db.prepare("SELECT result_summary FROM tasks ORDER BY rowid DESC LIMIT 1").get() as { result_summary: string };
      assert.equal(last.result_summary, '### :::raw-html\n\n' + wall.replace('\n:::', '\n :::'));
      const title = db.prepare('SELECT title FROM conversation_meta WHERE conversation_id = ?').get(kept.conversation) as { title: string };
      assert.match(title.title, /^Live mode notes, \d+ \w+, \d\d:\d\d$/);
      // Forgotten by a restart, the same note still finds its card: the writer refuses a second one and names the first.
      assert.deepEqual(await real.card!({ title: title.title, short: 's', body: 'other', key: 'live-note:' + session + ':p1' }), { task: rows[0].task_id, conversation: rows[0].task_id });
      assert.deepEqual(await post('keep', { session, id: 'p3', title: 'T' }, deps), { ok: false, error: 'nothing to keep' });
      assert.doesNotMatch(execFileSync('ls', [join(home, 'voice-inbox', 'live-mode')], { encoding: 'utf8' }), /keep-/);
    } finally {
      if (was === undefined) delete process.env.PA_VOICE_INBOX_TENANT;
      else process.env.PA_VOICE_INBOX_TENANT = was;
      db.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('floating notes: more than one thing to a note in one breath', () => {
  const read = (raw: unknown) => parseThought(JSON.stringify(raw), 'x', APPS, false, NOTES)!;
  const said = (raw: unknown) => { const t = read(raw); return t.do === 'say' ? t.text : ''; };
  const show4 = { do: 'show', which: [4] }, save4 = { do: 'save', which: [4] };

  it('a list is done in order, up to four, and the first is still sent alone for an older app', () => {
    const t = read({ panel_do: [show4, save4] });
    assert.deepEqual(t.panelDos, [{ do: 'show', ids: ['p4'] }, { do: 'save', ids: ['p4'] }]);
    assert.deepEqual(t.panelDo, { do: 'show', ids: ['p4'] });
    assert.equal(read({ panel_do: [show4, save4, show4, save4, show4] }).panelDos!.length, 4);
    assert.deepEqual(read({ panel_do: [{ do: 'close', which: [9] }, save4] }).panelDos, [{ do: 'save', ids: ['p4'] }]);
  });

  it('the reply the app reads is the one in the file the app test reads', async () => {
    const w = world([say("Here's your Goa packing list, saving it now.", { panel_do: [show4, save4] })]);
    const r = await handleUtterance(heard('bring back the packing list and save it', { panels: NOTES }), w.deps);
    const want = JSON.parse(readFileSync(new URL('../../android/test/fixtures/panel-dos-reply.json', import.meta.url), 'utf8'));
    assert.deepEqual({ show: r.show, panel_do: r.panel_do, panel_dos: r.panel_dos }, want);
    assert.match(w.turns[0], /or a list of up to 4 of these/);
    assert.match(w.turns[0], /Never say that a note is saved or closed unless/);
  });

  it('says nothing is saved or closed that the reply does not do', () => {
    assert.equal(said({ say: "Here's your Goa packing list, saving it now.", panel_do: show4 }), 'Here the note');
    assert.equal(said({ say: 'I have closed it.', panel_do: show4 }), 'Here the note');
    assert.equal(said({ say: 'Saved it for you.', panel: { title: 'Cabs', text: 'x' } }), 'It is on your screen: Cabs');
    assert.equal(said({ say: 'Closing it.', panel_do: { do: 'close', which: [9] } }), 'I have no note like that on the screen.');
    for (const [text, more] of [['Here it is. Shall I save it?', show4], ['Here it is, not saved yet.', show4], ['It is already saved.', show4], ['Some saving tips for you.', show4], ['Closing it.', { do: 'close', which: [3] }]] as const) {
      assert.equal(said({ say: text, panel_do: more }), text, text);
    }
  });

  it('a claim is one also without "I" and in the past of the passive', () => {
    for (const say of ['Saved your Goa packing list.', 'Closed the note.', 'Your list has been saved.', 'Both notes have been closed.']) assert.equal(claimsUndone(say, []), true, say);
    for (const say of ['Saved your Goa packing list.', 'Your list has been saved.']) assert.equal(claimsUndone(say, [{ do: 'save', ids: ['p3'] }]), false, say);
    for (const say of ['Closed the shop early.', 'The road has been closed.', 'Saved your place in the queue.']) assert.equal(claimsUndone(say, []), false, say);
  });

  it('other things that are closed or saved are not claims about a note', () => {
    for (const text of ['The bank is closed today.', 'I saved you 200 rupees.', 'It is closed on Sundays.', 'No, it is closed.', 'Closed on Sundays, open Monday.', "I'll save you the trouble.", 'Closing time is 9.']) {
      assert.equal(said({ say: text, panel: { title: 'Hours', text: 'x' } }), text, text);
    }
    for (const text of ['Saving now.', 'I saved the packing list.', 'The note is closed.', "I'll save it.", 'Saved.']) {
      assert.equal(said({ say: text, panel: { title: 'Hours', text: 'x' } }), 'It is on your screen: Hours', text);
    }
  });

  it('a note to be closed and saved is saved first, or the app has no note left to save', () => {
    const open = [{ id: 'p3', title: 'Cabs', state: 'open' as const, saved: false }, { id: 'p4', title: 'Bags', state: 'open' as const, saved: false }];
    const close = { do: 'close' as const, ids: ['p3'] }, save = { do: 'save' as const, ids: ['p3'] };
    assert.deepEqual(parsePanelDos([{ do: 'close', which: [3] }, { do: 'save', which: [3] }], open), [save, close]);
    assert.deepEqual(joinDos([close], [save]), [save, close]);
    // Of another note, the order asked for stays.
    assert.deepEqual(joinDos([close], [{ do: 'save', ids: ['p4'] }]), [close, { do: 'save', ids: ['p4'] }]);
  });

  it('two replies in one are done one after the other', () => {
    const a = { do: 'close' as const, ids: ['p3'] }, b = { do: 'save' as const, ids: ['p4'] };
    assert.deepEqual(joinDos([a], [b]), [a, b]);
    assert.deepEqual(joinDos([a], [{ do: 'close', ids: ['p4'] }]), [{ do: 'close', ids: ['p3', 'p4'] }]);
    assert.equal(joinDos([a, b, a, b], [a]).length, 4);
    assert.deepEqual(joinDos(undefined, undefined), []);
  });
});

describe('floating notes: a note saved or made small in the reply that makes it', () => {
  const panel = { title: 'Goa packing list', text: '- Sunscreen\n- Swimwear' };
  const read = (raw: unknown, open = NOTES) => parseThought(JSON.stringify(raw), 'x', APPS, false, open)!;
  const dos = (raw: unknown, open = NOTES) => read(raw, open).panelDos;

  it('"new" is the note of the same reply: to save or make small, never without a note', () => {
    for (const what of ['save', 'small']) {
      assert.deepEqual(dos({ panel, panel_do: { do: what, which: ['new'] } }, []), [{ do: what, ids: ['new'] }], what);
      assert.deepEqual(dos({ panel, panel_do: { do: what, ids: 'new' } }), [{ do: what, ids: ['new'] }], what);
      assert.equal(dos({ say: 'x', panel_do: { do: what, which: ['new'] } }), undefined, what);
      assert.equal(dos({ panel: { title: 'empty' }, say: 'x', panel_do: { do: what, which: ['new'] } }), undefined, what);
    }
    for (const what of ['close', 'show']) assert.equal(dos({ panel, panel_do: { do: what, which: ['new'] } }), undefined, what);
    assert.deepEqual(dos({ panel, panel_do: { do: 'save', which: [4, 'new'] } }), [{ do: 'save', ids: ['p4', 'new'] }]);
    assert.deepEqual(dos({ panel, panel_do: [{ do: 'close', which: 'all' }, { do: 'save', which: ['new'] }] }), [{ do: 'close', ids: ['p3', 'p4'] }, { do: 'save', ids: ['new'] }]);
  });

  it('a claim to have saved it is then true; without the note it is not said, and the answer is not lost', () => {
    const said = (raw: unknown) => { const t = read(raw, []); return t.do === 'say' ? t.text : ''; };
    const words = 'Here is your Goa packing list, saving it now.';
    assert.equal(said({ say: words, panel, panel_do: { do: 'save', which: ['new'] } }), words);
    assert.equal(said({ say: 'Saving it now.', panel_do: { do: 'save', which: ['new'] } }), 'I have no note like that on the screen.');
    assert.equal(said({ say: 'Take sunscreen and swimwear. Saving it now.', panel_do: { do: 'save', which: ['new'] } }), 'Take sunscreen and swimwear.');
  });

  it('the reply the app reads is the one in the file the app test reads, and the planner is told how', async () => {
    const w = world([say("Here's your Goa packing list, saving it now.", { panel, panel_do: { do: 'save', which: ['new'] } })]);
    const r = await handleUtterance(heard('make a packing list for Goa and save it', { panels: [] }), w.deps);
    const want = JSON.parse(readFileSync(new URL('../../android/test/fixtures/panel-new-reply.json', import.meta.url), 'utf8'));
    assert.deepEqual({ show: r.show, panel: r.panel, panel_do: r.panel_do, panel_dos: r.panel_dos }, want);
    assert.match(w.turns[0], /"which": \["new"\]/);
    assert.ok(!TALK_STABLE.includes('"new"'));
  });

  it('two replies joined into one note keep the save, whichever of them asked for it', async () => {
    const note = (title: string, text: string, save: boolean) => say('Here.', { panel: { title, text }, ...(save ? { panel_do: { do: 'save', which: ['new'] } } : {}) });
    for (const [first, second] of [[true, false], [false, true], [true, true]]) {
      const w = world([say('Right.'), note('First', 'first answer', first), note('Second', 'second answer', second)],
        { master: { tell: () => undefined, decide: async () => ({ do: 'plan', text: '', brief: '', then: ['also list the second'], why: '', by: 'claude', ms: 1 }) } });
      const session = fresh();
      await handleUtterance(heard('list the first and also the second', { session, panels: [] }), w.deps);
      const r = await handleStep({ session, heard: 'x', job: { goal: 'list the first', steps: ['Tap x'], values: {}, notes: {}, plain: [] }, status: 'failed', why: 'no', done: [], frontApp: 'WhatsApp', screen: 'x', apps: APPS, panels: [] }, w.deps);
      assert.match(r.panel!.text, /first answer[\s\S]*second answer/, first + ' ' + second);
      assert.deepEqual(r.panel_dos, [{ do: 'save', ids: ['new'] }], first + ' ' + second);
    }
  });
});

describe('floating notes: what the real planner got wrong on 27 Dec', () => {
  it('a title is not "Tell them ...", the words the planner gives a request in', () => {
    assert.equal(titleOf('Tell them the weather in Goa now and tomorrow'), 'The weather in Goa now and tomorrow');
    assert.equal(titleOf('Show the person three cabs'), 'Three cabs');
    assert.equal(titleOf('Tell Asha I am late'), 'Tell Asha I am late');
  });

  it('"close them all" on the home screen is the notes, also when all of them are small', async () => {
    const w = world([say('Closing it.', { panel_do: { do: 'close', which: 'all' } })]);
    await handleUtterance(heard('close them all', { panels: [NOTES[1]] }), w.deps);
    assert.match(w.turns[0], /on the home screen there is nothing behind to close/);
  });
});

describe('note title comes from the question when a job runs', () => {
  it('a long answer to a question asked during a job is titled by the question, not the job', async () => {
    const answer = 'I cannot zoom because the phone only lets me tap, type and swipe on the screen, and a pinch with two fingers is not one of those.';
    const w = world([], { master: { tell: () => {}, decide: async () => ({ do: 'answer', text: answer, brief: '', then: [], why: 'w', by: 'claude', ms: 1 }) } });
    const reply = await handleUtterance(heard('Why are you not able to zoom?', { panels: [], busy: true, doing: "Play today's challenge" }), w.deps);
    assert.equal(reply.route, 'busy');
    assert.match(reply.panel?.title ?? '', /zoom/i);
    assert.doesNotMatch(reply.panel?.title ?? '', /challenge/i);
    assert.equal(reply.show, 'It is on your screen: ' + reply.panel?.title);
  });
});

describe('floating notes: the weather of the place that was asked', () => {
  const at = (name: string, country_code: string, population: number, latitude: number) => ({ name, country_code, country: country_code, population, latitude, longitude: 1 });
  const GOA = [at('Genoa', 'IT', 580_097, 44), at('Goa', 'PH', 20_936, 13), at('Goá', 'ES', 0, 43), at('Goaso', 'GH', 21_798, 6)];
  const taken = async (place: string, results: unknown[], country: string): Promise<string> => {
    const urls: string[] = [];
    const fake = (async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify(String(url).includes('geocoding') ? { results } : { daily: { time: ['2026-12-27'], weather_code: [0], temperature_2m_max: [31], temperature_2m_min: [18] } }));
    }) as unknown as typeof fetch;
    const got = await weatherDigest(place, fake, Date.parse('2026-12-27T11:00:00Z'), country);
    assert.match(urls[0], /count=10/);
    return got === null ? '' : /latitude=([\d.-]+)/.exec(urls[1])![1];
  };

  it('a small town abroad or another name never answers for it', async () => {
    assert.equal(await taken('Goa', GOA, 'IN'), '');
    assert.equal(await taken('Atlantis', GOA, ''), '');
  });
  it('takes the equal name, without case and accents, at home first, then the most people', async () => {
    assert.equal(await taken('goa', GOA, ''), '13');
    assert.equal(await taken('Málaga', [at('Malaga', 'ES', 500_000, 36)], 'IN'), '36');
    assert.equal(await taken('Hyderabad', [at('Hyderabad', 'PK', 9_000_000, 25), at('Hyderabad', 'IN', 6_000_000, 17)], 'IN'), '17');
    assert.equal(await taken('Paris', [at('Paris', 'US', 25_000, 33), at('Paris', 'FR', 2_000_000, 48)], 'IN'), '48');
    assert.equal(await taken('Pune', [at('Pune', 'IN', 10, 1), at('Pune', 'IN', 3_000_000, 18)], 'IN'), '18');
  });
  it('the planner is told to name a town', () => {
    assert.match(TALK_STABLE, /"place": "<only for weather: the town, for a state or region its main town \(Panjim for Goa\)>"/);
  });
});

describe('floating notes: a stored answer shows no raw markdown', () => {
  const MD = '### Manchester United\n\n| Date | Match | UK |\n|---|---|---|\n| Sat 2 Jan | **Brighton v Man Utd** | 12:30 |';
  const PLAIN = '**Manchester United**\n\n**Date / Match / UK**\n- Sat 2 Jan, **Brighton v Man Utd**, 12:30';
  const gives = (from: string, to: string): void => assert.equal(noteLines(from), to, JSON.stringify(from));

  it('turns a heading and a table into bold lines and a list', () => gives(MD, PLAIN));

  it('takes a heading of 1 to 6 marks, without the bold already in it', () => {
    for (let n = 1; n <= 6; n++) gives('#'.repeat(n) + ' Title', '**Title**');
    gives('### **Hello** [world](https://a.example)', '**Hello world**');
    gives('#hashtag and #', '#hashtag and #');
  });

  it('knows a table by the line of dashes directly under it, with as many cells', () => {
    gives('| A | B |\n| --- | :---: |\n| 1 | 2 |', '**A / B**\n- 1, 2');
    gives('A | B\n--|--\n1 | 2\n\nafter', '**A / B**\n- 1, 2\n\nafter');
    gives('| A | | C |\n|---|---|---|\n| 1 |  | 3 |\n| | | |', '**A / C**\n- 1, –, 3');
    gives('| Bill | Due | Paid |\n|---|---|---|\n| Gas |  | 900 |', '**Bill / Due / Paid**\n- Gas, –, 900');
    gives('| a | b |\n\n|---|---|', '| a | b |\n\n|---|---|');
    gives('| a | b |\n|---|', '| a | b |\n|---|');
    gives('| a | b |\n|c | d |', '| a | b |\n|c | d |');
  });

  it('keeps a written bar, bold in a cell, and a backslash that is no bar', () => {
    gives('| A | B |\n|---|---|\n| a \\| b | c\\dir |\n| **x | **y** |', '**A / B**\n- a | b, c\\dir\n- x, **y**');
  });

  it('cleans cells, headings and quotes as other lines', () => {
    gives('| [A](u) | B |\n|---|---|\n| `one` | [two](https://a.example/x) |', '**A / B**\n- one, two');
    gives('## The `x` call', '**The x call**');
    gives('> see [here](u)\n>> * ## no\n> ## Head', 'see here\n- ## no\n**Head**');
  });

  it('keeps the words of a link, a picture and a code span', () => {
    gives('see [the page](https://en.wikipedia.org/wiki/Mercury_(planet)) now', 'see the page now');
    gives('![a map](https://a.example/m.png)', 'a map');
    gives('[`npm`](u) and `[not](a-link)`', 'npm and [not](a-link)');
  });

  it('makes list marks a dash, and takes bold at the start for no list', () => {
    gives('* one\n+ two\n  * three', '- one\n- two\n  - three');
    gives('**bold** first\n* **bold** item', '**bold** first\n- **bold** item');
  });

  it('drops a rule written with blanks between its signs', () => {
    gives('a\n* * *\n- - -\n  _ _ _\nb', 'a\nb');
  });

  it('keeps leading blanks, drops a rule of dashes, and leaves the rest', () => {
    gives('   indented words\n---\n***\n___\n- a\n1. b', '   indented words\n***\n___\n- a\n1. b');
  });

  it('keeps fenced lines as they are, without the fences', () => {
    gives('```js\n# no\n| a | b |\n|---|---|\n* x\n```\n# yes', '# no\n| a | b |\n|---|---|\n* x\n**yes**');
    gives('~~~\n```\n~~~', '```');
  });

  it('takes no time on long runs of signs', () => {
    // Large enough that reading to the end once for each sign takes many seconds.
    const many = 1_000_000;
    for (const text of ['|'.repeat(many), '['.repeat(many), '`'.repeat(many), '[a]('.repeat(many / 4), '['.repeat(many / 2) + '](', '#'.repeat(many) + ' x', ' '.repeat(many) + 'x\u2028',
      '>'.repeat(many), '|'.repeat(many) + '\n' + '|'.repeat(many), '**'.repeat(many / 2), '`'.repeat(many) + '\nx']) {
      const began = Date.now();
      noteLines(text);
      assert.ok(Date.now() - began < 2_000, text.slice(0, 8) + ' took ' + (Date.now() - began) + ' ms');
    }
  });

  it('the router gives the app the cleaned text for its note, and the short text as it is', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-note-lines-'));
    const db = openLedger(join(dir, 'ledger.sqlite'));
    try {
      const deps: RouteDeps = {
        db, config: { port: 8787, inboxTopic: '-1001234567890_1040', sessionTtlHours: 168, pairingTtlMinutes: 10 }, repoRoot: '/repo',
        pairingCodesPath: join(dir, 'pairing-codes.json'), routeQueuePath: join(dir, 'route-queue.jsonl'),
        topicNamesPath: join(dir, 'topic-names.json'), answersDir: join(dir, 'answers'), filesDir: join(dir, 'files'),
      };
      const tenant = upsertTenant(db, { telegramUserId: 515151, telegramChatId: -1001234567890, displayName: 'Op' }).tenant_id;
      db.prepare("UPDATE tenants SET role = 'operator' WHERE tenant_id = ?").run(tenant);
      const { token } = createSession(db, tenant, 168);
      const handle = createRouter(deps);
      const post = async (path: string, body: unknown) => (await handle({
        method: 'POST', pathname: '/api/v1/voice-live/' + path, query: new URLSearchParams(),
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)),
      })).body as Record<string, any>;
      const session = fresh();
      await post('give', { session, goal: 'list the matches', text: 'list the matches' });
      const { task_id: id } = db.prepare('SELECT task_id FROM tasks WHERE tenant_id = ?').get(tenant) as { task_id: string };
      transitionTask(db, tenant, id, 'routed', { eventKind: 'task.routed', routedTo: '0_5' });
      transitionTask(db, tenant, id, 'running', { eventKind: 'task.progress', eventSummary: 'working' });
      transitionTask(db, tenant, id, 'done', { eventKind: 'task.completed', eventPayload: {}, resultSummary: MD });
      // With the profile's name the route only looks for news: no model is started or kept warm for it.
      const got = await post('news', { session, named: 'Personal', panels: true, panels_open: [] });
      assert.equal(got.panel?.text, PLAIN, JSON.stringify(got));
      assert.match(got.show, /\| Date \|/);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
