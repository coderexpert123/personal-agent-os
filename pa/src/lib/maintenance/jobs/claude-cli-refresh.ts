/**
 * claude-cli-refresh — keep the Claude CLI current and notice new models quickly.
 *
 * Claude Code's own updater only runs while it is open in a terminal, and PA
 * uses it headless: the install stayed on 2.1.347 from 15 to 22 Dec 2026 while
 * 2.1.355 was out. Its model list (~/.claude/cache/model-catalog/<account>-cc.json,
 * fetchedAt/staleAt, about 1 h of life) is refetched only when a session starts
 * and the list is stale; `claude update` and `claude doctor` never refetch it.
 * The daily cli-model-catalog job therefore copied a list up to a day old.
 * Every 15 minutes (the list goes stale after 60 to 63 minutes; an hourly run
 * would usually find it not quite stale and take up to two hours):
 *
 *   A. `claude --version` (20 s) — no CLI, nothing to do.
 *   B. `claude update` (10 min) at most every 6 h, unless updates are disabled
 *      (DISABLE_AUTOUPDATER / DISABLE_UPDATES). ~/.claude.json's autoUpdates is
 *      deliberately NOT read: on native installs it is false while updates work.
 *   C. Refetch the list through a zero-token `claude -p /context ...` run when
 *      it is missing, stale, or the CLI version just changed.
 *   D. Compare it with PA's catalogue entry for `claude` (ids, non-alias live
 *      ids, alias targets).
 *   E. On a change, run cli-model-catalog then model-arrival-autopilot, unless
 *      either is already in flight. `autopilotPending` in the state file is set
 *      when a change is seen and cleared once the autopilot has run cleanly (no
 *      `detail.skipped`, no `detail.stepErrors`), so a deferred, thrown or
 *      returned failure is retried by a later run even though the comparison no
 *      longer differs.
 *
 * A failed update is thrown AFTER the catalog work, so the runner reports it.
 * Never starts model-profile-research: that spends model usage and stays daily.
 */

import { spawn } from 'child_process';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import { paHome } from '../../../paths.js';
import { killProcessTree } from '../../../process-tree.js';
import { writeFileAtomic } from '../../atomic-write.js';
import { readModelCatalogFile } from '../../model-catalog.js';
import type { ModelCatalogFile } from '../../model-catalog.js';
import { cliModelCatalogJob, readClaudeModelCatalog } from './cli-model-catalog.js';
import type { ClaudeModelCatalog } from './cli-model-catalog.js';
import { modelArrivalAutopilotJob } from './model-arrival-autopilot.js';
import { IN_FLIGHT } from '../in-flight.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';
import { vendorCommandEnv } from '../../vendor-env.js';

const HOUR_MS = 3_600_000;
const RUN_EVERY_MS = 15 * 60_000;
/** Claude Code updates at most this often (the CLI checks on its own too). */
const UPDATE_INTERVAL_MS = 6 * HOUR_MS;
const VERSION_TIMEOUT_MS = 20_000;
/** A slow download is not a failure. */
const UPDATE_TIMEOUT_MS = 10 * 60_000;
const REFETCH_TIMEOUT_MS = 60_000;

/** Verified 2026-12-22: exits 0 in about 3 s, spends 0 tokens, and refetches a
 *  stale model list. `--setting-sources=` is ONE token on purpose (shell:true
 *  loses an empty argument) and also skips the user's hooks. */
export const CLAUDE_CONTEXT_ARGS: readonly string[] = [
  '-p',
  '/context',
  '--output-format',
  'json',
  '--no-session-persistence',
  '--setting-sources=',
  '--strict-mcp-config',
];

const UPDATER_SWITCHES = ['DISABLE_AUTOUPDATER', 'DISABLE_UPDATES'] as const;

export interface ClaudeRunResult {
  code: number | null;
  stdout: string;
}

export interface ClaudeCliRefreshState {
  /** Epoch ms of the last `claude update` attempt (absent = never attempted). */
  lastUpdateAttemptAt?: number;
  lastUpdateOk?: boolean;
  /** Version observed after that attempt. */
  version?: string;
  /** A change was seen and the autopilot has not yet run successfully for it. */
  autopilotPending?: boolean;
}

/** Every outside effect, injectable. Defaults are the live install's. */
export interface ClaudeCliRefreshDeps {
  runClaude?: (args: string[], timeoutMs: number) => Promise<ClaudeRunResult>;
  readClaudeCatalog?: () => ClaudeModelCatalog | null;
  readPaCatalog?: () => ModelCatalogFile | null;
  rebuildCatalog?: (ctx: MaintenanceJobContext) => Promise<MaintenanceJobResult>;
  runAutopilot?: (ctx: MaintenanceJobContext) => Promise<MaintenanceJobResult>;
  readState?: () => Promise<ClaudeCliRefreshState | null>;
  writeState?: (state: ClaudeCliRefreshState) => Promise<void>;
  updatesDisabled?: () => boolean | Promise<boolean>;
}

/** `~/.pa/claude-cli-refresh.json` */
export function claudeCliRefreshStatePath(): string {
  return join(paHome(), 'claude-cli-refresh.json');
}

async function readStateFile(): Promise<ClaudeCliRefreshState | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(claudeCliRefreshStatePath(), 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as ClaudeCliRefreshState;
  } catch {
    return null; // unreadable means "never attempted"
  }
}

async function writeStateFile(state: ClaudeCliRefreshState): Promise<void> {
  await writeFileAtomic(claudeCliRefreshStatePath(), `${JSON.stringify(state, null, 2)}\n`);
}

function isTruthySetting(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value !== 'string') return false;
  const v = value.trim().toLowerCase();
  return v !== '' && v !== '0' && v !== 'false' && v !== 'no' && v !== 'off';
}

/** DISABLE_AUTOUPDATER / DISABLE_UPDATES set on the process env or in settings.json's env block. */
export function updatesDisabledIn(env: Record<string, string | undefined>, settings: unknown): boolean {
  if (UPDATER_SWITCHES.some((key) => isTruthySetting(env[key]))) return true;
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) return false;
  const block = (settings as Record<string, unknown>)['env'];
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return false;
  const envBlock = block as Record<string, unknown>;
  return UPDATER_SWITCHES.some((key) => isTruthySetting(envBlock[key]));
}

async function updatesDisabledOnDisk(): Promise<boolean> {
  let settings: unknown = null;
  try {
    settings = JSON.parse(await readFile(join(homedir(), '.claude', 'settings.json'), 'utf8'));
  } catch {
    settings = null;
  }
  return updatesDisabledIn(process.env, settings);
}

/**
 * The real runner: spawn `claude` with shell semantics (the .cmd shim on
 * Windows), stdin ignored, bounded by `timeoutMs`. NEVER rejects: a spawn
 * error or a timeout resolves `{ code: null }`.
 *
 * The time limit is our own timer, not spawn's `timeout`: with shell:true on
 * Windows that kills only cmd.exe, the real child keeps the pipes open and
 * 'close' never comes. The timer kills the whole tree and resolves at once.
 * `command` is for tests, which run a stand-in instead of the CLI.
 */
export async function spawnClaude(
  args: string[],
  timeoutMs: number,
  command = 'claude',
): Promise<ClaudeRunResult> {
  return await new Promise<ClaudeRunResult>((resolve) => {
    let stdout = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const done = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout });
    };
    try {
      const child = spawn(command, args, {
        shell: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: paHome(),
        env: vendorCommandEnv('claude'),
      });
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.resume(); // drained, never read
      child.on('error', () => done(null));
      child.on('close', (code) => done(code));
      timer = setTimeout(() => {
        if (child.pid !== undefined) killProcessTree(child.pid);
        // Let go of the pipes and the handle: nothing waits for 'close' now.
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        done(null);
      }, timeoutMs);
    } catch {
      done(null);
    }
  });
}

/**
 * The autopilot reports most failures by returning: `detail.skipped`
 * ('config-unreadable', 'partial-deps') or a non-empty `detail.stepErrors`.
 * Returns that value, or undefined for a clean run.
 */
function autopilotFailure(result: MaintenanceJobResult): unknown {
  const skipped = result.detail?.['skipped'];
  if (skipped !== undefined) return skipped;
  const stepErrors = result.detail?.['stepErrors'];
  return Array.isArray(stepErrors) && stepErrors.length > 0 ? stepErrors : undefined;
}

/** First `X.Y.Z` in the version banner; the raw text when there is none. */
function parseVersion(stdout: string): string {
  const match = stdout.match(/\d+\.\d+\.\d+/);
  return match ? match[0] : stdout.trim();
}

/** Canonical form: key order (and target order) never matter. */
function canonicalAliasTargets(targets: Record<string, string[]> | undefined): string {
  const out: Record<string, string[]> = {};
  for (const key of Object.keys(targets ?? {}).sort()) {
    out[key] = [...(targets?.[key] ?? [])].sort();
  }
  return JSON.stringify(out);
}

export async function runClaudeCliRefresh(
  ctx: MaintenanceJobContext,
  deps: ClaudeCliRefreshDeps = {},
): Promise<MaintenanceJobResult> {
  const runClaude = deps.runClaude ?? spawnClaude;
  const readClaudeCatalog = deps.readClaudeCatalog ?? readClaudeModelCatalog;
  const readPaCatalog = deps.readPaCatalog ?? readModelCatalogFile;
  const rebuildCatalog = deps.rebuildCatalog ?? ((c: MaintenanceJobContext) => cliModelCatalogJob.run(c));
  const runAutopilot = deps.runAutopilot ?? ((c: MaintenanceJobContext) => modelArrivalAutopilotJob.run(c));
  const readState = deps.readState ?? readStateFile;
  const writeState = deps.writeState ?? writeStateFile;
  const updatesDisabled = deps.updatesDisabled ?? updatesDisabledOnDisk;

  // A. Is the CLI installed at all?
  const first = await runClaude(['--version'], VERSION_TIMEOUT_MS);
  if (first.code !== 0) {
    return { touched: 0, detail: { skipped: 'claude-unavailable' } };
  }
  const versionFrom = parseVersion(first.stdout);
  let versionTo = versionFrom;

  // B. Update at most every 6 h; the attempt is recorded whether or not it worked.
  // One running copy of the state, so that no write drops another step's fields.
  let state: ClaudeCliRefreshState = { ...((await readState()) ?? {}) };
  const lastAttempt = state.lastUpdateAttemptAt;
  const updateDue =
    typeof lastAttempt !== 'number' || !Number.isFinite(lastAttempt) || ctx.now - lastAttempt >= UPDATE_INTERVAL_MS;
  let updated = false;
  let updateError: string | null = null;
  if (updateDue && !(await updatesDisabled())) {
    const update = await runClaude(['update'], UPDATE_TIMEOUT_MS);
    const after = await runClaude(['--version'], VERSION_TIMEOUT_MS);
    if (after.code === 0) versionTo = parseVersion(after.stdout);
    updated = update.code === 0 && versionTo !== versionFrom;
    if (update.code !== 0) updateError = `claude update failed (exit ${update.code === null ? 'null' : update.code})`;
    state = { ...state, lastUpdateAttemptAt: ctx.now, lastUpdateOk: update.code === 0, version: versionTo };
    await writeState(state);
  }

  // C. Refetch when missing, stale, or the CLI version changed in B.
  let catalog = await readClaudeCatalog();
  let refetched = false;
  let refetchFailed = false;
  if (catalog === null || ctx.now > catalog.staleAt || versionTo !== versionFrom) {
    const refetch = await runClaude([...CLAUDE_CONTEXT_ARGS], REFETCH_TIMEOUT_MS);
    refetched = refetch.code === 0;
    refetchFailed = !refetched;
    catalog = await readClaudeCatalog();
  }

  // D. Compare with PA's catalogue entry for claude.
  const added: string[] = [];
  const removed: string[] = [];
  let changed = false;
  const entry = readPaCatalog()?.workers?.['claude'];
  if (catalog !== null && entry !== undefined) {
    const claudeIds = [...new Set(catalog.models.map((m) => m['id']))];
    const claudeSet = new Set(claudeIds);
    const live = entry.live ?? [];
    const aliases = entry.aliases ?? [];
    for (const id of claudeIds) if (!live.includes(id)) added.push(id);
    for (const id of live) if (!aliases.includes(id) && !claudeSet.has(id)) removed.push(id);
    changed =
      added.length > 0 ||
      removed.length > 0 ||
      canonicalAliasTargets(entry.aliasTargets) !== canonicalAliasTargets(catalog.aliasTargets);
  }

  // E. Rebuild + autopilot on a change, or the autopilot alone when an earlier
  // change still waits for it; neither while either job is already running.
  let rebuilt = false;
  let deferred = false;
  let autopilotRetried = false;
  let autopilotIncomplete: unknown;
  if (changed) {
    state = { ...state, autopilotPending: true };
    await writeState(state);
  }
  if (changed || state.autopilotPending === true) {
    if (IN_FLIGHT.has('cli-model-catalog') || IN_FLIGHT.has('model-arrival-autopilot')) {
      deferred = true; // autopilotPending stays set, so a later run takes it up
    } else {
      IN_FLIGHT.add('cli-model-catalog');
      IN_FLIGHT.add('model-arrival-autopilot');
      try {
        if (changed) await rebuildCatalog(ctx);
        const result = await runAutopilot(ctx);
        rebuilt = changed;
        autopilotIncomplete = autopilotFailure(result);
        if (autopilotIncomplete === undefined) {
          autopilotRetried = !changed;
          const { autopilotPending: _done, ...rest } = state;
          state = rest;
          await writeState(state);
        }
      } finally {
        IN_FLIGHT.delete('cli-model-catalog');
        IN_FLIGHT.delete('model-arrival-autopilot');
      }
    }
  }

  // F. Report.
  const detail: Record<string, unknown> = {
    versionFrom,
    versionTo,
    updated,
    refetched,
    added,
    removed,
    rebuilt,
  };
  if (deferred) detail.deferred = true;
  if (autopilotRetried) detail.autopilotRetried = true;
  if (autopilotIncomplete !== undefined) detail.autopilotIncomplete = autopilotIncomplete;
  if (refetchFailed) detail.refetchFailed = true;
  const touched = (updated ? 1 : 0) + (rebuilt ? 1 : 0) + (autopilotRetried ? 1 : 0);

  // G. A failed update is a runner-visible failure, but only after the catalog
  // work above had its chance and the state was written.
  if (updateError !== null) throw new Error(updateError);
  return { touched, detail };
}

export const claudeCliRefreshJob: MaintenanceJob = {
  name: 'claude-cli-refresh',
  host: 'pa',
  everyMs: RUN_EVERY_MS,
  description:
    "Every 15 minutes: keep Claude Code current (claude update at most every 6 h, skipped when updates are disabled) and refetch its model catalog when it is stale, then rebuild PA's catalogue and run the arrival autopilot only when the Claude lineup changed. Covers Claude Code only; the daily cli-model-catalog job still probes every CLI.",
  destructive: false,
  shedWhenDegraded: true,
  targets: [], // writes only its own state file and the catalog it shares
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runClaudeCliRefresh(ctx);
  },
};
