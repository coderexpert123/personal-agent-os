/**
 * Brief 21 (2026-12-17): ONE standing "pa recall --serve-related" child for the
 * earlier-conversations search, instead of one cold "pa recall --related"
 * process per message. Protocol: one JSON object per line; request on stdin
 * { id, task_id, limit }, reply on stdout { id, ok: true, conversations } or
 * { id, ok: false, error }; the child writes { ready: true } once its model
 * load has settled.
 *
 * search() REJECTS on every failure (no reply in time, ok:false, child died):
 * a failure is never an empty list, so the caller can tell "none found" from
 * "did not finish". The child and its pipes are unref'ed, so they never keep
 * the app or a test process alive.
 */

import { spawn, type ChildProcess } from 'node:child_process';

export interface RelatedItem {
  conversation_id: string;
  title: string;
  recap: string;
  last_at: string;
}

export interface RelatedHelperOptions {
  command: string;
  args: string[];
  /** Per-search limit, counted from the call. Default 20000. */
  timeoutMs?: number;
  log: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
  /**
   * A timeout kills the child only when at least 3 timeouts passed since it last
   * said anything AND it has written nothing to stdout for this long, counted
   * from its start or its last valid JSON line. Default 120000.
   */
  silentKillMs?: number;
  /** Clock for the restart pauses (tests). Default Date.now. */
  now?: () => number;
}

export interface RelatedHelper {
  search(taskId: string): Promise<RelatedItem[]>;
  /** Start the child without a search (never awaited, never throws). */
  warm(): void;
  /** End stdin; kill the child if it still runs after 2 s. Later searches reject. */
  stop(): void;
}

const RELATED_LIMIT = 6;
const DEFAULT_TIMEOUT_MS = 20000;
const RESTART_PAUSES_MS = [1000, 5000, 30000];
const TIMEOUTS_BEFORE_KILL = 3;
const DEFAULT_SILENT_KILL_MS = 120000;
const STOP_KILL_MS = 2000;

interface Pending {
  taskId: string;
  startedAt: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (items: RelatedItem[]) => void;
  reject: (err: Error) => void;
}

function mapItems(conversations: unknown): RelatedItem[] {
  const out: RelatedItem[] = [];
  if (!Array.isArray(conversations)) return out;
  for (const c of conversations as Array<Record<string, unknown>>) {
    if (typeof c?.conversation_id !== 'string') continue;
    out.push({
      conversation_id: c.conversation_id,
      title: typeof c.title === 'string' ? c.title : '',
      recap: typeof c.recap === 'string' ? c.recap : '',
      last_at: typeof c.last_at === 'string' ? c.last_at : '',
    });
  }
  return out;
}

export function createRelatedHelper(opts: RelatedHelperOptions): RelatedHelper {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const silentKillMs = opts.silentKillMs ?? DEFAULT_SILENT_KILL_MS;
  const now = opts.now ?? Date.now;
  const pending = new Map<string, Pending>();
  let child: ChildProcess | undefined;
  let stopped = false;
  let nextId = 1;
  let deaths = 0; // consecutive deaths without a reply in between
  let pauseUntil = 0;
  let timeoutRun = 0; // timeouts since the child last wrote a valid JSON line
  let lastStdoutAt = 0; // child start, or its last valid JSON line (Date.now)
  let startedAtMs = 0;
  let readyLogged = false;

  const rejectAll = (why: string): void => {
    for (const [id, p] of [...pending]) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(new Error(why));
    }
  };

  /** The child is gone (exit/error): reject everything waiting, start the pause. */
  const onDeath = (dead: ChildProcess, why: string): void => {
    if (child !== dead) return; // already retired on purpose
    child = undefined;
    deaths += 1;
    pauseUntil = now() + RESTART_PAUSES_MS[Math.min(deaths, RESTART_PAUSES_MS.length) - 1];
    rejectAll('related helper ' + why);
  };

  /** Drop a child on purpose (repeated timeouts AND long stdout silence): no pause, the next search starts fresh. */
  const retire = (c: ChildProcess): void => {
    if (child === c) child = undefined;
    try { c.stdin?.end(); } catch { /* already closed */ }
    try { c.kill(); } catch { /* already gone */ }
    rejectAll('related helper restarted after repeated timeouts and silence');
  };

  const onLine = (line: string): void => {
    let msg: { id?: unknown; ok?: unknown; ready?: unknown; error?: unknown; conversations?: unknown };
    try { msg = JSON.parse(line); } catch { return; }
    if (msg === null || typeof msg !== 'object') return;
    // Any valid JSON line, the ready line included, proves the child is alive.
    timeoutRun = 0;
    lastStdoutAt = Date.now();
    if (msg.ready === true) {
      if (!readyLogged) {
        readyLogged = true;
        opts.log('info', 'related conversations helper ready', { ms: Date.now() - startedAtMs });
      }
      return;
    }
    if (typeof msg.id !== 'string') return;
    deaths = 0;
    const p = pending.get(msg.id);
    if (p === undefined) return; // late reply to a timed-out request
    clearTimeout(p.timer);
    pending.delete(msg.id);
    if (msg.ok === true && Array.isArray(msg.conversations)) p.resolve(mapItems(msg.conversations));
    else p.reject(new Error(typeof msg.error === 'string' && msg.error !== '' ? msg.error.slice(0, 200) : 'unexpected reply'));
  };

  const ensureChild = (): ChildProcess => {
    if (stopped) throw new Error('related helper stopped');
    if (child !== undefined) return child;
    if (now() < pauseUntil) throw new Error('related helper unavailable: restart pause after a crash');
    startedAtMs = Date.now();
    lastStdoutAt = startedAtMs;
    timeoutRun = 0;
    readyLogged = false;
    let c: ChildProcess;
    try {
      c = spawn(opts.command, opts.args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      deaths += 1;
      pauseUntil = now() + RESTART_PAUSES_MS[Math.min(deaths, RESTART_PAUSES_MS.length) - 1];
      throw new Error('related helper could not start: ' + (e instanceof Error ? e.message : String(e)).slice(0, 150));
    }
    child = c;
    let buf = '';
    c.stdout?.setEncoding('utf8');
    c.stdout?.on('data', (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line !== '') onLine(line);
        nl = buf.indexOf('\n');
      }
    });
    // stderr is drained and dropped, except the first line of each start.
    let errBuf = '';
    let errLogged = false;
    c.stderr?.setEncoding('utf8');
    c.stderr?.on('data', (chunk: string) => {
      if (errLogged) return;
      errBuf += chunk;
      const nl = errBuf.indexOf('\n');
      if (nl >= 0 || errBuf.length > 300) {
        errLogged = true;
        opts.log('info', 'related conversations helper stderr', { line: errBuf.slice(0, nl >= 0 ? nl : 300).slice(0, 300) });
      }
    });
    c.stdin?.on('error', () => { /* EPIPE: the exit handler reports it */ });
    c.stdout?.on('error', () => {});
    c.stderr?.on('error', () => {});
    c.on('error', (e) => onDeath(c, 'failed: ' + e.message.slice(0, 150)));
    c.on('exit', (code, sig) => onDeath(c, 'exited (' + (code ?? sig ?? '?') + ')'));
    c.unref();
    (c.stdin as unknown as { unref?: () => void } | null)?.unref?.();
    (c.stdout as unknown as { unref?: () => void } | null)?.unref?.();
    (c.stderr as unknown as { unref?: () => void } | null)?.unref?.();
    return c;
  };

  const doSearch = (taskId: string): Promise<RelatedItem[]> => {
    let c: ChildProcess;
    try { c = ensureChild(); } catch (e) { return Promise.reject(e); }
    return new Promise<RelatedItem[]>((resolve, reject) => {
      const id = String(nextId++);
      const timer = setTimeout(() => {
        if (!pending.delete(id)) return;
        timeoutRun += 1;
        reject(new Error('timed out after ' + timeoutMs + ' ms'));
        if (child === c && timeoutRun >= TIMEOUTS_BEFORE_KILL && Date.now() - lastStdoutAt >= silentKillMs) {
          timeoutRun = 0;
          retire(c);
        }
      }, timeoutMs);
      pending.set(id, { taskId, startedAt: Date.now(), timer, resolve, reject });
      try {
        c.stdin?.write(JSON.stringify({ id, task_id: taskId, limit: RELATED_LIMIT }) + '\n');
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error('could not write to the helper: ' + (e instanceof Error ? e.message : String(e)).slice(0, 120)));
      }
    });
  };

  return {
    async search(taskId: string): Promise<RelatedItem[]> {
      const t0 = Date.now();
      try {
        return await doSearch(taskId);
      } catch (e) {
        opts.log('warn', 'related conversations unavailable', {
          taskId,
          why: (e instanceof Error ? e.message : String(e)).slice(0, 200),
          ms: Date.now() - t0,
        });
        throw e;
      }
    },
    warm(): void {
      try { ensureChild(); } catch { /* a failed warm-up shows on the first search */ }
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      rejectAll('related helper stopped');
      const c = child;
      child = undefined;
      if (c === undefined) return;
      try { c.stdin?.end(); } catch { /* already closed */ }
      if (c.exitCode !== null || c.signalCode !== null) return;
      const killer = setTimeout(() => { try { c.kill(); } catch { /* gone */ } }, STOP_KILL_MS);
      c.once('exit', () => clearTimeout(killer));
    },
  };
}
