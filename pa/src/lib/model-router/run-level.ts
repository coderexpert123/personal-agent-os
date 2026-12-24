// Which model, at which thinking level, does this turn (operator, 2026-12-16,
// vi-2c3f28927205; by model and never by provider since 2026-12-17,
// vi-252122c1a3c6).
//
// Every model the turn's assistants can run, at every level, is one OPTION with
// a score (model-scores.ts). The difficulty sets the lowest score allowed. Of
// the options that clear it, the ones that use the least allowance are
// shortlisted, and ONE TypeSafe question lets the brain choose among them from
// short notes: what the maker says it is for, its tests, its users, and how it
// did here. The same request asks whether the last answer missed, which raises
// the lowest score above the run that gave it.
//
// The same model on two assistants is one option, at the place that costs the
// allowance least. A conversation stays with the assistant it is on (leaving
// loses its session) unless nothing there is good enough. Every other assistant
// keeps its own best option as the failover hop. No answer = the cheapest option
// that clears the bar. Never throws.

import { askSystemOne } from '../typesafe-client.js';
import type { AskOptions, TypeSafeQuestion, TypeSafeRequest, TypeSafeResult } from '../typesafe-client.js';
import type { CapabilityTier, EffortScore } from '../../types.js';
import { logger } from '../log.js';
import type { DispatchHop } from './dispatch-hops.js';
import { modelGuide, resolveHopModel } from './model-resolution.js';
import type { ModelResolutionDeps } from './model-resolution.js';
import type { ModelGuide } from './model-guides.js';
import { GENERAL_LEVELS } from './model-guides.js';
import { DIFFICULTY_BAR, modelScore, runKey, scoreKey } from './model-scores.js';
import type { ModelScore } from './model-scores.js';
import type { Allowance } from './quota-headroom.js';
import { EFFORT_RANK, SUFFIX_EFFORT_WORKERS, splitSuffixEffort } from './suffix-effort.js';
import { flagExamples } from './answer-flags.js';
import type { AnswerFlag, Fit } from './answer-flags.js';

const TEXT_CHARS = 4000;
const CONTEXT_CHARS = 2000;
/** Scores are not exact to the point: this far under the bar still clears it. */
const BAR_SLACK = 1;
/** Options offered: the cheapest that clear the bar, then a few stronger ones in
 *  case the difficulty was judged too low. */
const OFFER = 6;
const OFFER_STRONGER = 2;
/** When nothing clears the bar, how far under the best an option may be and
 *  still be offered (operator, 2026-12-21, vi-dc5c69da67b2). */
const NEAR_BEST = 10;

/** What re-reading the conversation costs is counted into every option (operator,
 *  2026-12-17, vi-b1a481c5979f): on a long one it outweighs the thinking, and the
 *  benchmark cost knows nothing about it. Sizes are typical values measured on
 *  long app conversations that day, not a reading of this one. */
const CONTEXT_BASE = 40_000;
const CONTEXT_PER_TURN = 20_000;
/** Model calls in a turn: each reads the whole conversation from the cache. */
const CALLS_PER_TURN = 6;
/** Against the input price, which is about a fifth of the output price. */
const INPUT_SHARE = 0.2;
const CACHE_READ = 0.1;
const CACHE_WRITE = 2;
/** How long a model keeps the part of a conversation it has already read. */
const CACHE_MINUTES = 60;
/** Output price per million tokens from which a model is only for an answer that
 *  missed or the hardest work ("Opus is still fine, but Fable is exceptionally
 *  expensive"). A price, never a model name. */
const DEAR_PRICE = 30;

export const RUN_INSTRUCTIONS =
  'One of these will do this turn: a model at a thinking level. Each option says what the model and the level are for, how ' +
  'good it is (score: independent tests and real users, about 20 to 70), how often this person had to correct it, and what ' +
  'it uses up. If the person asks for a level of thinking, follow that. Choose the one that uses the least and will still get the turn right the first time: a wrong or shallow ' +
  'answer costs more than a stronger option. Judge the work that has to be done, not the length of the message. Read ' +
  'context_digest and running_now. A short go-ahead, answer or correction ("yes, do it", "fix everything", "continue") is ' +
  'as hard as the work it starts or continues; only passing on finished work (posting, sending, saving it) is light. What ' +
  'each option uses already counts reading this conversation again, so do not keep running_now for that reason. difficulty is a first estimate, from 1 (trivial) to 5 (hardest).';

/** Added only when this person has flagged earlier settings (answer-flags.ts). */
export const FLAGGED_INSTRUCTIONS =
  ' flagged lists earlier requests of this person, what ran, and what they said about that setting. For work like it, follow ' +
  'their verdict: lighter than what they called too heavy, stronger than what they called too light.';

/** Asked only when the conversation has an earlier answer (operator,
 *  2026-12-17, vi-e7e4b4678d8b): the judgment above tends to pick the same light
 *  model again for a short correction, so a missed answer is its own question. */
export const LAST_ANSWER_INSTRUCTIONS =
  'text is the person\'s new message. context_digest holds their messages in this conversation, newest first (text itself ' +
  'may be the first of them). Does text show that the assistant\'s last answer got it wrong?';
export const LAST_ANSWER_OPTIONS = [
  ['fine', 'No sign of that: a new request, a question, a go-ahead, an answer to a question, a new detail, comments or questions on parts of an answer, an automatic or relayed message that the person did not write, the person only saying which model to use, or the person changing their own mind or adding a wish they had not said before.'],
  ['missed', 'Yes: the person is annoyed, says it is wrong or not what they asked, has to repeat or re-explain something they already said, or asks for the same piece of work to be fixed or redone because it was done badly.'],
] as const;
/** How sure the brain must be that the last answer missed. */
const MISSED_SURE = 0.7;

/** A run asked to hand its turn up (operator, 2026-12-18, vi-a0f71b3162bc): the
 *  run exits with its reason and notes, and the brain, not the run, decides
 *  whether the same setting carries on or a stronger one takes over. */
export const HAND_UP_INSTRUCTIONS =
  'The run working on this request at running_now stopped and asked for a stronger model or more thinking; text starts with its reason ' +
  'and notes on what it did and what is left. Judge from the work, the notes and what each option is for, not from the run\'s own worry: ' +
  'does what is left need more than running_now is for?';
export const HAND_UP_OPTIONS = [
  ['stay', 'The same setting can do it well: the work is long or has many steps but each is within what it is for, the hard part is already done, or the doubt is about facts the run can check itself.'],
  ['raise', 'It needs more: deep reasoning, a hard fault or proof, careful review across many parts, a costly decision beyond what the setting is for, or the run already tried and failed.'],
] as const;
/** How sure the brain must be that a hand-up needs more. */
export const RAISE_SURE = 0.6;

/** Asked only while the conversation is on an expensive model: it was brought in
 *  for one hard answer, so it has to earn the next turn too. */
export const STAY_INSTRUCTIONS =
  'running_now is a very expensive model, brought in for a hard part of this conversation. text is the person\'s new message; ' +
  'context_digest holds their earlier ones, newest first. Does text still need that model, or would a good, cheaper one do it well?';
export const STAY_OPTIONS = [
  ['cheaper', 'A good, cheaper model is enough: posting, sending or saving what is already written, a short explanation or general question, a small edit, a status question, a go-ahead for simple steps, or a new and ordinary request.'],
  ['still_hard', 'It carries on the same hard part: reworking the reasoning or the argument itself, a difficult fault that is still open, or a decision that is costly to get wrong.'],
] as const;
/** How sure the brain must be that the expensive model is still needed. */
const STAY_SURE = 0.6;

/** Asked on every turn (operator, 2026-12-18, vi-32016c0664eb): "No need to come to
 *  Fable, stick to Opus" was read as an answer that missed, which only ever moves
 *  up, so it ran on Fable. A model the person names is its own question, and what
 *  they name comes before every rule below. */
export const WISH_INSTRUCTIONS =
  'Which model does the person want to do the work in this conversation? text is their new message; context_digest holds their ' +
  'earlier ones, newest first; asked_before is a wish they already gave, if any. Count only their own words about which model ' +
  'should answer or do this work, in any wording ("stick to Opus", "no need for Fable here"); speech to text may misspell a ' +
  'name ("fables"). The newest wish wins.';
const WISH_NONE = 'No wish about it. Also when models are only the subject: asking which model ran, comparing, testing, training or ' +
  'switching models on or off, how models get chosen in general, or which model a tool or a product being built should use.';
const WISH_OVER = 'They gave a wish earlier and it no longer holds: they leave the choice open again, or it was only for an earlier piece of work that is done.';
/** How sure the brain must be of a wish, or of its end. */
const WISH_SURE = 0.6;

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
const describeModel = (key: string, g: ModelGuide | undefined, label?: string): string =>
  g ? [g.about ?? label ?? key, g.benchmarks, g.reviews && `Users: ${g.reviews}`].filter(Boolean).join(' ') : `${label ?? key}. No notes yet.`;

const round2 = (n: number): number => Math.round(n * 100) / 100;
const rank = (level: string): number => (EFFORT_RANK as readonly string[]).indexOf(level);

/** Free models of the open marketplaces may keep what they are sent for
 *  training, so the brain is never offered one. */
const keepsPrompts = (worker: string, id: string, free: boolean): boolean =>
  (worker === 'opencode' || worker === 'kilo') && (free || /[-:]free$/.test(id));

/** The models `worker` can run right now (live, switched on, not cooling down)
 *  that have a guide or a score, each with the levels it supports. `onlyModel`
 *  keeps the model the operator picked. [] = nothing to judge. */
export function runModels(worker: string, deps: ModelResolutionDeps, onlyModel?: string): RunModel[] {
  const entry = deps.catalog?.workers?.[worker];
  const aliases = new Set(entry?.aliases ?? []);
  const candidates = resolveHopModel(worker, undefined, deps).candidates.filter((id) => !aliases.has(id) || id === onlyModel);
  const detail = (id: string): Record<string, unknown> => (entry?.details?.[id] ?? {}) as Record<string, unknown>;
  const out = new Map<string, RunModel>();
  const add = (base: string, id: string, level: string, effort?: string): void => {
    const guide = modelGuide(base, deps);
    const what = guide ? guide.efforts[level] : GENERAL_LEVELS[level];
    const d = detail(id);
    const free = d.free === true;
    if (what === undefined || (!guide && !modelScore(base, level, deps.scores)) || keepsPrompts(worker, id, free)) return;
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
    for (const id of candidates) {
      const s = splitSuffixEffort(id);
      if (s.effort === '' || s.variant !== (only?.variant ?? '') || (only ? s.base !== only.base : id.startsWith('fusion-'))) continue;
      add(s.base, id, s.effort);
    }
  } else {
    for (const id of onlyModel !== undefined ? [onlyModel] : candidates) {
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

const isDear = (o: RunOption): boolean => (o.price ?? 0) >= DEAR_PRICE;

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

function optionText(o: RunOption): string {
  const s = o.score;
  const facts = [
    s && `Score ${Math.round(s.score)}${s.basis === 'estimate' ? ', an estimate: not independently tested at this level' : ''}.`,
    s?.own && s.own.n >= 10 && `Here: ${s.own.missed} of ${s.own.n} answers had to be corrected.`,
    o.cost === 0 ? 'Free.' : `Uses about ${o.cost.toFixed(o.cost < 1 ? 2 : 1)} units a task.`,
    s?.wait !== undefined && s.wait >= 60 && `Thinks about ${Math.round(s.wait / 60)} min before answering.`,
  ].filter(Boolean).join(' ');
  return `${o.about} At ${o.level}: ${o.what} ${facts}`;
}

/** `options` run from light to strong: the lightest one the answer is `sure`
 *  enough about. Split votes between neighbours then land on the stronger one,
 *  where the single most likely option could be the lightest. An option nearly
 *  nobody voted for is passed over. */
export function lightestEnough(p: Readonly<Record<string, number>>, options: readonly string[], sure: number): string | undefined {
  const total = options.reduce((n, o) => n + (p[o] ?? 0), 0);
  if (!(total > 0)) return undefined;
  let sum = 0;
  let last: string | undefined;
  for (const o of options) {
    const share = (p[o] ?? 0) / total;
    sum += share;
    if (share >= 0.05) last = o;
    if (sum >= sure - 1e-9 && share >= 0.05) return o;
  }
  return last;
}
/** Share of the votes the options above a floor must hold for them to count. */
const VOTES_MIN = 0.2;
/** Enough probability that the chosen option, or a lighter one, is enough. */
const SURE = 0.55;

export interface RunLevelInput {
  /** One per assistant in the chain, in order, as the fixed rules built them. */
  hops: readonly DispatchHop[];
  deps: ModelResolutionDeps;
  text: string;
  contextDigest?: string;
  needs: { tier: CapabilityTier; score: EffortScore };
  /** The assistant the conversation is on, or the one the operator picked. */
  home?: string;
  /** The operator picked `home`: never leave it. */
  homeFixed?: boolean;
  /** Assistants to leave alone while another can do the work (out of allowance). */
  avoid?: ReadonlySet<string>;
  /** What this conversation's last turn ran on, e.g. "claude-opus-5-5 at medium". */
  runningNow?: string;
  /** The same run as ids, and how hard that turn was. */
  lastRun?: { model: string; effort?: string };
  lastScore?: number;
  /** A recent turn of this conversation was raised: do not drop below lastRun. */
  hold?: boolean;
  /** lastRun was itself a raise of the same model's effort. */
  effortTried?: boolean;
  /** The wish that stands from earlier turns ("use:<model>" or "not:<model>"). */
  askedBefore?: string;
  /** The run working on this turn asked to hand it to a stronger model or more
   *  thinking (voice-inbox step_up.py). The brain first judges whether it needs
   *  more (HAND_UP_OPTIONS): "stay" keeps lastRun; "raise" or no answer is
   *  treated like an answer that missed, so only something above lastRun is
   *  offered, and the turn is stamped raised. */
  askedUp?: boolean;
  /** What the person said about earlier settings, newest first. */
  flags?: readonly AnswerFlag[];
  /** Their verdict on lastRun itself. "light" moves this turn up like an answer
   *  that missed; "heavy" keeps it below lastRun unless this message is harder. */
  lastFit?: Fit;
  /** This conversation's earlier turns, newest first. */
  recent?: readonly RecentRun[];
  allowance?: ReadonlyMap<string, Allowance>;
  /** Assistants whose level is fixed elsewhere (an explicit `effort_projection`
   *  entry, an effort the operator picked): their hop is left alone. */
  skip?: ReadonlySet<string>;
  /** The model the operator picked on `home`: only its level is judged. */
  fixedModel?: { worker: string; model: string };
  ask?: (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult>;
}

/** The choice, for the routing log. */
export interface RunPick { option: string; worker: string; by: 'brain' | 'rule'; score?: number; bar?: number; p?: number; offered: number;
  /** The conversation left an expensive model because this turn does not need it. */
  steppedDown?: true }

export interface RunLevelResult {
  hops: DispatchHop[];
  pick?: RunPick;
  /** The judged verdict on the answer before this message: this person's own
   *  record of that model (model-scores-build.ts adds it up). */
  lastAnswer?: { model: string; effort?: string; missed: number; score?: number };
  /** The last answer missed, so this turn was moved above the run that gave it. */
  raised?: true;
  /** The model the person wants ("use:<model>") or does not want ("not:<model>")
   *  in this conversation; the next turn gets it back as `askedBefore`. */
  wish?: string;
}

/** "claude-opus-5-5" -> "claude-opus": people name the family, and older versions
 *  of it are on offer beside the newest. */
const family = (key: string): string => scoreKey(key).replace(/-\d+(?=-|$)/g, '');
const newer = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map((k) => (scoreKey(k).match(/\d+/g) ?? []).map(Number));
  const i = x.findIndex((n, at) => n !== y[at]);
  return i >= 0 && x[i] > (y[i] ?? -1);
};
/** "use" is that one model; "not" is its whole family. */
const wishAllows = (wish: string, o: RunOption): boolean =>
  wish.startsWith('use:') ? scoreKey(o.key) === scoreKey(wish.slice(4)) : family(o.key) !== family(wish.slice(4));

function wishOptions(models: readonly RunOption[]): Array<readonly [string, string]> {
  return models.flatMap((o): Array<readonly [string, string]> => {
    const older = models.some((x) => family(x.key) === family(o.key) && newer(x.key, o.key));
    return older ? [[`use:${o.key}`, `They want this older version and say its number: ${o.key}.`]] : [
      [`use:${o.key}`, `They want ${o.key} (on ${o.worker}) to do the work; also when they say only the name, without a version.`],
      [`not:${o.key}`, `They do not want ${family(o.key)} for it and name no other model.`],
    ];
  });
}

const choice = (instructions: string, options: ReadonlyArray<readonly [string, string]>): TypeSafeQuestion => ({
  type: 'choice',
  instructions,
  criteria: Object.fromEntries(options.map(([k, what]) => [k, { what, not_for: undefined, examples: [] as string[] }])),
});

const byCost = (a: RunOption, b: RunOption): number => a.cost - b.cost || b.strength - a.strength;
const byStrength = (a: RunOption, b: RunOption): number => a.strength - b.strength || a.cost - b.cost;

/** The same model at the same level on several assistants: the one the
 *  conversation is on, else the one that costs the allowance least. */
function onePlaceEach(options: readonly RunOption[], home: string | undefined): RunOption[] {
  const best = new Map<string, RunOption>();
  for (const o of options) {
    const k = `${scoreKey(o.key)}@${o.level}`;
    const had = best.get(k);
    if (!had || (had.worker !== home && (o.worker === home || o.cost < had.cost))) best.set(k, o);
  }
  return [...best.values()];
}

/** Another option is clearly cheaper and about as good, so this one would only
 *  win on a misread note ("half the price of Opus", at a level that uses more). */
const beaten = (o: RunOption, all: readonly RunOption[]): boolean =>
  o.score !== undefined && all.some((x) => x !== o && x.score !== undefined && x.cost < o.cost * 0.8 && x.strength >= o.strength - 2);

/** What the last run was, as an option: its strength is the floor to beat. */
const findRun = (options: readonly RunOption[], run: { model: string; effort?: string }): RunOption | undefined => {
  const { key, level } = runKey(run.model, run.effort);
  return options.find((o) => o.hop.model === run.model && (o.hop.effort === undefined || o.hop.effort === run.effort))
    ?? options.find((o) => scoreKey(o.key) === key && o.level === level);
};

/** The options left once the last run sets a floor. 'above' = the last answer
 *  missed, so only something stronger; 'model' = more thinking was tried and
 *  missed too, so a stronger MODEL if there is one; 'hold' = it was raised a
 *  moment ago, so nothing weaker. Already at the top: that same run. */
export function withFloor(options: readonly RunOption[], last: RunOption, floor: 'above' | 'model' | 'hold'): RunOption[] {
  if (floor === 'hold') {
    const left = options.filter((o) => o.strength >= last.strength);
    return left.length > 0 ? left : [last];
  }
  const above = options.filter((o) => o.strength > last.strength && o.id !== last.id);
  const other = floor === 'model' ? above.filter((o) => scoreKey(o.key) !== scoreKey(last.key)) : [];
  return other.length > 0 ? other : above.length > 0 ? above : [last];
}

export async function decideRunLevels(input: RunLevelInput): Promise<RunLevelResult> {
  return decide(input, input.askedBefore, false);
}

/** `wish` limits the options. A message that changes it is decided again under
 *  the new one (`settled`), so only that turn costs a second request. */
async function decide(input: RunLevelInput, wish: string | undefined, settled: boolean): Promise<RunLevelResult> {
  const standing = wish !== undefined ? { wish } : {};
  const unchanged: RunLevelResult = { hops: [...input.hops], ...standing };
  try {
    if (input.text.trim() === '') return unchanged;
    const { deps, home } = input;
    const scored = deps.scores?.scores != null;
    // The mark follows what this message itself needs, never the level held
    // from earlier messages (operator, 2026-12-21, vi-dc5c69da67b2): "is it
    // done?" after hard work is not hard. A run that was raised is still kept
    // by the floor below.
    const difficulty = input.needs.score;

    // 1. Everything each assistant can run.
    const byWorker = new Map<string, RunOption[]>();
    for (const hop of input.hops) {
      if (input.skip?.has(hop.worker)) continue;
      const fixed = input.fixedModel?.worker === hop.worker ? input.fixedModel.model : undefined;
      const all = runOptions(hop.worker, runModels(hop.worker, deps, fixed), { deps, difficulty, allowance: input.allowance?.get(hop.worker), recent: input.recent });
      // With scores installed a model nobody can place is not offered, unless
      // the operator picked it.
      const known = scored && fixed === undefined ? all.filter((o) => o.score) : all;
      if (known.length > 0) byWorker.set(hop.worker, known);
    }
    if (byWorker.size === 0 || (input.homeFixed && home !== undefined && !byWorker.has(home))) return unchanged;
    const models = new Map([...byWorker.values()].flat().map((o) => [scoreKey(o.key), o] as const));
    // What the person named, where it can run at all. An assistant without it stays
    // as the backup; a model they do not want is nobody's backup.
    const reach = input.homeFixed && home !== undefined ? byWorker.get(home)! : [...byWorker.values()].flat();
    const limit = wish !== undefined && !input.fixedModel && reach.some((o) => wishAllows(wish, o)) ? wish : undefined;
    const named = input.fixedModel !== undefined || limit?.startsWith('use:') === true;
    const backups = new Map<string, RunOption[]>();
    if (limit !== undefined) {
      for (const [w, all] of [...byWorker]) {
        const left = all.filter((o) => wishAllows(limit, o));
        if (left.length > 0) { byWorker.set(w, left); continue; }
        byWorker.delete(w);
        if (named) backups.set(w, all);
      }
    }

    // 2. Where this turn may run: home while something there is good enough.
    const every = [...byWorker.values()].flat();
    const atHome = home !== undefined ? byWorker.get(home) ?? [] : [];
    const last = input.lastRun ? findRun(every, input.lastRun) : undefined;
    const bar = scored ? DIFFICULTY_BAR[difficulty - 1] : undefined;
    const clears = (o: RunOption): boolean => bar === undefined || o.strength >= bar - BAR_SLACK;
    const rested = every.filter((o) => !input.avoid?.has(o.worker));
    const anywhere = onePlaceEach(rested.some(clears) ? rested : every, home);
    const stays = input.homeFixed || atHome.some(clears) || (home !== undefined && scored && !byWorker.has(home) && input.skip?.has(home));
    if (stays && atHome.length === 0) return unchanged;
    let pool = stays ? atHome : anywhere;
    // Nothing stronger at home than the run that may have missed: look elsewhere too.
    if (stays && !input.homeFixed && last && !pool.some((o) => o.strength > last.strength)) {
      pool = [...pool, ...anywhere.filter((o) => o.worker !== home && o.strength > last.strength)];
    }

    // 3. The shortlist, light to strong.
    const cheap = [...pool].sort(byCost);
    const good = named ? cheap : cheap.filter((o) => clears(o) && (o === last || !beaten(o, cheap)));
    const offered = new Set<RunOption>(scored ? good.slice(0, OFFER) : good);
    if (scored && !named) {
      const next = DIFFICULTY_BAR.find((b) => b > (bar ?? 0));
      const add = (want: (o: RunOption) => boolean): void => {
        for (const o of cheap.filter((x) => !offered.has(x) && want(x) && !beaten(x, cheap)).slice(0, Math.max(0, OFFER_STRONGER - [...offered].filter(want).length))) offered.add(o);
      };
      if (next !== undefined) add((o) => o.strength >= next - BAR_SLACK);
      if (last) {
        add((o) => clears(o) && o.strength > last.strength);
        add((o) => clears(o) && o.strength > last.strength && scoreKey(o.key) !== scoreKey(last.key));
        if (pool.includes(last) && (clears(last) || input.hold)) offered.add(last);
      }
      // Nothing clears the bar: every level close to the best, and the best. Only
      // the two strongest left the brain no say, and most turns ran at them.
      // Without an answer the strongest still runs.
      if (offered.size === 0) {
        const best = Math.max(...pool.map((o) => o.strength));
        for (const o of cheap.filter((x) => x.strength >= best - NEAR_BEST - BAR_SLACK && !beaten(x, cheap)).slice(0, OFFER + OFFER_STRONGER)) offered.add(o);
        const top = [...pool].sort(byStrength).at(-1);
        if (top) offered.add(top);
      }
    }
    // An expensive model is for an answer that missed, for the hardest work, or
    // for when nothing else is good enough (operator, 2026-12-17, vi-b1a481c5979f).
    const careful = scored && !named && difficulty < 5 && [...offered].some((o) => !isDear(o) && clears(o));
    const judgesLast = input.lastRun !== undefined && (input.contextDigest ?? '').trim() !== '';
    // They called the last setting too heavy: something lighter must be on offer.
    const lighter = input.lastFit === 'heavy' && last !== undefined && input.askedUp !== true && difficulty <= (input.lastScore ?? difficulty)
      ? cheap.filter((o) => o.strength < last.strength) : [];
    if (last !== undefined && lighter.length > 0 && ![...offered].some((o) => o.strength < last.strength)) offered.add([...lighter].sort(byStrength).at(-1)!);
    const list = [...offered].filter((o) => !careful || judgesLast || input.askedUp === true || !isDear(o)).sort(byStrength);
    if (list.length === 0) return unchanged;
    const onDear = careful && judgesLast && last !== undefined && isDear(last);

    // 4. Ask.
    const flagged = flagExamples(input.text, input.flags ?? []);
    const questions: Record<string, TypeSafeQuestion> = {};
    if (list.length > 1) questions.run = choice(RUN_INSTRUCTIONS + (flagged.length > 0 ? FLAGGED_INSTRUCTIONS : ''), list.map((o) => [o.id, optionText(o)] as const));
    // A hand-up has no finished answer to judge: the run asked for more itself.
    if (judgesLast && input.askedUp !== true) questions.last_answer = choice(LAST_ANSWER_INSTRUCTIONS, LAST_ANSWER_OPTIONS);
    if (input.askedUp === true && last !== undefined) questions.hand_up = choice(HAND_UP_INSTRUCTIONS, HAND_UP_OPTIONS);
    if (!settled && !input.fixedModel) {
      questions.wish = choice(WISH_INSTRUCTIONS, [['none', WISH_NONE], ['over', WISH_OVER], ...wishOptions([...models.values()])]);
    }
    if (onDear) questions.stay = choice(STAY_INSTRUCTIONS, STAY_OPTIONS);
    const allowance = Object.fromEntries([...new Set(list.map((o) => o.worker))].flatMap((w) => {
      const t = allowanceText(input.allowance?.get(w));
      return t ? [[w, t]] : [];
    }));
    const result = Object.keys(questions).length === 0 ? undefined : await (input.ask ?? askSystemOne)({
      state: {
        text: input.text.slice(0, TEXT_CHARS),
        context_digest: (input.contextDigest ?? '').slice(0, CONTEXT_CHARS),
        kind_of_work: input.needs.tier,
        difficulty,
        ...(input.askedBefore !== undefined ? { asked_before: input.askedBefore.replace(':', ' ') } : {}),
        ...(input.runningNow ? { running_now: input.runningNow } : {}),
        ...(Object.keys(allowance).length > 0 ? { allowance } : {}),
        ...(questions.run && flagged.length > 0 ? { flagged } : {}),
      },
      questions,
    }, { purpose: 'run-level', lenient: true });
    if (result && !result.ok) {
      logger.warn('run-level', `no answer (${result.error}); the cheapest option that is good enough decides`);
      // Without scores there is no such option: the fixed rules keep the turn.
      if (!scored) return unchanged;
    }
    const answers = result?.ok ? result.answers : {};
    const said = answers.wish?.type === 'choice' && (answers.wish.probabilities?.[answers.wish.choice] ?? 0) >= WISH_SURE ? answers.wish.choice : 'none';
    if (said !== 'none' && (said === 'over' ? undefined : said) !== wish) return await decide(input, said === 'over' ? undefined : said, true);

    // 5. Choose, above the run that missed when one did.
    const verdict = answers.last_answer;
    const missedP = verdict?.type === 'choice' ? verdict.probabilities?.missed : undefined;
    // A hand-up the brain did not answer still goes up: the run asked.
    const handUp = answers.hand_up;
    const raiseP = handUp?.type === 'choice' ? handUp.probabilities?.raise ?? (handUp.choice === 'raise' ? 1 : 0) : undefined;
    const handUpStays = input.askedUp === true && last !== undefined && raiseP !== undefined && raiseP < RAISE_SURE;
    const missed = (input.askedUp === true && !handUpStays) || (missedP ?? 0) >= MISSED_SURE || input.lastFit === 'light';
    const stay = answers.stay?.type === 'choice' ? answers.stay.probabilities?.still_hard ?? 0 : 0;
    // Off the expensive model again, unless its answer missed or the work is still
    // that hard. A recent raise then holds at the run from before it, which has most
    // of the conversation read already; a run on another assistant is never gone
    // back to, so there a cheaper model of this one takes over.
    const noDear = careful && !missed && !(onDear && stay >= STAY_SURE);
    const noted = noDear ? list.filter((o) => !isDear(o)) : list;
    const below = !missed && lighter.length > 0 ? noted.filter((o) => o.strength < last!.strength) : [];
    const allowed = below.length > 0 ? below : noted;
    const base = !noDear || !last || !isDear(last) ? last
      : (input.recent ?? []).map((r) => (r.model !== undefined ? findRun(pool, { model: r.model, effort: r.effort }) : undefined)).find((o) => o && !isDear(o));
    // A wish that left the last run's model out leaves nothing to stay above.
    const floor = limit !== undefined && !base ? undefined : missed ? (input.effortTried ? 'model' : 'above') : input.hold && below.length === 0 ? 'hold' : undefined;
    const options = floor === 'hold' && base && base !== last && !allowed.includes(base) ? [...allowed, base].sort(byStrength) : allowed;
    const left = floor && base && !(input.fixedModel && floor === 'model') ? withFloor(options, base, floor) : options;
    const run = answers.run;
    // Once a floor rules out what the brain wanted, the few votes left are noise:
    // take one step, not whichever option got the crumbs.
    const votes = run?.type === 'choice' ? left.reduce((n, o) => n + (run.probabilities?.[o.id] ?? 0), 0) : 0;
    const chosenId = run?.type === 'choice' && (!floor || votes >= VOTES_MIN) ? lightestEnough(run.probabilities ?? {}, left.map((o) => o.id), SURE) ?? left.find((o) => o.id === run.choice)?.id : undefined;
    const fallback = floor ? left[0] : (last && left.includes(last) && clears(last) ? last : [...left].sort(byCost).find(clears) ?? left[left.length - 1]);
    if (chosenId === undefined && !scored && left.length > 1 && !floor) return unchanged;
    // The brain kept the setting that asked: it carries on with its notes.
    const won = handUpStays && last !== undefined && pool.includes(last) ? last : left.find((o) => o.id === chosenId) ?? fallback;
    const raised = missed && last !== undefined && won !== last;

    // 6. The winner's assistant first, then the others at about the same strength.
    const others = input.hops.filter((h) => h.worker !== won.worker).map((h): DispatchHop => {
      const own = byWorker.get(h.worker) ?? backups.get(h.worker);
      if (!own || !scored) return h;
      const same = own.filter((o) => o.strength >= won.strength - 3).sort(byCost)[0] ?? [...own].sort(byStrength)[own.length - 1];
      return same.hop;
    });
    const p = run?.type === 'choice' ? run.probabilities?.[won.id] : undefined;
    const lastAnswer = input.lastRun && missedP !== undefined
      ? { ...input.lastRun, missed: round2(missedP), ...(input.lastScore !== undefined ? { score: input.lastScore } : {}) } : undefined;
    return {
      hops: [won.hop, ...others],
      pick: {
        option: won.id, worker: won.worker, by: chosenId !== undefined ? 'brain' : 'rule', offered: list.length,
        ...(won.score ? { score: won.score.score } : {}), ...(bar !== undefined ? { bar } : {}), ...(p !== undefined ? { p: round2(p) } : {}),
        ...(last && isDear(last) && !isDear(won) ? { steppedDown: true as const } : {}),
      },
      ...(lastAnswer ? { lastAnswer } : {}),
      ...(raised ? { raised: true as const } : {}),
      ...standing,
    };
  } catch (err) {
    logger.warn('run-level', `the choice failed (${err instanceof Error ? err.message : String(err)}); the fixed rules decide`);
    return unchanged;
  }
}

/** "58% left, refills in 5 days, being used 1.7 times as fast as it lasts". */
export function allowanceText(a: Allowance | undefined): string | undefined {
  if (!a) return undefined;
  const pace = a.pace === undefined ? '' : a.pace > 1.15 ? `, being used ${a.pace.toFixed(1)} times as fast as it lasts` : a.pace < 0.85 ? ', with room to spare' : ', on pace';
  return `${Math.round(a.left * 100)}% left${a.days !== undefined ? `, refills in ${a.days < 1 ? 'under a day' : `${Math.round(a.days)} days`}` : ''}${pace}`;
}
