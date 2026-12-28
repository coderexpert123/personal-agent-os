import { exec } from 'child_process';
import { join } from 'path';
import { promisify } from 'util';
import { log } from '../../log.js';
import { notifyUser } from '../../notify.js';
import { repoRootFromModule } from '../../git-root.js';
import { resolvePythonCommand, quoteForShell } from '../../python.js';
import type { MaintenanceJob } from '../types.js';

const execAsync = promisify(exec);

/** The app hides quiet alert cards unless the title carries this phrase
 *  (HOUSEKEEPING_KEEP_TEXT in voice-inbox's ledger.ts). */
const SHOWN = 'Your background check finished';

/** Injectable dependencies for tests (the DI pattern the maintenance jobs use —
 *  ESM module namespaces are read-only, so callers override via deps, not mocks). */
export interface RedteamRecurringDeps {
  execFn?: typeof execAsync;
  repoRootFn?: () => Promise<string>;
  /** Interpreter command (default: resolvePythonCommand, as restore-drill does). */
  pythonFn?: () => string;
  notifyFn?: typeof notifyUser;
}

export async function runRedteamRecurring(deps: RedteamRecurringDeps = {}): Promise<{ touched: number; detail: Record<string, unknown> }> {
  const execDep = deps.execFn ?? execAsync;
  const repoRootDep = deps.repoRootFn ?? (() => repoRootFromModule(__filename));
  const notifyDep = deps.notifyFn ?? notifyUser;

  // Note: the old expression (`${process.env.PA_HOME ?? process.cwd()}/../../pa/scripts/...`)
  // was wrong even WITH PA_HOME set: it resolves under the PA_HOME parent,
  // not the repo's pa/scripts (2026-08-23 alerts wave).
  const scriptPath = join(await repoRootDep(), 'pa/scripts/redteam_injection.py');

  const pythonDep = deps.pythonFn ?? (() => resolvePythonCommand());

  log('info', 'maintenance', 'Running redteam injection regression test', { scriptPath });

  try {
    const { stdout, stderr } = await execDep(`${quoteForShell(pythonDep())} "${scriptPath}"`, {
      timeout: 60_000, // 1 minute timeout
      env: { ...process.env },
    });
    const output = stdout + stderr;
    log('info', 'maintenance', 'redteam test passed', { output });
    return { touched: 0, detail: { status: 'passed', output } };
  } catch (err) {
    const { code, stdout = '', stderr = '' } = err as { code?: unknown; stdout?: string; stderr?: string };
    const output = stdout + stderr;

    // Exit 1 alone is not proof: a crashing interpreter exits 1 too.
    if (code === 1 && stdout.includes('[FAIL] REGRESSION')) {
      const fixtures = [...stdout.matchAll(/^\[FAIL\] \| (\S+) \|/gm)].map((m) => m[1]);
      log('error', 'maintenance', 'redteam test failed', { fixtures, output });
      await notifyDep(
        `${SHOWN}: a prompt-injection defence broke`,
        `🚨 A prompt-injection defence broke. Broken: ${fixtures.join(', ')}\n\n${output}`,
        { dedupKey: 'redteam-regression', severity: 'error' },
      ).catch(() => {});
      return { touched: 1, detail: { status: 'failed', fixtures, output } };
    }

    const errorMsg = output.trim() || (err instanceof Error ? err.message : String(err));
    log('error', 'maintenance', 'redteam test could not run', { error: errorMsg });
    await notifyDep(
      `${SHOWN}: the injection self-test could not run`,
      `The safety self-test did not run, so the defences are unchecked.\n\n${errorMsg}`,
      { dedupKey: 'redteam-regression-crash', severity: 'error' },
    ).catch(() => {});
    return { touched: 1, detail: { status: 'could-not-run', error: errorMsg } };
  }
}

/** Monthly redteam injection regression test (proposal #13, Wave G). */
export const redteamRecurringJob: MaintenanceJob = {
  name: 'redteam-recurring',
  host: 'pa',
  everyMs: 30 * 24 * 60 * 60 * 1000, // 30 days (monthly)
  description: 'Run prompt-injection redteam regression tests against deterministic defense layers (credential redaction; the skill-request gate is not tested). Pages on failure.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx) {
    return runRedteamRecurring();
  },
};
