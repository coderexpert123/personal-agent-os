// Builds PA_HOME/model-scores.json and model-own-results.json (the nightly
// model-scores-refresh job). Pure apart from the injected fetch; readers are in
// model-scores.ts.
//
// Sources, and what their terms ask:
//   tests  Artificial Analysis free data API (artificialanalysis.ai). Internal
//          use only: the rows never leave PA_HOME and are never committed.
//   users  Arena's agent leaderboard (lmarena-ai/leaderboard-dataset), CC BY 4.0.

import { MODEL_SCORE_LEVELS, runKey, scoreKey } from './model-scores.js';
import type { ModelScoresFile, OwnResultsFile, RawRow, ScoreRow } from './model-scores.js';

const AA_URL = 'https://artificialanalysis.ai/api/v2/language/models/free';
const ARENA_URL = 'https://datasets-server.huggingface.co/rows?dataset=lmarena-ai/leaderboard-dataset&config=agent&split=latest';
/** Votes -> index scale, fitted on the 27 models both sources had on 17 Dec 2026
 *  (correlation 0.88). Refitted every night while at least 10 match. */
const VOTES_FIT = { a: 32.5, b: 127.4 };

type Json = Record<string, unknown>;
export type FetchJson = (url: string, headers?: Record<string, string>) => Promise<unknown>;

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});

/** "Claude Opus 5.5 (Max, Default Fallback)" -> its key and level. undefined =
 *  a mode nobody here can choose (a persistent or preview run). */
export function splitName(name: string): { key: string; level: string } | undefined {
  const m = /^(.*?)(?:\s*\(([^)]*)\))?$/.exec(name.trim());
  if (!m) return undefined;
  const words = (m[2] ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (words.includes('persistent')) return undefined;
  const level = words.find((w) => MODEL_SCORE_LEVELS.includes(w)) ?? (words.includes('non-reasoning') ? 'none' : '');
  return { key: scoreKey(m[1]), level };
}

export async function fetchTests(get: FetchJson, apiKey: string): Promise<RawRow[]> {
  const out: RawRow[] = [];
  for (let page = 1; page <= 20; page++) {
    const body = obj(await get(`${AA_URL}?page=${page}`, { 'x-api-key': apiKey }));
    for (const item of Array.isArray(body.data) ? body.data : []) {
      const r = obj(item);
      const value = num(obj(r.evaluations).artificial_analysis_intelligence_index);
      const at = typeof r.name === 'string' ? splitName(r.name) : undefined;
      if (value === undefined || !at) continue;
      const cost = num(obj(obj(r.artificial_analysis_intelligence_index_cost).cost_per_task).total_cost);
      const wait = num(obj(r.performance_v3).mean_time_to_first_answer_token_seconds);
      out.push({ ...at, value, ...(cost !== undefined ? { cost } : {}), ...(wait !== undefined ? { wait } : {}) });
    }
    if (obj(body.pagination).has_more !== true) break;
  }
  if (out.length === 0) throw new Error('no rows');
  return out;
}

export async function fetchVotes(get: FetchJson): Promise<RawRow[]> {
  const out: RawRow[] = [];
  for (let offset = 0; offset < 2000; offset += 100) {
    const body = obj(await get(`${ARENA_URL}&offset=${offset}&length=100`));
    const rows = Array.isArray(body.rows) ? body.rows : [];
    for (const item of rows) {
      const r = obj(obj(item).row);
      const value = num(r.score);
      const at = typeof r.model_name === 'string' ? splitName(r.model_name) : undefined;
      if (value === undefined || !at || (r.category !== undefined && r.category !== 'overall')) continue;
      out.push({ ...at, value });
    }
    if (rows.length < 100) break;
  }
  if (out.length === 0) throw new Error('no rows');
  return out;
}

function fitVotes(pairs: ReadonlyArray<readonly [number, number]>): { a: number; b: number } {
  if (pairs.length < 10) return VOTES_FIT;
  const mx = pairs.reduce((n, p) => n + p[0], 0) / pairs.length;
  const my = pairs.reduce((n, p) => n + p[1], 0) / pairs.length;
  const xx = pairs.reduce((n, p) => n + (p[0] - mx) ** 2, 0);
  const b = xx > 0 ? pairs.reduce((n, p) => n + (p[0] - mx) * (p[1] - my), 0) / xx : 0;
  return b > 0 ? { a: my - b * mx, b } : VOTES_FIT;
}

/** One table from both sources. Votes exist for one or two levels of a model, so
 *  the gap between its votes and its tests there is applied to all its levels. */
export function combineScores(tests: readonly RawRow[], users: readonly RawRow[]): ModelScoresFile['models'] {
  const models: Record<string, Record<string, ScoreRow>> = {};
  for (const r of tests) {
    const k = scoreKey(r.key);
    const rows = (models[k] ??= {});
    if (rows[r.level]) continue; // the first row of a level is the current one
    rows[r.level] = { tests: r.value, ...(r.cost !== undefined ? { cost: r.cost } : {}), ...(r.wait !== undefined ? { wait: r.wait } : {}) };
  }
  const testAt = (v: RawRow): number | undefined => {
    const k = scoreKey(v.key);
    return (models[k]?.[v.level] ?? (v.level === '' ? models[k]?.max : undefined))?.tests;
  };
  const { a, b } = fitVotes(users.flatMap((v) => { const t = testAt(v); return t === undefined ? [] : [[v.value, t] as const]; }));
  const gaps = new Map<string, number[]>();
  for (const v of users) {
    const k = scoreKey(v.key);
    const value = a + b * v.value;
    const t = testAt(v);
    if (t !== undefined) gaps.set(k, [...(gaps.get(k) ?? []), value - t]);
    else if (!models[k] || Object.values(models[k]).every((r) => r.tests === undefined)) {
      const rows = (models[k] ??= {});
      rows[v.level] = { users: value };
    }
  }
  for (const [key, list] of gaps) {
    const gap = list.reduce((n, x) => n + x, 0) / list.length;
    for (const row of Object.values(models[key])) if (row.tests !== undefined) row.users = row.tests + gap;
  }
  return models;
}

/** Fetch both sources; one that fails keeps the rows it last gave. */
export async function buildModelScores(a: { previous: ModelScoresFile | null; get: FetchJson; apiKey?: string; now: number }): Promise<ModelScoresFile> {
  const at = new Date(a.now).toISOString();
  const sources: ModelScoresFile['sources'] = {};
  const one = async (name: 'tests' | 'users', run: () => Promise<RawRow[]>): Promise<RawRow[]> => {
    try {
      const rows = await run();
      sources[name] = { at, rows: rows.length };
      return rows;
    } catch (err) {
      const kept = a.previous?.raw?.[name] ?? [];
      sources[name] = { at: a.previous?.sources[name]?.at ?? at, rows: kept.length, error: String(err instanceof Error ? err.message : err).slice(0, 120) };
      return kept;
    }
  };
  const tests = await one('tests', () => {
    if (!a.apiKey) throw new Error('no key in the vault (service artificial-analysis)');
    return fetchTests(a.get, a.apiKey);
  });
  const users = await one('users', () => fetchVotes(a.get));
  return { version: 1, at, sources, models: combineScores(tests, users), raw: { tests, users } };
}

/** At this probability a follow-up counts as "the answer before it was wrong". */
const MISSED = 0.5;

/** Add the routed turns newer than the file's watermark: each carries the judged
 *  verdict on the answer before it, and which model at which level gave it. */
export function addOwnResults(previous: OwnResultsFile | null, shadowLines: Iterable<string>, now: number): { file: OwnResultsFile; added: number } {
  const cells: OwnResultsFile['cells'] = JSON.parse(JSON.stringify(previous?.cells ?? {}));
  const from = previous?.through ?? '';
  let through = from;
  let added = 0;
  for (const line of shadowLines) {
    if (!line.includes('"lastAnswer"')) continue;
    let rec: { at?: string; lastAnswer?: { model?: string; effort?: string; missed?: number; score?: number } };
    try { rec = JSON.parse(line); } catch { continue; }
    const v = rec.lastAnswer;
    if (typeof rec.at !== 'string' || rec.at <= from || !v || typeof v.model !== 'string' || typeof v.missed !== 'number' || typeof v.score !== 'number') continue;
    const { key, level } = runKey(v.model, v.effort);
    const cell = (cells[`${key}@${level}`] ??= { easy: [0, 0], hard: [0, 0] })[v.score >= 3 ? 'hard' : 'easy'];
    cell[0] += 1;
    if (v.missed >= MISSED) cell[1] += 1;
    added += 1;
    if (rec.at > through) through = rec.at;
  }
  return { file: { version: 1, at: new Date(now).toISOString(), through, cells }, added };
}
