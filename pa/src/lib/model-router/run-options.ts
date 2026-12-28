// The options a set of models offers: every model at every level, with its
// score and what it uses up. Shared by the run-level picker (run-level.ts) and
// the hop picker (model-resolution.ts), so both rank by one rule. Takes types
// only from dispatch-hops.ts and model-resolution.ts: a value import would make
// a circle.

import type { DispatchHop } from './dispatch-hops.js';
import type { ModelResolutionDeps } from './model-resolution.js';
import { GENERAL_LEVELS, modelGuide } from './model-guides.js';
import type { ModelGuide } from './model-guides.js';
import { modelScore, runKey, scoreKey } from './model-scores.js';
import type { ModelScore } from './model-scores.js';
import type { Allowance } from './quota-headroom.js';
import { EFFORT_RANK, SUFFIX_EFFORT_WORKERS, splitSuffixEffort } from './suffix-effort.js';

/** What re-reading the conversation costs is counted into every option (operator,
 *  2026-12-17, vi-b1a481c5979f): on a long one it outweighs the thinking, and the
 *  benchmark cost knows nothing about it. Sizes are typical values measured on
 *  long app conversations that day, not a reading of this one. */
export const CONTEXT_BASE = 40_000;
export const CONTEXT_PER_TURN = 20_000;
/** Model calls in a turn: each reads the whole conversation from the cache. */
export const CALLS_PER_TURN = 6;
/** Against the input price, which is about a fifth of the output price. */
export const INPUT_SHARE = 0.2;
export const CACHE_READ = 0.1;
export const CACHE_WRITE = 2;
/** How long a model keeps the part of a conversation it has already read. */
export const CACHE_MINUTES = 60;

/** Scores are not exact to the point: this far under the bar still clears it. */
export const BAR_SLACK = 1;

/** One model a worker can run, with the levels it can run at. */
export interface RunModel {
  /** The id without effort suffix. */
  key: string;
  about: string;
  /** Output price per million tokens, when known. */
  price?: number;
  free?: boolean;
  /** Level -> the hop fields that select it, and what it is for. */
  levels: Array<{ level: string; what: string; model: string; effort?: string }>;
}

/** The option text: what the maker says, then what its users say. Its tests are the score. */
export const describeModel = (key: string, g: ModelGuide | undefined, label?: string): string =>
  g ? [g.about ?? label ?? key, g.benchmarks, g.reviews && `Users: ${g.reviews}`].filter(Boolean).join(' ') : `${label ?? key}. No notes yet.`;

export const rank = (level: string): number => (EFFORT_RANK as readonly string[]).indexOf(level);

/** Free models of the open marketplaces may keep what they are sent for
 *  training, so the brain is never offered one. */
const keepsPrompts = (worker: string, id: string, free: boolean): boolean =>
  (worker === 'opencode' || worker === 'kilo') && (free || /[-:]free$/.test(id));

/** The models of `candidates` (live, switched on, not cooling down) that have a
 *  guide or a score, each with the levels it supports. `onlyModel` keeps the
 *  model the operator picked; `lastResort` also lets in the free marketplace
 *  models held back otherwise. [] = nothing to judge. */
export function modelsOf(
  worker: string,
  candidates: readonly string[],
  deps: ModelResolutionDeps,
  { onlyModel, lastResort = false }: { onlyModel?: string; lastResort?: boolean } = {},
): RunModel[] {
  const entry = deps.catalog?.workers?.[worker];
  const aliases = new Set(entry?.aliases ?? []);
  const pool = candidates.filter((id) => !aliases.has(id) || id === onlyModel);
  const detail = (id: string): Record<string, unknown> => (entry?.details?.[id] ?? {}) as Record<string, unknown>;
  const out = new Map<string, RunModel>();
  const add = (base: string, id: string, level: string, effort?: string): void => {
    const guide = modelGuide(base, deps);
    const what = guide ? guide.efforts[level] : GENERAL_LEVELS[level];
    const d = detail(id);
    const free = d.free === true;
    if (what === undefined || (!guide && !modelScore(base, level, deps.scores)) || (!lastResort && keepsPrompts(worker, id, free))) return;
    const price = typeof d.outputPerM === 'number' ? d.outputPerM : guide?.price;
    const label = typeof d.family === 'string' && SUFFIX_EFFORT_WORKERS.has(worker) ? d.family : typeof d.label === 'string' ? d.label : undefined;
    const m = out.get(base) ?? { key: base, about: describeModel(base, guide, label), ...(price !== undefined ? { price } : {}), ...(free ? { free } : {}), levels: [] };
    m.levels.push({ level, what, model: id, ...(effort !== undefined ? { effort } : {}) });
    out.set(base, m);
  };
  if (SUFFIX_EFFORT_WORKERS.has(worker)) {
    // The level is part of the id. The plain variant only: the faster, dearer
    // ones and the two-model "fusion" ids stay the operator's own pick.
    const only = onlyModel !== undefined ? splitSuffixEffort(onlyModel) : undefined;
    for (const id of pool) {
      const s = splitSuffixEffort(id);
      if (s.effort === '' || s.variant !== (only?.variant ?? '') || (only ? s.base !== only.base : id.startsWith('fusion-'))) continue;
      add(s.base, id, s.effort);
    }
  } else {
    for (const id of onlyModel !== undefined ? [onlyModel] : pool) {
      const supported = detail(id).effortLevels;
      const levels = Object.keys(modelGuide(id, deps)?.efforts ?? GENERAL_LEVELS);
      for (const level of levels) if (!Array.isArray(supported) || supported.length === 0 || supported.includes(level)) add(id, id, level, level);
    }
  }
  for (const m of out.values()) m.levels.sort((a, b) => rank(a.level) - rank(b.level));
  const models = [...out.values()];
  return models.every((m) => m.price !== undefined) ? models.sort((a, b) => a.price! - b.price!) : models;
}

/** One model at one level at one assistant. */
export interface RunOption {
  /** "claude-opus-5-5@medium": what the question offers. */
  id: string;
  worker: string;
  key: string;
  level: string;
  hop: DispatchHop;
  score?: ModelScore;
  /** What orders options from light to strong: the score, or price and level
   *  when no scores are installed. */
  strength: number;
  /** Allowance it uses: dollars a benchmark task costs plus dollars to read this
   *  conversation, times the pace. */
  cost: number;
  /** Output price per million tokens, when known. */
  price?: number;
  about: string;
  what: string;
}

/** Dollars per benchmark task for a level nobody measured, per dollar of output price. */
const COST_PER_PRICE: Readonly<Record<string, number>> = { none: 0.02, minimal: 0.03, low: 0.05, medium: 0.12, high: 0.2, xhigh: 0.35, max: 0.6 };
const PRICE_UNKNOWN = 10;

/** Spending faster than the week allows makes an assistant's options dearer,
 *  slower makes them cheaper. Unknown = neither. */
const paceFactor = (a: Allowance | undefined): number => (a?.pace === undefined ? 1 : Math.min(2.5, Math.max(0.5, a.pace)));

/** One earlier turn of the conversation, newest first in a list. */
export interface RecentRun { worker?: string; model?: string; effort?: string; minutes?: number }

/** Dollars to read the conversation for one turn: what this model has not read
 *  yet (everything, unless it ran here within the hour), then the whole of it
 *  again on every call. */
export function readingCost(price: number, worker: string, key: string, recent: readonly RecentRun[]): number {
  const size = CONTEXT_BASE + CONTEXT_PER_TURN * recent.length;
  const ago = recent.findIndex((r) => r.worker === worker && r.model !== undefined && runKey(r.model, r.effort).key === scoreKey(key)
    && r.minutes !== undefined && r.minutes < CACHE_MINUTES);
  const unread = ago < 0 ? size : Math.min(size, CONTEXT_PER_TURN * (ago + 1));
  return (price * INPUT_SHARE * (unread * CACHE_WRITE + size * CALLS_PER_TURN * CACHE_READ)) / 1e6;
}

export function runOptions(worker: string, models: readonly RunModel[], a: { deps: ModelResolutionDeps; difficulty: number; allowance?: Allowance; recent?: readonly RecentRun[] }): RunOption[] {
  return models.flatMap((m, i) => m.levels.map((l): RunOption => {
    const score = modelScore(m.key, l.level, a.deps.scores, a.difficulty);
    const price = m.price ?? PRICE_UNKNOWN;
    const base = m.free ? 0 : (score?.cost ?? price * (COST_PER_PRICE[l.level] ?? 0.2)) + readingCost(price, worker, m.key, a.recent ?? []);
    return {
      id: `${m.key}@${l.level}`, worker, key: m.key, level: l.level,
      hop: { worker, model: l.model, ...(l.effort !== undefined ? { effort: l.effort } : {}) },
      ...(score ? { score } : {}),
      strength: score?.score ?? i * 10 + rank(l.level),
      cost: base * paceFactor(a.allowance),
      ...(m.price !== undefined && !m.free ? { price: m.price } : {}),
      about: m.about, what: l.what,
    };
  }));
}

export const byCost = (a: RunOption, b: RunOption): number => a.cost - b.cost || b.strength - a.strength;
export const byStrength = (a: RunOption, b: RunOption): number => a.strength - b.strength || a.cost - b.cost;

/** The option that uses the least among those that clear `bar`, else the
 *  strongest; undefined for an empty list. */
export function cheapestThatClears(options: readonly RunOption[], bar: number): RunOption | undefined {
  return [...options].sort(byCost).find((o) => o.strength >= bar - BAR_SLACK) ?? [...options].sort(byStrength).at(-1);
}
