/**
 * model-resolution — the seam that decides every hop's `--model` from the
 * catalog + prefs + capabilities overlay (SPEC 2026-10-29 §1).
 *
 * Pure: NO IO of its own. Callers pass in the stores (fresh-read once per
 * dispatch, matching the `loadModelPrefs`/`readModelCatalogFile` precedent);
 * `loadModelResolutionDeps` is a small convenience wrapper that does the reads
 * for a given PA_HOME — catalog, prefs, capabilities overlay and the bench
 * snapshot: the active rate-limit benches (`peekActiveBenches`, sync,
 * fail-open) plus a paid-pool tag for each worker whose plan allowance is spent
 * (`spentPaidWorkers`). The caller (router,
 * buildDispatchHops, floor) owns when to re-read; within one turn the result
 * is reused by reference.
 *
 * Rules (R0-R4) are implemented verbatim from the spec; R4 guarantees the
 * function NEVER throws and NEVER returns a disabled/retired id.
 *
 * R3 score band: a profile's optional `scoreBand` [lo, hi] (operator data in
 * the capabilities overlay) makes that model the preferred pick for every
 * effort score inside the band. The score is `effortScore` (the per-conversation held
 * effort) when given, else the raw `needs.score`, so a short follow-up in a
 * busy inbox keeps the held level. Banded candidates win over the score-3 /
 * fast / strong branches; with no exact band the nearest banded level wins.
 * With no band on any candidate, the catalog default takes score 3, then the
 * cheapest model whose measured score is good enough (run-options.ts); the
 * fast / strong branches are left for a pool without scores.
 */

import type { CapabilityTier, EffortScore, ModelRouterEffortProjection } from '../../types.js';
import { readModelCatalogFile, modelCatalogPath } from '../model-catalog.js';
import type { ModelCatalogFile } from '../model-catalog.js';
import { readModelCapabilitiesFile, modelCapabilitiesPath } from '../model-capabilities.js';
import type { ModelCapabilitiesFile } from '../model-capabilities.js';
import { modelTag } from '../model-concurrency.js';
import { peekActiveBenches, paidModelBenchTag, freeModelBenchTag } from '../availability-store.js';
import { spentPaidWorkers } from './quota-headroom.js';
import { loadModelPrefs, isModelEnabled } from '../../model-prefs.js';
import type { ModelPrefs } from '../../model-prefs.js';
import { SHIPPED_PROFILES } from './profiles-shipped.js';
import type { ShippedModelProfile } from './profiles-shipped.js';
import { SUFFIX_EFFORT_WORKERS, pickSuffixEffort, splitSuffixEffort } from './suffix-effort.js';
import { SHIPPED_RECOMMENDED_EFFORT, isRecommendedLevel, projectEffort } from './effort-projection.js';
import type { RecommendedLevel } from './effort-projection.js';
import { readResearchedEffort, readResearchedGuides } from './profiles.js';
import { modelGuide } from './model-guides.js';
import type { ModelGuide } from './model-guides.js';
import { DIFFICULTY_BAR, readScoreBook } from './model-scores.js';
import type { ScoreBook } from './model-scores.js';
import { cheapestThatClears, modelsOf, runOptions } from './run-options.js';
import type { RunModel } from './run-options.js';

export { modelGuide };

export interface ModelResolutionDeps {
  catalog: ModelCatalogFile | null;
  prefs: ModelPrefs;
  runtime: ModelCapabilitiesFile | null;
  /** Active rate-limit benches (devin quota hotfix 2026-11-12). Optional and
   *  fail-open: absent/empty = no filtering (byte-identical behavior). A cli
   *  entry drops the worker's WHOLE pool; a model tag (`modelTag(cli, id)`)
   *  drops that model only. Wired by loadModelResolutionDeps from the
   *  availability store's peekActiveBenches (the ONE sync bench reader —
   *  WP-C1 import swap; rate-limits' re-export stays compat-only) plus the
   *  paid-pool tag of every worker with a spent plan window; hand-built deps
   *  omit it. The free-model pool tag (`<cli>-__free__`, 2026-12-20) drops
   *  every positively-free row of that cli the same way. */
  benches?: { cli: ReadonlySet<string>; models: ReadonlySet<string> };
  /** Model id -> the provider's recommended starting effort, from the daily
   *  research layer. Optional: absent = the overlay and the shipped seed only. */
  researchedEffort?: Readonly<Record<string, string>>;
  /** Model id -> what each effort level is for, from the daily research layer. */
  researchedGuides?: Readonly<Record<string, ModelGuide>>;
  /** Scores per model and level, and this person's own results (model-scores.ts). */
  scores?: ScoreBook;
}

export interface ModelResolution {
  /** undefined = pass NO --model; the CLI applies its own default. */
  model?: string;
  /** catalog live ∩ prefs-enabled, aliases stable-partitioned to the tail. */
  candidates: string[];
  source: 'tier-rule' | 'catalog-default' | 'candidates-first' | 'table-row' | 'none';
  /** true = catalog knows this worker AND every live model is prefs-disabled. */
  allDisabled: boolean;
}

/** The active rate-limit benches plus the paid-pool tag of each worker whose
 *  plan allowance is spent. The worker is never added to `cli`: its free
 *  models stay usable. A copy, never the reader's own sets. */
function loadBenches(home?: string): NonNullable<ModelResolutionDeps['benches']> {
  const peeked = peekActiveBenches(home);
  const models = new Set<string>(peeked.models);
  for (const worker of spentPaidWorkers(home)) models.add(paidModelBenchTag(worker));
  return { cli: new Set<string>(peeked.cli), models };
}

/** One fresh read of the three resolution stores for a PA_HOME, plus the
 *  bench snapshot (sync, fail-open — an unreadable rate-limit state or quota
 *  dir yields no benches, i.e. no filtering). */
export function loadModelResolutionDeps(home?: string): ModelResolutionDeps {
  return {
    catalog: readModelCatalogFile(modelCatalogPath(home)),
    prefs: loadModelPrefs(home),
    runtime: readModelCapabilitiesFile(modelCapabilitiesPath(home)),
    benches: loadBenches(home),
    researchedEffort: readResearchedEffort(home),
    researchedGuides: readResearchedGuides(home),
    scores: readScoreBook(home),
  };
}

/** The provider's recommended starting effort of a model id: capabilities
 *  overlay, then the researched layer, then the shipped seed, each by the exact
 *  id and then by the id without its effort suffix. undefined = nothing known. */
export function recommendedEffort(id: string | undefined, deps: ModelResolutionDeps | undefined): RecommendedLevel | undefined {
  if (!id) return undefined;
  for (const key of new Set([id, splitSuffixEffort(id).base])) {
    for (const v of [deps?.runtime?.models?.[key]?.recommendedEffort, deps?.researchedEffort?.[key], SHIPPED_RECOMMENDED_EFFORT[key]]) {
      if (isRecommendedLevel(v)) return v;
    }
  }
  return undefined;
}

function isSpeedOnly(p: ShippedModelProfile | undefined): boolean {
  const keys = Object.keys(p?.strengths ?? {});
  return keys.length === 1 && keys[0] === 'speed';
}

/** The valid R3 scoreBand [lo, hi] of a model id (runtime overlay ?? shipped
 *  seed, the same lookup resolveHopModel uses), or undefined when absent or
 *  malformed (two finite numbers, lo <= hi). */
export function modelScoreBand(id: string, deps: ModelResolutionDeps): [number, number] | undefined {
  const b: unknown = (deps.runtime?.models[id] ?? SHIPPED_PROFILES.models[id])?.scoreBand;
  if (Array.isArray(b) && b.length === 2 && typeof b[0] === 'number' && typeof b[1] === 'number'
    && Number.isFinite(b[0]) && Number.isFinite(b[1]) && b[0] <= b[1]) return [b[0], b[1]];
  return undefined;
}

/** The candidate whose valid scoreBand is nearest `score`: 0 inside [lo, hi],
 *  else min(|s-lo|, |s-hi|); ties go to the higher hi, then pool order. Ids
 *  with no valid band are skipped; undefined when none qualifies. */
function nearestBandModel(
  candidates: readonly string[],
  score: number,
  deps: ModelResolutionDeps,
): string | undefined {
  let best: { id: string; dist: number; hi: number } | undefined;
  for (const id of candidates) {
    const b = modelScoreBand(id, deps);
    if (!b) continue;
    const dist = b[0] <= score && score <= b[1] ? 0 : Math.min(Math.abs(score - b[0]), Math.abs(score - b[1]));
    if (!best || dist < best.dist || (dist === best.dist && b[1] > best.hi)) best = { id, dist, hi: b[1] };
  }
  return best?.id;
}

/** R1 and R2: the models one worker can take right now, aliases last.
 *  `allDisabled` = the catalog knows the worker and none is left. No catalog
 *  entry, or any fault, gives an empty list that is not "all disabled". Never
 *  throws. */
export function hopPool(worker: string, deps: ModelResolutionDeps): { candidates: string[]; allDisabled: boolean } {
  try {
    const entry = deps?.catalog?.workers?.[worker];
    if (!entry) return { candidates: [], allDisabled: false };
    // R1 (candidate pool): live ∩ prefs-enabled, aliases stable-partitioned to
    // the tail of the pool. Retired ids never enter (not in `live` by contract).
    // Bench-aware drop (devin quota hotfix, operator-directed 2026-11-12): a
    // candidate whose CLI carries an ACTIVE rate-limit bench leaves the pool
    // entirely; a candidate whose OWN model tag is benched leaves alone. The
    // cost-aware R3 ordering below is applied AFTER this drop and stays
    // intact. Fail-open: deps without `benches` (or empty sets — the
    // peekActiveBenches contract for an unreadable state) filter nothing.
    const aliases = new Set<string>(entry.aliases ?? []);
    const live = entry.live ?? [];
    const enabled = live.filter((id) => isModelEnabled(worker, id, deps.prefs, entry.aliasTargets));
    const paidPoolBenched = deps.benches !== undefined && deps.benches.models.has(paidModelBenchTag(worker));
    const positivelyPaid = (id: string): boolean => {
      const detail = entry.details?.[id];
      if (detail?.free !== undefined) return detail.free === false;
      const targets = entry.aliasTargets?.[id];
      return targets !== undefined && targets.length > 0
        && targets.every((target) => entry.details?.[target]?.free === false);
    };
    // Free-model pool bench (2026-12-20, mirror of the paid pool): a spent
    // free allowance drops every positively-FREE row while paid rows — and
    // rows with no positive evidence either way — stay dispatchable.
    const freePoolBenched = deps.benches !== undefined && deps.benches.models.has(freeModelBenchTag(worker));
    const positivelyFree = (id: string): boolean => {
      const detail = entry.details?.[id];
      if (detail?.free !== undefined) return detail.free === true;
      const targets = entry.aliasTargets?.[id];
      return targets !== undefined && targets.length > 0
        && targets.every((target) => entry.details?.[target]?.free === true);
    };
    const benchDrops = (id: string): boolean =>
      deps.benches !== undefined
      && (deps.benches.cli.has(worker) || deps.benches.models.has(modelTag(worker, id))
        || (paidPoolBenched && positivelyPaid(id))
        || (freePoolBenched && positivelyFree(id)));
    const pool = enabled.filter((id) => !benchDrops(id));
    const candidates: string[] = [
      ...pool.filter((id) => !aliases.has(id)),
      ...pool.filter((id) => aliases.has(id)),
    ];
    // R2 (all-disabled): candidate pool empty => the worker is ineligible for
    // new routing (an operator who disabled every model meant the CLI off).
    return { candidates, allDisabled: candidates.length === 0 };
  } catch {
    return { candidates: [], allDisabled: false };
  }
}

/** Resolve the model for ONE worker hop against the spec's fixed rules.
 *  Models in `exclude` (already tried) leave the pool first. */
export function resolveHopModel(
  worker: string,
  needs: { tier: CapabilityTier; score: EffortScore } | undefined,
  deps: ModelResolutionDeps,
  effortScore?: EffortScore,
  exclude?: ReadonlySet<string>,
): ModelResolution {
  try {
    const catalog = deps?.catalog;
    const entry = catalog?.workers?.[worker];
    // R0 (fail-open floor): no catalog entry for the worker, or catalog null.
    // The caller then falls back to the table row's model:{} (today's behavior,
    // byte-identical). The table column + static args pins are floors, consulted
    // ONLY in this arm.
    if (!catalog || !entry) {
      return { model: undefined, candidates: [], source: 'none', allDisabled: false };
    }
    const none: ModelResolution = { model: undefined, candidates: [], source: 'none', allDisabled: false };
    const pooled = hopPool(worker, deps);
    // R2 (all-disabled): candidate pool empty => the worker is ineligible for
    // new routing (an operator who disabled every model meant the CLI off).
    if (pooled.allDisabled) return { ...none, allDisabled: true };
    const candidates = pooled.candidates.filter((id) => !exclude?.has(id));
    if (candidates.length === 0) return none;
    // R3 (tier rule): capabilities = runtime overlay ?? shipped seed (per-model
    // REPLACE, the WP-17 precedence).
    const profileOf = (id: string): ShippedModelProfile | undefined =>
      deps.runtime?.models[id] ?? SHIPPED_PROFILES.models[id];
    const fastEnough = (id: string): boolean => {
      const p = profileOf(id);
      return p?.latency === 'fast' || (p?.strengths?.speed ?? 0) >= 0.8;
    };
    const strongEnough = (id: string): boolean => {
      const p = profileOf(id);
      return (p?.strengths?.reasoning ?? 0) >= 0.8 || (p?.strengths?.agentic ?? 0) >= 0.8;
    };
    // 2026-11-12 wave-tail G3 (RC3 triage): the cost tiebreak reached
    // scoring.ts's deterministicJudge but never R3's tier picks — a PAID
    // candidate earlier in the pool beat a FREE one that satisfied the same
    // tier predicate (devin swe-2-medium-lightning beat free swe-2-flash-medium
    // on low-effort turns; production burn). Among the candidates satisfying
    // an R3 predicate, prefer the cheapest: per-token ranks by
    // inputPerM + 2*outputPerM (scoring.ts's tiebreak key), a flat
    // subscription/quota basis ranks with free (no marginal burn), unknown
    // cost keeps pool order after priced ones. Pool order still wins ties.
    const costAwarePick = (ids: readonly string[]): string | undefined => {
      if (ids.length === 0) return undefined;
      const rank = (id: string): number => {
        // The catalog's live price first; the stored profile price can be stale.
        const d = entry.details?.[id];
        if (d?.free === true) return 0;
        if (typeof d?.inputPerM === 'number' && typeof d.outputPerM === 'number') return d.inputPerM + 2 * d.outputPerM;
        const c = profileOf(id)?.cost;
        if (c === undefined) return Number.POSITIVE_INFINITY;
        if (c.kind === 'flat') return 0;
        return c.inputPerM + 2 * c.outputPerM;
      };
      return [...ids.keys()]
        .sort((a, b) => rank(ids[a]) - rank(ids[b]) || a - b)
        .map((i) => ids[i])[0];
    };

    // The run-level picker's rule on measured scores: the cheapest that clears
    // the difficulty, else the strongest (run-options.ts).
    // The effort score sets the level of the run, so hard work judges a model
    // there: a light one good enough only at its top level must not win. Easy
    // work keeps the light model, also a little under the bar.
    const atRunLevel = (m: RunModel): RunModel => {
      if ((needs?.score ?? effortScore ?? 3) < 3) return m;
      const run = projectEffort(effortScore ?? needs?.score ?? 3, worker, undefined, recommendedEffort(m.levels[0].model, deps));
      return run.applied && run.tunable === 'effort' ? { ...m, levels: [{ ...m.levels[0], level: run.value }] } : m;
    };
    const scoredPick = (difficulty: EffortScore): string | undefined => {
      if (!deps.scores?.scores) return undefined;
      for (const lastResort of [false, true]) {
        const options = runOptions(worker, modelsOf(worker, candidates, deps, { lastResort }).map(atRunLevel), { deps, difficulty })
          .filter((o) => o.score !== undefined);
        const best = cheapestThatClears(options, DIFFICULTY_BAR[difficulty - 1]);
        if (best) return best.hop.model;
      }
      return undefined;
    };

    let model: string | undefined;
    let scored: string | undefined;
    let source: ModelResolution['source'];
    const bandScore = effortScore ?? needs?.score;
    const banded = typeof bandScore === 'number'
      ? candidates.filter((id) => {
          const b: unknown = profileOf(id)?.scoreBand;
          return Array.isArray(b) && b.length === 2 && Number.isFinite(b[0]) && Number.isFinite(b[1])
            && typeof b[0] === 'number' && typeof b[1] === 'number'
            && b[0] <= bandScore && bandScore <= b[1];
        })
      : [];
    // No exact band for the score: the nearest banded level wins (Sonnet for a
    // score-1 turn when Haiku is disabled); no band on any candidate falls through.
    const nearest = banded.length === 0 && typeof bandScore === 'number'
      ? nearestBandModel(candidates, bandScore, deps) : undefined;
    if (banded.length > 0) {
      model = costAwarePick(banded) ?? banded[0];
      source = 'tier-rule';
    } else if (nearest !== undefined) {
      model = nearest;
      source = 'tier-rule';
    } else if ((needs === undefined || needs.score === 3) && entry.default !== undefined && candidates.includes(entry.default)) {
      model = entry.default;
      source = 'catalog-default';
    } else if ((scored = scoredPick(needs?.score ?? effortScore ?? 3)) !== undefined) {
      model = scored;
      source = 'tier-rule';
      // The rules below are reached only when nothing in the pool has a score: a
      // new install has no score file until its daily job has run.
    } else if (needs === undefined || needs.score === 3) {
      // The first candidate that has a capability profile, else candidates[0].
      model = costAwarePick(candidates.filter((id) => profileOf(id) !== undefined)) ??
        candidates.find((id) => profileOf(id) !== undefined) ?? candidates[0];
      source = 'candidates-first';
    } else if (needs.score <= 2) {
      model = costAwarePick(candidates.filter((id) => fastEnough(id))) ??
        candidates.find((id) => fastEnough(id)) ?? candidates[0];
      source = 'tier-rule';
    } else {
      // score >= 4: reasoning/agentic strength, speed-only excluded.
      model =
        costAwarePick(candidates.filter((id) => strongEnough(id) && !isSpeedOnly(profileOf(id)))) ??
        costAwarePick(candidates.filter((id) => !isSpeedOnly(profileOf(id)))) ??
        candidates.find((id) => strongEnough(id) && !isSpeedOnly(profileOf(id))) ??
        candidates.find((id) => !isSpeedOnly(profileOf(id))) ??
        candidates[0];
      source = 'tier-rule';
    }
    // After R3 picks model: if worker uses model-suffix effort, pick the suffix
    // based on effortScore (or needs.score, or 3 for floor turns).
    if (SUFFIX_EFFORT_WORKERS.has(worker)) {
      const proj = projectEffort(effortScore ?? needs?.score ?? 3, worker, undefined, recommendedEffort(model, deps));
      if (proj.applied && proj.tunable === 'model-suffix') {
        model = pickSuffixEffort(model!, candidates, proj.value);
        source = 'tier-rule';
      }
    }
    // R4: chosen is always a member of candidates; never throws (any fault above
    // returns R0 via the catch).
    if (model === undefined || !candidates.includes(model)) {
      model = candidates[0];
      source = 'candidates-first';
    }
    return { model, candidates, source, allDisabled: false };
  } catch {
    return { model: undefined, candidates: [], source: 'none', allDisabled: false };
  }
}
