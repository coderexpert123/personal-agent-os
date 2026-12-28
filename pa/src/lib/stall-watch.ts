/**
 * Stuck-helper watch (PA-25, 2026-12-28). Decides from facts the caller has
 * already read whether a conversation helper shows no sign of work. Pure: no
 * I/O, no timers, no process access.
 *
 * Three arms, all from measured behaviour:
 *   quiet          a Claude-served helper whose stream stays silent. Its real
 *                  runs never paused for longer than 549 s (15,080 session
 *                  files, 60 days), so 12 minutes is outside anything seen.
 *   never-started  a plain-text helper (it prints nothing until its end by
 *                  design) that left no output, no progress note and no session
 *                  file since it was started.
 *   hung-tool      a Claude Code helper that prints nothing but tool-progress
 *                  lines (one every 30 s while any tool runs) for 45 minutes:
 *                  they count as output, so no other limit fires. CPU use or a
 *                  new process in the tree restarts this clock; an open call or
 *                  an old child does not.
 * Every other helper paused for up to 60 minutes and then answered, so no
 * shorter limit than the 45-minute ceiling is safe for it: no arm, no watch.
 *
 * Unknown never counts as idle. An open tool call, an open background task, a
 * child process started after the first seconds, CPU use anywhere in the
 * process tree, an unreadable process list, and a pause of the watch itself
 * (the machine slept) each restart the clock.
 */

/** Silence with no sign of work after which a helper counts as stuck. */
export const STUCK_LIMIT_MS = 12 * 60_000;
/** Tree CPU use over one check, as a share of one core, that counts as work.
 *  A waiting helper with its tool servers measured 0.07-0.23 %. */
export const CPU_BUSY_FRACTION = 0.01;
/** Children started this soon after the helper are its tool servers. */
export const START_UP_MS = 10_000;
/** Nothing but tool-progress lines for this long, with no CPU use and no new
 *  process, means the tool will not come back. */
export const HUNG_TOOL_LIMIT_MS = 45 * 60_000;
const CHECK_GAP_MS = 90_000;
const HEARTBEAT_SLACK_MS = 2_000;

/** Helpers whose stream is dense enough for the quiet arm. */
export const QUIET_LIMIT_WORKERS: ReadonlySet<string> = new Set(['claude', 'aclaude']);

/** Start of the run error of a stopped stuck helper. Never 'Killed: agy-':
 *  those prefixes put the worker on a cooldown. */
export const STUCK_STOP_ERROR = 'Killed: no sign of work';
/** What the task card says when no other helper could finish the work. */
export const STUCK_FAILED_REASON = 'The assistant stopped making progress, so it was stopped';

export function isStuckStop(error: string | undefined): boolean {
  return error !== undefined && error.startsWith(STUCK_STOP_ERROR);
}

export type StallArm = 'quiet' | 'never-started' | 'hung-tool';

export interface StallWatchConfig {
  worker: string;
  /** The worker prints one JSON event per line (output_format stream-json). */
  streamJson: boolean;
  /** When the helper process was started (the original start on a re-attach). */
  spawnedAtMs: number;
  /** The caller's check interval. */
  intervalMs: number;
  /** worker-exec's MCP_WRAPPER_SHAPE_RE, passed in so it keeps one home. */
  toolServerShape: RegExp;
  /** A Claude Code helper: it prints a progress line for as long as a tool runs. */
  claudeCode: boolean;
}

export interface StallProcess {
  pid: number;
  createdMs?: number;
  cpuMs?: number;
  cmdline?: string;
}

export interface StallFacts {
  now: number;
  /** Last byte on stdout or stderr. */
  lastOutputAtMs: number;
  /** At least one stdout byte in this run. */
  stdoutSeen: boolean;
  /** mtime of the lane's heartbeat file (progress notes touch it). */
  heartbeatMtimeMs?: number;
  /** The helper's process first, then all its descendants; undefined when the
   *  process list could not be read or the helper is not in it. */
  tree?: readonly StallProcess[];
}

export type StallSign = 'watch paused' | 'process list unreadable' | 'cpu' | 'open tool call'
  | 'open background task' | 'child process' | 'progress note';

export interface StallVerdict {
  /** Set when the helper counts as stuck. */
  stop?: StallArm;
  /** Milliseconds since the last sign of work. */
  quietMs: number;
  /** The sign that keeps a helper whose OUTPUT is already older than the limit. */
  keptBy?: StallSign;
}

export interface StallWatch {
  /** Feed every parsed stream event. */
  observe(event: unknown, now?: number): void;
  check(facts: StallFacts): StallVerdict;
  /** The caller found a reason to keep the helper: start counting again. */
  restart(now: number): void;
  /** Nothing but tool-progress lines since the last other event. */
  toolOnly(): boolean;
}

// Console and keep-awake companions of a command, never work themselves.
const COMPANION_RE = /(?:^|[\\/"'\s])(?:conhost(?:\.exe)?|caffeinate)(?:["'\s]|$)/i;

interface Timing { limitMs: number; startUpMs: number; hungToolMs: number }
const REAL_TIMING: Timing = { limitMs: STUCK_LIMIT_MS, startUpMs: START_UP_MS, hungToolMs: HUNG_TOOL_LIMIT_MS };
let timing: Timing = REAL_TIMING;
/** Test seam: shorter times. null restores the real ones. */
export function _setStallTimingForTest(t: Partial<Timing> | null): void {
  timing = t === null ? REAL_TIMING : { ...REAL_TIMING, ...t };
}

type Block = { type?: unknown; id?: unknown; tool_use_id?: unknown };
const TASK_OVER = new Set(['completed', 'failed', 'stopped', 'killed', 'cancelled']);

/** undefined = this helper has no arm (only the 45-minute ceiling covers it). */
export function createStallWatch(cfg: StallWatchConfig): StallWatch | undefined {
  const arm: StallArm | undefined = !cfg.streamJson ? 'never-started'
    : QUIET_LIMIT_WORKERS.has(cfg.worker) ? 'quiet' : cfg.claudeCode ? 'hung-tool' : undefined;
  if (arm === undefined) return undefined;

  const openCalls = new Set<string>();
  const openTasks = new Set<string>();
  let signAtMs = cfg.spawnedAtMs;
  let lastCheckMs: number | undefined;
  let lastCpu = new Map<number, number>();
  /** Since when the stream has carried only tool-progress lines. */
  let toolOnlySinceMs: number | undefined;

  /** Tree CPU since the last check; undefined when any process has no reading. */
  const cpuSinceLast = (tree: readonly StallProcess[]): number | undefined => {
    const cpu = new Map<number, number>();
    let used = 0;
    for (const p of tree) {
      if (p.cpuMs === undefined) return undefined;
      cpu.set(p.pid, p.cpuMs);
      const before = lastCpu.get(p.pid);
      used += before !== undefined && before <= p.cpuMs ? p.cpuMs - before : p.cpuMs;
    }
    lastCpu = cpu;
    return used;
  };

  const isWorkChild = (p: StallProcess): boolean => {
    if (p.createdMs !== undefined && p.createdMs <= cfg.spawnedAtMs + timing.startUpMs) return false;
    const line = p.cmdline ?? '';
    return !(cfg.toolServerShape.test(line) || COMPANION_RE.test(line));
  };

  /** A sign that holds at this very check. */
  const signNow = (f: StallFacts, sinceMs: number | undefined): StallSign | undefined => {
    const used = f.tree === undefined || f.tree.length === 0 ? undefined : cpuSinceLast(f.tree);
    if (sinceMs === undefined || sinceMs > Math.max(CHECK_GAP_MS, 3 * cfg.intervalMs)) return 'watch paused';
    if (used === undefined) return 'process list unreadable';
    if (used > CPU_BUSY_FRACTION * sinceMs) return 'cpu';
    if (arm === 'never-started') return undefined;
    if (openCalls.size > 0) return 'open tool call';
    if (openTasks.size > 0) return 'open background task';
    return f.tree!.slice(1).some(isWorkChild) ? 'child process' : undefined;
  };

  return {
    observe(event, now = Date.now()) {
      const e = event as { type?: unknown; subtype?: unknown; task_id?: unknown; patch?: { status?: unknown }; message?: { content?: unknown } } | null;
      if (e === null || typeof e !== 'object') return;
      if (e.type === 'tool_progress') { toolOnlySinceMs ??= now; return; }
      if (e.type === 'keep_alive') return;
      toolOnlySinceMs = undefined;
      if (e.type === 'system' && typeof e.task_id === 'string') {
        if (e.subtype === 'task_started') openTasks.add(e.task_id);
        else if (e.subtype === 'task_notification') openTasks.delete(e.task_id);
        else if (e.subtype === 'task_updated' && TASK_OVER.has(String(e.patch?.status))) openTasks.delete(e.task_id);
        return;
      }
      const content = e.message?.content;
      if (!Array.isArray(content)) return;
      for (const b of content as Block[]) {
        if (b === null || typeof b !== 'object') continue;
        if (e.type === 'assistant' && b.type === 'tool_use' && typeof b.id === 'string') openCalls.add(b.id);
        else if (e.type === 'user' && typeof b.tool_use_id === 'string') openCalls.delete(b.tool_use_id);
      }
    },
    check(f) {
      const sinceMs = lastCheckMs === undefined ? undefined : f.now - lastCheckMs;
      lastCheckMs = f.now;
      // Read before signNow replaces the list of the previous check. A polling
      // loop starts a new process each round; a child that was already there
      // says nothing about the tool.
      const newChild = f.tree?.slice(1).some((p) => isWorkChild(p) && !lastCpu.has(p.pid)) === true;
      const sign = signNow(f, sinceMs);
      if (sign !== undefined) signAtMs = f.now;
      if (arm !== 'never-started' && toolOnlySinceMs !== undefined) {
        if (newChild || sign === 'watch paused' || sign === 'process list unreadable' || sign === 'cpu') toolOnlySinceMs = f.now;
        if (f.now - toolOnlySinceMs >= timing.hungToolMs) return { stop: 'hung-tool', quietMs: f.now - toolOnlySinceMs };
      }
      signAtMs = Math.max(signAtMs, f.lastOutputAtMs);
      const noteMs = f.heartbeatMtimeMs ?? Number.NEGATIVE_INFINITY;
      if (arm === 'quiet') signAtMs = Math.max(signAtMs, noteMs);
      const quietMs = Math.max(0, f.now - signAtMs);
      if (arm === 'hung-tool') return { quietMs };
      if (arm === 'never-started' && (f.stdoutSeen || noteMs > cfg.spawnedAtMs + HEARTBEAT_SLACK_MS)) return { quietMs };
      if (quietMs >= timing.limitMs) return { stop: arm, quietMs };
      if (arm === 'quiet' && f.now - f.lastOutputAtMs >= timing.limitMs) return { quietMs, keptBy: sign ?? (f.now - noteMs < timing.limitMs ? 'progress note' : undefined) };
      return { quietMs };
    },
    restart(now) {
      signAtMs = now;
      if (toolOnlySinceMs !== undefined) toolOnlySinceMs = now;
    },
    toolOnly: () => toolOnlySinceMs !== undefined,
  };
}
