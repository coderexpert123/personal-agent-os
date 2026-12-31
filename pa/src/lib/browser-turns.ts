/**
 * Turn-taking on the shared PA Chrome: which conversation works in which tab
 * and on which site, as rows on the blackboard. Every decision is made and
 * written inside one Blackboard.updateRows call.
 *
 * No console output and no log() here: this runs inside a stdio MCP server
 * (the Wingman plugin), where stdout is the protocol.
 */

import { execFile } from 'child_process';
import { platform } from 'os';
import { promisify } from 'util';
import { blackboard, isPidAlive, type LockEntry } from '../blackboard.js';
import { getProcessSnapshot } from '../process-tree.js';

export const TAB = 'browser-tab:';
export const SITE = 'browser-site:';
export const WAIT = 'browser-wait:';
export const SITE_IDLE_MS = 3 * 60_000;
export const TAB_IDLE_MS = 30 * 60_000;
export const WAIT_IDLE_MS = 90_000;
const RENEW_MS = 2 * 60_000;

type Env = NodeJS.ProcessEnv | Record<string, string | undefined>;

const execFileAsync = promisify(execFile);

export type ProcessTable = Map<number, { parentPid: number; cmdline: string }>;

async function processTable(): Promise<ProcessTable> {
  if (platform() === 'win32') return getProcessSnapshot();
  const { stdout } = await execFileAsync('ps', ['-ww', '-axo', 'pid=,ppid=,command='], {
    timeout: 10_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const table: ProcessTable = new Map();
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) table.set(Number(m[1]), { parentPid: Number(m[2]), cmdline: m[3] });
  }
  return table;
}

const baseName = (path: string) => path.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/, '');

/** A process that only carries a command on its way: a shell (login form
 *  included), env, timeout, python, or `pa` itself. */
function isWrapper(cmdline: string): boolean {
  const argv0 = /^\s*(?:"([^"]*)"|(\S+))/.exec(cmdline);
  if (!argv0) return false;
  const name = baseName(argv0[1] ?? argv0[2]).replace(/^-/, '');
  if (/^(sh|bash|zsh|dash|fish|cmd|powershell|pwsh|env|timeout|python[\d.]*)$/.test(name)) return true;
  return name === 'pa' || (name === 'node' && NODE_RUNS_PA.test(cmdline.slice(argv0[0].length)));
}

// The script node runs is `pa` or pa.js: the first argument after node's options.
// ps prints no quotes, so an absolute pa.js path may hold spaces.
const NODE_RUNS_PA = /^\s*(?:-\S+\s+)*(?:"(?:[^"]*[\\/])?pa(?:\.js)?"|(?:[^-"\s]\S*[\\/])?pa(?:\.js)?(?=\s|$)|(?:\/|[A-Za-z]:\\)(?:(?!\.[cm]?js\s| -).)*[\\/]pa\.js(?=\s|$))/;

const found = new Map<number, Promise<number>>();

/**
 * The process a caller lives in: walking up from `start` past shells and `pa`,
 * the first other process (the worker CLI). Both `pa browser` and the Wingman
 * server reach the same one, and it outlives a single command. `start` when the
 * walk finds nothing. Looked up once per start.
 */
export function workerPid(start: number = process.ppid, table?: ProcessTable): Promise<number> {
  const walk = (rows: ProcessTable): number => {
    let pid = start;
    for (let hops = 0; hops < 64 && pid > 1; hops++) {
      const row = rows.get(pid);
      if (!row) break;
      if (!isWrapper(row.cmdline)) return pid;
      pid = row.parentPid;
    }
    return start;
  };
  if (table) return Promise.resolve(walk(table));
  let result = found.get(start);
  if (!result) {
    result = processTable().then(walk, () => start);
    found.set(start, result);
  }
  return result;
}

export async function browserCaller(env: Env = process.env): Promise<string> {
  return env.PA_BUS_ADDRESS || env.PA_WORKER_RESOURCE || `pid:${await workerPid()}`;
}

export function siteKey(host: string, env: Env = process.env): string {
  const h = host.toLowerCase();
  const tenant = env.PA_WORKER_TENANT_ROLE === 'member' ? env.PA_VOICE_INBOX_TENANT : undefined;
  return tenant ? `${tenant}/${h}` : h;
}

function idleLimit(resource: string): number | undefined {
  if (resource.startsWith(SITE)) return SITE_IDLE_MS;
  if (resource.startsWith(TAB)) return TAB_IDLE_MS;
  if (resource.startsWith(WAIT)) return WAIT_IDLE_MS;
  return undefined;
}

export function inForce(row: LockEntry, now: number = Date.now()): boolean {
  const limit = idleLimit(row.resource);
  if (limit === undefined || !isPidAlive(row.pid)) return false;
  return now - Date.parse(row.used ?? row.heartbeat) <= limit;
}

/** Drops turn rows that are no longer in force; every other row is kept. */
function dropDead(rows: LockEntry[], now: number): LockEntry[] {
  return rows.filter((r) => idleLimit(r.resource) === undefined || inForce(r, now));
}

export async function othersUsingBrowser(caller?: string): Promise<LockEntry[]> {
  const me = caller ?? (await browserCaller());
  // A plain read, no store lock: this runs before every browser call.
  return (await blackboard.readRows()).filter(
    (r) => (r.resource.startsWith(TAB) || r.resource.startsWith(SITE)) && r.agent !== me && inForce(r),
  );
}

let renewing = false;

/** A long-lived holder (the MCP server) keeps its rows' heartbeats fresh so the
 *  blackboard's own purge leaves them; `used` still decides when a turn ends. */
function startRenewal(pid: number): void {
  if (renewing || pid !== process.pid) return;
  renewing = true;
  setInterval(() => {
    blackboard
      .updateRows((rows) => {
        const now = Date.now();
        let changed = false;
        const next = rows.map((r) => {
          if (r.pid !== process.pid || !inForce(r, now) || Date.parse(r.heartbeat) >= now) return r;
          changed = true;
          return { ...r, heartbeat: new Date(now).toISOString() };
        });
        return { rows: changed ? next : rows, result: undefined };
      })
      .catch(() => {});
  }, RENEW_MS).unref();
}

export async function takeTurn(
  host: string,
  opts: { caller?: string; pid?: number; waitMs?: number; holdMs?: number; pollMs?: number; env?: Env } = {},
): Promise<{ ok: true } | { ok: false; holder: string }> {
  const env = opts.env ?? process.env;
  const caller = opts.caller ?? (await browserCaller(env));
  const pid = opts.pid ?? process.pid;
  const pollMs = opts.pollMs ?? 1000;
  const deadline = Date.now() + (opts.waitMs ?? 0);
  const key = siteKey(host, env);
  const site = SITE + key;
  const wait = WAIT + key;

  for (;;) {
    const holder = await blackboard.updateRows<string | undefined>((rows) => {
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const kept = dropDead(rows, now);
      const mine = (r: LockEntry, resource: string) => r.resource === resource && r.agent === caller;
      const theirs = (r: LockEntry, resource: string) => r.resource === resource && r.agent !== caller;
      const held = kept.find((r) => mine(r, site));
      const since = kept.find((r) => mine(r, wait))?.since ?? nowIso;
      // The line is for callers without the turn: the holder is never behind its own waiters.
      const ahead = held
        ? undefined
        : kept
            .filter((r) => theirs(r, wait))
            .find((r) => (r.since ?? '') < since || (r.since === since && r.agent < caller));
      const blocker = kept.find((r) => theirs(r, site)) ?? ahead;
      const row = { agent: caller, pid, contextId: caller };
      if (!blocker) {
        const used = new Date(
          Math.max(held?.used ? Date.parse(held.used) : 0, now + (opts.holdMs ?? 0)),
        ).toISOString();
        // A turn held into the future keeps its process: a shorter-lived one of the
        // same caller must not take it along when it ends. (A dead one is dropped above.)
        if (held?.used && Date.parse(held.used) > now) row.pid = held.pid;
        // used >= now, so heartbeat = used also covers a turn held into the future.
        const next = kept.filter((r) => !mine(r, site) && !mine(r, wait));
        next.push({ resource: site, ...row, heartbeat: used, used });
        return { rows: next, result: undefined };
      }
      const next = kept.filter((r) => !mine(r, wait));
      next.push({ resource: wait, ...row, heartbeat: nowIso, used: nowIso, since });
      return { rows: next, result: blocker.agent };
    });
    if (holder === undefined) {
      startRenewal(pid);
      return { ok: true };
    }
    const left = deadline - Date.now();
    if (left <= 0) return { ok: false, holder };
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, left)));
  }
}

export async function endTurn(host: string, opts: { caller?: string; env?: Env } = {}): Promise<void> {
  const env = opts.env ?? process.env;
  const caller = opts.caller ?? (await browserCaller(env));
  const key = siteKey(host, env);
  await blackboard.updateRows((rows) => {
    const next = rows.filter(
      (r) => !(r.agent === caller && (r.resource === SITE + key || r.resource === WAIT + key)),
    );
    return { rows: next.length === rows.length ? rows : next, result: undefined };
  });
}

export async function markTab(
  tabId: string,
  opts: { caller?: string; pid?: number } = {},
): Promise<{ ok: true } | { ok: false; holder: string }> {
  const caller = opts.caller ?? (await browserCaller());
  const pid = opts.pid ?? process.pid;
  const resource = TAB + tabId;
  const holder = await blackboard.updateRows<string | undefined>((rows) => {
    const now = Date.now();
    const other = rows.find((r) => r.resource === resource && r.agent !== caller && inForce(r, now));
    if (other) return { rows, result: other.agent };
    const nowIso = new Date(now).toISOString();
    const next = dropDead(rows, now).filter((r) => r.resource !== resource);
    next.push({ resource, agent: caller, pid, heartbeat: nowIso, used: nowIso, contextId: caller });
    return { rows: next, result: undefined };
  });
  if (holder !== undefined) return { ok: false, holder };
  startRenewal(pid);
  return { ok: true };
}

export async function holdTurns(caller?: string): Promise<number> {
  const me = caller ?? (await browserCaller());
  return blackboard.updateRows((rows) => {
    const now = Date.now();
    let held = 0;
    // Oldest first, a millisecond apart: which of the caller's tabs is newest stays true.
    const order = rows
      .filter((r) => r.agent === me && inForce(r, now))
      .sort((a, b) => Date.parse(a.used ?? a.heartbeat) - Date.parse(b.used ?? b.heartbeat));
    const next = rows.map((r) => {
      const turnRow = r.resource.startsWith(TAB) || r.resource.startsWith(SITE);
      if (!turnRow || r.agent !== me || !inForce(r, now)) return r;
      held++;
      const used = new Date(Math.max(Date.parse(r.used ?? r.heartbeat), now + order.indexOf(r))).toISOString();
      return { ...r, used, heartbeat: used };
    });
    return { rows: held ? next : rows, result: held };
  });
}
