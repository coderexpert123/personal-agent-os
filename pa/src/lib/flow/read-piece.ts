/** One piece of the release privacy read, judged by whichever CLI the assistant would use right now.
 *
 *  The strict guard (pa/scripts/git-hooks/pre-push-pii-guard, engine `auto`) calls `pa flow read-piece` once
 *  per piece. The CLI is picked by runWithFailover, the same picker every skill and conversation uses: Settings
 *  toggles, manual_only, bans, cooldowns and the failover order all apply, and a CLI that refuses (no quota, no
 *  sign-in, a crash) hands the piece to the next one. No CLI is named here (operator, 2026-12-16, after two
 *  nights stopped on an unfunded GLM account that the read was pinned to). */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../../config.js';
import { paHome } from '../../paths.js';
import type { CapabilityTier, CommandResult, EffortScore, RunOptions } from '../../types.js';
import { buildHopExtraArgs } from '../model-router/dispatch-hops.js';
import { GLANCE_WRITER_FAMILIES } from '../model-router/glance-writer.js';
import { JUDGE_CWD_DIRNAME } from '../model-router/judge-run.js';
import { loadModelResolutionDeps, resolveHopModel } from '../model-router/model-resolution.js';

/** Seconds one CLI gets for one piece. The guard's own limit for the whole call is longer, so a CLI that hangs
 *  still leaves room for the next one. */
export const READ_PIECE_TIMEOUT_S = 150;
/** The read is light work: a yes/no answer on a few hundred lines. */
const READ_NEEDS: { tier: CapabilityTier; score: EffortScore } = { tier: 'standard', score: 2 };
/** The claude family can run without tools, project files, hooks and MCP servers: the judged text cannot drive a
 *  tool, and a start costs about 3,000 tokens instead of about 27,000. `=` forms, so an empty value survives
 *  the worker's shell line on every platform. */
const TOOL_LESS_ARGS = ['--tools=', '--setting-sources=', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence'];

export interface ReadPieceDeps {
  loadConfigFn?: typeof loadConfig;
  runFn?: (prompt: string, options: RunOptions) => Promise<{ result: CommandResult; worker: string }>;
}

/** Failure class in the guard's own words. The error text itself is never printed: it can quote the piece. */
export function readFailureClass(error: string | undefined): 'quota' | 'timeout' | 'sign-in' | 'exit-error' {
  const e = error ?? '';
  // every CLI is cooling down, switched off or missing: another try now cannot help
  if (/no workers available/i.test(e)) return 'quota';
  if (/rate[\s_-]?limit|quota|\b429\b|usage limit|hit your limit|insufficient balance/i.test(e)) return 'quota';
  if (/^Killed: (exceeded max timeout|no activity|absolute timeout)/.test(e)) return 'timeout';
  if (/\b401\b|not logged in|authenticat|unauthori[sz]ed/i.test(e)) return 'sign-in';
  return 'exit-error';
}

/** The one line the guard reads. */
export async function readPiece(prompt: string, deps: ReadPieceDeps = {}): Promise<{ line: string; code: number }> {
  const config = await (deps.loadConfigFn ?? loadConfig)();
  const models = loadModelResolutionDeps();
  const resolved = new Map(config.workers.map((w) => [w.name, resolveHopModel(w.name, READ_NEEDS, models, READ_NEEDS.score)]));
  // Every model of the CLI is switched off: the CLI is off too.
  const off = new Set([...resolved].filter(([, r]) => r.allDisabled).map(([name]) => name));
  const cwd = join(paHome(), JUDGE_CWD_DIRNAME);
  mkdirSync(cwd, { recursive: true });
  const run = deps.runFn ?? (await import('../../workers.js')).runWithFailover;
  const { result, worker } = await run(prompt, {
    // Pieces are read side by side, and one resource runs one dispatch at a time.
    resource: `flow-read-${randomUUID()}`,
    cwd,
    timeout: READ_PIECE_TIMEOUT_S,
    idleTimeout: READ_PIECE_TIMEOUT_S,
    requireNonEmptyOutput: true,
    suppressExitAlert: true,
    // Short judge reads: the guard's --jobs bounds them, so they never take a worker slot from live work.
    isEvaluator: true,
    ...(off.size > 0 ? { excludeWorkers: off } : {}),
    stripArgs: ['--append-system-prompt-file', '--settings'],
    getExtraArgs: (w) => {
      const model = resolved.get(w.name)?.model;
      return buildHopExtraArgs(w, { worker: w.name, ...(model ? { model } : {}) }, GLANCE_WRITER_FAMILIES.has(w.name) ? TOOL_LESS_ARGS : undefined);
    },
  });
  if (!result.success) return { line: `FLOW READ-PIECE FAILED class=${readFailureClass(result.error)}`, code: 1 };
  return { line: `FLOW READ-PIECE OK worker=${worker} answer=${JSON.stringify(result.output)}`, code: 0 };
}

/** The command the guard runs for a piece, as a JSON argv: this very CLI, so the read never depends on PATH.
 *  PA_FLOW_READ_CMD (a JSON argv) is the flow E2E world's seam: a stand-in reader for the release-night tests, which
 *  are not about the picker. On Windows every picker call ends with a process snapshot of 3 s or more, and those
 *  files then ran past their time limit on the public runners (2026-12-16). */
export function readPieceCommand(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PA_FLOW_READ_CMD) return env.PA_FLOW_READ_CMD;
  const self = process.argv[1];
  return JSON.stringify([...(self && /pa\.js$/.test(self) ? [process.execPath, self] : ['pa']), 'flow', 'read-piece', '--prompt-file']);
}
