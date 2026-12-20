/**
 * A model started ahead, for live mode. Each answer used to start the claude CLI first, which took 1.2 of the
 * 4.2 s a turn (18 Dec 2026, six turns with the operator's own amount of text). Each process takes one message and
 * ends, so no turn sees another's. Two stand ready: people add a piece every 2 to 4 s, and a job's end is looked at
 * right after. Nothing waits once live mode was quiet for a while.
 * Two ways of talking (operator, 20 Dec 2026: Antigravity as a model for live mode): Claude Code's stream-json and
 * Antigravity's, which differ in every line.
 */
import { spawn, type ChildProcess } from 'node:child_process';

export type WarmDialect = 'claude' | 'agy';
export interface WarmCommand {
  command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string;
  /** Which program's stream-json it speaks; 'claude' when left out. */
  dialect?: WarmDialect;
  /**
   * A throwaway first turn that a process started ahead answers before it is used. Antigravity's first answer in a
   * process is its slowest (7.9 s against 1.9 to 2.2 s for the next, 20 Dec 2026); Claude Code needs none.
   */
  primer?: string;
  /** It takes text only, so the screen's picture is left out. */
  noPictures?: boolean;
  /** How long its processes are kept once live mode is quiet; KEEP_MS when left out. For one that takes seconds to start. */
  idleMs?: number;
}
export interface WarmAnswer { text: string; ms: number; out?: number }
/** What one line of the model's output says: a whole answer, or a piece of one being written ('' when it only shows it is alive). */
export interface WarmStreamEvent { kind: 'result' | 'delta'; text?: string; isError?: boolean; out?: number }

const READY = 2;
const KEEP_MS = 180_000;
/** A sign-in may be renewed meanwhile, so one that waited this long is replaced. */
const OLDEST_MS = 600_000;
/** Once it has begun, so many times the silence that a first word may take: it may be thinking. */
const STALLS = 8;
/** A process started ahead answers its first turn within this, or it is no use. */
const PRIME_MS = 30_000;
/**
 * After a process started ahead did not answer its first turn (out of quota, signed out), the model is left alone for this
 * long: nothing is started for a message either. Its first turn is always the same few words, so a failure is never about
 * what was said, and such a state lasts minutes at the least (Antigravity, 20 Dec 2026: "Individual quota reached. Resets in 3h18m").
 */
const DOWN_MS = 300_000;

/** One line of the model's output; null when it says nothing for us. */
export function parseWarmLine(line: string, dialect: WarmDialect = 'claude'): WarmStreamEvent | null {
  let message: unknown;
  try { message = JSON.parse(line); } catch { return null; }
  if (message === null || typeof message !== 'object') return null;
  const m = message as Record<string, unknown>;
  if (dialect === 'agy') {
    if (m.event === 'result') {
      const r = m.result as Record<string, unknown> | undefined;
      const usage = r?.usage as { output_tokens?: unknown } | undefined;
      // A failed turn ends with the last good answer under "response": only SUCCESS is an answer.
      return {
        kind: 'result', text: typeof r?.response === 'string' ? r.response : undefined, isError: r?.status !== 'SUCCESS',
        out: typeof usage?.output_tokens === 'number' ? usage.output_tokens : undefined,
      };
    }
    // Every step of a turn shows it is alive; only a reply in progress brings words.
    const step = m.step_update as { text_delta?: unknown } | undefined;
    return m.event === 'step_update' ? { kind: 'delta', text: typeof step?.text_delta === 'string' ? step.text_delta : '' } : null;
  }
  if (m.type === 'result') {
    const usage = m.usage as { output_tokens?: unknown } | undefined;
    return {
      kind: 'result', text: typeof m.result === 'string' ? m.result : undefined, isError: m.is_error === true,
      out: typeof usage?.output_tokens === 'number' ? usage.output_tokens : undefined,
    };
  }
  const event = m.event as { delta?: { text?: unknown } } | undefined;
  return m.type === 'stream_event' ? { kind: 'delta', text: typeof event?.delta?.text === 'string' ? event.delta.text : '' } : null;
}

/** One message to the model, as a line of its input. */
export function formatWarmInput(content: unknown, dialect: WarmDialect = 'claude'): string {
  return (dialect === 'agy' ? JSON.stringify({ event: 'user', message: { role: 'user', content } }) : JSON.stringify({ type: 'user', message: { role: 'user', content } })) + '\n';
}

interface Waiting {
  child: ChildProcess; at: number; over: boolean; dialect: WarmDialect; noPictures: boolean;
  answer?: (line: WarmStreamEvent | null) => void; writes?: (more: string) => void;
}

export class WarmModel {
  private ready: Waiting[] = [];
  private starting: Promise<void> | undefined;
  private idle: NodeJS.Timeout | undefined;
  private downUntil = 0;
  private idleMs = KEEP_MS;
  /** Asks waiting for an answer; they get none at once when the model turns out to be down. */
  private readonly waiting = new Set<() => void>();

  /** command: how to start it; undefined when it cannot be started ahead here. */
  constructor(private readonly command: () => Promise<WarmCommand | undefined>) {}

  /** prime: whether a process started ahead answers its first turn first (never one started for a message waiting now). */
  private async begin(prime: boolean): Promise<Waiting | undefined> {
    if (prime && Date.now() < this.downUntil) return undefined;
    const how = await this.command().catch(() => undefined);
    if (how === undefined) return undefined;
    this.idleMs = how.idleMs ?? KEEP_MS;
    const child = spawn(how.command, how.args, { cwd: how.cwd, env: how.env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const one: Waiting = { child, at: Date.now(), over: false, dialect: how.dialect ?? 'claude', noPictures: how.noPictures === true };
    const end = (): void => { one.over = true; one.answer?.(null); };
    let rest = '';
    child.stdout?.on('data', (part: Buffer) => {
      rest += part.toString('utf8');
      for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
        const line = rest.slice(0, at);
        rest = rest.slice(at + 1);
        try {
          const ev = parseWarmLine(line, one.dialect);
          if (ev?.kind === 'result') one.answer?.(ev);
          else if (ev?.kind === 'delta') one.writes?.(ev.text ?? '');
        } catch { /* not a message */ }
      }
    });
    child.on('error', end);
    child.on('exit', end);
    child.stdin?.on('error', end);
    if (!prime || how.primer === undefined) return one;
    if (await this.prime(one, how.primer)) return one;
    one.child.kill();
    this.down();
    return undefined;
  }

  private down(): void {
    this.downUntil = Date.now() + DOWN_MS;
    for (const stop of [...this.waiting]) stop();
  }

  /** The first turn of a process started ahead; what it writes is never shown. */
  private prime(one: Waiting, primer: string): Promise<boolean> {
    return new Promise((resolve) => {
      let over = false;
      const finish = (ok: boolean): void => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        one.answer = undefined;
        resolve(ok);
      };
      const timer = setTimeout(() => { one.child.kill(); finish(false); }, PRIME_MS);
      one.answer = (ev) => finish(ev !== null && ev.kind === 'result' && ev.isError !== true);
      one.child.stdin?.write(formatWarmInput(primer, one.dialect));
    });
  }

  /** Has them waiting, for as long as live mode is used. */
  start(): Promise<void> {
    this.arm();
    return (this.starting ??= this.fill().finally(() => {
      this.starting = undefined;
      // The ones just started may have said how long they are kept.
      this.arm();
    }));
  }

  private arm(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.end(), this.idleMs);
    this.idle.unref();
  }

  private async fill(): Promise<void> {
    const usable = (one: Waiting): boolean => !one.over && Date.now() - one.at < OLDEST_MS;
    for (const one of this.ready) if (!usable(one)) one.child.kill();
    this.ready = this.ready.filter(usable);
    // Both at once: one that answers a first turn first takes seconds to be ready.
    const ones = await Promise.all(Array.from({ length: READY - this.ready.length }, () => this.begin(true)));
    for (const one of ones) if (one !== undefined && !one.over) this.ready.push(one);
  }

  end(): void {
    clearTimeout(this.idle);
    this.downUntil = 0;
    for (const one of this.ready) one.child.kill();
    this.ready = [];
  }

  /**
   * One message, one answer; null when none came. It may write for as long as it writes (operator, 19 Dec 2026: "you should
   * not restrict answers that take time"); most is only there for one that never ends. One that says nothing at all for
   * `quiet` is asked again beside itself, and the first answer counts. onText: all that was written so far.
   * picture: the screen as a JPEG in base64, 0.1 s on top; left out for one that takes text only.
   */
  ask(turn: string, limit: { quiet: number; most: number }, picture?: string, onText?: (text: string) => void): Promise<WarmAnswer | null> {
    // One that did not answer its first turn is out of quota or signed out: starting it would only cost the wait.
    if (Date.now() < this.downUntil) return Promise.resolve(null);
    const began = Date.now();
    return new Promise((resolve) => {
      const going = new Map<Waiting, NodeJS.Timeout>();
      let tries = 0;
      let over = false;
      const stop = (): void => done(null);
      this.waiting.add(stop);
      const done = (answer: WarmAnswer | null): void => {
        if (over) return;
        over = true;
        this.waiting.delete(stop);
        clearTimeout(end);
        for (const one of [...going.keys()]) drop(one);
        resolve(answer);
      };
      const drop = (one: Waiting): void => {
        clearTimeout(going.get(one));
        going.delete(one);
        one.answer = undefined;
        one.writes = undefined;
        one.child.kill();
      };
      const fails = (one: Waiting): void => {
        drop(one);
        if (going.size === 0) done(null);
      };
      const end = setTimeout(() => done(null), limit.most);
      const begin = async (): Promise<void> => {
        tries++;
        let one = this.ready.shift();
        while (one?.over) one = this.ready.shift();
        one ??= await this.begin(false);
        if (one === undefined) {
          if (going.size === 0) done(null);
          return;
        }
        if (over) {
          one.child.kill();
          return;
        }
        const mine = one;
        void this.start();
        let text = '';
        const silence = (ms: number, then: () => void): void => {
          clearTimeout(going.get(mine));
          going.set(mine, setTimeout(then, ms));
        };
        silence(limit.quiet, () => {
          if (tries < 2) void begin();
          silence(limit.quiet * 2, () => fails(mine));
        });
        mine.writes = (more) => {
          silence(limit.quiet * STALLS, () => fails(mine));
          if (more === '') return;
          text += more;
          onText?.(text);
        };
        mine.answer = (line) => {
          if (line !== null && line.kind === 'result' && line.isError !== true && typeof line.text === 'string' && line.text.trim() !== '') {
            done({ text: line.text.trim(), ms: Date.now() - began, ...(typeof line.out === 'number' ? { out: line.out } : {}) });
          } else fails(mine);
        };
        const content = mine.noPictures || picture === undefined ? turn
          : [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: picture } }, { type: 'text', text: turn }];
        mine.child.stdin?.write(formatWarmInput(content, mine.dialect));
      };
      void begin();
    });
  }
}
