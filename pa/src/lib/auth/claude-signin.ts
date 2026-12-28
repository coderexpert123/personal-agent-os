/**
 * Claude Code's own sign-in: is it live, when does it end, and what happens
 * when it is gone (operator, 2026-12-25).
 *
 * A claude.ai sign-in has a fixed end (about 29 days) and cannot be refreshed
 * past it. On 25 Dec 2026 the Windows one ended; every resumed conversation
 * then failed with "This session is in Code Mode (experimental), which isn't
 * available right now", so nothing said that Claude was signed out.
 *
 *  - `readClaudeSignin` asks `claude auth status`.
 *  - `recoverClaudeSignin` is the entry for a run that just failed on it: raise
 *    the sign-in card, and carry on with the one-year token when this install
 *    has one (`claude setup-token`, saved at <PA_HOME>/claude-oauth-token).
 *  - `checkClaudeSignin` is the hourly look: a reminder in the last 3 days.
 *
 * Approving a sign-in in PA's own Chrome was tried on 2026-12-25: claude.ai
 * answers with a human check. Do not automate it; the token is the way to run
 * unattended.
 *
 * On a Mac the sign-in sits in the Keychain, which cron cannot open; such a run
 * carries CLAUDE_CODE_OAUTH_TOKEN already and is left alone here.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paHome } from '../../paths.js';
import { log } from '../log.js';
import { resolveProfileCliEnvSync } from '../profiles.js';
import { vendorCommandEnv } from '../vendor-env.js';

const MODULE = 'claude-signin';
const DAY_MS = 86_400_000;
const STATUS_TIMEOUT_MS = 20_000;
/** Remind once less than this is left. */
export const REMIND_BEFORE_MS = 3 * DAY_MS;

export const CLAUDE_SIGNED_OUT_MESSAGE =
  'Claude is signed out on this computer. Sign in from Settings, Models, Claude.';

/** What Claude Code prints when its sign-in is gone. The Code Mode line also
 *  has other causes, so a match is only a reason to ask `claude auth status`. */
const SIGNIN_FAILURE_RE =
  /cannot be renewed|failed to authenticate|not logged in|please run \/login|oauth (?:access )?token (?:has )?(?:expired|been revoked)|couldn.t read your organization.s settings/i;

export function isClaudeSigninFailure(text: string): boolean {
  return SIGNIN_FAILURE_RE.test(text);
}

export interface ClaudeSignin {
  loggedIn: boolean;
  /** ISO end of the sign-in, when the CLI states one. */
  expiresAt: string | null;
}

/** The environment a worker's claude gets, minus anything that would sign it in another way. */
export function claudeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...resolveProfileCliEnvSync() };
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|ANTHROPIC)/.test(key) && key !== 'CLAUDE_CONFIG_DIR' && key !== 'CLAUDE_CODE_GIT_BASH_PATH') delete env[key];
  }
  return env;
}

/** Null when the CLI could not be asked, or when this process runs on a token of its own. */
export async function readClaudeSignin(): Promise<ClaudeSignin | null> {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return null;
  const env = vendorCommandEnv('claude', claudeEnv());
  const out = await new Promise<string>((resolve) => {
    let text = '';
    const child = spawn('claude', ['auth', 'status'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => { child.kill(); resolve(''); }, STATUS_TIMEOUT_MS);
    child.stdout.on('data', (d: Buffer) => { text += d.toString('utf8'); });
    child.on('error', () => { clearTimeout(timer); resolve(''); });
    child.on('close', () => { clearTimeout(timer); resolve(text); });
  });
  try {
    const raw = JSON.parse(out) as Record<string, unknown>;
    if (typeof raw['loggedIn'] !== 'boolean') return null;
    return {
      loggedIn: raw['loggedIn'],
      expiresAt: typeof raw['loginExpiresAt'] === 'string' ? raw['loginExpiresAt'] : null,
    };
  } catch {
    return null;
  }
}

/* ----------------------------- while it is gone --------------------------- */

function markerPath(): string {
  return join(paHome(), 'auth', 'claude-signed-out');
}

/** The one-year token, or null when this install has none. */
export function longLivedToken(): string | null {
  try {
    return readFileSync(join(paHome(), 'claude-oauth-token'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** What a Claude run adds to its environment: the token while the sign-in is known to be gone. */
export function claudeFallbackEnv(): Record<string, string> {
  if (!existsSync(markerPath())) return {};
  const token = longLivedToken();
  return token === null ? {} : { CLAUDE_CODE_OAUTH_TOKEN: token };
}

/** Claude is signed in again: use that, and stop skipping it. */
export async function noteSignedIn(): Promise<void> {
  rmSync(markerPath(), { force: true });
  const { clearWorkerCooldown } = await import('../../rate-limits.js');
  await clearWorkerCooldown('claude', { onlyClassification: 'auth-error' });
}

function noteSignedOut(): void {
  mkdirSync(join(paHome(), 'auth'), { recursive: true });
  writeFileSync(markerPath(), new Date().toISOString());
}

/** The sign-in card in the app, raised when nobody tapped for it. */
export async function raiseSigninCard(): Promise<void> {
  const { maybeAutoRelogin } = await import('./auto-relogin.js');
  await maybeAutoRelogin('claude');
}

export interface RecoverDeps {
  read?: () => Promise<ClaudeSignin | null>;
  card?: () => Promise<void>;
}

let recoverDepsForTest: RecoverDeps | null = null;
export function _setRecoverDepsForTest(deps: RecoverDeps | null): void {
  recoverDepsForTest = deps;
}

/** A Claude run failed with a sign-in message. `true` = the same run is worth
 *  one more try: Claude is signed in after all, or the token takes over. */
export async function recoverClaudeSignin(): Promise<boolean> {
  const deps = recoverDepsForTest ?? {};
  const now = await (deps.read ?? readClaudeSignin)();
  // Unreadable is not "signed out": leave it to the ordinary failure path.
  if (now === null || now.loggedIn) return true;
  const tokenWasUsed = claudeFallbackEnv().CLAUDE_CODE_OAUTH_TOKEN !== undefined;
  noteSignedOut();
  await (deps.card ?? raiseSigninCard)().catch((err) =>
    log('warn', MODULE, `sign-in card not raised: ${err instanceof Error ? err.message : String(err)}`));
  return !tokenWasUsed && longLivedToken() !== null;
}

/* ------------------------------ the hourly look --------------------------- */

export type SigninCheck = 'unreadable' | 'fine' | 'ending' | 'signed-out';

export function judgeSignin(s: ClaudeSignin | null, now: number): SigninCheck {
  if (s === null) return 'unreadable';
  if (!s.loggedIn) return 'signed-out';
  return s.expiresAt !== null && Date.parse(s.expiresAt) - now < REMIND_BEFORE_MS ? 'ending' : 'fine';
}

export async function checkClaudeSignin(now: number): Promise<SigninCheck> {
  const signin = await readClaudeSignin();
  const verdict = judgeSignin(signin, now);
  if (verdict === 'fine' || verdict === 'ending') await noteSignedIn();
  if (verdict === 'signed-out') {
    noteSignedOut();
    await raiseSigninCard();
  }
  const hour = new Date(now).getHours();
  if (verdict === 'ending' && hour >= 9 && hour < 21) {
    const ends = new Date(signin!.expiresAt!).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const { notifyUser } = await import('../notify.js');
    await notifyUser(
      'Claude needs you to sign in soon',
      `The Claude sign-in on this computer ends ${ends}. Open Settings, Models, Claude and tap Sign in again.`,
      { dedupKey: 'claude-signin-ending', dedupWindowMs: 20 * 3_600_000, severity: 'error' },
    );
  }
  return verdict;
}
