/** Quick hands: what crosses between an app, this server and the engine. The apps' sides are mac/live_mac.py and HandsChannel.java. */

/** What an app may say it cannot do: keep a key or button down, give a picture quickly, touch a free point quickly. */
export const HANDS_LACKS = ['hold', 'fast_picture', 'fast_place', 'held'] as const;
export type HandsLack = (typeof HANDS_LACKS)[number];

export const HANDS = {
  /** The server answers a post of the channel within this; a side that hears nothing for silence_s ends the job. Sent with every job. */
  beat_s: 5, silence_s: 15,
  /** Turns of the program-writing model in one task; each is a turn of the mission too. */
  turns: 40,
  /** Characters. */
  task: 600, program: 8_000, result: 4_000, line: 1_500, outline: 14_000, trail: 4_000, when: 160, beside: 80, note: 80, done: 600,
  /** Of a program's log: so many lines, the first lines_first and the newest; between them stands how many were left out. */
  lines: 40, lines_first: 8,
  approvals: 12, labels: 4, times: 50,
  most_s: 600,
  /** The engine is killed after this long without a sign of life. */
  stuck_ms: 5_000,
  /** Presses on places without a label, in one run. */
  unlabelled: 600,
  /** Longest side of the picture the model sees. */
  picture: 1_280,
  /** So long a turn waits for its picture; then the message goes without it. */
  picture_ms: 1_500,
  /** The link alone, without the app's own work, on average over the first slow_ops operations of a task. */
  slow_ms: 150, slow_ops: 5,
  /** A task without a job, a step or an answer for this long is over; a process that stands ready is let go after standby_ms. */
  idle_ms: 120_000, standby_ms: 180_000,
  /** The effort of a task in which something moves. */
  moving_effort: 'low' as HandsEffort,
  /** So long a yes stays good in its task, for what it has not been used for. */
  yes_ms: 600_000,
  /** A press with a yes goes by a reading of the screen that is no older. */
  fresh_ms: 300,
  /** Waiting for the model: a first word, and all of it. */
  quiet_ms: 25_000, whole_ms: 180_000,
  /** A program that may run on gets so long alone before the model is asked again; after {"wait": true} at most wait_ms. */
  meanwhile_ms: 1_500, wait_ms: 20_000,
  /**
   * In a task that moves the model is asked about its own program once that has run look_ms and acted. After a wait it is
   * asked again within look_wait_ms. So many waits of a task are no turns; then nobody looks any more.
   */
  look_ms: 6_000, look_wait_ms: 10_000, looks: 12,
  /** A program that took so many pictures and steered: something moves here. */
  moves_pictures: 5,
} as const;

/** nameless: the app knows "" among the names of an operation. */
export interface HandsFlag { v: 1; lacks: HandsLack[]; nameless?: true }

/**
 * One yes: any of the labels, times in all, with "beside" the words that stand in the row it is meant for. Or Enter in the named
 * field, or typing into it. Or a key, with the line of the screen that names what it does.
 */
export type HandsApproved =
  | { labels: string[]; times: number; beside?: string }
  | { key: 'enter' | 'type'; in: string; times: number }
  | { key: string; beside: string; times: number };
/** Pressed without a question; made by the server only. app: the place it is valid in. */
export type HandsFree = { label: string; app: string } | { key: 'enter'; in: string; app: string };

export interface HandsItem {
  /** As in the outline. It only tells items of one reading apart: presses go by label and place. */
  id: string; role: string; name: string;
  /** Centre and size, in screen pixels. */
  x: number; y: number; w: number; h: number;
  value?: string; on?: boolean; disabled?: true; focused?: true; secure?: true;
  /** The app's own word list calls a press on it final, or its name was too long to be shown whole. */
  final?: true;
  /** The whole name, up to 1,000 characters, where name is cut. */
  whole?: string;
  /** The name is longer than whole holds. */
  endless?: true;
  /** A field: the name of the button Enter in it presses. "": its form has no button but sends. Left out: not known, or no form. */
  sends?: string;
  /** Id of the nearest item around it in the page's tree. */
  up?: string;
}
export interface HandsReading {
  app: string; title?: string; w: number; h: number; items: HandsItem[]; outline: string;
  /** There is more on the screen than the list holds. */
  full?: true;
  /** What has the keys, when that is known and it is not among the items. */
  focus?: { role: string; name: string };
}
export interface HandsPicture { data: string; type: 'png' | 'jpeg'; width: number; height: number; left: number; top: number; w: number; h: number; age_ms: number }

export interface HandsBox { left: number; top: number; w: number; h: number }

export interface HandsArgs {
  elements: Record<string, never>;
  /** box: only this part, in screen pixels; the answer's left, top, w and h say what was taken, wide and high how large the picture is. */
  picture: { longest: number; png: boolean; box?: HandsBox };
  /** label: only when an item so named is at this place now. held: only with long, the milliseconds the finger stays down (50..3000) instead of the usual time. */
  press: { x: number; y: number; label?: string; times?: 1 | 2; long?: true; held?: number; names?: string[] };
  /** Without x and y: into the field that has the keys. replace: in place of what the field holds. */
  type: { x?: number; y?: number; label?: string; text: string; replace: boolean; names?: string[] };
  key: { keys: string; names?: string[] } & HandsKeys;
  drag: { x1: number; y1: number; x2: number; y2: number; names?: string[]; /** For each end: something nameless lay on top there and was let through. */ bare?: [boolean, boolean] };
  /** dy in screen pixels; above 0 shows what is further down. */
  scroll: { dy: number; x?: number; y?: number };
  /** what: 'mouse' or a key. Without down the pointer only moves to x,y. */
  hold: { what: string; down?: boolean; x?: number; y?: number; names?: string[] } & HandsKeys;
}
/**
 * A key carries one of these. free "nav": a key that only moves; "text": one the app lets through only while an editable field has
 * the keys. Every other key: on, what was seen having the keys, or unfocused when nothing was.
 */
export interface HandsKeys { free?: 'nav' | 'text'; on?: { role: string; name: string }; unfocused?: true }
export type HandsOpName = keyof HandsArgs;
/**
 * names (in args): what the server has judged or found covered at that place; the app refuses when it finds another named item there.
 * free: cleared for this one operation, and forgotten after it.
 */
export interface HandsOp { id: number; name: HandsOpName; args: HandsArgs[HandsOpName]; free?: HandsFree[] }

/** final: no yes covers it. spent: a yes covered it and is used up. */
export interface HandsRefusal { kind: 'final' | 'spent'; button: string; x?: number; y?: number; key?: 'enter' }
/** moved: something the server has not judged lies there now; nothing was done. */
export interface HandsAnswer { id: number; ok: boolean; ms: number; data?: unknown; why?: string; refused?: HandsRefusal; moved?: true }

/** nameless: this server sends "" among the names; said only to an app that knows it. */
export interface HandsStart { run: number; app: string; approved: HandsApproved[]; show?: string; nameless?: true }
export interface HandsEnd { status: 'done' | 'handed_back' | 'needs_you'; why?: string; button?: string; x?: number; y?: number; key?: 'enter' }
export type HandsMessage = { start: HandsStart } | { op: HandsOp } | { wait: true; show?: string } | { end: HandsEnd };
/** One post of the channel. */
export interface HandsPost { job: string; answer?: HandsAnswer; halt?: string }
/** With route 'hands': the app opens the channel for this job. */
export interface HandsOpen { job: string; beat_s: number; silence_s: number }

// --- Inside the server ---

export interface HandsRun { ended: 'done' | 'error' | 'stopped' | 'time' | 'stuck' | 'died'; result: string; log: string[]; ms: number; /** Lines of the log left out behind the first HANDS.lines_first. */ left?: number }
export type HandsCall = HandsOpName | 'judge' | 'choose';
/** What the call 'judge' answers. yes: by the server's limits; sure: the small model's 0..1 that the answer is yes. */
export interface HandsJudged { yes: boolean; sure: number }
export interface HandsEngine {
  /** Has the child ready. */
  start(): void;
  /** One program at a time; a second one stops the first. Never rejects. */
  run(program: string, o: { values: Record<string, string>; lacks: HandsLack[]; most_ms: number; shown?: string }): Promise<HandsRun>;
  /** The log of the running program so far, and how many of its lines were left out. */
  sofar?(): string[];
  left?(): number;
  /** The running program has read the news itself since the line of what came was logged. */
  readNews?(): boolean;
  /** The running program gets no further answer and its run() ends 'stopped'. Memory is kept. */
  stop(): void;
  /** Kills the child. */
  end(): void;
}
/** Answers a call of the running program; a rejection's message becomes the program's error. */
export type HandsHost = (name: HandsCall, args: Record<string, unknown>) => Promise<unknown>;

/** One conversation with a model (Conversation in live-master.ts). */
export interface HandsTalk {
  readonly name: string; readonly over: boolean; readonly lastError?: string;
  say(text: string, limit: { quiet: number; most: number }, onText?: (text: string) => void, picture?: string): Promise<string | null>;
  close(): void;
}
export type HandsEffort = 'low' | 'medium';
export interface HandsProvider {
  id: string; pictures: boolean; ready: () => boolean;
  /** It failed; errText as the model gave it. */
  failed: (errText: string) => void;
  open: (effort: HandsEffort) => Promise<HandsTalk | undefined>;
}
type Answers = Record<string, { choice?: string; probabilities?: Record<string, number>; noul?: number }>;
/** What LiveHands needs from outside; the proofs bring their own providers. */
export interface HandsWorld {
  /** In order; read again for every conversation. */
  providers: () => HandsProvider[];
  /** One Jev ask; picture: PNG or JPEG in base64. null when no answer came. */
  ask: (request: { state: unknown; questions: Record<string, unknown> }, purpose: string, picture?: string) => Promise<Answers | null>;
  /** Keys and passwords blanked, as in deciding turns; undefined when it could not be loaded: then nothing is sent. */
  clean: () => Promise<((text: string) => string) | undefined>;
  engine: (host: HandsHost) => HandsEngine;
  log: (entry: Record<string, unknown>) => void;
  now: () => number;
}

/** May this be pressed without a question? The rules of the final-press branch (pressFree in live-mode.ts). */
export type HandsJudge = (o: { label: string; app: string; screen: string; final: boolean; /** Enter in the field called label. */ key?: 'enter'; /** What that field holds now. */ holds?: string; /** Told the number behind the answer. */ seen?: (number: number | undefined) => void }) => Promise<boolean>;
export interface HandsBegin {
  session: string;
  /** The deciding model's one line, and whether something moves. */
  task: string; moving: boolean;
  /** What the person was already told, as the start of a question to them. */
  say?: string;
  values: Record<string, string>; notes: Record<string, string>;
  /** The person's own words, secrets masked: the request in hand and what was said last. */
  request: string; heard: string;
  trail: string[];
  /** Mission turns used before this task. */
  turns: number;
  lacks: HandsLack[];
  /** The app's flag says that it knows "" among the names. */
  nameless?: true;
  free: HandsJudge;
  /** The part of a screen a judgement of this label looks at (aroundLabel); without it the whole screen counts. */
  around?: (screen: string, label: string) => string;
}
/** A question to the person; its id comes back with their yes. */
export interface HandsAsk { id: string; say: string; approve: HandsApproved[] }
export interface HandsNext {
  /** Exactly one of the three. over: the task has ended, with its line for the trail. */
  open?: HandsOpen; ask?: HandsAsk; over?: string;
  /** Turns of the program-writing model since the last call. */
  turns: number;
}
/** What live-mode.ts and the route use. */
export interface HandsDeps {
  /** A process stands ready for this session. Called only for a request that may use quick hands. */
  ready(session: string): void;
  /** A new task; one still there ends. */
  begin(o: HandsBegin): HandsOpen;
  /** Is there a task that has not ended? */
  live(session: string): boolean;
  /** The step after a job, or after a press of the final-press branch. */
  step(session: string, o: { job?: string; status: string; why: string; button?: string; locked: boolean }): HandsNext;
  /** They said yes to the question with this id: the kept program starts. Another question is open by now: it is given back, and nothing starts. undefined: none is open. */
  yes(session: string, id: string | undefined): { open: HandsOpen } | { ask: HandsAsk } | undefined;
  /** The running program ends at once; the task waits for the step. */
  halt(session: string, why: string): void;
  /** The task is over: engine and conversation go. */
  end(session: string, why: string): void;
  /** One post of the channel. off: the switch file is there, or full access is gone. */
  post(session: string, body: HandsPost, off: boolean): Promise<HandsMessage>;
}
