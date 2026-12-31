/**
 * A real finger on the phone, for live mode with full access. The app presses through Android's accessibility service,
 * and some things do not react to that or are never shown to it: a payment app's tiles, YouTube's slider, Gmail's
 * account list (operator, 18 Dec 2026: "you're not able to click a lot of things"). The gesture permission would let
 * the app make a touch itself, but it is part of what bank apps react to (A11yManifestPinTest). So the app asks for
 * one here, and it goes out over the phone's debugging link, which stays open while live mode is used: 15 ms there and
 * back and about 60 ms a touch, against 0.5 s for a link opened each time.
 */
import { spawn, type ChildProcess } from 'node:child_process';

/** points: the way of a 'stroke', which only the server itself fills in. */
export interface Finger { kind: string; x1?: number; y1?: number; x2?: number; y2?: number; ms?: number; text?: string; points?: Array<[number, number]> }
/** 'no-link': nothing was sent. 'unsure': it was sent, and no word came back, so it is never sent again. */
export type FingerMade = 'done' | 'no-link' | 'unsure';
/** 'refused': the PIN was typed and the phone is still locked. 'no-pad': no lock screen or no PIN screen to type into, so nothing was typed. 'no-pin': this computer keeps none for it. 'held': not typed, after two that did not work (PhoneLock). The others as for a touch. */
export type UnlockMade = FingerMade | 'refused' | 'no-pad' | 'no-pin' | 'held';
export interface FingerLine { command: string; args: string[] }

const KEEP_MS = 180_000;
/** A phone that could not be reached is tried again after this. */
const AGAIN_MS = 30_000;
const OPEN_MS = 12_000;
/** A press waits this long for a line that is only now being opened. */
const PATIENCE_MS = 3_000;
const ANSWER_MS = 4_000;
/** Waking it, the PIN, and up to 3 s until the lock screen is gone. */
const UNLOCK_MS = 25_000;
/** Added to the wait for each point of a stroke: a move takes about 50 ms on the phone. */
const POINT_MS = 150;

const isSpot = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 20_000;

/** The phone's own command for it; undefined for one that makes no sense. */
export function fingerCommand(f: Finger): string | undefined {
  if (f.kind === 'enter') return 'input keyevent 66';
  if (f.kind === 'type') {
    // "input text" reads %s as a space and takes plain letters only.
    if (typeof f.text !== 'string' || !/^[\x20-\x7e]{1,500}$/.test(f.text) || f.text.includes('%s')) return undefined;
    return "input text '" + f.text.replace(/'/g, "'\\''").replace(/ /g, '%s') + "'";
  }
  if (f.kind === 'stroke') {
    const points = f.points;
    if (!Array.isArray(points) || points.length < 2 || points.length > 60 || !points.every((p) => Array.isArray(p) && isSpot(p[0]) && isSpot(p[1]))) return undefined;
    const move = (what: string, [x, y]: [number, number]): string => `input motionevent ${what} ${x} ${y}`;
    // ";" and never "&&": the finger must come up even when one move failed.
    return [move('DOWN', points[0]), ...points.slice(1).map((p) => move('MOVE', p)), move('UP', points[points.length - 1])].join('; ');
  }
  if (!isSpot(f.x1) || !isSpot(f.y1)) return undefined;
  if (f.kind === 'tap') return `input tap ${f.x1} ${f.y1}`;
  // "&": the taps start 100 ms apart however long the phone takes to start "input". The answer is that of
  // "wait", which says ok also when a tap failed.
  if (f.kind === 'double') return `input tap ${f.x1} ${f.y1} & sleep 0.1; input tap ${f.x1} ${f.y1}; wait`;
  if (!isSpot(f.x2) || !isSpot(f.y2) || typeof f.ms !== 'number' || !Number.isInteger(f.ms) || f.ms < 50 || f.ms > 5_000) return undefined;
  const kind = f.kind === 'swipe' || f.kind === 'hold' ? 'swipe' : f.kind === 'drag' ? 'draganddrop' : undefined;
  return kind ? `input ${kind} ${f.x1} ${f.y1} ${f.x2} ${f.y2} ${f.ms}` : undefined;
}

/**
 * Opens the phone's own lock (operator, 31 Dec 2026). It waits for the PIN screen, because
 * digits sent earlier are lost. While the phone says that screen is not there, nothing is typed: another app may be in front of the lock screen. The digits and Enter each go out only while the lock screen is
 * there: a finger on the sensor in between must not send them into the app behind it. One try, and what the phone
 * says at the end decides, not that it was typed. p says afterwards whether the PIN went out. Undefined for what is no PIN.
 */
export function unlockCommand(pin: string): string | undefined {
  if (!/^\d{4,16}$/.test(pin)) return undefined;
  return 'p=0; s() { dumpsys window 2>/dev/null | grep -o "isKeyguardShowing=[a-z]*"; }; '
    + 'k() { case "$(s)" in *true*) return 0;; esac; return 1; }; '
    + 'u() { case "$(s)" in *true*) return 1;; *false*) return 0;; esac; return 1; }; '
    + 'b() { dumpsys activity service com.android.systemui/.SystemUIService 2>/dev/null | grep -o "isBouncerShowing(): [a-z]*"; }; '
    + '{ if ! u; then input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; sleep 0.3; '
    + 'n=0; w=; while [ $n -lt 6 ] && k; do w="$(b)"; case "$w" in *true*) break;; esac; [ $n -eq 2 ] && wm dismiss-keyguard; sleep 0.2; n=$((n+1)); done; sleep 0.3; '
    + 'case "$w" in *false*) ;; *) k && { p=1; input text ' + pin + '; }; sleep 0.4; k && input keyevent 66;; esac; '
    + 'n=0; while [ $n -lt 12 ] && ! u; do sleep 0.25; n=$((n+1)); done; fi; u; } </dev/null';
}

interface Line { child: ChildProcess; waiting: Map<number, (ok: boolean) => void> }

export class PhoneFinger {
  private line: Line | undefined;
  private opening: Promise<boolean> | undefined;
  private idle: NodeJS.Timeout | undefined;
  private failedAt = -Infinity;
  private count = 0;

  /** find: the command that opens a shell on the phone; undefined when it cannot be reached that way. */
  constructor(private readonly find: () => Promise<FingerLine | undefined>) {}

  /** Has the line open for as long as live mode is used. False when there is none. */
  start(): Promise<boolean> {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.end(), KEEP_MS);
    this.idle.unref();
    if (this.line && !this.opening) return Promise.resolve(true);
    if (!this.opening && Date.now() - this.failedAt < AGAIN_MS) return Promise.resolve(false);
    return (this.opening ??= this.open().finally(() => { this.opening = undefined; }));
  }

  private async open(): Promise<boolean> {
    const how = await this.find().catch(() => undefined);
    if (how !== undefined) {
      const child = spawn(how.command, how.args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      const line: Line = { child, waiting: new Map() };
      const over = (): void => {
        if (this.line === line) this.line = undefined;
        for (const done of [...line.waiting.values()]) done(false);
      };
      child.on('error', over);
      child.on('exit', over);
      child.stdin?.on('error', over);
      let rest = '';
      child.stdout?.on('data', (part: Buffer) => {
        rest += part.toString('utf8');
        for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
          const said = /^(ok|no)-(\d+)$/.exec(rest.slice(0, at).trim());
          rest = rest.slice(at + 1);
          if (said) line.waiting.get(Number(said[2]))?.(said[1] === 'ok');
        }
      });
      this.line = line;
      if (await this.run('true', OPEN_MS)) return true;
      child.kill();
    }
    this.failedAt = Date.now();
    return false;
  }

  /** One command and its answer. A line that gives none in time is dead. */
  private run(command: string, most: number): Promise<boolean> {
    const line = this.line;
    if (!line) return Promise.resolve(false);
    const n = ++this.count;
    return new Promise((resolve) => {
      const done = (ok: boolean): void => {
        clearTimeout(timer);
        line.waiting.delete(n);
        resolve(ok);
      };
      const timer = setTimeout(() => { done(false); line.child.kill(); }, most);
      line.waiting.set(n, done);
      line.child.stdin?.write(`${command} && echo ok-${n} || echo no-${n}\n`);
    });
  }

  async make(f: Finger): Promise<FingerMade> {
    const command = fingerCommand(f);
    if (command === undefined) return 'no-link';
    let timer: NodeJS.Timeout | undefined;
    const open = await Promise.race([this.start(), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), PATIENCE_MS); })]);
    clearTimeout(timer);
    if (!open || !this.line) return 'no-link';
    const most = ANSWER_MS + (f.kind === 'stroke' ? POINT_MS * f.points!.length : f.ms ?? 0);
    return (await this.run(command, most)) ? 'done' : 'unsure';
  }

  /** The phone's own lock, one try. PhoneLock sees to it that only one runs at a time. */
  async unlock(pin: string): Promise<UnlockMade> {
    const command = unlockCommand(pin);
    if (command === undefined) return 'no-pin';
    // They asked for just this, so a line that is only now being opened is waited for.
    if (!(await this.start()) || !this.line) return 'no-link';
    const { line } = this;
    if (await this.run(command, UNLOCK_MS)) return 'done';
    // A line that still answers means that the phone said no, and it knows whether the PIN went out.
    if (this.line !== line || !(await this.run('true', ANSWER_MS))) return 'unsure';
    return (await this.run('[ "$p" = 0 ]', ANSWER_MS)) ? 'no-pad' : 'refused';
  }

  end(): void {
    clearTimeout(this.idle);
    this.line?.child.kill();
    this.line = undefined;
  }
}

/** More wrong PINs lock the person out of their own phone, so after this many it is not typed again for a while. */
const LOCK_TRIES = 2;
const LOCK_REST_MS = 30 * 60_000;

/** The phone's lock with the PIN this computer keeps for it. The PIN is read anew each time; only one that did not work is remembered, and only what became of it leaves here. */
export class PhoneLock {
  private failed = { pin: '', times: 0, at: 0 };
  private busy: Promise<UnlockMade> | undefined;

  /** name: what the PIN is saved under; undefined when this computer keeps none. */
  constructor(private readonly o: {
    name: () => string | undefined;
    read: (name: string) => Promise<string | undefined>;
    type: (pin: string, name: string) => Promise<UnlockMade>;
    now?: () => number;
  }) {}

  can(): boolean {
    return this.o.name() !== undefined;
  }

  /** Two that ask at the same time share one try, and it counts once. */
  unlock(): Promise<UnlockMade> {
    return (this.busy ??= this.once().finally(() => { this.busy = undefined; }));
  }

  private async once(): Promise<UnlockMade> {
    const name = this.o.name();
    const pin = name === undefined ? undefined : await this.o.read(name).catch(() => undefined);
    if (name === undefined || pin === undefined || pin === '') return 'no-pin';
    const now = (this.o.now ?? Date.now)();
    const times = this.failed.pin === pin && now - this.failed.at < LOCK_REST_MS ? this.failed.times : 0;
    if (times >= LOCK_TRIES) return 'held';
    const made = await this.o.type(pin, name).catch(() => 'unsure' as const);
    if (made === 'done') this.failed = { pin: '', times: 0, at: 0 };
    // 'unsure' may have been typed, so it counts. For 'no-link' and 'no-pad' nothing was typed.
    else if (made === 'refused' || made === 'unsure') this.failed = { pin, times: times + 1, at: now };
    return made;
  }
}
