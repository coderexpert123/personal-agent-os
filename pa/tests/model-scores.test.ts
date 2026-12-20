// One score per model and thinking level (operator, 2026-12-17, vi-252122c1a3c6).
// Every number here is made up: no provider's data is in the repo.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { modelScore, readScoreBook, runKey, scoreKey } from '../src/lib/model-router/model-scores.js';
import type { ModelScoresFile, OwnCell, ScoreBook } from '../src/lib/model-router/model-scores.js';
import { addOwnResults, buildModelScores, combineScores, splitName } from '../src/lib/model-router/model-scores-build.js';
import { runModelScoresRefresh } from '../src/lib/maintenance/jobs/model-scores-refresh.js';
import { computeAllowance } from '../src/lib/model-router/quota-headroom.js';
import type { QuotaStateFile } from '../src/lib/model-router/quota-headroom.js';

const book = (models: ModelScoresFile['models'], cells: Record<string, OwnCell> = {}): ScoreBook => ({
  scores: { version: 1, at: '', sources: {}, models }, own: { version: 1, at: '', through: '', cells },
});

describe('model names', () => {
  it('one key per model, whatever a provider calls it', () => {
    for (const id of ['claude-opus-5-5', 'claude-opus-5.5', 'kilo/anthropic/claude-opus-5.5:free', 'claude-opus-5-5[1m]', 'Claude Opus 5.5']) assert.equal(scoreKey(id), 'claude-opus-5-5');
  });
  it('reads the level from a published name, and skips modes nobody here can choose', () => {
    assert.deepEqual(splitName('Claude Opus 5.5 (Max, Default Fallback)'), { key: 'claude-opus-5-5', level: 'max' });
    assert.deepEqual(splitName('Gemini 4 Neon (xHigh)'), { key: 'gemini-4-neon', level: 'xhigh' });
    assert.deepEqual(splitName('Kimi K3.1 Pro'), { key: 'kimi-k3-1-pro', level: '' });
    assert.equal(splitName('GPT-9 (Persistent)'), undefined);
  });
  it('a run in the routing log names its level as an effort or at the end of the id', () => {
    assert.deepEqual(runKey('claude-opus-5-5', 'high'), { key: 'claude-opus-5-5', level: 'high' });
    assert.deepEqual(runKey('swe-2-1-max', undefined), { key: 'swe-2-1', level: 'max' });
  });
});

describe('modelScore', () => {
  it('blends tests and user votes, and says what it rests on', () => {
    const b = book({ 'm-1': { high: { tests: 50, users: 60, cost: 2 }, low: { tests: 30 } } });
    assert.deepEqual(modelScore('m-1', 'high', b), { score: 54, basis: 'tests+users', tests: 50, users: 60, cost: 2 });
    assert.equal(modelScore('m-1', 'max', b)!.basis, 'estimate');
    assert.ok(modelScore('m-1', 'max', b)!.score > 54);
    assert.equal(modelScore('unheard-of', 'high', b), undefined);
    assert.equal(modelScore('m-1', 'high', { scores: null, own: null }), undefined);
  });
  it('a new version starts at its older relative until it is tested; a newer relative never lifts an old one', () => {
    const b = book({ 'm-5-1': { high: { tests: 50 } }, 'm-5-3': { high: { tests: 60 } } });
    assert.deepEqual(modelScore('m-5-4', 'high', b), { score: 60, basis: 'estimate', tests: 60 });
    assert.equal(modelScore('m-5-2', 'high', b)!.score, 50);
    assert.equal(modelScore('m-5-0', 'high', b), undefined);
  });
  it('a model only its maker tested is an estimate', () => assert.equal(modelScore('swe-2-1', 'max', book({}))!.basis, 'estimate'));
  it('this person\'s corrections move the score, more with more answers, and only on like work', () => {
    const cells = (n: number): Record<string, OwnCell> => ({ 'm-1@high': { easy: [0, 0], hard: [n, n / 2] }, 'm-2@high': { easy: [0, 0], hard: [300, 30] } });
    const at = (n: number, difficulty = 4): number => modelScore('m-1', 'high', book({ 'm-1': { high: { tests: 50 } } }, cells(n)), difficulty)!.score;
    assert.ok(at(4) < 50 && at(30) < at(4) && at(30) >= 38);
    assert.equal(at(30, 1), 50);
  });
  it('modelScore("deepseek-flash", "high", book) resolves via deepseek-v4-1-flash-1214 when that benchmark row exists', () => {
    const b = book({ 'deepseek-v4-1-flash-1214': { high: { tests: 50, users: 60 } } });
    const result = modelScore('deepseek-flash', 'high', b);
    assert.ok(result !== undefined);
    assert.equal(result!.basis, 'tests+users');
    assert.equal(result!.tests, 50);
    assert.equal(result!.users, 60);
  });
});

describe('the nightly files', () => {
  const tests = [{ key: 'm-1', level: 'max', value: 60 }, { key: 'm-1', level: 'low', value: 30 }];
  it('votes on one level move every level of that model by the same gap', () => {
    const m = combineScores(tests, [{ key: 'm-1', level: 'max', value: 0.3 }, { key: 'm-9', level: 'high', value: 0.1 }]);
    const gap = m['m-1'].max.users! - 60;
    assert.ok(gap > 5);
    assert.equal(m['m-1'].low.users, 30 + gap);
    assert.ok(m['m-9'].high.users! > 40 && m['m-9'].high.tests === undefined);
  });
  it('a source that fails, or has no key, keeps the rows it last gave', async () => {
    const get = async (url: string) => {
      if (url.includes('artificialanalysis')) return { data: [{ name: 'M 1 (High)', evaluations: { artificial_analysis_intelligence_index: 44 }, artificial_analysis_intelligence_index_cost: { cost_per_task: { total_cost: 1.5 } } }], pagination: { has_more: false } };
      throw new Error('http 503');
    };
    const first = await buildModelScores({ previous: null, get, apiKey: 'k', now: 0 });
    assert.deepEqual(first.models, { 'm-1': { high: { tests: 44, cost: 1.5 } } });
    assert.equal(first.sources.users.error, 'http 503');
    const second = await buildModelScores({ previous: first, get, now: 1 });
    assert.deepEqual(second.models, first.models);
    assert.match(second.sources.tests.error!, /no key/);
  });
  it('own results add each judged answer once', () => {
    const line = (at: string, missed: number) => JSON.stringify({ at, lastAnswer: { model: 'm-1', effort: 'high', missed, score: 4 } });
    const one = addOwnResults(null, [line('2026-12-17T01', 0.9), line('2026-12-17T02', 0.1), '{"lastAnswer" broken'], 0);
    assert.deepEqual(one.file.cells, { 'm-1@high': { easy: [0, 0], hard: [2, 1] } });
    const two = addOwnResults(one.file, [line('2026-12-17T02', 0.1), line('2026-12-17T03', 0.1)], 0);
    assert.equal(two.added, 1);
    assert.deepEqual(two.file.cells['m-1@high'].hard, [3, 1]);
  });
  it('the job writes both files under PA_HOME and nothing about the key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'model-scores-'));
    const was = process.env.PA_HOME;
    process.env.PA_HOME = dir;
    try {
      const log = join(dir, 's.jsonl');
      writeFileSync(log, JSON.stringify({ at: '2026-12-17T01', lastAnswer: { model: 'swe-2-1-low', missed: 1, score: 1 } }) + '\n');
      const get = async () => ({ data: [{ name: 'M 1 (High)', evaluations: { artificial_analysis_intelligence_index: 44 } }] });
      const r = await runModelScoresRefresh({ now: 0 } as never, { get, apiKey: async () => 'SECRET-KEY', shadowPath: async () => log });
      assert.equal((r.detail as { ownAdded: number }).ownAdded, 1);
      const b = readScoreBook(dir);
      assert.equal(b.scores!.models['m-1'].high.tests, 44);
      assert.deepEqual(b.own!.cells['swe-2-1@low'].easy, [1, 1]);
      assert.ok(!(readFileSync(join(dir, 'model-scores.json'), 'utf8') + JSON.stringify(r)).includes('SECRET-KEY'));
    } finally {
      if (was === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = was;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('computeAllowance', () => {
  const now = Date.parse('2026-12-17T00:00:00Z');
  const state = (usedPct: number, daysLeft: number, extra: object = {}): QuotaStateFile => ({
    schemaVersion: 1, worker: 'w', at: new Date(now).toISOString(), source: 'provider-api', headroom: 0, confidence: 'measured',
    windows: [{ minutes: 300, label: '5h', usedPct: 90, resetsAt: new Date(now + 3_600_000).toISOString() }, { minutes: 10080, label: '7d', usedPct, resetsAt: new Date(now + daysLeft * 86_400_000).toISOString() }],
    ...extra,
  } as QuotaStateFile);
  it('compares what is used with how much of the week is gone', () => {
    assert.deepEqual(computeAllowance(state(42, 5.25), now), { left: 0.5800000000000001, pace: 1.68, days: 5.3 });
    assert.equal(computeAllowance(state(3, 6.9), now)!.pace, undefined);
  });
  it('an old reading says nothing', () => assert.equal(computeAllowance(state(42, 5, { at: new Date(now - 3 * 3_600_000).toISOString() }), now), undefined));
});

describe('scoreKey date normalization and monotonic estimates', () => {
  it('normalizes -YYYYMMDD to -MMDD so split feed keys merge in combineScores', () => {
    assert.equal(scoreKey('deepseek-v4-1-flash-20261214'), 'deepseek-v4-1-flash-1214');
    const merged = combineScores(
      [{ key: 'sample-flash-1214', level: 'max', value: 38 }, { key: 'sample-flash-1214', level: 'high', value: 36 }],
      [{ key: 'sample-flash-20261214', level: 'max', value: 0.05 }],
    );
    assert.ok(merged['sample-flash-1214'], 'merged under -MMDD key');
    assert.equal(merged['sample-flash-20261214'], undefined, 'no split -YYYYMMDD key');
    assert.equal(typeof merged['sample-flash-1214'].max.users, 'number');
    assert.equal(typeof merged['sample-flash-1214'].high.users, 'number');
  });

  it('clamps estimated intermediate levels monotonically between adjacent measured levels', () => {
    const scores = {
      version: 1 as const,
      at: '2026-12-20T00:00:00Z',
      sources: {},
      models: {
        'sample-grok': {
          low: { tests: 28, users: 24.6 },
          high: { tests: 33, users: 29.6 },
          xhigh: { tests: 34, users: 30.6 },
        },
      },
    };
    const med = modelScore('sample-grok', 'medium', { scores, own: null });
    const high = modelScore('sample-grok', 'high', { scores, own: null });
    const low = modelScore('sample-grok', 'low', { scores, own: null });
    assert.ok(med && high && low);
    assert.equal(med.basis, 'estimate');
    assert.ok(med.score >= low.score && med.score <= high.score, `expected ${low.score} <= ${med.score} <= ${high.score}`);
  });
});
