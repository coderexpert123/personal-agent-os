/**
 * The server's voice for "Hey buddy" in the car: Deepgram Flux TTS, served to the phone in pieces
 * (the relay holds back whole answers, so it cannot be one stream).
 *
 *   POST /api/v1/voice-live/voice  {session, text, id, at} -> {ok, rate, audio, end} or {ok: false}
 *
 * The first call for an id starts the making; `at` is how many bytes the phone already has. No model is
 * asked and it is no use of live mode. {ok: false} makes the phone speak with its own voice. The text is
 * never logged.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { Agent as HttpAgent, request as httpRequest, type ClientRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import type { ApiRequest, ApiResponse } from './routes.js';

const RATE = 24_000;
const BYTES_A_SECOND = RATE * 2;
/**
 * A call is answered once this much more than the phone has is there: 0.3 s at the start, where a wait is heard, then
 * longer pieces to spare the relay, once the phone has sound in hand.
 */
const piece = (at: number): number => (at < 57_600 ? 14_400 : at < 144_000 ? 24_000 : 48_000);
const KEPT = 8;
const LIMITS = { firstByteMs: 4_000, totalMs: 40_000, waitMs: 6_000, forgetMs: 60_000, nudgeMs: 3_500, warmMs: 60_000 };
const SESSION = /^[a-z0-9-]{6,40}$/;
const ID = /^[a-z0-9-]{8,64}$/;
const PROVIDER = 'https://api.deepgram.com';
const DEFAULT_VOICE = { voice: 'flux-rohan-en', expressivity: 1 };

export interface VoiceDeps {
  /** The live mode folder: voice.json is read from it, the log is written to it. */
  dir: string;
  /** The provider's base address. */
  url: string;
  key: () => Promise<string | undefined>;
  log: (entry: Record<string, unknown>) => void;
  limits?: Partial<typeof LIMITS>;
}

export function defaultVoiceDeps(dir: string): VoiceDeps {
  return {
    dir,
    url: PROVIDER,
    key: async () => {
      const fromEnv = process.env.DEEPGRAM_API_KEY?.trim();
      if (fromEnv) return fromEnv;
      try {
        const secrets = await import('../../../pa/dist/src/secrets.js');
        return secrets.loadSecretsSync().DEEPGRAM_API_KEY?.trim() || undefined;
      } catch { return undefined; }
    },
    log: (entry) => {
      try {
        mkdirSync(dir, { recursive: true });
        appendFileSync(join(dir, 'log.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
      } catch { /* a log line is never worth a failed answer */ }
    },
  };
}

interface Voice { voice: string; expressivity?: number }

/** The voice for this text; undefined when there is none for its script. */
function voiceFor(text: string, dir: string): Voice | undefined {
  const letters = text.match(/\p{L}/gu) ?? [];
  const mostly = (count: number): boolean => count * 2 > letters.length;
  const of = (script: RegExp): number => letters.filter((letter) => script.test(letter)).length;
  const devanagari = of(/\p{Script=Devanagari}/u), kannada = of(/\p{Script=Kannada}/u), latin = of(/\p{Script=Latin}/u);
  if (mostly(devanagari)) return { voice: 'flux-shreya-hi' };
  if (mostly(kannada)) return { voice: 'flux-manjunath-kn' };
  if (mostly(letters.length - latin - devanagari - kannada)) return undefined;
  let said: { voice?: unknown; expressivity?: unknown } = {};
  try { said = JSON.parse(readFileSync(join(dir, 'voice.json'), 'utf8')) ?? {}; } catch { /* optional */ }
  const { voice, expressivity } = said;
  return {
    voice: typeof voice === 'string' && /^flux-[a-z]+-[a-z]{2}$/.test(voice) ? voice : DEFAULT_VOICE.voice,
    expressivity: typeof expressivity === 'number' && expressivity >= -2 && expressivity <= 2 ? expressivity : DEFAULT_VOICE.expressivity,
  };
}

/**
 * The voice says "Rs." as two letters (heard back from the real provider, 28 Dec 2026), and reads the same amount right
 * with the word after it. "₹" and Indian digit groups it reads right already.
 */
const RUPEES = /\b(?:Rs\.?|INR)\s*(\d(?:[\d,]*\d)?(?:\.\d+)?)(\s*(?:lakhs?|crores?|cr|thousand|million|billion)\b)?/gi;
const asSpoken = (text: string): string => text.replace(RUPEES,
  (_, amount: string, unit = '') => amount + unit.replace(/\bcr$/i, 'crore') + ' rupees');

/** One text being made into sound, or made. */
interface Making {
  parts: Buffer[];
  size: number;
  done: boolean;
  failed: boolean;
  /** Forgotten or pushed out: nothing of it is served any more. */
  dropped: boolean;
  /** How many bytes each `at` was answered with, so a repeat gets the same. */
  answered: Map<number, { length: number; end: boolean }>;
  waiting: Set<() => void>;
  forget?: NodeJS.Timeout;
  /** Ends the making as failed and stops the provider request. */
  stop: () => void;
}

// Here and not in VoiceDeps: the router makes new deps for every request.
const makings = new Map<string, Making>();
const httpLine = new HttpAgent({ keepAlive: true, maxSockets: 8 });
const httpsLine = new HttpsAgent({ keepAlive: true, maxSockets: 8 });

/*
 * The provider drops an idle connection within seconds, and a new one costs a second before the first sound. So while
 * a hands-free session is on, one is kept open by a small request over it every few seconds, as live mode's ears do.
 */
let warmUntil = 0;
let warmTimer: NodeJS.Timeout | undefined;
let warmStarting = false;
let warmWith: VoiceDeps;
let nudging: Promise<void> | undefined;

function nudge(key: string): void {
  // Beside a making none go out: it would open a second connection, and the making's own stays warm.
  if (nudging || [...makings.values()].some((making) => !making.done)) return;
  const url = new URL('/v2/speak', warmWith.url);
  const plain = url.protocol === 'http:';
  nudging = new Promise<void>((resolve) => {
    const req = (plain ? httpRequest : httpsRequest)(url, {
      method: 'OPTIONS', agent: plain ? httpLine : httpsLine, headers: { Authorization: 'Token ' + key }, signal: AbortSignal.timeout(3_000),
    }, (res) => { res.resume(); res.on('close', resolve); });
    req.on('error', () => resolve());
    req.end();
  }).finally(() => { nudging = undefined; });
}

/** Keeps the connection open for a minute from now. Never waited for; with no key it does nothing. */
export function warmVoice(deps: VoiceDeps = defaultVoiceDeps('')): void {
  const limits = { ...LIMITS, ...deps.limits };
  warmUntil = Date.now() + limits.warmMs;
  warmWith = deps;
  if (warmTimer || warmStarting) return;
  warmStarting = true;
  void deps.key().catch(() => undefined).then((key) => {
    warmStarting = false;
    if (!key || Date.now() >= warmUntil) return;
    const start = (): void => {
      if (warmTimer || Date.now() >= warmUntil) return;
      // A nudge from an earlier warm may still be on the wire; wait for it
      // rather than dropping this warm's first nudge until the next interval.
      if (nudging) { void nudging.then(start); return; }
      nudge(key);
      warmTimer = setInterval(() => {
        if (Date.now() >= warmUntil) coolVoice();
        else nudge(key);
      }, limits.nudgeMs);
      warmTimer.unref();
    };
    start();
  });
}

export function coolVoice(): void {
  clearInterval(warmTimer);
  warmTimer = undefined;
  warmUntil = 0;
}

/** When the keeping warm ends; 0 when nothing asked for it. */
export const voiceWarmUntil = (): number => warmUntil;

function drop(id: string): void {
  const making = makings.get(id);
  if (!making) return;
  makings.delete(id);
  clearTimeout(making.forget);
  making.dropped = true;
  making.stop();
}

function startMaking(session: string, text: string, voice: Voice, deps: VoiceDeps): Making {
  const limits = { ...LIMITS, ...deps.limits };
  const began = Date.now();
  let first: number | undefined;
  let req: ClientRequest | undefined;
  let firstTimer: NodeJS.Timeout | undefined;
  const wake = (): void => { for (const look of [...making.waiting]) look(); };
  const finish = (ok: boolean): void => {
    if (making.done) return;
    making.done = true;
    making.failed = !ok || making.size < 2;
    clearTimeout(firstTimer);
    clearTimeout(totalTimer);
    if (making.failed) req?.destroy();
    deps.log({ kind: 'voice', session, chars: text.length, voice: voice.voice, first, ms: Date.now() - began, seconds: Math.round(making.size / BYTES_A_SECOND * 100) / 100, ok: !making.failed });
    wake();
  };
  const making: Making = { parts: [], size: 0, done: false, failed: false, dropped: false, answered: new Map(), waiting: new Set(), stop: () => finish(false) };
  const totalTimer = setTimeout(() => finish(false), limits.totalMs);
  totalTimer.unref();

  const ask = (key: string, again: boolean): void => {
    const url = new URL('/v2/speak', deps.url);
    url.search = new URLSearchParams({
      model: voice.voice, encoding: 'linear16', sample_rate: String(RATE), container: 'none',
      ...(voice.expressivity === undefined ? {} : { expressivity: String(voice.expressivity) }), mip_opt_out: 'true',
    }).toString();
    const body = Buffer.from(JSON.stringify({ text: asSpoken(text) }));
    const plain = url.protocol === 'http:';
    let answered = false;
    const mine = (plain ? httpRequest : httpsRequest)(url, {
      method: 'POST', agent: plain ? httpLine : httpsLine,
      headers: { Authorization: 'Token ' + key, 'Content-Type': 'application/json', 'Content-Length': String(body.length) },
    }, (res) => {
      answered = true;
      if (res.statusCode !== 200) { finish(false); return; }
      res.on('data', (part: Buffer) => {
        if (making.done) return;
        if (first === undefined) { first = Date.now() - began; clearTimeout(firstTimer); }
        making.parts.push(part);
        making.size += part.length;
        wake();
      });
      res.on('end', () => finish(res.complete));
      res.on('error', () => finish(false));
      res.on('close', () => { if (!res.complete) finish(false); });
    });
    req = mine;
    mine.on('error', (error: NodeJS.ErrnoException) => {
      // A kept connection the provider had already closed: nothing was made, so once more on another.
      if (!making.done && !answered && again && mine.reusedSocket && (error.code === 'ECONNRESET' || error.code === 'EPIPE')) ask(key, false);
      else finish(false);
    });
    mine.end(body);
  };

  // A nudge on its way has the warm connection: a moment's wait for it is shorter than opening another.
  const free = nudging && Promise.race([nudging, new Promise<void>((resolve) => setTimeout(resolve, 300))]);
  void Promise.all([deps.key().catch(() => undefined), free]).then(([key]) => {
    if (making.done) return;
    if (!key) { finish(false); return; }
    firstTimer = setTimeout(() => finish(false), limits.firstByteMs);
    firstTimer.unref();
    ask(key, true);
  }).catch(() => finish(false));
  return making;
}

/** Waits until the making has `need` bytes or has ended, `ms` at most. */
function waitFor(making: Making, need: number, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const look = (over = false): void => {
      if (!over && !making.done && making.size < need) return;
      clearTimeout(timer);
      making.waiting.delete(onMore);
      resolve();
    };
    const onMore = (): void => look();
    making.waiting.add(onMore);
    timer = setTimeout(() => look(true), ms);
    look();
  });
}

export async function handleLiveVoice(
  req: ApiRequest, method: string, rest: string[], role: string | null | undefined, deps: VoiceDeps,
): Promise<ApiResponse> {
  const err = (status: number, error: string): ApiResponse => ({ status, body: { ok: false, error } });
  const none: ApiResponse = { status: 200, body: { ok: false } };
  if (role !== 'operator') return err(403, 'forbidden');
  if (rest.length !== 2) return err(404, 'not found');
  if (method !== 'POST') return err(405, 'method not allowed');
  let body: Record<string, unknown>;
  try { body = JSON.parse(req.body.toString('utf8')) as Record<string, unknown>; } catch { return err(400, 'invalid json'); }
  if (!body || typeof body !== 'object') return err(400, 'invalid json');
  const { session, text, id, at } = body;
  if (typeof session !== 'string' || !SESSION.test(session)) return err(400, 'bad session');
  if (typeof text !== 'string' || text.length < 1 || text.length > 600) return err(400, 'bad text');
  if (typeof id !== 'string' || !ID.test(id)) return err(400, 'bad id');
  if (typeof at !== 'number' || !Number.isInteger(at) || at < 0 || at % 2 !== 0) return err(400, 'bad at');

  const limits = { ...LIMITS, ...deps.limits };
  let making = makings.get(id);
  if (!making) {
    const voice = at === 0 ? voiceFor(text, deps.dir) : undefined;
    if (!voice) return none;
    // Kept before anything is awaited, so a second first call finds it.
    makings.set(id, making = startMaking(session, text, voice, deps));
    while (makings.size > KEPT) drop(makings.keys().next().value!);
  }
  // After the making is there, so that no nudge opens a connection beside it.
  warmVoice(deps);
  const kept = making;
  const touch = (): void => {
    if (kept.dropped) return;
    clearTimeout(kept.forget);
    kept.forget = setTimeout(() => drop(id), limits.forgetMs);
    kept.forget.unref();
  };
  touch();
  if (!kept.answered.has(at)) await waitFor(kept, at + piece(at), limits.waitMs);
  touch();

  let told = kept.answered.get(at);
  if (!told) {
    if (kept.dropped) return none;
    const whole = kept.size - (kept.size % 2);
    if (kept.failed && at >= whole) return none;
    told = { length: Math.max(0, whole - at), end: kept.done && !kept.failed };
    // An empty answer is not kept: the phone asks for the same `at` again and must get what has come by then.
    if (told.length > 0) kept.answered.set(at, told);
  }
  if (kept.parts.length > 1) kept.parts = [Buffer.concat(kept.parts)];
  const audio = kept.parts[0]?.subarray(at, at + told.length).toString('base64') ?? '';
  return { status: 200, body: { ok: true, rate: RATE, audio, end: told.end } };
}
