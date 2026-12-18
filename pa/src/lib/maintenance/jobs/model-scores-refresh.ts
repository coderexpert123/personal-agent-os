/**
 * model-scores-refresh — nightly scores behind the routing brain's choice of
 * model and thinking level (operator, 2026-12-17, vi-252122c1a3c6).
 *
 * Writes two private files under PA_HOME, never anything in the repo:
 *   model-scores.json       independent tests and user votes per model and level
 *   model-own-results.json  how often each was corrected here, added to from the
 *                           routing log
 * A source that fails keeps its last good rows. With no key in the vault the
 * user votes alone are used. Costs nothing: two free data feeds, no model call.
 */
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { paHome } from '../../../paths.js';
import { loadConfig } from '../../../config.js';
import { writeFileAtomic } from '../../atomic-write.js';
import { resolvePythonCommand } from '../../python.js';
import { addOwnResults, buildModelScores } from '../../model-router/model-scores-build.js';
import type { FetchJson } from '../../model-router/model-scores-build.js';
import { modelScoresPath, ownResultsPath, readScoreBook } from '../../model-router/model-scores.js';
import { frameworkRootSync } from '../../roots.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const DAY_MS = 24 * 3_600_000;
const VAULT_SERVICE = 'artificial-analysis';

export interface ModelScoresRefreshDeps {
  get?: FetchJson;
  apiKey?: () => Promise<string | undefined>;
  shadowPath?: () => Promise<string>;
}

const getJson: FetchJson = async (url, headers) => {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) });
    if (res.ok) return res.json();
    if (attempt >= 3 || (res.status !== 429 && res.status < 500)) throw new Error(`http ${res.status}`);
    await new Promise((r) => setTimeout(r, 5_000 * (attempt + 1)));
  }
};

/** The key never reaches a log: only its presence does. */
async function vaultKey(): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)(resolvePythonCommand(),
      [join(frameworkRootSync(), 'pa', 'scripts', 'credential_vault.py'), 'get', '--service', VAULT_SERVICE],
      { env: { ...process.env, PA_HOME: paHome() }, timeout: 30_000, windowsHide: true });
    const v = JSON.parse(stdout) as { password?: unknown };
    return typeof v.password === 'string' && v.password !== '' ? v.password : undefined;
  } catch {
    return undefined;
  }
}

async function shadowLog(): Promise<string> {
  const fallback = join(paHome(), 'model-router-shadow.jsonl');
  try { return (await loadConfig()).model_router?.shadow_path ?? fallback; } catch { return fallback; }
}

async function readLines(path: string): Promise<string[]> {
  const out: string[] = [];
  try {
    for await (const line of createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })) if (line.includes('"lastAnswer"')) out.push(line);
  } catch { /* no log yet */ }
  return out;
}

export async function runModelScoresRefresh(ctx: MaintenanceJobContext, deps: ModelScoresRefreshDeps = {}): Promise<MaintenanceJobResult> {
  const book = readScoreBook();
  const apiKey = await (deps.apiKey ?? vaultKey)();
  const scores = await buildModelScores({ previous: book.scores, get: deps.get ?? getJson, ...(apiKey ? { apiKey } : {}), now: ctx.now });
  const models = Object.keys(scores.models).length;
  if (models > 0) await writeFileAtomic(modelScoresPath(), JSON.stringify(scores));
  const own = addOwnResults(book.own, await readLines(await (deps.shadowPath ?? shadowLog)()), ctx.now);
  if (own.added > 0) await writeFileAtomic(ownResultsPath(), JSON.stringify(own.file));
  return { touched: models > 0 ? 1 : 0, detail: { models, sources: scores.sources, ownAdded: own.added } };
}

export const modelScoresRefreshJob: MaintenanceJob = {
  name: 'model-scores-refresh',
  host: 'pa',
  everyMs: DAY_MS,
  description:
    'Daily: fetch independent test scores (Artificial Analysis free data API, key in the vault) and user votes (Arena, CC BY 4.0) per model and thinking level, and add the judged follow-ups from the routing log to this person\'s own correction counts. Writes model-scores.json and model-own-results.json under PA_HOME; a source that fails keeps its last good rows. No model calls.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  runWhen: 'idle',
  dueAtClock: '03:45',
  deadlineClock: '08:00',
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runModelScoresRefresh(ctx);
  },
};
