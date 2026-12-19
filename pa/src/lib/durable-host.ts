/**
 * The runner of one durable worker on Windows (lib/durable-run.ts). A script of
 * its own: it loads nothing from pa, so a rebuild under it changes nothing.
 *
 * Windows ties a child to its parent twice. Node puts every child in a job that
 * closes with the parent, and `taskkill /T` walks the parent links. So the app
 * server never starts a worker itself:
 *
 *   server -> starter (exits at once) -> runner -> cmd.exe -> the worker
 *
 * Starter and runner are `detached`, which keeps them out of the job, and the
 * starter's exit cuts the parent link. The worker below the runner is started as
 * the server used to start it: not detached, one hidden console for its whole
 * chain (docs: root-extracts § worker-console-shape).
 *
 * The registered pid is cmd.exe's, so everything that reads or kills a worker's
 * process tree sees the shape it always saw.
 */
import { spawn } from 'child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';

/** What the server hands to the runner, as a file (the environment travels as
 *  the process environment, never on disk). */
export interface DurableHostSpec {
  commandLine: string;
  cwd: string;
  stdinPath?: string;
  stdoutPath: string;
  stderrPath: string;
  exitPath: string;
  /** The runner reports here: `{"pid":n}` or `{"error":"..."}`. */
  startedPath: string;
  /** The worker-pids entry, without its pid and start time. */
  entry: Record<string, unknown>;
  pidsDir: string;
}

function writeWhole(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  for (let attempt = 1; ; attempt++) {
    try { renameSync(tmp, path); return; } catch (err) {
      // Windows refuses while something reads the file (a scanner, a listing).
      if (attempt === 20) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

function startRunner(specPath: string): void {
  spawn(process.execPath, [__filename, 'run', specPath], {
    detached: true, stdio: 'ignore', windowsHide: true, cwd: dirname(specPath),
  }).unref();
}

function run(specPath: string): void {
  // Claim the spec: a server that gave up waiting removed it, and then nothing
  // may start (its failover already runs the task).
  const claimed = `${specPath}.taken`;
  try { renameSync(specPath, claimed); } catch { return; }
  const spec = JSON.parse(readFileSync(claimed, 'utf8')) as DurableHostSpec;
  const fds: number[] = [];
  const open = (path: string, flags: string): number => {
    const fd = openSync(path, flags, 0o600);
    fds.push(fd);
    return fd;
  };
  try {
    const child = spawn(spec.commandLine, {
      cwd: spec.cwd,
      shell: true,
      windowsHide: true,
      stdio: [spec.stdinPath !== undefined ? open(spec.stdinPath, 'r') : 'ignore', open(spec.stdoutPath, 'a'), open(spec.stderrPath, 'a')],
    });
    child.on('error', (err) => writeWhole(spec.startedPath, JSON.stringify({ error: err.message })));
    child.on('exit', (code) => {
      // The host removes the run's files when it is done with it (a stop): then
      // nobody reads the code.
      if (existsSync(claimed)) writeWhole(spec.exitPath, String(code ?? 1));
    });
    if (child.pid === undefined) return; // 'error' reports it
    // Registered by the runner, not the server: a server that dies right now
    // still leaves a run the next one finds.
    mkdirSync(spec.pidsDir, { recursive: true });
    writeWhole(join(spec.pidsDir, `${child.pid}.json`), JSON.stringify({ pid: child.pid, ...spec.entry, startedAt: new Date().toISOString() }));
    writeWhole(spec.startedPath, JSON.stringify({ pid: child.pid }));
  } catch (err) {
    writeWhole(spec.startedPath, JSON.stringify({ error: (err as Error).message }));
  } finally {
    for (const fd of fds) { try { closeSync(fd); } catch { /* the worker holds its own copy */ } }
  }
}

if (require.main === module) {
  const [mode, specPath] = process.argv.slice(2);
  if (mode === 'start') startRunner(specPath);
  else if (mode === 'run') run(specPath);
}
