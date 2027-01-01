/**
 * The server's side of the quick hands engine: starts scripts/live-engine/engine.mjs with no environment and leave to
 * read its own folder only, speaks JSON lines with it, answers its calls through the host and kills it when it hangs.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HANDS, type HandsCall, type HandsEngine, type HandsHost, type HandsLack, type HandsRun } from './live-hands-types.js';

const LINE_MOST = 4_000_000;
const READY_MS = 5_000;
const LOST = 'memory was lost';
/** The newest lines of a long log; the engine is asked for so many. */
const TAIL = HANDS.lines - HANDS.lines_first;
const CALLS = new Set<string>(['elements', 'picture', 'press', 'type', 'key', 'drag', 'scroll', 'hold', 'judge', 'choose']);

// The system's own walls around the child, behind the one of the language: no network, no signals to other processes,
// and a limit of processor time, which ends an endless loop even when the server is gone. Each step replaces itself with
// the next, so the child stays one process.
const SH = '/bin/sh';
const SANDBOX = '/usr/bin/sandbox-exec';
const PROFILE = '(version 1)(allow default)(deny network*)(deny signal)(allow signal (target self))';
const CPU_S = 900;
let sandbox: boolean | undefined;
let said = false;

/** Does the system sandbox take the profile here? It refuses, for one, inside another sandbox. */
function sandboxed(): boolean {
  if (sandbox !== undefined) return sandbox;
  if (process.platform !== 'darwin' || !existsSync(SANDBOX)) return (sandbox = false);
  const { status } = spawnSync(SANDBOX, ['-p', PROFILE, '/usr/bin/true'], { env: {}, stdio: 'ignore', timeout: 5_000 });
  if (status === null) return false; // no answer in time: asked again at the next start
  return (sandbox = status === 0);
}

export function engineCommand(): { command: string; args: string[]; cwd: string } {
  const cwd = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'live-engine');
  let line = [process.execPath, '--permission', `--allow-fs-read=${cwd}`, '--max-old-space-size=512', join(cwd, 'engine.mjs')];
  if (sandboxed()) line = [SANDBOX, '-p', PROFILE, ...line];
  // The shell puts names of its own into the environment, which `env -i` empties again.
  if (existsSync(SH)) line = [SH, '-c', `ulimit -t ${CPU_S}; exec /usr/bin/env -i "$0" "$@"`, ...line];
  return { command: line[0], args: line.slice(1), cwd };
}

interface Child { proc: ChildProcess; ready: Promise<boolean>; setReady: (ok: boolean) => void; heard: number; watch?: NodeJS.Timeout; used: boolean; gone: boolean }
/** own: lines of the log that are this server's; left: lines of the program's left out of it. */
interface Run { n: number; log: string[]; own: number; left: number; began: number; timer?: NodeJS.Timeout; calls: Promise<void>; done: boolean; /** It read the news itself after the line of what came was logged. */ readNews?: true; finish: (ended: HandsRun['ended'], result?: string) => void }

export class Engine implements HandsEngine {
  private child?: Child;
  private current?: Run;
  private runs = 0;
  private lost = false;

  constructor(private host: HandsHost, private log: (line: string) => void = () => {}) {}

  start(): void { this.live(); }

  run(program: string, o: { values: Record<string, string>; lacks: HandsLack[]; most_ms: number; shown?: string }): Promise<HandsRun> {
    this.stop();
    return new Promise((resolve) => {
      const run: Run = {
        n: ++this.runs, log: [], own: 0, left: 0, began: Date.now(), calls: Promise.resolve(), done: false,
        finish: (ended, result = '') => {
          if (run.done) return;
          run.done = true;
          clearTimeout(run.timer);
          if (this.current === run) this.current = undefined;
          resolve({ ended, result, log: run.log, ms: Date.now() - run.began, ...(run.left ? { left: run.left } : {}) });
        },
      };
      this.current = run;
      if (this.lost) { run.log.push(LOST); run.own = 1; this.lost = false; }
      const child = this.live();
      void child.ready.then((ok) => {
        if (run.done) return;
        if (!ok) { this.drop(child, 'died'); run.finish('died'); return; }
        child.used = true;
        run.timer = setTimeout(() => { this.send(child, { stop: run.n }); run.finish('time'); }, o.most_ms);
        this.send(child, { run: run.n, program, values: o.values, lacks: o.lacks, shown: o.shown, tail: TAIL, news: true });
      });
    });
  }

  /** The lines the running program has logged so far. */
  sofar(): string[] { return [...(this.current?.log ?? [])]; }

  /** How many of its lines were left out of that. */
  left(): number { return this.current?.left ?? 0; }

  readNews(): boolean { return this.current?.readNews === true; }

  stop(): void {
    const run = this.current;
    if (!run) return;
    if (this.child) this.send(this.child, { stop: run.n });
    run.finish('stopped');
  }

  end(): void {
    this.current?.finish('stopped');
    const child = this.child;
    this.child = undefined;
    this.lost = false;
    if (child) this.kill(child);
  }

  private live(): Child {
    if (this.child) return this.child;
    const { command, args, cwd } = engineCommand();
    if (process.platform === 'darwin' && !args.includes(SANDBOX) && !said) { said = true; this.log('quick hands runs without the system sandbox'); }
    const proc = spawn(command, args, { cwd, env: {}, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let setReady!: (ok: boolean) => void;
    const ready = new Promise<boolean>((resolve) => { setReady = resolve; });
    const child: Child = { proc, ready, setReady, heard: Date.now(), used: false, gone: false };
    this.child = child;
    const late = setTimeout(() => setReady(false), READY_MS);
    void ready.then(() => clearTimeout(late));

    let ticked = Date.now();
    const watch = () => {
      const now = Date.now();
      if (now - ticked > 2_000) child.heard = now; // this process was held up, not the child
      ticked = now;
      if (now - child.heard >= HANDS.stuck_ms) this.drop(child, 'stuck');
      else child.watch = setTimeout(watch, 250);
    };
    child.watch = setTimeout(watch, 250);

    let held = '';
    proc.stdout!.setEncoding('utf8');
    proc.stdout!.on('data', (chunk: string) => {
      if (child.gone) return;
      held += chunk;
      let from = 0;
      for (let at = held.indexOf('\n'); at >= 0 && !child.gone; at = held.indexOf('\n', from)) {
        const line = held.slice(from, at);
        from = at + 1;
        if (line.length > LINE_MOST || !this.take(child, line)) this.drop(child, 'died');
      }
      held = held.slice(from);
      if (held.length > LINE_MOST) this.drop(child, 'died');
    });
    proc.stdin!.on('error', () => {});
    proc.on('error', () => this.drop(child, 'died'));
    proc.on('close', () => this.drop(child, 'died'));
    return child;
  }

  /** One line of the child; false when it is not of the agreed shape. */
  private take(child: Child, line: string): boolean {
    let m: any;
    try { m = JSON.parse(line); } catch { return false; }
    if (!m || typeof m !== 'object') return false;
    child.heard = Date.now();
    const run = this.current;
    if (m.alive === 1) return true;
    if (Number.isInteger(m.read_news)) { if (run && run.n === m.read_news) run.readNews = true; return true; }
    if (m.ready === true && m.helpers && typeof m.helpers === 'object') { child.setReady(true); return true; }
    if (typeof m.log === 'string' && Number.isInteger(m.run)) {
      // One more than the limit: an engine that sends no tail says in its last line how many were left out.
      if (run && run.n === m.run && run.log.length <= HANDS.lines + 1) run.log.push(m.log.slice(0, HANDS.line));
      return true;
    }
    if (Array.isArray(m.tail) && Number.isInteger(m.total) && Number.isInteger(m.run)) {
      if (m.tail.length !== TAIL || m.total <= HANDS.lines || !m.tail.every((one: unknown) => typeof one === 'string')) return false;
      if (run && run.n === m.run) {
        run.left = m.total - HANDS.lines;
        run.log = [...run.log.slice(0, run.own + HANDS.lines_first), '(' + run.left + ' lines left out)', ...m.tail.map((one: string) => one.slice(0, HANDS.line))];
      }
      return true;
    }
    if (Number.isInteger(m.end) && typeof m.ok === 'boolean' && typeof m.result === 'string') {
      if (run && run.n === m.end) run.finish(m.ok ? 'done' : 'error', m.result.slice(0, HANDS.result));
      return true;
    }
    if (Number.isInteger(m.call) && Number.isInteger(m.run) && CALLS.has(m.name) && m.args && typeof m.args === 'object' && !Array.isArray(m.args)) {
      if (run && run.n === m.run) this.answer(child, run, m.call, m.name, m.args);
      return true;
    }
    return false;
  }

  /**
   * Calls are answered one after another, in the order they came; only a question to the small model without a picture
   * holds nothing up, for it touches no screen: several lines are judged at the same time.
   */
  private answer(child: Child, run: Run, id: number, name: HandsCall, args: Record<string, unknown>): void {
    const aside = (name === 'judge' || name === 'choose') && args.picture !== true;
    const made = (aside ? Promise.resolve() : run.calls).then(async () => {
      if (run.done) return;
      let reply: Record<string, unknown>;
      try { reply = { answer: id, ok: true, data: await this.host(name, args) }; }
      catch (e) { reply = { answer: id, ok: false, why: e instanceof Error ? e.message : String(e) }; }
      if (!run.done) await this.send(child, reply);
    }).catch(() => this.drop(child, 'died'));
    if (!aside) run.calls = made;
  }

  private send(child: Child, message: unknown): Promise<void> {
    if (child.gone || child.proc.stdin!.write(JSON.stringify(message) + '\n')) return Promise.resolve();
    // The child is not reading: the next call waits, so that answers do not pile up here.
    return new Promise((done) => {
      const on = () => { child.proc.stdin!.off('drain', on); child.proc.off('close', on); done(); };
      child.proc.stdin!.on('drain', on);
      child.proc.on('close', on);
    });
  }

  private kill(child: Child): void {
    child.gone = true;
    clearTimeout(child.watch);
    child.setReady(false);
    child.proc.kill('SIGKILL');
  }

  /** The child hangs, broke the line rules or ended by itself. */
  private drop(child: Child, ended: 'stuck' | 'died'): void {
    if (child.gone) return;
    this.kill(child);
    if (this.child !== child) return;
    this.child = undefined;
    if (child.used) { this.lost = true; this.log(LOST); }
    this.current?.finish(ended);
  }
}
