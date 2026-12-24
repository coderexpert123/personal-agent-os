// The routing brain picks model AND effort from what each model and each of its
// levels is for (operator, 2026-12-16, vi-2c3f28927205).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decideRunLevels, lightestEnough, readingCost, runModels } from '../src/lib/model-router/run-level.js';
import type { OwnCell, ScoreBook } from '../src/lib/model-router/model-scores.js';
import { SHIPPED_MODEL_GUIDES } from '../src/lib/model-router/model-guides.js';
import { modelGuide } from '../src/lib/model-router/model-resolution.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import { readEffortHistory } from '../src/lib/model-router/effort-ratchet.js';
import { DIFFICULTY_BAR } from '../src/lib/model-router/model-scores.js';
import { readResearchedGuides, shippedOnlyProfiles } from '../src/lib/model-router/profiles.js';
import { emptyProfileStore, guidedLiveModels, ingestResearchOutput } from '../src/lib/model-router/profile-research.js';
import type { AskOptions, TypeSafeRequest, TypeSafeResult } from '../src/lib/typesafe-client.js';
import type { EffortScore } from '../src/types.js';

const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
function deps(extra: Partial<ModelResolutionDeps> = {}): ModelResolutionDeps {
  return {
    catalog: {
      version: 1, generatedAt: '2026-12-16T00:00:00Z', deprecated: {},
      workers: {
        claude: { live: ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-4-6'], source: 'fixture', probed: true, default: 'claude-opus-5-5' },
        devin: { live: ['swe-2-1-low', 'swe-2-1-medium', 'swe-2-1-max', 'swe-2-1-low-lightning', 'swe-2.1'], source: 'fixture', probed: true },
      },
    },
    prefs: { cli: {}, model: {} },
    runtime: null,
    ...extra,
  } as unknown as ModelResolutionDeps;
}
const hops = [{ worker: 'claude', model: 'claude-opus-5-5', effort: 'medium' }, { worker: 'devin', model: 'swe-2.1' }];
const needs = { tier: 'deep_reasoning' as const, score: 4 as EffortScore };
/** Answers each question with the probabilities given for the option sets it knows. */
function judge(p: Record<string, number>, seen: TypeSafeRequest[] = []) {
  return async (req: TypeSafeRequest, _o: AskOptions): Promise<TypeSafeResult> => {
    seen.push(req);
    const answers = Object.fromEntries(Object.entries(req.questions).map(([id, q]) => {
      const options = Object.keys((q as { criteria: Record<string, unknown> }).criteria);
      const probabilities = Object.fromEntries(options.map((o) => [o, p[o] ?? 0]));
      const choice = [...options].sort((a, b) => probabilities[b] - probabilities[a])[0];
      return [id, { type: 'choice' as const, choice, probabilities, confidence: 0.5 }];
    }));
    return { ok: true, answers, latencyMs: 1, retries: 0 } as unknown as TypeSafeResult;
  };
}

describe('runModels', () => {
  it('offers every guided model at every one of its levels, light to strong', () => {
    const m = runModels('claude', deps());
    assert.deepEqual(m.map((x) => x.key), ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2']);
    for (const x of m) assert.deepEqual(x.levels.map((l) => l.level), ALL);
  });
  it('a suffix worker offers the plain variant of each level as a model id', () => {
    assert.deepEqual(runModels('devin', deps()).map((m) => m.levels.map((l) => [l.level, l.model, l.effort])), [
      [['low', 'swe-2-1-low', undefined], ['medium', 'swe-2-1-medium', undefined], ['max', 'swe-2-1-max', undefined]],
    ]);
  });
  it('leaves out switched-off models and levels the model does not support', () => {
    const d = deps({ prefs: { cli: {}, model: { 'claude/claude-fable-5-2': false } } as never });
    d.catalog!.workers.claude.details = { 'claude-haiku-5-5': { effortLevels: ['low', 'medium'] } } as never;
    const m = runModels('claude', d);
    assert.ok(!m.some((x) => x.key === 'claude-fable-5-2'));
    assert.deepEqual(m[0].levels.map((l) => l.level), ['low', 'medium']);
  });
});

describe('modelGuide', () => {
  it('overlay beats research beats seed, level by level; an empty text drops a level', () => {
    const g = modelGuide('claude-opus-5-5', deps({
      researchedGuides: { 'claude-opus-5-5': { efforts: { low: 'researched low', high: 'researched high' } } },
      runtime: { version: 1, models: { 'claude-opus-5-5': { guide: { efforts: { high: 'operator high', max: '' } } } } } as never,
    }))!;
    assert.equal(g.efforts.low, 'researched low');
    assert.equal(g.efforts.high, 'operator high');
    assert.equal(g.efforts.medium, SHIPPED_MODEL_GUIDES['claude-opus-5-5'].efforts.medium);
    assert.equal(g.efforts.max, undefined);
  });
  it('every shipped guide says what the model is for and what users report, and the choice shows both', () => {
    for (const [id, g] of Object.entries(SHIPPED_MODEL_GUIDES)) assert.ok(g.about && g.reviews, id);
    const opus = runModels('claude', deps({ researchedGuides: { 'claude-opus-5-5': { reviews: 'newer users', efforts: {} } } })).find((m) => m.key === 'claude-opus-5-5')!;
    const g = SHIPPED_MODEL_GUIDES['claude-opus-5-5'];
    assert.equal(opus.about, `${g.about} Users: newer users`);
  });
  it('a model nobody described has no guide', () => assert.equal(modelGuide('claude-opus-4-6', deps()), undefined));
});

describe('lightestEnough', () => {
  it('a split vote lands on the stronger neighbour, a clear one does not', () => {
    assert.equal(lightestEnough({ a: 0.4, b: 0.3, c: 0.3 }, ['a', 'b', 'c'], 0.65), 'b');
    assert.equal(lightestEnough({ a: 0.5, b: 0.01, c: 0.49 }, ['a', 'b', 'c'], 0.505), 'c', 'an option nobody voted for is passed over');
    assert.equal(lightestEnough({ a: 0.9, b: 0.1 }, ['a', 'b'], 0.65), 'a');
    assert.equal(lightestEnough({}, ['a', 'b'], 0.65), undefined);
  });
});

/** Made-up scores, so no provider's data is in the repo. */
const row = (cost: number, ...v: number[]) => Object.fromEntries(v.map((tests, i) => [ALL[i], { tests, cost: (i + 1) * cost }]));
const scores = (own: Record<string, OwnCell> = {}): ScoreBook => ({
  scores: { version: 1, at: 'x', sources: {}, models: {
    'claude-haiku-5-5': row(0.1, 20, 24, 28, 32, 36), 'claude-sonnet-5-5': row(0.5, 26, 33, 40, 47, 54),
    'claude-opus-5-5': row(1, 36, 47, 52, 58, 60), 'claude-fable-5-2': row(2.4, 55, 57, 62, 63, 66),
  } },
  own: { version: 1, at: 'x', through: '', cells: own },
});
const withScores = (extra: Partial<ModelResolutionDeps> = {}) => deps({ scores: scores(), ...extra });
const four = { tier: 'deep_reasoning' as const, score: 4 as EffortScore };
const offered = (r: TypeSafeRequest): string[] => Object.keys((r.questions.run as { criteria: Record<string, unknown> }).criteria);
const picked = (r: { hops: Array<{ model?: string; effort?: string }> }): string => [r.hops[0].model, r.hops[0].effort].filter(Boolean).join(' ');

describe('flags on earlier settings', () => {
  const base = { hops: [hops[0]], deps: withScores(), text: 'fix it', contextDigest: 'fix it', needs: four, home: 'claude', lastRun: { model: 'claude-opus-5-5', effort: 'high' }, lastScore: 4 as const };
  it('ride the ask as examples, and only then', async () => {
    const seen: TypeSafeRequest[] = [];
    await decideRunLevels({ ...base, ask: judge({}, seen) });
    await decideRunLevels({ ...base, flags: [{ at: 'x', task: 't', conversation: 'c', asked: 'fix the label', model: 'claude-opus-5-5', effort: 'max', fit: 'heavy' }], ask: judge({}, seen) });
    assert.equal((seen[0].state as Record<string, unknown>).flagged, undefined);
    assert.equal((seen[1].state as { flagged: Array<{ ran: string }> }).flagged[0].ran, 'claude-opus-5-5 at max');
  });
  it('too light on the last run moves this turn above it, too heavy below it, even while a raise holds', async () => {
    const all = { 'claude-opus-5-5@high': 1, fine: 1 };
    const light = await decideRunLevels({ ...base, lastFit: 'light', ask: judge(all) });
    assert.equal(light.raised, true);
    assert.notEqual(picked(light), 'claude-opus-5-5 high');
    const heavy = await decideRunLevels({ ...base, lastFit: 'heavy', hold: true, ask: judge(all) });
    assert.ok(heavy.pick!.score! < 52, picked(heavy));
  });
  it('too heavy does not hold back a harder message', async () => {
    const r = await decideRunLevels({ ...base, lastScore: 2, lastFit: 'heavy', ask: judge({ 'claude-opus-5-5@high': 1, fine: 1 }) });
    assert.equal(picked(r), 'claude-opus-5-5 high');
  });
});

describe('decideRunLevels', () => {
  it('reaches every level of every model', async () => {
    for (const model of Object.keys(SHIPPED_MODEL_GUIDES).filter((k) => k.startsWith('claude-'))) {
      for (const level of ALL) {
        const r = await decideRunLevels({ hops, deps: deps(), text: 'do it', needs, ask: judge({ [`${model}@${level}`]: 1 }) });
        assert.deepEqual(r.hops[0], { worker: 'claude', model, effort: level });
      }
    }
  });
  it('offers only what the difficulty allows, cheapest first, and a few stronger ones', async () => {
    const seen: TypeSafeRequest[] = [];
    for (const score of [1, 3, 5] as EffortScore[]) {
      await decideRunLevels({ hops: [hops[0]], deps: withScores(), text: 'x', needs: { ...four, score }, ask: judge({}, seen) });
    }
    assert.ok(offered(seen[0]).includes('claude-haiku-5-5@low'));
    assert.deepEqual(offered(seen[1]).filter((o) => o.includes('haiku')), ['claude-haiku-5-5@max'], 'light work takes 35: a haiku at its best clears it, below that nothing does');
    assert.ok(!offered(seen[1]).includes('claude-sonnet-5-5@low'));
    assert.ok(offered(seen[1]).includes('claude-opus-5-5@medium') && !offered(seen[1]).some((o) => o.includes('fable')), 'an expensive model is not offered for ordinary work');
    assert.ok(offered(seen[2]).every((o) => o.includes('fable') || o.startsWith('claude-opus-5-5@xhigh') || o.startsWith('claude-opus-5-5@max')));
    for (const r of seen) assert.ok(offered(r).length <= 10);
  });
  it('the mark is 18, 25, 35, 40, 57: ordinary and hard work were let down from 45 and 50 (2026-12-21, vi-dc5c69da67b2)', () => {
    assert.deepEqual(DIFFICULTY_BAR, [18, 25, 35, 40, 57]);
  });
  it('a trivial message after hard work gets the mark for trivial work, and a light option is offered', async () => {
    const seen: TypeSafeRequest[] = [];
    const r = await decideRunLevels({ hops, deps: withScores(), text: 'Is the job done?', contextDigest: 'earlier hard work', needs: { ...four, score: 1 as EffortScore }, home: 'claude',
      lastRun: { model: 'claude-opus-5-5', effort: 'xhigh' }, ask: judge({ fine: 1, 'claude-haiku-5-5@low': 1 }, seen) });
    assert.equal((seen[0].state as { difficulty: number }).difficulty, 1);
    assert.ok(offered(seen[0]).includes('claude-haiku-5-5@low'));
    assert.equal(picked(r), 'claude-haiku-5-5 low');
  });
  it('when nothing reaches the mark, every level close to the best is offered; without an answer the strongest still runs', async () => {
    const d = withScores();
    Object.assign(d.scores!.scores!.models, { 'claude-haiku-5-5': row(0.1, 20, 27, 31, 34, 37) });
    d.catalog!.workers.claude.live = ['claude-haiku-5-5'];
    const seen: TypeSafeRequest[] = [];
    const r = await decideRunLevels({ hops: [hops[0]], deps: d, text: 'prove it', needs: four, ask: judge({ 'claude-haiku-5-5@high': 1 }, seen) });
    assert.deepEqual(offered(seen[0]), ['claude-haiku-5-5@medium', 'claude-haiku-5-5@high', 'claude-haiku-5-5@xhigh', 'claude-haiku-5-5@max']);
    assert.equal(picked(r), 'claude-haiku-5-5 high');
    assert.equal(r.pick?.by, 'brain');
    const quiet = await decideRunLevels({ hops: [hops[0]], deps: d, text: 'prove it', needs: four, ask: async () => ({ ok: false, error: 'timeout', latencyMs: 1, retries: 0 }) as unknown as TypeSafeResult });
    assert.equal(picked(quiet), 'claude-haiku-5-5 max');
  });
  it('gives the brain the context and the allowance in one request', async () => {
    const seen: TypeSafeRequest[] = [];
    await decideRunLevels({
      hops, deps: withScores(), text: 'do it', contextDigest: 'earlier work', needs: four, runningNow: 'claude-opus-5-5 at high',
      allowance: new Map([['claude', { left: 0.58, pace: 1.75, days: 5.3 }]]), ask: judge({}, seen),
    });
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].state, {
      text: 'do it', context_digest: 'earlier work', kind_of_work: 'deep_reasoning', difficulty: 4, running_now: 'claude-opus-5-5 at high',
      allowance: { claude: '58% left, refills in 5 days, being used 1.8 times as fast as it lasts' },
    });
  });
  it('chooses the model wherever it runs; a conversation stays put while its assistant is good enough', async () => {
    const d = withScores();
    d.catalog!.workers.devin.live.push('claude-opus-5-5-high');
    const ask = judge({ 'claude-opus-5-5@high': 1 });
    const fast = new Map([['claude', { left: 0.2, pace: 2 }]]);
    const base = { hops, deps: d, text: 'x', needs: four, allowance: fast, ask };
    const free = await decideRunLevels(base);
    assert.deepEqual([free.hops[0].model, free.hops[1].worker], ['claude-opus-5-5-high', 'claude'], 'the same model where the allowance is in better shape; the other assistant is the backup');
    assert.equal((await decideRunLevels({ ...base, home: 'claude' })).hops[0].worker, 'claude');
    const light = await decideRunLevels({ ...base, deps: withScores(), home: 'devin' });
    const hardest = { ...four, score: 5 as EffortScore };
    assert.equal((await decideRunLevels({ ...base, deps: withScores(), needs: hardest, home: 'devin' })).hops[0].worker, 'claude', 'nothing on devin clears a 5');
    assert.equal((await decideRunLevels({ ...base, deps: withScores(), home: 'devin' })).hops[0].model, 'swe-2-1-max', 'for hard work its best level reaches 40, so the conversation stays');
    assert.equal((await decideRunLevels({ ...base, deps: withScores(), home: 'devin', homeFixed: true })).hops[0].worker, 'devin', 'unless the operator picked it');
  });
  it('never offers a free marketplace model, a fusion id or a model nobody can place', async () => {
    const d = withScores();
    Object.assign(d.catalog!.workers, { kilo: { live: ['kilo/anthropic/claude-opus-5.5:free', 'kilo/anthropic/claude-opus-5.5'], source: 'f', probed: true, details: { 'kilo/anthropic/claude-opus-5.5:free': { free: true } } } });
    d.catalog!.workers.devin.live.push('fusion-claude-opus-5-5-medium', 'mystery-9-high');
    assert.deepEqual(runModels('kilo', d).map((m) => m.key), ['kilo/anthropic/claude-opus-5.5']);
    assert.deepEqual(runModels('devin', d).map((m) => m.key), ['swe-2-1']);
  });
  it('an operator-picked model keeps its model and gets a judged level; a fixed level is never asked', async () => {
    const r = await decideRunLevels({ hops, deps: withScores(), text: 'x', needs: four, home: 'claude', homeFixed: true, fixedModel: { worker: 'claude', model: 'claude-haiku-5-5' }, ask: judge({ 'claude-haiku-5-5@high': 1 }) });
    assert.deepEqual(r.hops[0], { worker: 'claude', model: 'claude-haiku-5-5', effort: 'high' });
    const seen: TypeSafeRequest[] = [];
    const f = await decideRunLevels({ hops, deps: deps(), text: 'x', needs, skip: new Set(['claude', 'devin']), ask: judge({}, seen) });
    assert.deepEqual(f.hops, hops);
    assert.equal(seen.length, 0);
  });
  it('no answer = the cheapest option that is good enough, or the run already going; without scores, the fixed rules', async () => {
    const bad = [
      async () => ({ ok: false, error: 'timeout', latencyMs: 1, retries: 0 }) as unknown as TypeSafeResult,
      async () => ({ ok: true, answers: {}, latencyMs: 1, retries: 0 }) as unknown as TypeSafeResult,
    ];
    for (const ask of bad) {
      const r = await decideRunLevels({ hops: [hops[0]], deps: withScores(), text: 'x', needs: four, ask });
      assert.equal(picked(r), 'claude-sonnet-5-5 high', 'the cheapest option that reaches 40');
      assert.equal(r.pick?.by, 'rule');
      assert.equal(picked(await decideRunLevels({ hops: [hops[0]], deps: withScores(), text: 'x', needs: four, home: 'claude', lastRun: { model: 'claude-opus-5-5', effort: 'high' }, ask })), 'claude-opus-5-5 high');
      assert.deepEqual(await decideRunLevels({ hops, deps: deps(), text: 'x', needs, ask }), { hops });
    }
    assert.deepEqual(await decideRunLevels({ hops, deps: withScores(), text: 'x', needs, ask: async () => { throw new Error('down'); } }), { hops });
  });
});

describe('a follow-up that shows the last answer missed (2026-12-17, vi-e7e4b4678d8b)', () => {
  const run = async (last: { model: string; effort?: string }, p: Record<string, number>, extra: object = {}) =>
    decideRunLevels({ hops, deps: withScores(), text: 'I keep telling you this', contextDigest: 'earlier', needs: { ...needs, score: 2 as EffortScore }, home: 'claude', lastRun: last, lastScore: 3, ask: judge(p), ...extra });
  const sonnetLow = { model: 'claude-sonnet-5-5', effort: 'low' };

  it('never runs the same option again, even when the brain picks it, and logs the verdict', async () => {
    const r = await run(sonnetLow, { 'claude-sonnet-5-5@low': 1, missed: 0.8, fine: 0.2 });
    assert.notEqual(picked(r), 'claude-sonnet-5-5 low');
    assert.ok(r.pick!.score! > 26);
    assert.equal(r.raised, true);
    assert.deepEqual(r.lastAnswer, { ...sonnetLow, missed: 0.8, score: 3 });
  });
  it('the strongest run stays where it is', async () => {
    assert.equal(picked(await run({ model: 'claude-fable-5-2', effort: 'max' }, { missed: 1 })), 'claude-fable-5-2 max');
  });
  it('when more thinking was tried and missed too, the model itself changes', async () => {
    const r = await run({ model: 'claude-opus-5-5', effort: 'medium' }, { missed: 1 }, { needs: four, effortTried: true, hold: true });
    assert.doesNotMatch(picked(r), /opus/);
    assert.ok(r.pick!.score! > 47);
  });
  it('an ordinary follow-up, or an unsure answer, changes nothing', async () => {
    for (const missed of [0, 0.5]) {
      const r = await run(sonnetLow, { 'claude-sonnet-5-5@low': 1, missed, fine: 1 - missed });
      assert.equal(picked(r), 'claude-sonnet-5-5 low');
      assert.equal(r.raised, undefined);
    }
  });
  it('holds a recent raise without climbing further', async () => {
    const r = await run({ model: 'claude-opus-5-5', effort: 'high' }, { 'claude-haiku-5-5@medium': 1, fine: 1 }, { hold: true });
    assert.ok(r.pick!.score! >= 52);
    assert.equal(r.raised, undefined);
  });
  it('a model the operator picked stays; only its level rises', async () => {
    const r = await run({ model: 'claude-haiku-5-5', effort: 'low' }, { missed: 1 }, { homeFixed: true, fixedModel: { worker: 'claude', model: 'claude-haiku-5-5' } });
    assert.equal(picked(r), 'claude-haiku-5-5 medium');
  });
  it('is not asked when the conversation has no earlier answer', async () => {
    const seen: TypeSafeRequest[] = [];
    await decideRunLevels({ hops, deps: deps(), text: 'x', needs, ask: judge({}, seen) });
    assert.equal('last_answer' in seen[0].questions, false);
  });
  it('a raised turn is read back from the log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-level-'));
    try {
      const p = join(dir, 's.jsonl');
      writeFileSync(p, JSON.stringify({ store: 'voice-inbox', conversation: 'vi-1', topicKey: '0_0', score: 3, raised: true, chosen: { worker: 'claude', model: 'm', effort: 'high' } }) + '\n');
      assert.equal(readEffortHistory(p, '0_0', 'voice-inbox', 2, 'vi-1')[0].raised, true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('a model the person names (2026-12-18, vi-32016c0664eb)', () => {
  const fable = { model: 'claude-fable-5-2', effort: 'xhigh' };
  const run = (p: Record<string, number>, extra: object = {}, seen: TypeSafeRequest[] = []) =>
    decideRunLevels({ hops, deps: withScores(), text: 'No need to come to fables. Stick to opus.', contextDigest: 'earlier', needs: four, home: 'claude', lastRun: fable, hold: true, ask: judge(p, seen), ...extra });

  it('"stick to Opus" leaves Fable, even when the last answer also reads as missed', async () => {
    const r = await run({ 'use:claude-opus-5-5': 1, missed: 0.93, still_hard: 0.55, 'claude-opus-5-5@high': 0.7, 'claude-fable-5-2@xhigh': 0.3 });
    assert.equal(picked(r), 'claude-opus-5-5 high');
    assert.equal(r.wish, 'use:claude-opus-5-5');
    assert.equal(r.raised, undefined);
  });
  it('"no need for Fable" keeps every assistant off it and leaves the rest open', async () => {
    const d = withScores();
    d.catalog!.workers.devin.live.push('claude-fable-5-2-high');
    const r = await run({ 'not:claude-fable-5-2': 1, missed: 1, 'claude-fable-5-2@xhigh': 1 }, { deps: d });
    assert.ok(r.hops.every((h) => !h.model?.includes('fable')), JSON.stringify(r.hops));
    assert.equal(r.wish, 'not:claude-fable-5-2');
  });
  it('a wish stands on later turns in one request, and a missed answer then means more thinking on that model', async () => {
    const seen: TypeSafeRequest[] = [];
    const r = await run({ none: 1, missed: 1, 'claude-opus-5-5@high': 1 }, { askedBefore: 'use:claude-opus-5-5', lastRun: { model: 'claude-opus-5-5', effort: 'high' }, hold: false }, seen);
    assert.equal(picked(r), 'claude-opus-5-5 xhigh');
    assert.deepEqual([seen.length, r.wish, r.raised], [1, 'use:claude-opus-5-5', true]);
    assert.ok(offered(seen[0]).every((o) => o.startsWith('claude-opus-5-5@')));
  });
  it('at the top of the named model it stays there', async () => {
    const r = await run({ none: 1, missed: 1 }, { askedBefore: 'use:claude-opus-5-5', lastRun: { model: 'claude-opus-5-5', effort: 'max' }, effortTried: true });
    assert.equal(picked(r), 'claude-opus-5-5 max');
  });
  it('can name a dear or a light model for any work, and the other assistant stays as the backup', async () => {
    for (const [model, score] of [['claude-fable-5-2', 2], ['claude-haiku-5-5', 5]] as const) {
      const r = await run({ [`use:${model}`]: 1, [`${model}@medium`]: 1 }, { needs: { ...needs, score: score as EffortScore }, lastRun: undefined, hold: false });
      assert.equal(picked(r), `${model} medium`);
      assert.equal(r.hops[1].worker, 'devin');
    }
  });
  it('leaves the assistant when the named model runs only on another', async () => {
    assert.equal((await run({ 'use:swe-2-1': 1, 'swe-2-1@medium': 1 })).hops[0].model, 'swe-2-1-medium');
  });
  it('a newer wish replaces it, and "you choose" ends it', async () => {
    assert.equal((await run({ 'use:claude-fable-5-2': 1, 'claude-fable-5-2@high': 1 }, { askedBefore: 'use:claude-opus-5-5' })).wish, 'use:claude-fable-5-2');
    const open = await run({ over: 1, 'claude-opus-5-5@high': 1 }, { askedBefore: 'use:claude-fable-5-2' });
    assert.equal(open.wish, undefined);
  });
  it('an unsure answer, no answer, or a model that cannot run changes nothing and keeps the wish', async () => {
    assert.equal((await run({ 'use:claude-opus-5-5': 0.5, none: 0.5 })).wish, undefined);
    const down = async (): Promise<TypeSafeResult> => ({ ok: false, error: 'timeout', latencyMs: 1, retries: 0 }) as unknown as TypeSafeResult;
    const r = await run({}, { askedBefore: 'use:claude-opus-5-5', ask: down });
    assert.match(picked(r), /^claude-opus-5-5 /);
    assert.equal(r.wish, 'use:claude-opus-5-5');
    assert.equal((await run({ none: 1 }, { askedBefore: 'use:some-gone-model' })).wish, 'use:some-gone-model');
  });
  it('a name means the newest version, and "not" means every version', async () => {
    const d = withScores();
    d.catalog!.workers.claude.live.push('claude-fable-5-1', 'claude-opus-5');
    Object.assign(d.scores!.scores!.models, { 'claude-fable-5-1': row(0.1, 55, 57, 62, 63, 66), 'claude-opus-5': row(0.1, 36, 47, 52, 58, 60) });
    const seen: TypeSafeRequest[] = [];
    const r = await run({ 'not:claude-fable-5-2': 1, 'claude-fable-5-1@high': 1 }, { deps: d }, seen);
    assert.doesNotMatch(picked(r), /fable/);
    const asked = Object.keys((seen[0].questions.wish as { criteria: Record<string, unknown> }).criteria);
    assert.ok(asked.includes('use:claude-opus-5') && asked.includes('not:claude-opus-5-5') && !asked.includes('not:claude-opus-5'));
    assert.match(picked(await run({ 'use:claude-opus-5-5': 1, 'claude-opus-5@high': 1 }, { deps: d })), /^claude-opus-5-5 /);
  });
  it('a pinned model is not asked about', async () => {
    const seen: TypeSafeRequest[] = [];
    await run({}, { homeFixed: true, fixedModel: { worker: 'claude', model: 'claude-haiku-5-5' } }, seen);
    assert.equal('wish' in seen[0].questions, false);
  });
  it('is read back from the log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-level-'));
    try {
      const p = join(dir, 's.jsonl');
      writeFileSync(p, JSON.stringify({ store: 'voice-inbox', conversation: 'vi-1', topicKey: '0_0', score: 3, wish: 'use:m' }) + '\n');
      assert.equal(readEffortHistory(p, '0_0', 'voice-inbox', 1, 'vi-1')[0].wish, 'use:m');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('off an expensive model again (2026-12-17, vi-b1a481c5979f)', () => {
  const at = (model: string, effort: string, minutes: number, worker = 'claude') => ({ worker, model, effort, minutes });
  const fable = { model: 'claude-fable-5-2', effort: 'low' };
  const recent = [at('claude-fable-5-2', 'low', 2), at('claude-opus-5-5', 'high', 5), at('claude-opus-5-5', 'medium', 9)];
  const run = (p: Record<string, number>, extra: object = {}, seen: TypeSafeRequest[] = []) => decideRunLevels({
    hops: [hops[0]], deps: withScores(), text: 'post it in the thread', contextDigest: 'earlier', needs: { ...needs, score: 3 as EffortScore },
    home: 'claude', lastRun: fable, hold: true, recent, ask: judge(p, seen), ...extra });

  it('simple work after a raise goes back to the run from before it, even when the brain likes the expensive one', async () => {
    const r = await run({ 'claude-fable-5-2@low': 1, fine: 1, cheaper: 1 });
    assert.equal(picked(r), 'claude-opus-5-5 high');
    assert.equal(r.pick!.steppedDown, true);
  });
  it('the same hard part, or another miss, keeps it', async () => {
    assert.equal(picked(await run({ 'claude-fable-5-2@low': 1, fine: 1, still_hard: 1 })), 'claude-fable-5-2 low');
    const missed = await run({ missed: 1, cheaper: 1 });
    assert.ok(missed.pick!.score! > 55);
    assert.equal(missed.raised, true);
  });
  it('unsure, or no answer at all, means the cheaper one; the hardest work may keep it', async () => {
    assert.doesNotMatch(picked(await run({ 'claude-fable-5-2@low': 1, still_hard: 0.5, cheaper: 0.5 })), /fable/);
    assert.doesNotMatch(picked(await run({}, { ask: async () => ({ ok: false, error: 'timeout' }) })), /fable/);
    const seen: TypeSafeRequest[] = [];
    await run({}, { needs: { ...needs, score: 5 as EffortScore }, lastRun: undefined, hold: false }, seen);
    assert.ok(offered(seen[0]).some((o) => o.includes('fable')));
  });
  it('a simple message inside the hardest work steps down too', async () => {
    const r = await run({ 'claude-fable-5-2@medium': 1, cheaper: 1 }, { needs: { ...needs, score: 1 as EffortScore }, hold: false });
    assert.doesNotMatch(picked(r), /fable/, 'a trivial message gets the mark for trivial work: the lightest option that clears it is enough');
    assert.equal(r.pick!.steppedDown, true);
  });
  it('a raise that changed assistant does not jump back: a cheaper model here takes over', async () => {
    const r = await run({ 'claude-fable-5-2@low': 1 }, { hops, recent: [recent[0], at('swe-2-1-medium', '', 5, 'devin')] });
    assert.equal(r.hops[0].worker, 'claude');
    assert.doesNotMatch(picked(r), /fable/);
  });
  it('a model the operator picked is never stepped down, and the question is not asked elsewhere', async () => {
    const seen: TypeSafeRequest[] = [];
    const r = await run({ 'claude-fable-5-2@low': 1 }, { homeFixed: true, fixedModel: { worker: 'claude', model: 'claude-fable-5-2' } }, seen);
    assert.match(picked(r), /fable/);
    await run({}, { lastRun: { model: 'claude-opus-5-5', effort: 'high' }, recent: recent.slice(1) }, seen);
    for (const q of seen) assert.equal('stay' in q.questions, false);
    await run({}, {}, seen);
    assert.equal('stay' in seen[2].questions, true);
  });
  it('a raise takes one step when the votes were all for lighter options', async () => {
    const r = await run({ 'claude-opus-5-5@medium': 0.95, 'claude-fable-5-2@high': 0.02, missed: 1 }, { lastRun: { model: 'claude-opus-5-5', effort: 'high' }, recent: recent.slice(1), hold: false });
    assert.ok(r.pick!.score! > 52 && r.pick!.score! <= 58, picked(r));
    assert.equal(r.raised, true);
  });
  it('reading a long conversation counts: less for a model that just read it, more for a dearer one', () => {
    const cost = (key: string, price: number, list = recent) => readingCost(price, 'claude', key, list);
    assert.ok(cost('claude-opus-5-5', 20) < cost('claude-opus-5-5', 20, []) + cost('claude-opus-5-5', 20, recent.map((x) => ({ ...x, minutes: 90 }))));
    assert.ok(cost('claude-opus-5-5', 20) < cost('claude-opus-5-5', 20, recent.map((x) => ({ ...x, minutes: 90 }))), 'an hour later it has to be read again');
    assert.ok(cost('claude-fable-5-2', 40) > cost('claude-opus-5-5', 20));
  });
});

describe('what feeds it', () => {
  it('the last turn of the conversation is read back as "model at effort"', () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-level-'));
    try {
      const p = join(dir, 's.jsonl');
      writeFileSync(p, JSON.stringify({ store: 'voice-inbox', conversation: 'vi-1', topicKey: '0_0', score: 4, effortScore: 4, chosen: { worker: 'claude', model: 'claude-opus-5-5', effort: 'high' } }) + '\n');
      assert.deepEqual(readEffortHistory(p, '0_0', 'voice-inbox', 2, 'vi-1'), [{ score: 4, effortScore: 4, ran: 'claude-opus-5-5 at high', run: { model: 'claude-opus-5-5', effort: 'high' }, worker: 'claude' }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('the daily research can refresh a level only with a dated source, a known level and a short text', () => {
    const src = { asOf: '2026-12-15', sources: ['https://platform.claude.com/docs/en/build-with-claude/effort'] };
    const r = ingestResearchOutput({ models: { 'claude-opus-5-5': { effort_guide: {
      low: { value: ' quick\n work ', ...src }, high: { value: 'x'.repeat(301), ...src }, turbo: { value: 'no such level', ...src }, max: { value: 'no source', asOf: '2026-12-15', sources: [] },
    } } } }, emptyProfileStore(), shippedOnlyProfiles(), Date.parse('2026-12-16T00:00:00Z'));
    assert.deepEqual(r.store.researched.models['claude-opus-5-5'].effort_guide, { low: { value: 'quick work', ...src } });
    assert.equal(r.rejected.length, 3);
  });
  it('the daily research can refresh benchmarks and reviews on the same terms, for every guided model that is live', () => {
    const src = { asOf: '2026-12-15', sources: ['https://example.com/review'] };
    const r = ingestResearchOutput({ models: { 'claude-opus-5-5': { benchmarks: { value: 'index 60', ...src }, reviews: { value: 'x'.repeat(301), ...src } } } },
      emptyProfileStore(), shippedOnlyProfiles(), Date.parse('2026-12-16T00:00:00Z'));
    assert.deepEqual(r.store.researched.models['claude-opus-5-5'], { benchmarks: { value: 'index 60', ...src } });
    assert.deepEqual(r.rejected, [{ path: 'models.claude-opus-5-5.reviews', why: 'shape' }]);
    const dir = mkdtempSync(join(tmpdir(), 'run-level-'));
    try {
      writeFileSync(join(dir, 'model-profiles.json'), JSON.stringify(r.store));
      assert.deepEqual(readResearchedGuides(dir), { 'claude-opus-5-5': { efforts: {}, benchmarks: 'index 60' } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
    assert.deepEqual(guidedLiveModels(deps().catalog).sort(), ['claude-fable-5-2', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'swe-2-1']);
  });
});

describe('the run working on a turn asks to hand it up (2026-12-18, vi-63317cb50b8e)', () => {
  const up = async (last: { model: string; effort?: string }, p: Record<string, number>, extra: object = {}, seen: TypeSafeRequest[] = []) =>
    decideRunLevels({ hops, deps: withScores(), text: 'The previous run asked for more', contextDigest: 'earlier', needs: { ...needs, score: 2 as EffortScore }, home: 'claude', lastRun: last, lastScore: 3, askedUp: true, ask: judge({ raise: 1, ...p }, seen), ...extra });

  it('only something above the run that asked is chosen, it is stamped raised, and no verdict on an answer is asked or logged', async () => {
    const seen: TypeSafeRequest[] = [];
    const r = await up({ model: 'claude-sonnet-5-5', effort: 'low' }, { 'claude-sonnet-5-5@low': 1 }, {}, seen);
    assert.notEqual(picked(r), 'claude-sonnet-5-5 low');
    assert.equal(r.raised, true);
    assert.equal(r.lastAnswer, undefined);
    assert.equal('last_answer' in seen[0].questions, false);
  });
  it('a model the operator picked stays; only its level rises', async () => {
    const r = await up({ model: 'claude-haiku-5-5', effort: 'low' }, {}, { homeFixed: true, fixedModel: { worker: 'claude', model: 'claude-haiku-5-5' } });
    assert.equal(picked(r), 'claude-haiku-5-5 medium');
  });
  it('already at the top, the same run goes on', async () => {
    assert.equal(picked(await up({ model: 'claude-fable-5-2', effort: 'max' }, {})), 'claude-fable-5-2 max');
  });
  it('the brain judges the hand-up: "stay" keeps the setting that asked, not raised (vi-a0f71b3162bc)', async () => {
    const seen: TypeSafeRequest[] = [];
    const r = await up({ model: 'claude-sonnet-5-5', effort: 'low' }, { 'claude-opus-5-5@high': 1, stay: 0.9, raise: 0.1 }, {}, seen);
    assert.equal(picked(r), 'claude-sonnet-5-5 low');
    assert.equal(r.raised, undefined);
    assert.equal('hand_up' in seen[0].questions, true);
  });
  it('the brain judges the hand-up: "raise" goes above the setting that asked', async () => {
    const r = await up({ model: 'claude-sonnet-5-5', effort: 'low' }, { 'claude-sonnet-5-5@low': 1, stay: 0.1, raise: 0.9 });
    assert.notEqual(picked(r), 'claude-sonnet-5-5 low');
    assert.equal(r.raised, true);
  });
  it('without the ask, the same easy turn stays where it is', async () => {
    const r = await decideRunLevels({ hops, deps: withScores(), text: 'x', contextDigest: 'earlier', needs: { ...needs, score: 2 as EffortScore }, home: 'claude', lastRun: { model: 'claude-sonnet-5-5', effort: 'low' }, lastScore: 3, ask: judge({ 'claude-sonnet-5-5@low': 1, fine: 1 }) });
    assert.equal(picked(r), 'claude-sonnet-5-5 low');
  });
});
