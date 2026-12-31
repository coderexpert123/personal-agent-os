/**
 * Durable worker runs (operator, 2026-12-18, vi-ab2c861c7748): a worker that
 * keeps working while the process that started it restarts.
 *
 * Before this, a lane worker's output went through pipes to the app server and
 * the worker sat in the server's own process group. Both ends tied its life to
 * the server: launchd kills every process left in a stopped job's group, and a
 * survivor would have died on its first write into a pipe nobody reads. So
 * every restart (a new build triggers one) cut every conversation mid-work.
 *
 * A durable run shares nothing with its host:
 *  - it leads its own process group (POSIX `detached` = setsid);
 *  - stdin comes from a file, stdout and stderr go to files;
 *  - the exit code is written to a file, because a later host is not the parent
 *    and cannot wait for it (POSIX: a one-line shell trailer).
 * On Windows a child is tied to its parent in other ways, so a small runner
 * starts the worker instead of the host (lib/durable-host.ts).
 * Its worker-pids entry carries a `durable` block naming those files. The next
 * host reads the same files from the start, so the stream parser sees exactly
 * what it would have seen without a restart.
 *
 * Every starter returns a ChildProcess look-alike (pid, stdout, stderr, 'error',
 * 'close'), so worker-exec runs ONE code path for a piped, a durable and a
 * picked-up run.
 */
import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { paHome } from '../paths.js';
import { feederScript, openLiveInbox, removeLiveFiles } from './live-inbox.js';
import type { DurableHostSpec } from './durable-host.js';

/** The files and settings of one durable run, stored on its worker-pids entry. */
export interface DurableRun {
  stdoutPath: string;
  /** Where this run starts in stdoutPath (a failover hop shares the file). */
  stdoutOffset: number;
  stderrPath: string;
  exitPath: string;
  promptPath: string;
  spawnedAtMs: number;
  cwd?: string;
  contextId?: string;
  /** Seconds, as in RunOptions. */
  timeout?: number;
  idleTimeout?: number;
  /** The per-model slot this run was admitted under. */
  capTag?: string;
}

const TAIL_POLL_MS = 200;
const READ_CHUNK = 256 * 1024;
/** After the process is gone: one more read, so the last bytes are never lost. */
const DRAIN_MS = 60;
/** The Windows runner writes the exit code just after the worker is gone; a run
 *  with neither process nor code for this long was killed together with it. */
const EXIT_CODE_GRACE_MS = process.platform === 'win32' ? 3_000 : 0;
/** Two node starts. Long, because this machine's disk can be swamped. */
const RUNNER_START_MS = 90_000;

export function durableRunsDir(): string {
  return join(paHome(), 'worker-runs');
}

/** The side files of a run (its stdout is the dispatch's tee file). */
export function durableRunPaths(dispatchId: string): Pick<DurableRun, 'stderrPath' | 'exitPath' | 'promptPath'> & { stdinPath: string } {
  const dir = durableRunsDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    stderrPath: join(dir, `${dispatchId}.err`),
    exitPath: join(dir, `${dispatchId}.exit`),
    promptPath: join(dir, `${dispatchId}.prompt`),
    stdinPath: join(dir, `${dispatchId}.stdin`),
  };
}

/** Remove a finished run's side files. The tee file stays (its own pruning). */
export function removeDurableRunFiles(run: Pick<DurableRun, 'stderrPath' | 'exitPath' | 'promptPath'>): void {
  const base = run.promptPath.replace(/\.prompt$/, '');
  removeLiveFiles(base);
  for (const p of [run.stderrPath, run.exitPath, run.promptPath, ...['.stdin', '.spec', '.spec.taken', '.started'].map((x) => base + x)]) {
    try { unlinkSync(p); } catch { /* absent */ }
  }
}

/** The run's exit code, or undefined while it has not written one (still
 *  running, or killed by a signal before it could). */
export function readDurableExit(run: Pick<DurableRun, 'exitPath'>): number | undefined {
  try {
    const n = Number.parseInt(readFileSync(run.exitPath, 'utf8').trim(), 10);
    return Number.isFinite(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

/** Follows a growing file and emits its bytes as 'data'. */
class FileTail extends EventEmitter {
  private fd: number | null = null;
  private pos: number;

  constructor(private readonly path: string, offset: number) {
    super();
    this.pos = offset;
  }

  /** Emit everything written so far. */
  pump(): void {
    if (this.fd === null) {
      try { this.fd = openSync(this.path, 'r'); } catch { return; }
    }
    const buf = Buffer.allocUnsafe(READ_CHUNK);
    for (;;) {
      let n = 0;
      try { n = readSync(this.fd, buf, 0, READ_CHUNK, this.pos); } catch { return; }
      if (n <= 0) return;
      this.pos += n;
      this.emit('data', Buffer.from(buf.subarray(0, n)));
    }
  }

  close(): void {
    if (this.fd !== null) {
      try { closeSync(this.fd); } catch { /* already closed */ }
      this.fd = null;
    }
  }
}

class DurableChild extends EventEmitter {
  readonly stdin = null;
  readonly stdout: FileTail;
  readonly stderr: FileTail;
  private timer: NodeJS.Timeout | undefined;
  private ended = false;

  constructor(readonly pid: number | undefined, run: DurableRun, private readonly poll?: () => { code: number | null } | undefined) {
    super();
    this.stdout = new FileTail(run.stdoutPath, run.stdoutOffset);
    this.stderr = new FileTail(run.stderrPath, 0);
    const tick = (): void => {
      if (this.ended) return;
      // Ended is read BEFORE the pump: bytes written just before the exit are
      // then always in this pump or in finish()'s drain.
      const over = this.poll?.();
      this.pump();
      if (over !== undefined) { this.finish(over.code, null); return; }
      this.timer = setTimeout(tick, TAIL_POLL_MS);
    };
    this.timer = setTimeout(tick, 0);
  }

  private pump(): void {
    this.stdout.pump();
    this.stderr.pump();
  }

  finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.ended) return;
    this.ended = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    setTimeout(() => {
      this.pump();
      this.stdout.close();
      this.stderr.close();
      this.emit('close', code, signal);
    }, DRAIN_MS);
  }

  fail(err: Error): void {
    if (this.ended) return;
    this.ended = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.stdout.close();
    this.stderr.close();
    this.emit('error', err);
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.pid === undefined) return false;
    try { return process.kill(this.pid, signal); } catch { return false; }
  }
}

const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export interface SpawnDurableArgs {
  /** The worker command line, already quoted for the shell. */
  commandLine: string;
  run: DurableRun;
  stdinPath: string;
  /** Text for the worker's stdin; undefined = no stdin (argv workers). */
  stdinText?: string;
  /** The worker takes messages while it runs (lib/live-inbox.ts): its input
   *  stays open and is fed from stdinPath. POSIX only, needs stdinText. */
  live?: boolean;
  prompt: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

const priv = { mode: 0o600 };

function writeRunInput(a: SpawnDurableArgs): void {
  writeFileSync(a.run.promptPath, a.prompt, priv);
  if (a.stdinText !== undefined) writeFileSync(a.stdinPath, a.stdinText, priv);
}

/** Start a worker that outlives this process (POSIX). */
export function spawnDurable(a: SpawnDurableArgs): ChildProcess {
  writeRunInput(a);
  const fds: number[] = [];
  const open = (path: string, flags: string): number => {
    const fd = openSync(path, flags, 0o600);
    fds.push(fd);
    return fd;
  };
  try {
    const exitQ = shQuote(a.run.exitPath);
    const base = a.run.promptPath.replace(/\.prompt$/, '');
    const live = a.live === true && a.stdinText !== undefined;
    if (live) openLiveInbox(base);
    const child = spawn(
      `${live ? feederScript(base, a.commandLine) : `${a.commandLine}\npa_code=$?`}\nprintf '%s' "$pa_code" > ${exitQ}.tmp && mv -f ${exitQ}.tmp ${exitQ}\nexit $pa_code`,
      {
        cwd: a.cwd,
        shell: true,
        env: a.env,
        stdio: [a.stdinText !== undefined && !live ? open(a.stdinPath, 'r') : 'ignore', open(a.run.stdoutPath, 'a'), open(a.run.stderrPath, 'a')],
        detached: true,
      },
    );
    const durable = new DurableChild(child.pid, a.run);
    child.on('error', (err) => durable.fail(err));
    child.on('exit', (code, signal) => durable.finish(code, signal));
    return durable as unknown as ChildProcess;
  } finally {
    // The child holds its own copies.
    for (const fd of fds) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

/** Start a worker that outlives this process (Windows): through the runner,
 *  which also registers it under `pidsDir`. Resolves with the worker's pid. */
export async function startDurableOnWindows(
  a: SpawnDurableArgs & { entry: Record<string, unknown>; pidsDir: string },
  startMs = RUNNER_START_MS,
): Promise<number> {
  writeRunInput(a);
  const base = a.run.promptPath.replace(/\.prompt$/, '');
  const specPath = `${base}.spec`;
  const startedPath = `${base}.started`;
  const spec: DurableHostSpec = {
    commandLine: a.commandLine,
    cwd: a.cwd,
    ...(a.stdinText !== undefined ? { stdinPath: a.stdinPath } : {}),
    stdoutPath: a.run.stdoutPath,
    stderrPath: a.run.stderrPath,
    exitPath: a.run.exitPath,
    startedPath,
    entry: a.entry,
    pidsDir: a.pidsDir,
  };
  writeFileSync(specPath, JSON.stringify(spec), priv);
  let failure: Error | undefined;
  const starter = spawn(process.execPath, [join(__dirname, 'durable-host.js'), 'start', specPath], {
    env: a.env, detached: true, stdio: 'ignore', windowsHide: true, cwd: durableRunsDir(),
  });
  starter.on('error', (err) => { failure = err; });
  starter.on('exit', (code) => { if (code !== 0) failure = new Error(`the runner's starter ended with code ${code}`); });
  starter.unref();
  const end = Date.now() + startMs;
  for (;;) {
    if (existsSync(startedPath)) {
      const said = JSON.parse(readFileSync(startedPath, 'utf8')) as { pid?: number; error?: string };
      if (said.pid === undefined) throw new Error(said.error ?? 'the runner did not start the worker');
      return said.pid;
    }
    if (failure !== undefined || Date.now() > end) {
      // Taking the spec back decides it: a runner that has not claimed it yet
      // never starts anything. One that has is about to report.
      let takenBack = true;
      try { unlinkSync(specPath); } catch { takenBack = false; }
      if (takenBack) throw failure ?? new Error(`no worker process after ${startMs} ms`);
      failure = undefined;
      if (Date.now() > end + startMs) throw new Error('the runner took the run and never reported');
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A run that never started: 'error' on the next tick, as spawn does it. */
export function failedDurable(run: DurableRun, err: Error): ChildProcess {
  const child = new DurableChild(undefined, run);
  setImmediate(() => child.fail(err));
  return child as unknown as ChildProcess;
}

/** Follow a run this process did not start itself. 'close' carries the code the run wrote
 *  for itself, or null when it died without writing one. */
export function attachDurable(pid: number, run: DurableRun, isAlive: (pid: number) => boolean): ChildProcess {
  let goneAt: number | undefined;
  return new DurableChild(pid, run, () => {
    // The exit file first: a finished run's pid may already be someone else's.
    if (existsSync(run.exitPath)) return { code: readDurableExit(run) ?? null };
    if (isAlive(pid)) return undefined;
    const code = readDurableExit(run); // written between the two reads
    goneAt ??= Date.now();
    if (code === undefined && Date.now() - goneAt < EXIT_CODE_GRACE_MS) return undefined;
    return { code: code ?? null };
  }) as unknown as ChildProcess;
}
