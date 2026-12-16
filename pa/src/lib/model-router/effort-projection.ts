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
};

export function projectEffort(score: EffortScore, worker: string, cfg: Record<string, ModelRouterEffortProjection> | undefined): ProjectionOutcome {
  try {
    const entry = cfg && cfg[worker] ? cfg[worker] : DEFAULT_EFFORT_PROJECTION[worker];
    if (!entry) {
      return { applied: false, outcome: 'nearest', detail: 'no projection for worker ' + worker };
    }
    if (entry.tunable === 'none') {
      return { applied: false, outcome: 'recategorize', detail: 'worker ' + worker + ' has no effort knob' };
    }
    const value = entry.map ? entry.map[score] : undefined;
    if (!value) {
      return { applied: false, outcome: 'nearest', detail: 'no effort mapping for score ' + score + ' on ' + worker };
    }
    return { applied: true, tunable: entry.tunable, value: value };
  } catch (err) {
    return { applied: false, outcome: 'nearest', detail: 'projection error' };
  }
}
