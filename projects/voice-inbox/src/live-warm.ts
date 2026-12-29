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
export type LiveProviderId = 'credit' | 'plan' | 'zclaude' | 'agy';
/** Shared rest across the planner and the master, so a quota hit in one stops the other asking too. */
const providerDown = new Map<LiveProviderId, number>();
const PROVIDER_DOWN_MS = 300_000;
export function markLiveProviderDown(provider: LiveProviderId, ms = PROVIDER_DOWN_MS, now = Date.now()): number {
  const until = now + ms;
  providerDown.set(provider, Math.max(providerDown.get(provider) ?? 0, until));
  return until;
}
export function liveProviderRestUntil(provider: LiveProviderId): number {
  return providerDown.get(provider) ?? 0;
}
export function liveProviderReady(provider: LiveProviderId, now = Date.now()): boolean {
  const until = providerDown.get(provider) ?? 0;
  if (until !== 0 && now >= until) providerDown.delete(provider);
  return now >= until;
}
/** Test helper: forget every provider rest. */
export function resetLiveProviderHealth(): void {
  providerDown.clear();
}
export interface WarmCommand {
  command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string;
  /** The provider/model name reported for this command's answers. */
  name?: string;
  /** Which program's stream-json it speaks; 'claude' when left out. */
  dialect?: WarmDialect;
  /**
   * A throwaway first turn that a process started ahead answers before it is used. Optional for models whose first
   * answer is much slower than later ones; Antigravity no longer sets it after 20 Dec 2026 showed unprimed turns left
   * idle ~8 s after init match primed speed at 2.8–3.1× fewer input tokens.
   */
  primer?: string;
  /** Rules prepended to the first user message sent to a process (for a proxy that replaces system prompts, e.g. Devin). */
  intro?: string;
  /** It takes text only, so the screen's picture is left out. */
  noPictures?: boolean;
  /** How long its processes are kept once live mode is quiet; KEEP_MS when left out. For one that takes seconds to start. */
  idleMs?: number;
}
export interface WarmAnswer { text: string; ms: number; out?: number; name?: string; pictureLeftOut?: boolean }
/** What one line of the model's output says: a whole answer, or a piece of one being written ('' when it only shows it is alive). */
export interface WarmStreamEvent { kind: 'result' | 'delta'; text?: string; isError?: boolean; out?: number; error?: string }

/** One model call, for the live log: numbers, the process's name and the model id, never words. */
export interface ModelUse { by: string; model?: string; usage: Record<string, number>; cost?: number; cut?: true }

let listener: ((use: ModelUse) => void) | undefined;
/** The server process has one listener for every model call. */
export function onModelUse(tell: ((use: ModelUse) => void) | undefined): void {
  listener = tell;
}
function told(use: ModelUse): void {
  try { listener?.(use); } catch { /* a listener is never worth a failed answer */ }
}

/** The plain number fields of a usage object, as the provider named them. */
function numbers(usage: unknown): Record<string, number> {
  const fields = typeof usage === 'object' && usage !== null ? Object.entries(usage) : [];
  return Object.fromEntries(fields.filter((field): field is [string, number] => typeof field[1] === 'number'));
}

/** Counts the calls of one process: one for each answer, and one for an answer that was cut off. */
export class UseMeter {
  private begun: { model?: string; usage: Record<string, number> } | undefined;
  private model: string | undefined;
  private total = 0;
  private over = false;
  constructor(private readonly by: string) {}

  /** One line of the process's output, read for its numbers only. */
  line(raw: string, dialect: WarmDialect = 'claude'): void {
    if (this.over || !(raw.includes('"message_start"') || raw.includes('"result"'))) return;
    let m: {
      type?: unknown; usage?: unknown; total_cost_usd?: unknown; result?: unknown;
      event?: unknown; message?: unknown;
    };
    try { m = JSON.parse(raw) as typeof m; } catch { return; }
    if (m === null || typeof m !== 'object') return;
    const event = m.event as { type?: unknown; message?: { model?: unknown; usage?: unknown } } | undefined;
    if (dialect === 'claude' && m.type === 'stream_event' && event?.type === 'message_start') {
      this.model = typeof event.message?.model === 'string' ? event.message.model : undefined;
      this.begun = { ...(this.model !== undefined ? { model: this.model } : {}), usage: numbers(event.message?.usage) };
      return;
    }
    if (dialect === 'agy' ? m.event !== 'result' : m.type !== 'result') return;
    const begun = this.begun;
    this.begun = undefined;
    let usage = numbers(dialect === 'agy' ? (m.result as { usage?: unknown } | undefined)?.usage : m.usage);
    const total = dialect === 'claude' && typeof m.total_cost_usd === 'number' ? m.total_cost_usd : undefined;
    const cost = total === undefined ? undefined : total - this.total;
    if (total !== undefined) this.total = total;
    // An interrupted answer ends with zeros while the total grew: what it began with says its numbers.
    if (!Object.values(usage).some((n) => n > 0)) {
      if (begun) usage = begun.usage;
      else if (!(cost !== undefined && cost > 0)) return;
    }
    told({ by: this.by, ...(this.model !== undefined ? { model: this.model } : {}), usage, ...(cost !== undefined && cost >= 0 ? { cost } : {}) });
  }

  /** The process is gone and its output is read. */
  end(): void {
    if (this.begun) told({ by: this.by, ...this.begun, cut: true });
    this.begun = undefined;
    this.over = true;
  }
}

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
export const DOWN_ERROR_RE = /quota|usage limit|rate[_ ]?limit|billing_error|authentication_failed|too many requests|\[1308\]|request rejected \(429\)|credit balance|insufficient balance|api error:[^\n]*\b(?:401|402|429)\b|invalid api key|not (?:logged|signed) in|unauthorized|sign in/i;

/** The longest rest a stated reset may set; a restart forgets every rest anyway. */
const DOWN_MOST_MS = 7 * 24 * 3_600_000;
/**
 * How long a provider rests after this error: the reset the error states ("Resets in 107h11m58s", Antigravity on
 * 22 Dec 2026), never under DOWN_MS and never over a week; DOWN_MS when it states none.
 */
export function downMsFor(errText = ''): number {
  const stated = /resets?\s+in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(errText);
  if (!stated) return DOWN_MS;
  let ms = 0;
  for (const part of stated[1].matchAll(/(\d+)\s*([dhms])/gi)) {
    const unit = (part[2] ?? 's').toLowerCase();
    ms += Number(part[1]) * (unit === 'd' ? 86_400_000 : unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : 1_000);
  }
  return Math.min(Math.max(ms, DOWN_MS), DOWN_MOST_MS);
}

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
        ...(typeof r?.error === 'string' && r.error !== '' ? { error: r.error } : {}),
      };
    }
    // Every step of a turn shows it is alive; only a reply in progress brings words.
    const step = m.step_update as { text_delta?: unknown } | undefined;
    return m.event === 'step_update' ? { kind: 'delta', text: typeof step?.text_delta === 'string' ? step.text_delta : '' } : null;
  }
  // A refusal the CLI retries quietly for minutes (z.ai over its limit, 22 Dec 2026: ten api_retry 429 lines and no
  // result for over 40 s): the first one ends the turn as an error, so the provider rests at once and the next answers.
  // Other retries (overloaded, 5xx, network) say nothing for us, as before.
  if (m.type === 'system' && m.subtype === 'api_retry') {
    const status = typeof m.error_status === 'number' ? m.error_status : undefined;
    const kind = typeof m.error === 'string' ? m.error : '';
    if ((status !== undefined && [401, 402, 429].includes(status)) || /^(?:rate_limit|billing_error|authentication_failed)$/.test(kind)) {
      return { kind: 'result', isError: true, error: ['API Error:', status === undefined ? '' : String(status), kind, '(retrying)'].filter((part) => part !== '').join(' ') };
    }
    return null;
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
  child: ChildProcess; at: number; over: boolean; answered: boolean; dialect: WarmDialect; noPictures: boolean;
  name?: string;
  intro?: string;
  answer?: (line: WarmStreamEvent | null) => void; writes?: (more: string) => void;
}

export class WarmModel {
  private ready: Waiting[] = [];
  private starting: Promise<void> | undefined;
  private idle: NodeJS.Timeout | undefined;
  private downUntil = 0;
  private idleMs = KEEP_MS;
  private hasAnswered = false;
  private generation = 0;
  /** Asks waiting for an answer; they get none at once when the model turns out to be down. */
  private readonly waiting = new Set<() => void>();

  /** command: how to start it; undefined when it cannot be started ahead here. onDown: told when a quota/credit/auth error pauses it. provider: shared health key. */
  constructor(
    private readonly command: () => Promise<WarmCommand | undefined>,
    private readonly onDown?: () => void,
    readonly provider?: LiveProviderId,
    /** Only an error that says quota or sign-in rests it: the drawing shares its providers with the planner. */
    private readonly restsOnRefusalOnly = false,
    /** How many processes wait; each takes about 135 MB. */
    private readonly waits = READY,
  ) {}

  private isDown(now = Date.now()): boolean {
    return this.provider ? !liveProviderReady(this.provider, now) : now < this.downUntil;
  }

  /** prime: whether a process started ahead answers its first turn first (never one started for a message waiting now). */
  private async begin(prime: boolean, generation?: number): Promise<Waiting | undefined> {
    if (prime && this.isDown()) return undefined;
    if (this.provider && !liveProviderReady(this.provider)) return undefined;
    const how = await this.command().catch(() => undefined);
    if (how === undefined) return undefined;
    if (generation !== undefined && generation !== this.generation) return undefined;
    if (this.provider && !liveProviderReady(this.provider)) return undefined;
    this.idleMs = how.idleMs ?? KEEP_MS;
    const child = spawn(how.command, how.args, { cwd: how.cwd, env: how.env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const one: Waiting = { child, at: Date.now(), over: false, answered: false, dialect: how.dialect ?? 'claude', noPictures: how.noPictures === true, name: how.name, intro: how.intro };
    const end = (): void => { one.over = true; one.answer?.(null); };
    const meter = new UseMeter(how.name ?? one.dialect);
    let rest = '';
    child.stdout?.on('data', (part: Buffer) => {
      rest += part.toString('utf8');
      for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
        const line = rest.slice(0, at);
        rest = rest.slice(at + 1);
        try {
          meter.line(line, one.dialect);
          const ev = parseWarmLine(line, one.dialect);
          if (ev?.kind === 'result') one.answer?.(ev);
          else if (ev?.kind === 'delta') one.writes?.(ev.text ?? '');
        } catch { /* not a message */ }
      }
    });
    child.on('error', end);
    child.on('exit', end);
    child.on('close', () => meter.end());
    child.stdin?.on('error', end);
    if (!prime || how.primer === undefined) return one;
    if (await this.prime(one, how.primer)) return one;
    one.child.kill();
    this.down();
    return undefined;
  }

  /** errText: the error that caused it, when one did; a reset it states sets how long (downMsFor). */
  private down(errText = ''): void {
    const ms = downMsFor(errText);
    if (this.provider) markLiveProviderDown(this.provider, ms);
    else this.downUntil = Date.now() + ms;
    for (const one of this.ready) one.child.kill();
    this.ready = [];
    for (const stop of [...this.waiting]) stop();
    try { this.onDown?.(); } catch { /* a listener is never worth a failed answer */ }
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
    const generation = this.generation;
    this.arm();
    return (this.starting ??= this.fill(generation).finally(() => {
      this.starting = undefined;
      // The ones just started may have said how long they are kept.
      if (generation === this.generation) this.arm();
    }));
  }

  private arm(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.end(), this.idleMs);
    this.idle.unref();
  }

  private async fill(generation: number): Promise<void> {
    const usable = (one: Waiting): boolean => !one.over && Date.now() - one.at < OLDEST_MS;
    for (const one of this.ready) if (!usable(one)) one.child.kill();
    this.ready = this.ready.filter(usable);
    // Both at once: one that answers a first turn first takes seconds to be ready.
    const ones = await Promise.all(Array.from({ length: this.waits - this.ready.length }, () => this.begin(true, generation)));
    for (const one of ones) {
      if (one === undefined || one.over) continue;
      if (generation !== this.generation || this.isDown()) one.child.kill();
      else this.ready.push(one);
    }
  }

  end(): void {
    this.generation++;
    clearTimeout(this.idle);
    if (!this.provider) this.downUntil = 0;
    this.hasAnswered = false;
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
    if (this.isDown()) return Promise.resolve(null);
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
        const sentPicture = !mine.noPictures && picture !== undefined;
        mine.answer = (line) => {
          if (line !== null && line.kind === 'result' && line.isError !== true && typeof line.text === 'string' && line.text.trim() !== '') {
            mine.answered = true;
            this.hasAnswered = true;
            done({ text: line.text.trim(), ms: Date.now() - began, ...(typeof line.out === 'number' ? { out: line.out } : {}), ...(mine.name !== undefined ? { name: mine.name } : {}), ...(picture !== undefined && mine.noPictures ? { pictureLeftOut: true } : {}) });
          } else {
            const errText = line !== null && line.isError === true ? (line.error ?? line.text ?? '') : '';
            // Pause on quota/credit/auth errors at any time, or on any first error/exit before the model has answered once (with no picture sent).
            if ((errText !== '' && DOWN_ERROR_RE.test(errText)) || (!this.restsOnRefusalOnly && !this.hasAnswered && !sentPicture && (line === null || line.isError === true))) this.down(errText);
            fails(mine);
          }
        };
        const introText = mine.intro ? mine.intro + '\n\n---\n\n' : '';
        const content = mine.noPictures || picture === undefined
          ? `${introText}${turn}`
          : [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: picture } }, { type: 'text', text: `${introText}${turn}` }];
        mine.child.stdin?.write(formatWarmInput(content, mine.dialect));
      };
      void begin();
    });
  }
}

/** The planner's ordered providers, each tried in turn. Stale speech stops the walk before another provider is asked. */
export interface WarmChainEntry {
  provider: LiveProviderId;
  model: Pick<WarmModel, 'ask' | 'start' | 'end'>;
}
export class WarmChain {
  constructor(private readonly entries: WarmChainEntry[]) {}

  /** most: how many of those that can answer have processes waiting; the others start when they are asked. */
  start(most = this.entries.length): Promise<void> {
    return Promise.all(this.entries.filter(({ provider }) => liveProviderReady(provider)).slice(0, most).map(({ model }) => model.start().catch(() => undefined)))
      .then(() => undefined);
  }

  end(): void {
    for (const { model } of this.entries) model.end();
  }

  async ask(
    turn: string,
    limit: { quiet: number; most: number },
    picture?: string,
    onText?: (text: string) => void,
    stale?: () => boolean,
  ): Promise<WarmAnswer | null> {
    for (const { provider, model } of this.entries) {
      if (stale?.()) return null;
      if (!liveProviderReady(provider)) continue;
      const made = await model.ask(turn, limit, picture, onText).catch(() => null);
      if (made !== null) return made;
      if (stale?.()) return null;
    }
    return null;
  }
}
