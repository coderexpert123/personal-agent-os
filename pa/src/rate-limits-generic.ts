import type { RateLimitParseResult } from './rate-limits.js';

function sliceSnippet(text: string, idx: number, len = 200): string {
  const start = Math.max(0, idx - 40);
  const end = Math.min(text.length, idx + len);
  return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

// Free-lane doctrine (model-verdicts.sh, operator 2026-11-11): an exhausted
// quota with no provider-stated reset benches 4 h — the same bench the Devin
// classifier uses for its exhausted texts.
export const GENERIC_EXHAUSTED_BENCH_MINUTES = 4 * 60;

// Bounded re-probe cadence for a free-usage-limit hit with no stated reset
// (mirror of opencode's FREE_TIER_COOLDOWN_MINUTES — the shared free
// allowance does not clear on a retry cadence): long enough to stop the
// every-2-minutes retry loop, short enough that the worker returns on its
// own when the allowance does.
export const GENERIC_FREE_TIER_COOLDOWN_MINUTES = 2 * 60;

/**
 * Classify the universal rate-limit signatures of workers with no dedicated
 * classifier family (grok, deepseek, aclaude, kilo, …). Runs as the LAST
 * classifier stage of classifyRateLimit, after every family arm — so a
 * family classifier always wins, and this never sees a family worker's
 * text. Only tight, provider-issued signatures classify here; anything else
 * returns null and the caller keeps its short unknown-cooldown rest.
 *
 * Classes (2026-12-20 routing incident — all three were looping on 2-minute
 * 'unknown' benches):
 *  - TERMINAL billing/credit faults ("402 Insufficient Balance" deepseek,
 *    "Credit balance is too low" aclaude): account-exhausted — never
 *    self-heals without the operator topping up, so a long bench plus the
 *    operator alert, not a 2-minute rest.
 *  - Free-usage-limit texts ("You've reached your free Grok Build usage
 *    limit"): free-tier-exhausted — a shared allowance that clears when the
 *    provider restores it, so a bounded re-probe bench.
 */
export function classifyGenericRateLimitText(text: string): RateLimitParseResult | null {
  if (!text) return null;

  // Terminal billing/credit fault. Signatures are the provider-issued
  // wordings only — a bare HTTP 402 without balance wording stays unclassified.
  const billingPattern =
    /insufficient\s+(?:balance|credit|funds)|credit\s+balance\s+is\s+too\s+low|out\s+of\s+credits?\b/i;
  const billingIdx = text.search(billingPattern);
  if (billingIdx >= 0) {
    return {
      minutes: GENERIC_EXHAUSTED_BENCH_MINUTES,
      classification: 'account-exhausted',
      source: 'generic-text',
      raw: sliceSnippet(text, billingIdx),
    };
  }

  // Free-usage allowance: "You've reached your free Grok Build usage limit
  // for now" / opencode-style "Free usage limit reached" (opencode is a
  // family worker — this arm only sees it when the opencode classifier was
  // not consulted, i.e. never in practice).
  const freePattern = /free[\w\s-]{0,30}usage\s+limit|reached\s+your\s+free\b/i;
  const freeIdx = text.search(freePattern);
  if (freeIdx >= 0) {
    return {
      minutes: GENERIC_FREE_TIER_COOLDOWN_MINUTES,
      classification: 'free-tier-exhausted',
      source: 'generic-text',
      raw: sliceSnippet(text, freeIdx),
    };
  }

  return null;
}
