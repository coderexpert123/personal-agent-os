/**
 * A signed-out command-line tool is signed back in by the assistant, not by the
 * operator (operator, 2026-12-31). The sign-in run hands over here instead of
 * raising its card: a turn starts in the sign-in conversation and follows
 * docs/assistant-signin.md.
 *
 * The file auth/assistant-signin-<provider> holds when that happened. It goes
 * once the tool is signed in again. Still there after ASSISTANT_SIGNIN_MS, the
 * operator is told, and a new failure raises the ordinary card.
 * scripts/phone_control.py (begin --signin) reads the same file.
 */

import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paHome } from '../../paths.js';
import { log } from '../log.js';
import { readStanding } from './store.js';

const PREFIX = 'assistant-signin-';
/** How long the assistant has before the operator hears of it. */
export const ASSISTANT_SIGNIN_MS = 3 * 3_600_000;
const FORGET_MS = 24 * 3_600_000;

function stampPath(provider: string): string {
  return join(paHome(), 'auth', PREFIX + provider);
}

function handedAt(provider: string): number | null {
  try {
    const at = Date.parse(readFileSync(stampPath(provider), 'utf8').trim());
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

export interface HandOverDeps {
  now?: number;
  /** Starts the turn; false when it did not start. */
  start?: (conversationId: string, title: string, prompt: string) => Promise<boolean>;
}

async function startTurn(conversationId: string, title: string, prompt: string): Promise<boolean> {
  const { deliverFollowUp } = await import('../operator-follow-up.js');
  const result = await deliverFollowUp({
    key: 'assistant-signin', title, prompt, createdBy: 'assistant-signin', originTask: conversationId, mode: 'run',
  });
  return result.status === 'started';
}

/** True: the assistant has this sign-in, so ask the operator nothing. */
export async function handToAssistant(provider: string, deps: HandOverDeps = {}): Promise<boolean> {
  const now = deps.now ?? Date.now();
  const at = handedAt(provider);
  if (at !== null && now - at < FORGET_MS) return now - at < ASSISTANT_SIGNIN_MS;
  const standing = Object.values(readStanding());
  if (standing.length !== 1) return false;
  let started = false;
  try {
    mkdirSync(join(paHome(), 'auth'), { recursive: true });
    writeFileSync(stampPath(provider), new Date(now).toISOString());
    started = await (deps.start ?? startTurn)(
      standing[0].conversation_id,
      'Signing ' + provider + ' back in',
      'The ' + provider + ' command-line tool is signed out on this computer. Sign it back in yourself now, without asking the operator: follow docs/assistant-signin.md in the pa-framework repository, provider ' + provider + '.',
    );
  } catch (err) {
    log('warn', 'assistant-signin', 'hand-over failed: ' + (err instanceof Error ? err.message : String(err)), { provider });
  }
  if (!started) clearHandOver(provider);
  return started;
}

/** The tool is signed in again. */
export function clearHandOver(provider: string): void {
  rmSync(stampPath(provider), { force: true });
}

/** Hourly: tell the operator about a sign-in the assistant did not finish. */
export async function reportStalledSignins(
  now: number,
  notify?: (title: string, body: string, opts: { dedupKey: string; dedupWindowMs: number; severity: 'error' }) => Promise<unknown>,
): Promise<void> {
  let names: string[] = [];
  try {
    names = readdirSync(join(paHome(), 'auth')).filter((n) => n.startsWith(PREFIX));
  } catch {
    return;
  }
  for (const name of names) {
    const provider = name.slice(PREFIX.length);
    const age = now - (handedAt(provider) ?? 0);
    if (age >= FORGET_MS) clearHandOver(provider);
    else if (age >= ASSISTANT_SIGNIN_MS) {
      const send = notify ?? (await import('../notify.js')).notifyUser;
      await send(
        'I could not sign ' + provider + ' back in',
        'It has been signed out for over 3 hours and I need your help with it. Reply in the sign-in conversation and I will tell you what is missing.',
        { dedupKey: 'assistant-signin-' + provider, dedupWindowMs: FORGET_MS, severity: 'error' },
      );
    }
  }
}