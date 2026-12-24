/**
 * Live mode on a Mac (operator, 23 Dec 2026: "can you make a Mac OS version of ... live mode"). The rules are the phone's
 * (live-mode.ts): the Mac app (projects/voice-inbox/mac) hears, reads the screen and presses, and asks the same routes with
 * `device: "mac"`. Only the wording differs, and it is made here from the phone's own, so a change there reaches the Mac too.
 */
import { MASTER_STABLE } from './live-master.js';
import { TALK_STABLE, type LiveDeps, type LiveReply } from './live-mode.js';

/** Fixed instructions only, never what a person said or what is on a screen. */
export function macWords(text: string): string {
  return text.replace(/\b(?:an|their) Android phone\b/g, (was) => (was.startsWith('an') ? 'a Mac' : 'their Mac')).replace(/\bAndroid phone\b/g, 'Mac').replace(/\bphone\b/g, 'Mac');
}

/** What a Mac has no use for: quick settings, the recent apps, drawing with a finger. */
const PHONE_ONLY = [/^\{"draw"/, /^"sketch"/, /^- To draw something/, /^- "Open the notifications"/, /^- Closing an app/];

const SAYS_PHONE = 'Lines below that say phone mean this Mac.';

const MAC_STEPS = [
  '- This is a Mac with a mouse and a keyboard. The text shows the window in front, then the menu bar of its app under "Menu bar"; a menu lists its items only while it is open.',
  '- A website is opened by its address as one step of its own: "Go to https://www.youtube.com/results?search_query=lofi". It opens in the browser they use. Give an address only when you know the site; for the rest use "search" with a browser.',
  '- Keyboard shortcuts are a step of their own: "Press the keys cmd+t". They are often the shortest way: cmd+w closes a tab or window, cmd+q ends the app, cmd+f finds, cmd+tab goes to the app before. Never one that sends or deletes: press the button for that.',
  '- An app that takes keys without a text box, such as Calculator, gets them in one step: "Type with the keyboard: 48*125=".',
  '- "Press and hold" is a right click here, which opens the menu of a thing.',
  '- Files, folders and settings of this Mac are worked in Finder and System Settings like any app. Long writing, code and research still go to their assistant.',
];

export const MAC_TALK_STABLE = [
  ...macWords(TALK_STABLE).split('\n').filter((line) => !PHONE_ONLY.some((one) => one.test(line)))
    .flatMap((line) => (line === 'Messages:' ? [...MAC_STEPS, line] : [line])),
  SAYS_PHONE,
].join('\n');

export const MAC_MASTER_STABLE = macWords(MASTER_STABLE) + '\n' + SAYS_PHONE;

/** Jev's questions about a phone, asked about a Mac: their wording and choices, never the state, which is the person's. */
export function macQuestions(questions: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, one] of Object.entries(questions)) {
    const q = one as { instructions?: unknown; criteria?: unknown };
    const names = name === 'app' || name === 'app2'; // the choices are the names of apps
    out[name] = {
      ...q,
      ...(typeof q.instructions === 'string' ? { instructions: macWords(q.instructions) } : {}),
      ...(!names && q.criteria && typeof q.criteria === 'object'
        ? { criteria: Object.fromEntries(Object.entries(q.criteria).map(([k, v]) => [k, typeof v === 'string' ? macWords(v) : v])) } : {}),
    };
  }
  return out;
}

export function macDeps(deps: LiveDeps): LiveDeps {
  const { finger: _finger, draw: _draw, ...rest } = deps;
  return {
    ...rest,
    ask: (request, purpose) => deps.ask({ ...request, questions: macQuestions(request.questions) }, purpose),
    think: (parts) => deps.think({ ...parts, stable: parts.stable === TALK_STABLE ? MAC_TALK_STABLE : parts.stable }),
  };
}

/** The server's own lines that name the phone. A model's words are left alone: they may be about a real phone. */
const LINES: Array<[RegExp, string]> = [
  [/^Shall your assistant on the computer do this instead of the phone: /, 'Shall your assistant do this instead: '],
  [/^I can't do the rest on the phone: /, "I can't do the rest here: "],
  [/^The phone still wants /, 'The Mac still wants '],
];
const macLine = (text: string): string => LINES.reduce((line, [was, now]) => line.replace(was, now), text);

export function macReply<T extends LiveReply>(reply: T): T {
  return {
    ...reply, show: macLine(reply.show),
    ...(reply.pending ? { pending: { ...reply.pending, say: macLine(reply.pending.say) } } : {}),
  };
}
