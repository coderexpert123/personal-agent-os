// Which model, at which effort, does this turn (operator, 2026-12-16,
// vi-2c3f28927205). The routing brain reads what each model is for and what
// each of its effort levels is for (the model guides) and picks the pair, so
// every level of every guided model is reachable and no score -> level table
// decides it.
//
// ONE extra TypeSafe request per routed turn, after the chain is known: one
// question for the model and one per model for its level, for every worker in
// the chain that has a guided model, so a failover hop is judged too. Answers
// that are missing or invalid leave that hop exactly as the score rules built
// it (scoreBand + recommended level). Never throws.

import { askSystemOne } from '../typesafe-client.js';
import type { AskOptions, TypeSafeQuestion, TypeSafeRequest, TypeSafeResult } from '../typesafe-client.js';
import type { CapabilityTier, EffortScore } from '../../types.js';
import { logger } from '../log.js';
import type { DispatchHop } from './dispatch-hops.js';
import { modelGuide, resolveHopModel } from './model-resolution.js';
import type { ModelResolutionDeps } from './model-resolution.js';
import type { ModelGuide } from './model-guides.js';
import { EFFORT_RANK, SUFFIX_EFFORT_WORKERS, splitSuffixEffort } from './suffix-effort.js';

const TEXT_CHARS = 4000;
const CONTEXT_CHARS = 2000;

export const RUN_MODEL_INSTRUCTIONS =
  'One of these models will do this turn. Each option says what the model is for, what it costs, how it tests and what its users report. Choose the least ' +
  'costly model that will get the turn right the first time: a wrong or shallow answer costs more than a stronger model. ' +
  'Judge the work that has to be done, not the length of the message. Read context_digest and running_now. A short ' +
  'go-ahead, answer or correction ("yes, do it", "fix everything", "continue") is as hard as the work it starts or ' +
  'continues, so choose the model for that work, never a lighter one because the message is short. ' +
  'difficulty is a first estimate, from 1 (trivial) to 5 (hardest).';

export const runEffortInstructions = (model: string): string =>
  `Suppose ${model} does this turn. Choose its effort level. Each option says what that level is for on this model. ` +
  'Choose the lowest level that will get the turn right. Go above the starting point only when the work itself is ' +
  'harder than ordinary multi-step work, the person asks for careful or deep thinking, or a previous answer was wrong. Read context_digest too: a short follow-up ' +
  'can continue hard work.';

/** One model a worker can run, with the levels it can run at. */
export interface RunModel {
  /** The id without effort suffix: the option the model question offers. */
  key: string;
  about: string;
  price?: number;
  /** Level -> the hop fields that select it, and what it is for. */
  levels: Array<{ level: string; what: string; model: string; effort?: string }>;
}

/** The option text: what the maker says, then the test results, then the users. */
const describeModel = (key: string, g: ModelGuide): string =>
  [g.about ?? key, g.benchmarks && `Benchmarks: ${g.benchmarks}`, g.reviews && `Users: ${g.reviews}`].filter(Boolean).join(' ');

const round2 = (n: number): number => Math.round(n * 100) / 100;
const rank = (level: string): number => (EFFORT_RANK as readonly string[]).indexOf(level);

/** The guided models `worker` can run right now (live, switched on, not
 *  cooling down), each with every guided level it supports. `onlyModel` keeps
 *  the model the operator picked. [] = nothing to judge. */
export function runModels(worker: string, deps: ModelResolutionDeps, onlyModel?: string): RunModel[] {
  const candidates = resolveHopModel(worker, undefined, deps).candidates;
  const details = deps.catalog?.workers?.[worker]?.details;
  const out = new Map<string, RunModel>();
  if (SUFFIX_EFFORT_WORKERS.has(worker)) {
    // The level is part of the id. The plain variant only: the faster, dearer
    // ones stay the operator's own pick.
    const only = onlyModel !== undefined ? splitSuffixEffort(onlyModel) : undefined;
    for (const id of candidates) {
      const s = splitSuffixEffort(id);
      if (s.effort === '' || s.variant !== (only?.variant ?? '') || (only && s.base !== only.base)) continue;
      const guide = modelGuide(s.base, deps);
      const what = guide?.efforts[s.effort];
      if (!guide || what === undefined) continue;
      const m = out.get(s.base) ?? { key: s.base, about: describeModel(s.base, guide), ...(guide.price !== undefined ? { price: guide.price } : {}), levels: [] };
      m.levels.push({ level: s.effort, what, model: id });
      out.set(s.base, m);
    }
  } else {
    for (const id of onlyModel !== undefined ? [onlyModel] : candidates) {
      const guide = modelGuide(id, deps);
      if (!guide) continue;
      const supported = details?.[id]?.effortLevels;
      const levels = Object.entries(guide.efforts)
        .filter(([level]) => !Array.isArray(supported) || supported.length === 0 || supported.includes(level))
        .map(([level, what]) => ({ level, what, model: id, effort: level }));
      if (levels.length > 0) out.set(id, { key: id, about: describeModel(id, guide), ...(guide.price !== undefined ? { price: guide.price } : {}), levels });
    }
  }
  for (const m of out.values()) m.levels.sort((a, b) => rank(a.level) - rank(b.level));
  const models = [...out.values()];
  return models.every((m) => m.price !== undefined) ? models.sort((a, b) => a.price! - b.price!) : models;
}

/** Enough probability that the chosen option, or a lighter one, is enough. The
 *  model bar is higher than the level bar: too light a model is the costlier miss. */
const MODEL_SURE = 0.65;
const LEVEL_SURE = 0.5;

/** `options` run from light to strong: the lightest one the answer is `sure`
 *  enough about. Split votes between neighbours then land on the stronger one,
 *  where the single most likely option could be the lightest. */
export function lightestEnough(p: Readonly<Record<string, number>>, options: readonly string[], sure: number): string | undefined {
  const total = options.reduce((n, o) => n + (p[o] ?? 0), 0);
  if (!(total > 0)) return undefined;
  let sum = 0;
  for (const o of options) {
    sum += p[o] ?? 0;
    if (sum / total >= sure) return o;
  }
  return options[options.length - 1];
}

export interface RunLevelInput {
  hops: readonly DispatchHop[];
  deps: ModelResolutionDeps;
  text: string;
  contextDigest?: string;
  needs: { tier: CapabilityTier; score: EffortScore };
  /** What this conversation's last turn ran on, e.g. "claude-opus-5-5 at medium". */
  runningNow?: string;
  /** Share of each worker's allowance that is left, 0..1. */
  headroom?: ReadonlyMap<string, number | 'unknown'>;
  /** Workers whose level is fixed elsewhere (an explicit `effort_projection`
   *  entry, an effort the operator picked): their hop is left alone. */
  skip?: ReadonlySet<string>;
  /** The model the operator picked for a worker: only its level is judged. */
  fixedModel?: { worker: string; model: string };
  ask?: (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult>;
}

export interface RunLevelResult {
  hops: DispatchHop[];
  /** Workers whose hop the judgment decided, with the answer's confidence. */
  judged: Record<string, { model?: number; effort?: number }>;
}

const choice = (instructions: string, options: ReadonlyArray<readonly [string, string]>): TypeSafeQuestion => ({
  type: 'choice',
  instructions,
  criteria: Object.fromEntries(options.map(([k, what]) => [k, { what, not_for: undefined, examples: [] as string[] }])),
});

export async function decideRunLevels(input: RunLevelInput): Promise<RunLevelResult> {
  const unchanged: RunLevelResult = { hops: [...input.hops], judged: {} };
  try {
    if (input.text.trim() === '') return unchanged;
    const questions: Record<string, TypeSafeQuestion> = {};
    const plan = new Map<string, RunModel[]>();
    input.hops.forEach((hop, i) => {
      if (input.skip?.has(hop.worker)) return;
      const fixed = input.fixedModel?.worker === hop.worker ? input.fixedModel.model : undefined;
      const models = runModels(hop.worker, input.deps, fixed);
      if (models.length === 0 || (models.length === 1 && models[0].levels.length < 2)) return;
      plan.set(hop.worker, models);
      if (models.length > 1) questions[`model_${i}`] = choice(RUN_MODEL_INSTRUCTIONS, models.map((m) => [m.key, m.about] as const));
      models.forEach((m, j) => {
        if (m.levels.length > 1) questions[`effort_${i}_${j}`] = choice(runEffortInstructions(m.key), m.levels.map((l) => [l.level, l.what] as const));
      });
    });
    if (plan.size === 0) return unchanged;
    const allowance = Object.fromEntries([...plan.keys()].flatMap((w) => {
      const h = input.headroom?.get(w);
      return typeof h === 'number' && Number.isFinite(h) ? [[w, `${Math.round(h * 100)}% left`]] : [];
    }));
    const result = await (input.ask ?? askSystemOne)({
      state: {
        text: input.text.slice(0, TEXT_CHARS),
        context_digest: (input.contextDigest ?? '').slice(0, CONTEXT_CHARS),
        kind_of_work: input.needs.tier,
        difficulty: input.needs.score,
        ...(input.runningNow ? { running_now: input.runningNow } : {}),
        ...(Object.keys(allowance).length > 0 ? { allowance } : {}),
      },
      questions,
    }, { purpose: 'run-level', lenient: true });
    if (!result.ok) {
      logger.warn('run-level', `no answer (${result.error}); the score rules decide`);
      return unchanged;
    }
    const pick = (id: string, options: readonly string[], sure: number, ordered: boolean): { value: string; confidence: number } | undefined => {
      const a = result.answers[id];
      if (a?.type !== 'choice' || typeof a.choice !== 'string') return undefined;
      return { value: (ordered ? lightestEnough(a.probabilities ?? {}, options, sure) : undefined) ?? a.choice, confidence: a.confidence };
    };
    const judged: RunLevelResult['judged'] = {};
    const hops = input.hops.map((hop, i): DispatchHop => {
      const models = plan.get(hop.worker);
      if (!models) return hop;
      const m = models.length > 1 ? pick(`model_${i}`, models.map((x) => x.key), MODEL_SURE, models.every((x) => x.price !== undefined)) : undefined;
      const j = models.length > 1 ? models.findIndex((x) => x.key === m?.value) : 0;
      if (j < 0) return hop;
      const e = models[j].levels.length > 1 ? pick(`effort_${i}_${j}`, models[j].levels.map((l) => l.level), LEVEL_SURE, true) : undefined;
      const level = models[j].levels.length > 1 ? models[j].levels.find((l) => l.level === e?.value) : models[j].levels[0];
      if (!level) return hop;
      judged[hop.worker] = { ...(m ? { model: round2(m.confidence) } : {}), ...(e ? { effort: round2(e.confidence) } : {}) };
      const { effort: _old, ...rest } = hop;
      return { ...rest, model: level.model, ...(level.effort !== undefined ? { effort: level.effort } : {}) };
    });
    return { hops, judged };
  } catch {
    return unchanged;
  }
}
