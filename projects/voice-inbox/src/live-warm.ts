/**
 * A model started ahead, for live mode. Each answer used to start the claude CLI first, which took 1.2 of the
 * 4.2 s a turn (18 Dec 2026, six turns with the operator's own amount of text). Each process takes one message and
 * ends, so no turn sees another's. Two stand ready: people add a piece every 2 to 4 s, and a job's end is looked at
 * right after. Nothing waits once live mode was quiet for a while.
 */
import { spawn, type ChildProcess } from 'node:child_process';

export interface WarmCommand { command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string }
export interface WarmAnswer { text: string; ms: number; out?: number }

const READY = 2;
const KEEP_MS = 180_000;
/** A sign-in may be renewed meanwhile, so one that waited this long is replaced. */
const OLDEST_MS = 600_000;
/** Once it has begun, so many times the silence that a first word may take: it may be thinking. */
const STALLS = 8;

interface Result { type?: string; event?: { delta?: { text?: unknown } }; result?: unknown; is_error?: boolean; usage?: { output_tokens?: number } }
interface Waiting { child: ChildProcess; at: number; over: boolean; answer?: (line: Result | null) => void; writes?: (more: string) => void }

export class WarmModel {
  private ready: Waiting[] = [];
  private starting: Promise<void> | undefined;
  private idle: NodeJS.Timeout | undefined;

  /** command: how to start it; undefined when it cannot be started ahead here. */
  constructor(private readonly command: () => Promise<WarmCommand | undefined>) {}

  private async begin(): Promise<Waiting | undefined> {
    const how = await this.command().catch(() => undefined);
    if (how === undefined) return undefined;
    const child = spawn(how.command, how.args, { cwd: how.cwd, env: how.env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const one: Waiting = { child, at: Date.now(), over: false };
    const end = (): void => { one.over = true; one.answer?.(null); };
    let rest = '';
    child.stdout?.on('data', (part: Buffer) => {
      rest += part.toString('utf8');
      for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
        const line = rest.slice(0, at);
        rest = rest.slice(at + 1);
        try {
          const message = JSON.parse(line) as Result;
          if (message.type === 'result') one.answer?.(message);
          else if (message.type === 'stream_event') one.writes?.(typeof message.event?.delta?.text === 'string' ? message.event.delta.text : '');
        } catch { /* not a message */ }
      }
    });
    child.on('error', end);
    child.on('exit', end);
    child.stdin?.on('error', end);
    return one;
  }

  /** Has them waiting, for as long as live mode is used. */
  start(): Promise<void> {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.end(), KEEP_MS);
    this.idle.unref();
    return (this.starting ??= this.fill().finally(() => { this.starting = undefined; }));
  }

  private async fill(): Promise<void> {
    const usable = (one: Waiting): boolean => !one.over && Date.now() - one.at < OLDEST_MS;
    for (const one of this.ready) if (!usable(one)) one.child.kill();
    this.ready = this.ready.filter(usable);
    while (this.ready.length < READY) {
      const one = await this.begin();
      if (one === undefined) return;
      this.ready.push(one);
    }
  }

  end(): void {
    clearTimeout(this.idle);
    for (const one of this.ready) one.child.kill();
    this.ready = [];
  }

  /**
   * One message, one answer; null when none came. It may write for as long as it writes (operator, 19 Dec 2026: "you should
   * not restrict answers that take time"); most is only there for one that never ends. One that says nothing at all for
   * `quiet` is asked again beside itself, and the first answer counts. onText: all that was written so far.
   * picture: the screen as a JPEG in base64, 0.1 s on top.
   */
  ask(turn: string, limit: { quiet: number; most: number }, picture?: string, onText?: (text: string) => void): Promise<WarmAnswer | null> {
    const began = Date.now();
    const content = picture === undefined ? turn
      : [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: picture } }, { type: 'text', text: turn }];
    return new Promise((resolve) => {
      const going = new Map<Waiting, NodeJS.Timeout>();
      let tries = 0;
      let over = false;
      const done = (answer: WarmAnswer | null): void => {
        if (over) return;
        over = true;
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
        one ??= await this.begin();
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
          if (line !== null && line.is_error !== true && typeof line.result === 'string' && line.result.trim() !== '') {
            done({ text: line.result.trim(), ms: Date.now() - began, ...(typeof line.usage?.output_tokens === 'number' ? { out: line.usage.output_tokens } : {}) });
          } else fails(mine);
        };
        mine.child.stdin?.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
      };
      void begin();
    });
  }
}
