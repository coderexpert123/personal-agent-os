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
export interface FingerLine { command: string; args: string[] }

const KEEP_MS = 180_000;
/** A phone that could not be reached is tried again after this. */
const AGAIN_MS = 30_000;
const OPEN_MS = 12_000;
/** A press waits this long for a line that is only now being opened. */
const PATIENCE_MS = 3_000;
const ANSWER_MS = 4_000;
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

  end(): void {
    clearTimeout(this.idle);
    this.line?.child.kill();
    this.line = undefined;
  }
}
