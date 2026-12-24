import { join } from 'path';
import { paHome } from '../../../paths.js';
import { page } from '../../flow/page.js';
import { readProfileBlockSync } from '../../profiles.js';
import { readRoster } from '../../shared-limits/exchange.js';
import { readLink, readShared, readView, sharedPath, writeJson } from '../../shared-limits/store.js';
import { subscriptionIds } from '../../subscription-id.js';
import type { MaintenanceJob, MaintenanceJobResult } from '../types.js';

/**
 * shared-limits-check: the slow part of the shared limits (lib/shared-limits/), kept out of the app server.
 *   - refreshes the one-way account fingerprints of the assistants here (one sign-in check runs a CLI);
 *   - tells the operator once a day when this computer has been cut off from the owner for an hour, or
 *     when switches from another computer were held back here.
 */
const ACCOUNTS_TTL_MS = 30 * 60_000;
const DOWN_ALERT_MS = 60 * 60_000;

export interface SharedLimitsCheckDeps {
  home?: string;
  nowMs?: number;
  pageFn?: typeof page;
  subscriptionsFn?: (workers: readonly string[]) => Record<string, string>;
}

export async function runSharedLimitsCheck(deps: SharedLimitsCheckDeps = {}): Promise<MaintenanceJobResult> {
  const home = deps.home ?? paHome();
  const now = deps.nowMs ?? Date.now();
  const link = readLink(home);
  if (!link) return { touched: 0, detail: { skipped: 'not-linked' } };
  let touched = 0;
  const known = readShared<{ at: number }>(home, 'accounts');
  if (!known || now - known.at >= ACCOUNTS_TTL_MS) {
    const profileEnv = readProfileBlockSync(join(home, 'config.yaml'))?.cli_env ?? {};
    const read = deps.subscriptionsFn ?? ((w: readonly string[]) => subscriptionIds(w, { env: { ...process.env, ...profileEnv } }));
    writeJson(sharedPath(home, 'accounts'), { at: now, subs: read(readRoster(home).map((w) => w.name)) });
    touched = 1;
  }

  const view = readView(home);
  const day = new Date(now).toISOString().slice(0, 10);
  const alert = deps.pageFn ?? page;
  // A server that is not running writes no view at all, so an old view is a cut-off too.
  const since = view ? view.down_since ?? (now - view.at > DOWN_ALERT_MS ? view.at : null) : null;
  const down = since !== null && now - since > DOWN_ALERT_MS;
  if (down) {
    alert({
      subject: `Shared limits out of touch on ${link.machine}`,
      body: `check: shared usage and worker limits\nreason: this computer has not reached the one that keeps the shared numbers since ${new Date(since).toISOString()}; it works from the last numbers it heard\n`,
      severity: 'warn', dedupKey: `shared-limits-down:${link.machine}:${day}`,
    });
  }
  if (view?.held) {
    alert({
      subject: `Shared model switches held back on ${link.machine}`,
      body: 'check: shared model settings\nreason: applying them would leave this computer with no assistant able to start work by itself\n',
      severity: 'warn', dedupKey: `shared-limits-held:${link.machine}:${day}`,
    });
  }
  return { touched, detail: { down, held: view?.held ?? false } };
}

export const sharedLimitsCheckJob: MaintenanceJob = {
  name: 'shared-limits-check',
  host: 'pa',
  everyMs: 300_000,
  description:
    'On a computer linked to the shared limits: refreshes its account fingerprints every 30 minutes, and tells ' +
    'the operator when it has been out of touch with the computer that keeps the limits for an hour.',
  destructive: false,
  shedWhenDegraded: false,
  targets: [],
  runWhen: 'always',
  run: () => runSharedLimitsCheck(),
};
