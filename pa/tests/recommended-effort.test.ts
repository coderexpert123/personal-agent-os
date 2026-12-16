// The effort a hop runs at starts from the level the model's own provider
// recommends (operator, 2026-12-16, vi-136ab1d7e305).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { effortFromRecommended, projectEffort } from '../src/lib/model-router/effort-projection.js';
import { loadModelResolutionDeps, recommendedEffort, resolveHopModel } from '../src/lib/model-router/model-resolution.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import { buildDispatchHops } from '../src/lib/model-router/dispatch-hops.js';
import { readResearchedEffort, shippedOnlyProfiles } from '../src/lib/model-router/profiles.js';
import { buildResearchInput, emptyProfileStore, ingestResearchOutput } from '../src/lib/model-router/profile-research.js';
import type { EffortScore } from '../src/types.js';

const SCORES: EffortScore[] = [1, 2, 3, 4, 5];
const band = (lo: number, hi: number) => ({ aliases: [], strengths: {}, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-12-16', scoreBand: [lo, hi] });

function claudeDeps(extra: Partial<ModelResolutionDeps> = {}): ModelResolutionDeps {
  return {
    catalog: {
      version: 1, generatedAt: '2026-12-16T00:00:00Z', deprecated: {},
      workers: {
        claude: { live: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], source: 'fixture', probed: true, default: 'claude-opus-5-5' },
        devin: { live: ['swe-2-1-low', 'swe-2-1-medium', 'swe-2-1-high', 'swe-2-1-max'], source: 'fixture', probed: true, default: 'swe-2-1-medium' },
      },
    },
    prefs: { cli: {}, model: {} },
    runtime: { version: 1, models: {
      'claude-haiku-5-5': band(1, 1), 'claude-sonnet-5-5': band(2, 2), 'claude-opus-5-5': band(3, 4), 'claude-fable-5-2': band(5, 5),
    } },
    ...extra,
  } as unknown as ModelResolutionDeps;
}
const table = [
  { worker: 'claude', max_tier: 'rich_toolchain' as const, max_score: 5 as const },
  { worker: 'devin', max_tier: 'rich_toolchain' as const, max_score: 5 as const },
];
const hopAt = (score: EffortScore, worker: string, deps = claudeDeps(), cfg?: Parameters<typeof buildDispatchHops>[4]) =>
  buildDispatchHops([worker], table, { tier: 'deep_reasoning', score }, score, cfg, deps)[0];

describe('effortFromRecommended', () => {
  it('places the score around the starting level and never passes high', () => {
    assert.deepEqual(SCORES.map((s) => effortFromRecommended('medium', s)), ['low', 'low', 'medium', 'medium', 'high']);
    assert.deepEqual(SCORES.map((s) => effortFromRecommended('high', s)), ['medium', 'medium', 'high', 'high', 'high']);
    assert.deepEqual(SCORES.map((s) => effortFromRecommended('low', s)), ['low', 'low', 'low', 'low', 'medium']);
  });
});

describe('a hop runs at its own model provider level', () => {
  it('hard work on Opus 5.5 runs at medium; the hardest goes to Fable at high', () => {
    assert.deepEqual(SCORES.map((s) => hopAt(s, 'claude')), [
      { worker: 'claude', model: 'claude-haiku-5-5', effort: 'low' },
      { worker: 'claude', model: 'claude-sonnet-5-5', effort: 'low' },
      { worker: 'claude', model: 'claude-opus-5-5', effort: 'medium' },
      { worker: 'claude', model: 'claude-opus-5-5', effort: 'medium' },
      { worker: 'claude', model: 'claude-fable-5-2', effort: 'high' },
    ]);
  });
  it('a suffix worker picks the variant of the recommended level', () => {
    const at = (s: EffortScore) => resolveHopModel('devin', { tier: 'deep_reasoning', score: s }, claudeDeps({ researchedEffort: { 'swe-2-1': 'medium' } }), s).model;
    assert.deepEqual(SCORES.map(at), ['swe-2-1-low', 'swe-2-1-low', 'swe-2-1-medium', 'swe-2-1-medium', 'swe-2-1-high']);
  });
  it('an explicit config projection beats the recommendation', () => {
    const cfg = { claude: { tunable: 'effort' as const, map: { 4: 'xhigh' } } };
    assert.equal(hopAt(4, 'claude', claudeDeps(), cfg).effort, 'xhigh');
  });
  it('a model nobody knows keeps the worker map', () => {
    assert.deepEqual(projectEffort(4, 'claude', undefined, recommendedEffort('claude-next-9', claudeDeps())), { applied: true, tunable: 'effort', value: 'high' });
  });
});

describe('recommendedEffort lookup order', () => {
  it('overlay, then researched, then shipped; a junk value is skipped', () => {
    assert.equal(recommendedEffort('claude-opus-5-5', claudeDeps()), 'medium');
    assert.equal(recommendedEffort('claude-opus-5-5', claudeDeps({ researchedEffort: { 'claude-opus-5-5': 'low' } })), 'low');
    assert.equal(recommendedEffort('claude-opus-5-5', claudeDeps({ researchedEffort: { 'claude-opus-5-5': 'max' } })), 'medium');
    const deps = claudeDeps({ researchedEffort: { 'claude-opus-5-5': 'low' } });
    (deps.runtime!.models['claude-opus-5-5'] as { recommendedEffort?: string }).recommendedEffort = 'high';
    assert.equal(recommendedEffort('claude-opus-5-5', deps), 'high');
    assert.equal(recommendedEffort('claude-opus-5-5-high', undefined), 'medium');
    assert.equal(recommendedEffort('gemini-4-argon-high', undefined), undefined);
    assert.equal(recommendedEffort(undefined, undefined), undefined);
  });
});

describe('the researched layer', () => {
  const now = Date.parse('2026-12-16T12:00:00Z');
  const ingest = (recommended_effort: unknown) => ingestResearchOutput({ models: { 'claude-next-9': { recommended_effort } } }, emptyProfileStore(), shippedOnlyProfiles(), now);
  it('takes a sourced level and refuses a level above high or an unsourced one', () => {
    const ok = ingest({ value: 'medium', asOf: '2026-12-15', sources: ['https://platform.claude.com/docs'] });
    assert.equal(ok.store.researched.models['claude-next-9'].recommended_effort?.value, 'medium');
    assert.deepEqual(ingest({ value: 'max', asOf: '2026-12-15', sources: ['https://x.example'] }).rejected, [{ path: 'models.claude-next-9.recommended_effort', why: 'shape' }]);
    assert.deepEqual(ingest({ value: 'low', asOf: '2026-12-15', sources: [] }).rejected, [{ path: 'models.claude-next-9.recommended_effort', why: 'no-source' }]);
  });
  it('reaches the dispatch deps through the profile store, and a broken store reads as empty', () => {
    const home = mkdtempSync(join(tmpdir(), 'pa-receffort-'));
    try {
      assert.deepEqual(readResearchedEffort(home), {});
      const store = ingest({ value: 'low', asOf: '2026-12-15', sources: ['https://platform.claude.com/docs'] }).store;
      writeFileSync(join(home, 'model-profiles.json'), JSON.stringify(store));
      assert.equal(recommendedEffort('claude-next-9', loadModelResolutionDeps(home)), 'low');
      writeFileSync(join(home, 'model-profiles.json'), '{');
      assert.deepEqual(readResearchedEffort(home), {});
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  it('asks about the models a worker switches to by difficulty', () => {
    const input = buildResearchInput(undefined, shippedOnlyProfiles(), undefined, [], null, ['claude-fable-5-2', 'claude-fable-5-2']);
    assert.deepEqual(input.models, ['claude-fable-5-2']);
  });
});
