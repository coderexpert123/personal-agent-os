// How good each model is AT each thinking level, on one scale (operator,
// 2026-12-17, vi-252122c1a3c6: "choose the best possible model" from everything
// available, by model and never by provider).
//
// A score blends three things:
//   tests  an independent benchmark index measured at that level
//   users  real users' votes, put on the same scale
//   own    how often this person had to correct that model here
// The maker's own claims never raise a score. A model only its maker has tested
// carries a marked-down seed below, flagged as an estimate.
//
// The numbers live in PA_HOME/model-scores.json, written nightly by the
// model-scores-refresh job, and NEVER in this repo: the benchmark provider's
// terms allow internal use and forbid passing its data on. With no such file
// every lookup is undefined and the picker orders models by price instead.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { paHome } from '../../paths.js';
import { EFFORT_RANK, splitSuffixEffort } from './suffix-effort.js';

export interface ScoreRow {
  tests?: number;
  users?: number;
  /** US dollars per benchmark task at list prices: what the level really uses. */
  cost?: number;
  /** Seconds before the answer starts. */
  wait?: number;
}
export interface ModelScoresFile {
  version: 1;
  at: string;
  sources: Record<string, { at: string; rows: number; error?: string }>;
  /** scoreKey -> level ('' = the model has no levels) -> row */
  models: Record<string, Record<string, ScoreRow>>;
  /** What each source last said, so one that fails keeps its last good rows. */
  raw?: { tests: RawRow[]; users: RawRow[] };
}
/** One source row: `value` is the index for tests, the vote score for users. */
export interface RawRow { key: string; level: string; value: number; cost?: number; wait?: number }
/** Judged follow-ups: [answers, corrected] on easy (1-2) and harder (3-5) work. */
export interface OwnCell { easy: [number, number]; hard: [number, number] }
export interface OwnResultsFile {
  version: 1;
  at: string;
  /** The newest routed turn already counted: the nightly job adds only later ones. */
  through: string;
  /** "<scoreKey>@<level>" -> cell. */
  cells: Record<string, OwnCell>;
}
export interface ScoreBook { scores: ModelScoresFile | null; own: OwnResultsFile | null }

/** The lowest score each difficulty (1-5) accepts. Ordinary and hard work take
 *  35 and 40 since 2026-12-21 (operator, vi-dc5c69da67b2): the old 45 was where
 *  this person's corrections dropped in 1,275 judged answers to 17 Dec 2026,
 *  but from then to 21 Dec a hard answer scoring 35 to 45 was corrected 5.6% of
 *  the time and one above 45 13.7%, and the mark sat above what most models
 *  score at any level, so nothing reached it. The other three are unchanged. */
export const DIFFICULTY_BAR = [18, 25, 35, 40, 57] as const;

export const MODEL_SCORE_LEVELS: readonly string[] = EFFORT_RANK;

const USERS_WEIGHT = 0.4;
/** Judged answers at which own results weigh as much as the public score. */
const OWN_EQUAL_AT = 30;
/** Correction rate per score point, from the same 1,275 answers. */
const MISS_PER_POINT = 0.018;
const OWN_SHIFT_MAX = 12;

/** Share of a model's top score that a level usually keeps (median over the
 *  models tested at several levels). Used only for a level nobody tested. */
const LEVEL_CURVE: Readonly<Record<string, number>> = { none: 0.47, minimal: 0.5, low: 0.59, medium: 0.8, high: 0.87, xhigh: 0.95, max: 1 };
/** The same, for what a level uses. */
const COST_CURVE: Readonly<Record<string, number>> = { none: 0.05, minimal: 0.06, low: 0.07, medium: 0.18, high: 0.35, xhigh: 0.6, max: 1 };

/** Top-level scores of models that only their maker has tested, marked down. */
const MAKER_ONLY: Readonly<Record<string, number>> = { 'swe-2-1': 45 };

/** Provider API aliases mapped to their canonical benchmark scoreKey. */
const SCORE_ALIASES: Readonly<Record<string, string>> = {
  'deepseek-flash': 'deepseek-v4-1-flash-1214',
};

/** One name per model whatever a provider calls it:
 *  "kilo/anthropic/claude-opus-5.5:free" and "claude-opus-5-5[1m]" are the same. */
export function scoreKey(id: string): string {
  return id.toLowerCase().replace(/^.*\//, '').replace(/:[^:]*$/, '').replace(/\[[^\]]*\]$/, '')
    .replace(/[._\s]+/g, '-').replace(/-(free|preview)$/, '').replace(/-+/g, '-').replace(/^-|-$/g, '')
    .replace(/-20(\d{2})(\d{4})$/, '-$2'); // normalize -YYYYMMDD to -MMDD so AA and Arena date tags merge
}

const nameParts = (key: string): { family: string; version: number[] } => {
  const parts = key.split('-');
  const isNum = (p: string): boolean => /^\d{1,2}$/.test(p) || /^[a-z]\d$/.test(p);
  return { family: parts.filter((p) => !isNum(p)).join('-'), version: parts.filter(isNum).map((p) => Number(p.replace(/\D/g, ''))) };
};
const older = (a: number[], b: number[]): boolean => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  return false;
};

/** The rows of a model, or of the newest OLDER version of it: a brand-new
 *  version starts where the last one stood until someone has tested it. */
function rowsFor(key: string, file: ModelScoresFile): { rows: Record<string, ScoreRow>; from: 'itself' | 'relative' } | undefined {
  const candidates = [key, key.replace(/-1-0$/, '')];
  if (SCORE_ALIASES[key]) candidates.push(SCORE_ALIASES[key]);
  for (const k of candidates) {
    const rows = file.models[k];
    if (rows && Object.values(rows).some((r) => r.tests !== undefined || r.users !== undefined)) return { rows, from: 'itself' };
  }
  const want = nameParts(key);
  if (want.version.length === 0) return undefined;
  let best: { key: string; version: number[] } | undefined;
  for (const k of Object.keys(file.models)) {
    const p = nameParts(k);
    if (p.family !== want.family || p.version.length === 0 || !older(p.version, want.version)) continue;
    if (!best || older(best.version, p.version)) best = { key: k, version: p.version };
  }
  return best ? { rows: file.models[best.key], from: 'relative' } : undefined;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** A value for `level`: its own row, else the nearest tested level scaled along `curve`,
 *  clamped monotonically between adjacent measured levels so an estimated lower level
 *  never outranks a measured higher level (e.g. grok-4.7 medium vs high). */
function atLevel(rows: Record<string, ScoreRow>, level: string, pick: (r: ScoreRow) => number | undefined, curve: Readonly<Record<string, number>>): { value: number; exact: boolean } | undefined {
  const own = rows[level] ? pick(rows[level]) : undefined;
  if (own !== undefined) return { value: own, exact: true };
  const rank = (l: string): number => (EFFORT_RANK as readonly string[]).indexOf(l);
  const target = level === '' ? 'max' : level;
  const targetRank = rank(target);
  let best: { value: number; gap: number } | undefined;
  let lower: { value: number; gap: number } | undefined;
  let upper: { value: number; gap: number } | undefined;
  for (const [l, r] of Object.entries(rows)) {
    const v = pick(r);
    if (v === undefined) continue;
    const from = l === '' ? 'max' : l;
    if (curve[from] === undefined || curve[target] === undefined) continue;
    const fromRank = rank(from);
    const gap = Math.abs(fromRank - targetRank);
    if (!best || gap < best.gap) best = { value: (v * curve[target]) / curve[from], gap };
    if (targetRank >= 0 && fromRank >= 0) {
      if (fromRank < targetRank && (!lower || gap < lower.gap)) lower = { value: v, gap };
      if (fromRank > targetRank && (!upper || gap < upper.gap)) upper = { value: v, gap };
    }
  }
  if (!best) return undefined;
  let value = best.value;
  if (lower !== undefined) value = Math.max(value, lower.value);
  if (upper !== undefined) value = Math.min(value, upper.value);
  return { value, exact: false };
}

export interface ModelScore {
  score: number;
  /** What the score rests on, weakest word last: 'estimate' = nobody independent
   *  tested this model (or not this level, or only its older version). */
  basis: 'tests+users' | 'tests' | 'users' | 'estimate';
  tests?: number;
  users?: number;
  cost?: number;
  wait?: number;
  own?: { n: number; missed: number };
}

const sum = (cells: Iterable<OwnCell>, band: 'easy' | 'hard'): [number, number] => {
  let n = 0, m = 0;
  for (const c of cells) { n += c[band][0]; m += c[band][1]; }
  return [n, m];
};

/** The score of one model at one level for work of this difficulty; undefined =
 *  nothing is known about it. Never throws. */
export function modelScore(id: string, level: string, book: ScoreBook | undefined, difficulty = 3): ModelScore | undefined {
  try {
    if (!book?.scores) return undefined;
    const key = scoreKey(id);
    const found = rowsFor(key, book.scores);
    const maker = MAKER_ONLY[key];
    let out: ModelScore | undefined;
    if (found) {
      const tests = atLevel(found.rows, level, (r) => r.tests, LEVEL_CURVE);
      const users = atLevel(found.rows, level, (r) => r.users, LEVEL_CURVE);
      if (!tests && !users) return undefined;
      const score = tests && users ? tests.value * (1 - USERS_WEIGHT) + users.value * USERS_WEIGHT : (tests ?? users)!.value;
      const exact = found.from === 'itself' && (tests ? tests.exact : users!.exact);
      const cost = atLevel(found.rows, level, (r) => r.cost, COST_CURVE)?.value;
      const wait = found.rows[level]?.wait;
      out = {
        score, basis: !exact ? 'estimate' : tests && users ? 'tests+users' : tests ? 'tests' : 'users',
        ...(tests ? { tests: round1(tests.value) } : {}), ...(users ? { users: round1(users.value) } : {}),
        ...(cost !== undefined ? { cost } : {}), ...(wait !== undefined ? { wait } : {}),
      };
    } else if (maker !== undefined) {
      out = { score: maker * (LEVEL_CURVE[level === '' ? 'max' : level] ?? 0.8), basis: 'estimate' };
    }
    if (!out) return undefined;
    const band = difficulty >= 3 ? 'hard' : 'easy';
    const cell = book.own?.cells[`${key}@${level}`]?.[band];
    if (cell && cell[0] > 0) {
      const all = sum(Object.values(book.own!.cells), band);
      const shift = (all[1] / Math.max(1, all[0]) - cell[1] / cell[0]) / MISS_PER_POINT;
      out.score += Math.max(-OWN_SHIFT_MAX, Math.min(OWN_SHIFT_MAX, shift)) * (cell[0] / (cell[0] + OWN_EQUAL_AT));
      out.own = { n: cell[0], missed: cell[1] };
    }
    out.score = round1(out.score);
    return out;
  } catch {
    return undefined;
  }
}

/** "<scoreKey>@<level>" of a run as the routing log names it: the level is the
 *  effort, or the word at the end of the id on the workers that put it there. */
export function runKey(model: string, effort: string | undefined): { key: string; level: string } {
  if (effort !== undefined) return { key: scoreKey(model), level: effort };
  const s = splitSuffixEffort(model);
  return { key: scoreKey(s.base), level: s.effort };
}

export const modelScoresPath = (home?: string): string => join(home ?? paHome(), 'model-scores.json');
export const ownResultsPath = (home?: string): string => join(home ?? paHome(), 'model-own-results.json');

function readJson<T extends { version: 1 }>(path: string): T | null {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8')) as T;
    return v && typeof v === 'object' && v.version === 1 ? v : null;
  } catch {
    return null;
  }
}
/** Both files, fresh. Absent or unreadable = null, never a throw. */
export function readScoreBook(home?: string): ScoreBook {
  return { scores: readJson<ModelScoresFile>(modelScoresPath(home)), own: readJson<OwnResultsFile>(ownResultsPath(home)) };
}
