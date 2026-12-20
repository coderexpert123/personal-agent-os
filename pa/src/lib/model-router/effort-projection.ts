// Effort projection (spec 0.1.5): map a router EffortScore onto each
// worker's EXISTING effort tunable. Explicit outcomes - a knobless worker
// plus a high need yields the EXPLICIT 'recategorize' outcome, never a
// silent downgrade.

import type { EffortScore, ModelRouterEffortProjection } from '../../types.js';
import { KAGGLE_FAMILY_WORKERS } from '../kaggle-workers.js';

export type ProjectionOutcome =
  | { applied: true; tunable: 'effort' | 'model-suffix'; value: string }
  | { applied: false; outcome: 'nearest' | 'recategorize'; detail: string };

// ONE ladder for every worker that runs Claude Code with its five-level
// --effort tunable: claude, its API-credit mirror aclaude, and the Kaggle
// family workers. Spread per worker (never a shared mutable object).
const CLAUDE_FAMILY_EFFORT_MAP: NonNullable<ModelRouterEffortProjection['map']> = {
  1: 'low', 2: 'low', 3: 'medium', 4: 'high', 5: 'max',
};

// agy/devin are tunable 'model-suffix' - effort is chosen by picking the model row's suffix.
// Other workers use 'effort' (explicit --effort flag) or 'none' (no effort knob).
export const DEFAULT_EFFORT_PROJECTION: Record<string, ModelRouterEffortProjection> = {
  codex: { tunable: 'effort', map: { 1: 'minimal', 2: 'low', 3: 'medium', 4: 'medium', 5: 'high' } },
  zclaude: { tunable: 'effort', map: { ...CLAUDE_FAMILY_EFFORT_MAP } },
  claude: { tunable: 'effort', map: { ...CLAUDE_FAMILY_EFFORT_MAP } },
  // aclaude (2026-12-15): plain Claude Code with API-credit auth — the same
  // --effort tunable, so the same ladder.
  aclaude: { tunable: 'effort', map: { ...CLAUDE_FAMILY_EFFORT_MAP } },
  // Kaggle family workers (kgzclaude/kgqclaude) run claude.exe with the same
  // five-level --effort tunable. The family-less manual kgclaude is never
  // dispatched, so it has no projection.
  ...Object.fromEntries(
    Object.values(KAGGLE_FAMILY_WORKERS).map((w): [string, ModelRouterEffortProjection] => [
      w,
      { tunable: 'effort', map: { ...CLAUDE_FAMILY_EFFORT_MAP } },
    ]),
  ),
  agy: { tunable: 'model-suffix', map: { 1: 'low', 2: 'low', 3: 'medium', 4: 'high', 5: 'max' } },
  devin: { tunable: 'model-suffix', map: { 1: 'low', 2: 'low', 3: 'medium', 4: 'high', 5: 'max' } },
  // grok (2026-12-20): grok-4.7 exposes --effort with low|medium|high|xhigh (models_cache.json).
  grok: { tunable: 'effort', map: { 1: 'low', 2: 'low', 3: 'medium', 4: 'high', 5: 'xhigh' } },
};

/** The effort levels a provider's recommended starting point may name. */
export const RECOMMENDED_LEVELS = ['low', 'medium', 'high'] as const;
export type RecommendedLevel = typeof RECOMMENDED_LEVELS[number];

export function isRecommendedLevel(v: unknown): v is RecommendedLevel {
  return typeof v === 'string' && (RECOMMENDED_LEVELS as readonly string[]).includes(v);
}

/**
 * The level each provider tells people to START at, per model (operator,
 * 2026-12-16: "take into account what each of these providers recommend for
 * their models"). Level names are calibrated per model, so one worker-wide
 * score -> level map over-spends on a model whose provider starts lower.
 *
 * This is the shipped seed, keyed by the id without its effort suffix. The
 * capabilities overlay and the daily research layer win over it
 * (`recommendedEffort` in model-resolution.ts), so a new model needs data, not
 * code. Read 2026-12-16 from:
 *   Claude  platform.claude.com/docs/en/build-with-claude/effort (Sonnet 5.5:
 *           "for agentic coding and multistep tool use, start with medium")
 *   GPT     developers.openai.com/api/docs/guides/latest-model?model=gpt-5.6
 *           ("start with medium, increase only for a measured gain")
 * Left to the worker map on purpose: Gemini (default medium, but Google says
 * high for multi-step planning and code, which is what the map does) and SWE
 * (Cognition documents a default, gives no advice, and the model is free).
 */
export const SHIPPED_RECOMMENDED_EFFORT: Readonly<Record<string, RecommendedLevel>> = {
  'claude-fable-5-2': 'high',
  'claude-opus-5-5': 'medium',
  'claude-sonnet-5-5': 'medium',
  'claude-haiku-5-5': 'medium',
  'gpt-5.6-sol': 'medium',
  'gpt-5.6-terra': 'medium',
  'gpt-5.6-luna': 'medium',
};

/**
 * The fallback when the run-level judgment (run-level.ts) gives no answer.
 * Effort score -> level for a model with a known starting level: simple turns
 * (1-2) run one level below it, ordinary and hard turns (3-4) run at it, the
 * hardest (5) one level above. Never above `high`: every provider reserves
 * xhigh/max for work where a gain was measured, so only an operator pick uses them.
 */
export function effortFromRecommended(start: RecommendedLevel, score: EffortScore): RecommendedLevel {
  const at = RECOMMENDED_LEVELS.indexOf(start);
  const step = score <= 2 ? -1 : score === 5 ? 1 : 0;
  return RECOMMENDED_LEVELS[Math.min(RECOMMENDED_LEVELS.length - 1, Math.max(0, at + step))];
}

/** `recommended` = the hop model's starting level. It beats the worker-wide
 *  default map; an explicit `effort_projection` entry in config beats both. */
export function projectEffort(
  score: EffortScore,
  worker: string,
  cfg: Record<string, ModelRouterEffortProjection> | undefined,
  recommended?: RecommendedLevel,
): ProjectionOutcome {
  try {
    const own = cfg ? cfg[worker] : undefined;
    const entry = own ?? DEFAULT_EFFORT_PROJECTION[worker];
    if (!entry) {
      return { applied: false, outcome: 'nearest', detail: 'no projection for worker ' + worker };
    }
    if (entry.tunable === 'none') {
      return { applied: false, outcome: 'recategorize', detail: 'worker ' + worker + ' has no effort knob' };
    }
    const value = !own && recommended ? effortFromRecommended(recommended, score) : entry.map ? entry.map[score] : undefined;
    if (!value) {
      return { applied: false, outcome: 'nearest', detail: 'no effort mapping for score ' + score + ' on ' + worker };
    }
    return { applied: true, tunable: entry.tunable, value: value };
  } catch (err) {
    return { applied: false, outcome: 'nearest', detail: 'projection error' };
  }
}
