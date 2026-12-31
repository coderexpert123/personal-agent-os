/**
 * claude-signin-check — notice that Claude's own sign-in is ending or gone
 * before a conversation trips over it (operator, 2026-12-25;
 * lib/auth/claude-signin.ts).
 *
 * The scheduled run on a Mac carries a token of its own and cannot open the
 * Keychain, so it does nothing there; the voice-inbox server runs this same job
 * on a timer.
 */

import { reportStalledSignins } from '../../auth/assistant-signin.js';
import { checkClaudeSignin } from '../../auth/claude-signin.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

export const claudeSigninCheckJob: MaintenanceJob = {
  name: 'claude-signin-check',
  host: 'pa',
  everyMs: 3_600_000,
  description:
    "Hourly: read when Claude's sign-in ends; remind the operator once a day in its last 3 days, and raise the sign-in card when it is gone.",
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    await reportStalledSignins(ctx.now);
    const verdict = await checkClaudeSignin(ctx.now);
    return { touched: verdict === 'ending' || verdict === 'signed-out' ? 1 : 0, detail: { verdict } };
  },
};
