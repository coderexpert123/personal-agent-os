/**
 * PA's WingmanPlugin implementation for jev-browser-wingman (WP-P1).
 *
 * Wires the browser-session blackboard lock and browser turn-taking into the
 * shape jev-browser-wingman's `plugin` config value expects
 * (`P/src/contract/types.ts` WingmanPlugin). PA code never imports the package
 * at runtime (§ 3.16) — this module only exports values the package loads by
 * path from the machine-local config.
 *
 * It injects no Jev client and no logger: PA's log() writes to stdout, which
 * corrupts the MCP server's protocol, and Wingman's own client already has the
 * key. Nothing on this module's path may write to stdout.
 */

import { blackboard } from '../blackboard.js';
import { browserCaller, inForce, markTab, othersUsingBrowser, siteKey, takeTurn, SITE, TAB } from './browser-turns.js';

export const WINGMAN_BROWSER_LOCK = 'skill-exclusive:browser-session';
export const WINGMAN_LOCK_CONTEXT_ENV = 'PA_BROWSER_SESSION_LOCK_CONTEXT';

type LockCheckResult = { ok: true } | { ok: false; reason: 'lock-held' };

export async function wingmanLockCheck(
  env: NodeJS.ProcessEnv = process.env,
  getLocks: () => Promise<Array<{ resource: string; contextId?: string }>> = () => blackboard.getActiveLocks({ quiet: true }),
): Promise<LockCheckResult> {
  try {
    const locks = await getLocks();
    const row = locks.find((l) => l.resource === WINGMAN_BROWSER_LOCK);
    if (!row) return { ok: true };
    const ourContext = env[WINGMAN_LOCK_CONTEXT_ENV];
    if (ourContext && row.contextId === ourContext) return { ok: true };
    return { ok: false, reason: 'lock-held' };
  } catch {
    // Fail closed, as browser-launcher.ts:346-354 does for the same lock.
    return { ok: false, reason: 'lock-held' };
  }
}

// Search engines hold nothing of the person's that two callers could disturb.
const OPEN_HOSTS = new Set(['www.google.com', 'www.bing.com', 'duckduckgo.com']);
// An own row used this recently is not written again.
const RECENT_MS = 30_000;

/** Whether this caller's row is in force and was used in the last 30 s (a
 *  held turn, used in the future, counts). Read from the store each time, so a
 *  `pa browser done` in between is seen. */
async function stillOurs(resource: string): Promise<boolean> {
  const caller = await browserCaller();
  const at = (r: { used?: string }): number => Date.parse(r.used ?? '');
  const mine = (await blackboard.readRows()).filter((r) => r.agent === caller && inForce(r));
  const row = mine.find((r) => r.resource === resource);
  if (!row || !(Date.now() - at(row) < RECENT_MS)) return false;
  // Back in an earlier tab: write it, so the live screen sees which one is current.
  return !resource.startsWith(TAB) || !mine.some((r) => r !== row && r.resource.startsWith(TAB) && at(r) >= at(row));
}

export async function wingmanTakenTabs(): Promise<string[]> {
  try {
    return (await othersUsingBrowser())
      .filter((r) => r.resource.startsWith(TAB))
      .map((r) => r.resource.slice(TAB.length));
  } catch {
    return [];
  }
}

export async function wingmanTurn(ctx: {
  tool: string;
  action?: string;
  acting: boolean;
  tabId: string;
  host: string;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    if (!(await stillOurs(TAB + ctx.tabId)) && !(await markTab(ctx.tabId)).ok) {
      return { ok: false, message: 'That tab belongs to another conversation. Open your own with wingman_page.' };
    }
    const host = ctx.host;
    if (ctx.acting && host && !OPEN_HOSTS.has(host) && !(await stillOurs(SITE + siteKey(host)))) {
      if (!(await takeTurn(host, { waitMs: 30_000 })).ok) {
        return { ok: false, message: `Another conversation is working on ${host} right now. Post a progress update saying so, then call again: your place in line is kept.` };
      }
    }
    return { ok: true };
  } catch {
    return { ok: true }; // coordination errors never stop browser work
  }
}

export const wingmanPlugin = {
  name: 'pa',
  lockCheck: () => wingmanLockCheck(),
  takenTabs: wingmanTakenTabs,
  turn: wingmanTurn,
};
