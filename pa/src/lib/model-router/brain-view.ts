// What the routing brain is given about the models, for Settings -> Models
// (operator, 2026-12-17, vi-79935c373675: "you can see what the routing brain
// gets as description about these models"). Read-only, and built from the same
// functions the routing ask uses (runModels, modelGuide, the instruction
// texts), so the page can never show something the brain does not get.

import { resolveHopModel, modelGuide } from './model-resolution.js';
import type { ModelResolutionDeps } from './model-resolution.js';
import { LAST_ANSWER_INSTRUCTIONS, RUN_INSTRUCTIONS, STAY_INSTRUCTIONS, WISH_INSTRUCTIONS, allowanceText, runModels } from './run-level.js';
import { DIFFICULTY_BAR, modelScore } from './model-scores.js';
import type { ModelScore } from './model-scores.js';
import type { Allowance } from './quota-headroom.js';
import { SUFFIX_EFFORT_WORKERS, splitSuffixEffort } from './suffix-effort.js';

/** Why the brain is, or is not, offered a model on one assistant. */
export type BrainOffer =
  | 'offered'   // an option in every routing ask that reaches this assistant
  | 'resting'   // switched on, but over a limit right now
  | 'off'       // switched off in Settings
  | 'variant'   // a faster, dearer version: only the operator picks those
  | 'no-level'  // the id names no thinking level, so it cannot be an option
  | 'no-notes'; // no guide and no score: only the fixed rules or the operator use it

export interface BrainOverview {
  /** The exact wording of the questions. */
  questions: { model: string; missed: string; stay: string; wish: string };
  /** The lowest score allowed at difficulty 1 to 5. */
  bars: readonly number[];
  /** Where the scores come from and how old they are; absent = none installed. */
  scores?: { at: string; models: number; tests?: string; users?: string };
  workers: Array<{
    worker: string;
    /** Ids in the assistant's lineup, every level and speed version counted. */
    listed: number;
    /** Of those, the ones work can run on now. */
    usable: number;
    /** How much of its plan is left, in words. */
    allowance?: string;
    offered: Array<{ model: string; levels: string[]; scores: number[] }>;
    /** Usable models (level words folded) with no notes and no score. */
    unnoted: string[];
  }>;
}

export function brainOverview(workers: readonly string[], deps: ModelResolutionDeps, allowance?: ReadonlyMap<string, Allowance>): BrainOverview {
  const file = deps.scores?.scores;
  return {
    questions: { model: RUN_INSTRUCTIONS, missed: LAST_ANSWER_INSTRUCTIONS, stay: STAY_INSTRUCTIONS, wish: WISH_INSTRUCTIONS },
    bars: DIFFICULTY_BAR,
    ...(file ? { scores: { at: file.at, models: Object.keys(file.models).length,
      ...(file.sources.tests?.rows ? { tests: file.sources.tests.at } : {}), ...(file.sources.users?.rows ? { users: file.sources.users.at } : {}) } } : {}),
    workers: workers.map((worker) => {
      const entry = deps.catalog?.workers?.[worker];
      const usable = resolveHopModel(worker, undefined, deps).candidates;
      const offered = runModels(worker, deps).map((m) => ({
        model: m.key, levels: m.levels.map((l) => l.level),
        scores: m.levels.flatMap((l) => { const s = modelScore(m.key, l.level, deps.scores); return s ? [Math.round(s.score)] : []; }),
      }));
      const plan = allowanceText(allowance?.get(worker));
      // Nicknames ("opus") are not models of their own; the page folds them too.
      const aliases = new Set(entry?.aliases ?? []);
      const real = (ids: readonly string[]): string[] => ids.filter((id) => !aliases.has(id));
      const bases = real(usable).map((id) => baseOf(worker, id));
      return {
        worker,
        ...(plan ? { allowance: plan } : {}),
        listed: real(entry?.live ?? []).length,
        usable: real(usable).length,
        offered,
        unnoted: [...new Set(bases)].filter((b) => !offered.some((o) => o.model === b) && !modelGuide(b, deps)),
      };
    }),
  };
}

export interface BrainModel {
  worker: string;
  model: string;
  offer: BrainOffer;
  about?: string;
  benchmarks?: string;
  reviews?: string;
  /** Output price per million tokens, used only to order light to strong. */
  price?: number;
  levels: Array<{ level: string; what: string; offered: boolean;
    /** The score, what it rests on, and this person's own corrections (harder work). */
    score?: number; basis?: ModelScore['basis']; tests?: number; users?: number; own?: { n: number; missed: number } }>;
}

const baseOf = (worker: string, id: string): string => (SUFFIX_EFFORT_WORKERS.has(worker) ? splitSuffixEffort(id).base : id);

/** One model on one assistant. `wanted` is any id of it, or its id without the
 *  level word. undefined = the assistant does not list it. */
export function brainModel(worker: string, wanted: string, deps: ModelResolutionDeps): BrainModel | undefined {
  const entry = deps.catalog?.workers?.[worker];
  const live = entry?.live ?? [];
  const id = live.includes(wanted) ? wanted
    : live.find((x) => baseOf(worker, x) === wanted && splitSuffixEffort(x).variant === '');
  if (!entry || id === undefined) return undefined;
  const suffix = SUFFIX_EFFORT_WORKERS.has(worker);
  const split = suffix ? splitSuffixEffort(id) : { base: id, effort: '', variant: '' };
  const same = suffix
    ? live.filter((x) => { const s = splitSuffixEffort(x); return s.base === split.base && s.variant === split.variant; })
    : [id];
  const guide = modelGuide(split.base, deps);
  const option = split.variant === '' ? runModels(worker, deps).find((m) => m.key === split.base) : undefined;
  const open = new Set(option?.levels.map((l) => l.level));
  const anyUsable = (d: ModelResolutionDeps): boolean => {
    const usable = new Set(resolveHopModel(worker, undefined, d).candidates);
    return same.some((x) => usable.has(x));
  };
  const offer: BrainOffer = option ? 'offered'
    : !anyUsable({ ...deps, benches: undefined }) ? 'off'
      : !anyUsable(deps) ? 'resting'
        : split.variant !== '' ? 'variant'
          : !guide && !option ? 'no-notes' : 'no-level';
  const texts = guide?.efforts ?? Object.fromEntries((option?.levels ?? []).map((l) => [l.level, l.what]));
  return {
    worker,
    model: split.base,
    offer,
    ...(guide?.about ? { about: guide.about } : {}),
    ...(guide?.benchmarks ? { benchmarks: guide.benchmarks } : {}),
    ...(guide?.reviews ? { reviews: guide.reviews } : {}),
    ...(guide?.price !== undefined ? { price: guide.price } : {}),
    levels: Object.entries(texts).map(([level, what]) => {
      const s = modelScore(split.base, level, deps.scores);
      return { level, what, offered: open.has(level),
        ...(s ? { score: Math.round(s.score), basis: s.basis, ...(s.tests !== undefined ? { tests: Math.round(s.tests) } : {}),
          ...(s.users !== undefined ? { users: Math.round(s.users) } : {}), ...(s.own ? { own: s.own } : {}) } : {}) };
    }),
  };
}
