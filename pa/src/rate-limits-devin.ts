import type { RateLimitParseResult } from './rate-limits.js';
import { DEFAULT_COOLDOWN_MINUTES } from './rate-limits.js';
import { modelTag } from './lib/model-concurrency.js';
import { readModelCatalogFile, type ModelCatalogFile } from './lib/model-catalog.js';

function sliceSnippet(text: string, idx: number, len = 200): string {
  const start = Math.max(0, idx - 40);
  const end = Math.min(text.length, idx + len);
  return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

// Free-lane doctrine (model-verdicts.sh, operator 2026-11-11): an exhausted
// quota text with no provider-stated reset benches 4 h — deliberately above
// the 7200 s advertised-reset cap. The previous 6 h guess predated that
// doctrine; retired by the devin quota hotfix (operator-directed 2026-11-12).
const DEVIN_EXHAUSTED_BENCH_MINUTES = 4 * 60;

// Bounded re-probe cadence for a free-model allowance hit whose reset wording
// is NOT parseable (mirror of opencode's FREE_TIER_COOLDOWN_MINUTES): long
// enough to stop the every-2-minutes retry loop, short enough that a real
// reset is picked up on the next probe. When the wording IS parseable the
// stated reset wins — the bench then runs exactly to the provider's boundary.
const DEVIN_FREE_REPROBE_MINUTES = 2 * 60;
export { DEVIN_FREE_REPROBE_MINUTES };

/**
 * Parse the reset window Devin states in its quota/rate-limit texts, from
 * either shape the provider emits:
 *  - absolute UTC wall clock: "… will reset in 1 hour 40 minutes (at 13:01
 *    UTC)" — the exact boundary.
 *  - relative duration: "will reset in X hours Y minutes", also the compact
 *    "Resets in 3h31m52s" shape.
 * Returns minutes until the reset (>= 1), or null when neither shape parses.
 *
 * When BOTH figures are stated, the SMALLER one wins. The two describe the
 * same reset emitted at the same instant: for a fresh message the absolute
 * clock is the truer figure (it absorbs dispatch drift); once the stated
 * boundary has passed (a replayed/aged text), the absolute parse would roll
 * to tomorrow and park ~24 h, while the relative figure still bounds the
 * wait — the minimum never overshoots the true wait by more than rounding.
 */
export function parseDevinResetMinutes(text: string, nowMs: number = Date.now()): number | null {
  if (!text) return null;
  let best: number | null = null;
  // Absolute UTC: "(at 13:01 UTC)". Lazy scan from the reset wording so a
  // stray "at <time>" elsewhere in agent prose is not picked up first.
  const abs = text.match(/(?:reset|resets)\s[^]*?at\s+(\d{1,2}):(\d{2})\s*(?:UTC|GMT)/i);
  if (abs) {
    const h = parseInt(abs[1], 10);
    const m = parseInt(abs[2], 10);
    if (h <= 23 && m <= 59) {
      const now = new Date(nowMs);
      const target = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h, m, 0, 0));
      if (target.getTime() <= nowMs) target.setUTCDate(target.getUTCDate() + 1);
      const minutes = Math.ceil((target.getTime() - nowMs) / 60_000);
      if (minutes >= 1) best = minutes;
    }
  }
  // Relative duration after "reset(s) in": scan a bounded tail so the hour /
  // minute / second tokens cannot pick up unrelated figures far downstream.
  const rel = text.match(/(?:reset|resets)\s+in\s+([^.;]{0,40})/i);
  if (rel) {
    const tail = rel[1].split('(')[0];
    let minutes = 0;
    // Spelled-out units end at a non-letter (the \b analogue), compact
    // units (3h31m52s) only need no letter glued on — digits after them are
    // the next token, not a longer unit word.
    for (const m of tail.matchAll(/(\d+)\s*(hours?|hrs?|minutes?|mins?|seconds?|secs?|[hms])(?![a-z])/gi)) {
      const value = parseInt(m[1], 10);
      const unit = m[2].toLowerCase();
      if (unit.startsWith('h')) minutes += value * 60;
      else if (unit.startsWith('m')) minutes += value;
      else minutes += Math.ceil(value / 60);
    }
    if (minutes >= 1 && (best === null || minutes < best)) best = minutes;
  }
  return best;
}

/**
 * Classify Devin CLI / Codeium cloud rate-limit and quota errors from plain
 * stderr/stdout text. Devin does not emit a structured error channel, so this
 * parser looks for exact phrases the CLI prints when the cloud quota is hit.
 */
export function classifyDevinError(stderr: string): RateLimitParseResult | null {
  if (!stderr) return null;

  // Terminal billing/quota fault: the account is out of credits, balance, or
  // its quota window. Long cooldown plus operator alert (handled by caller).
  // "quota has been exhausted" / "quota exhausted" joined 2026-09-21: devin's
  // real weekly-quota text is "Your weekly usage quota has been exhausted.
  // Visit https://app.devin.ai/settings/…" — config.yaml's rate_limit_patterns
  // matched it since 2026-09-19 but this classifier had no marker for it, so
  // every dispatch recorded 'no-session-evidence' and NO cooldown was ever
  // written (the fleet kept hammering the dead worker; see
  // ~/.pa/rate-limit-unparseable.jsonl). These stay ABOVE the retry-hint
  // branch: a stated long window is what the burst path must not override.
  const accountExhaustedPattern =
    /(?:out of credits|insufficient balance|quota[_\s](?:has been\s+|is\s+)?exhausted)/i;
  if (accountExhaustedPattern.test(stderr)) {
    const markerIdx = stderr.search(accountExhaustedPattern);
    return {
      minutes: DEVIN_EXHAUSTED_BENCH_MINUTES,
      classification: 'account-exhausted',
      source: 'devin-text',
      raw: sliceSnippet(stderr, markerIdx),
    };
  }

  // Free-model allowance hit (2026-12-20 routing incident): "Reached free
  // model rate limit. Upgrade to Max for higher limits, or switch to a
  // different model. Your limit will reset in 1 hour 40 minutes (at 13:01
  // UTC)." The free allowance is one shared per-account pool (every swe-2-1
  // row reported the same reset boundary), so this classifies
  // free-tier-exhausted and recordRateLimit benches the shared free-model
  // pool — positively-free rows drop until the stated reset while paid rows
  // stay dispatchable. Before this branch the text fell through to the
  // generic 'rate limit' marker, was classified 'unknown' and benched for
  // only 2 minutes — the every-2-minutes free-SWE retry loop. The stated
  // reset is parsed from either wording; an unrecognized wording falls back
  // to the bounded re-probe cadence.
  const freeModelLimitPattern = /free model rate limit/i;
  if (freeModelLimitPattern.test(stderr)) {
    const markerIdx = stderr.search(freeModelLimitPattern);
    return {
      minutes: parseDevinResetMinutes(stderr) ?? DEVIN_FREE_REPROBE_MINUTES,
      classification: 'free-tier-exhausted',
      source: 'devin-text',
      raw: sliceSnippet(stderr, markerIdx),
    };
  }

  // Explicit "retry after N minutes/seconds" hint. Classify as quota-per-minute;
  // the caller's burst logic may shorten the effective cooldown when no end time is
  // stated, but a stated duration is recorded verbatim.
  const retryPattern = /(?:retry|try)\s+(?:after\s+|in\s+)?(\d+)\s*(?:min(?:ute)?s?|sec(?:ond)?s?|s)\b/i;
  const rateLimitRetryPattern = /rate limit(?:ed)?[,\s]+(?:retry|try)\s+(?:after\s+|in\s+)?(\d+)\s*(?:min(?:ute)?s?|sec(?:ond)?s?|s)\b/i;
  const retryMatch = stderr.match(retryPattern) ?? stderr.match(rateLimitRetryPattern);
  if (retryMatch) {
    const value = parseInt(retryMatch[1], 10);
    const unit = retryMatch[0].toLowerCase();
    const minutes = unit.includes('min') ? value : Math.max(1, Math.ceil(value / 60));
    const markerIdx = retryMatch.index ?? 0;
    return {
      minutes,
      classification: 'quota-per-minute',
      source: 'devin-text',
      raw: sliceSnippet(stderr, markerIdx),
    };
  }

  // A stated reset window with no "free model" wording (e.g. a non-free
  // usage limit that names its own boundary): the burst doctrine says a
  // CLEARLY stated end time is trusted and recorded verbatim. Sits BELOW the
  // retry-hint branch (an explicit provider retry window is the more
  // specific burst evidence) and ABOVE the RESOURCE_EXHAUSTED enum (a stated
  // window beats the bare enum's 4 h guess — same reasoning as the
  // retry-hint branch's precedence).
  if (/(?:limit|quota)\s+(?:will\s+)?(?:reset|resets)\s+in/i.test(stderr)) {
    const resetMinutes = parseDevinResetMinutes(stderr);
    if (resetMinutes !== null) {
      const markerIdx = stderr.search(/(?:reset|resets)\s+in/i);
      return {
        minutes: resetMinutes,
        classification: 'usage-limit-session',
        source: 'devin-text',
        raw: sliceSnippet(stderr, markerIdx),
      };
    }
  }

  // gRPC RESOURCE_EXHAUSTED status enum, surfaced verbatim or snake_cased by
  // the CLI. AMBIGUOUS: it covers both terminal account-quota exhaustion and
  // self-healing per-minute quota hits, so it sits BELOW the retry-hint
  // branch — an explicit provider retry window wins over the bare enum
  // ("RESOURCE_EXHAUSTED: retry after 5 minutes" → the stated 5 min, never a
  // 6 h bench + false account-exhausted page). With no hint it means the
  // terminal class (same 2026-09-21 outage root as above).
  const resourceExhaustedPattern = /resource[_\s]exhausted/i;
  if (resourceExhaustedPattern.test(stderr)) {
    const markerIdx = stderr.search(resourceExhaustedPattern);
    return {
      minutes: DEVIN_EXHAUSTED_BENCH_MINUTES,
      classification: 'account-exhausted',
      source: 'devin-text',
      raw: sliceSnippet(stderr, markerIdx),
    };
  }

  // Generic rate-limit / quota phrasing with no parseable duration.
  const genericPattern = /(?:rate limit|quota exceeded|429|usage limit)/i;
  if (genericPattern.test(stderr)) {
    const markerIdx = stderr.search(genericPattern);
    return {
      minutes: DEFAULT_COOLDOWN_MINUTES,
      classification: 'unknown',
      source: 'devin-text',
      raw: sliceSnippet(stderr, markerIdx),
    };
  }

  return null;
}

/**
 * True when a devin 'account-exhausted' refusal came from a model the catalog
 * positively marks PAID (details.free === false, or an alias whose every
 * target is paid). Devin's "weekly usage quota has been exhausted" is the
 * credit pool paid models draw from: Free models kept answering while it was
 * spent (live probe, 2026-11-07, swe-2-high -> OK). Benching the whole worker
 * for 4 h on a paid-model refusal therefore also locked out the free models.
 * The caller records the shared paid-model pool cooldown instead — never the
 * retired no-bench exemption — so paid rows leave the router pool while Free
 * rows stay dispatchable. Unknown model / no catalog / `default` tag => false,
 * i.e. the bench-the-worker behaviour (no positive evidence).
 *
 * `capTag` is the dispatch's `CommandResult.modelCapTag` (`modelTag(cli, model)`).
 */
export function isDevinPaidModelRefusal(
  capTag: string | undefined,
  catalog: ModelCatalogFile | null = readModelCatalogFile(),
  cli = 'devin',
): boolean {
  if (!capTag) return false;
  const entry = catalog?.workers?.[cli];
  if (!entry) return false;
  const model = (entry.live ?? []).find((id) => modelTag(cli, id) === capTag);
  if (model === undefined) return false;
  const paid = (id: string): boolean => entry.details?.[id]?.free === false;
  const targets = entry.aliasTargets?.[model];
  if (targets !== undefined && targets.length > 0) return targets.every(paid);
  return paid(model);
}
