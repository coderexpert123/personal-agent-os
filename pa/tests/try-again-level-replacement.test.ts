import './test-env-guard.js';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { applyHopExclusions, type DispatchBag } from '../src/lib/model-router/dispatch-hops.js';
import { applyRetryExclusions } from '../src/lib/lane-engine/close-resume.js';
import { modelCatalogPath } from '../src/lib/model-catalog.js';
import { modelCapabilitiesPath } from '../src/lib/model-capabilities.js';
import {
  carryFromRouteTurnResult,
  parseBrainCarry,
  routeTurnResultFromCarry,
  serializeBrainCarry,
} from '../src/lib/model-router/brain.js';
import type { BrainCarry } from '../src/lib/model-router/brain.js';
import type { RouteTurnResult } from '../src/lib/model-router/router.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import type { ModelCapabilitiesFile } from '../src/lib/model-capabilities.js';

// Try-again replacement follows the model levels (2026-12-14): when the hop's
// model is excluded, the replacement is the non-excluded candidate whose
// scoreBand is nearest the held effort score — never plain pool order.

type Prof = ModelCapabilitiesFile['models'][string];
const prof = (band?: [number, number]): Prof => ({
  aliases: [], strengths: { reasoning: 0.9 }, latency: 'medium', quotaBurn: 'light',
  cost: { kind: 'flat', basis: 'subscription' }, asOf: '2026-12-14', ...(band ? { scoreBand: band } : {}),
});
const LIVE = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2'];
const catalog = (): NonNullable<ModelResolutionDeps['catalog']> => ({
  version: 1, generatedAt: '2026-12-14T00:00:00Z',
  workers: { claude: { live: LIVE, source: 't', probed: true, default: 'claude-opus-5-5', aliases: [] } },
  deprecated: {},
});
const BANDS: Record<string, [number, number]> = {
  'claude-haiku-5-5': [1, 1], 'claude-sonnet-5-5': [2, 2], 'claude-opus-5-5': [3, 4], 'claude-fable-5-2': [5, 5],
};
const overlay = (bands: boolean): ModelCapabilitiesFile => ({
  version: 1,
  models: Object.fromEntries(LIVE.map((id) => [id, prof(bands ? BANDS[id] : undefined)])),
});
const deps = (bands = true): ModelResolutionDeps => ({
  catalog: catalog(), prefs: { model: {} } as ModelResolutionDeps['prefs'], runtime: overlay(bands),
});
const bagOn = (model: string): DispatchBag => ({ candidateOrder: ['claude'], hops: [{ worker: 'claude', model }] });
const replaced = (model: string, d: ModelResolutionDeps, effortScore?: 1 | 2 | 3 | 4 | 5): string | undefined =>
  applyHopExclusions(bagOn(model), [{ worker: 'claude', model }], d, undefined, {
    prefer: 'strong', ...(effortScore !== undefined ? { effortScore } : {}),
  }).head?.model;

describe('Try-again replacement by level (applyHopExclusions)', () => {
  it('a: opus excluded at held effort 4 -> fable (distance 1), never the budget model first in the pool', () => {
    assert.equal(replaced('claude-opus-5-5', deps(), 4), 'claude-fable-5-2');
  });
  it('b: sonnet excluded at effort 2 -> opus (tie with haiku at distance 1 goes to the higher band)', () => {
    assert.equal(replaced('claude-sonnet-5-5', deps(), 2), 'claude-opus-5-5');
  });
  it('c: haiku excluded at effort 1 -> sonnet', () => {
    assert.equal(replaced('claude-haiku-5-5', deps(), 1), 'claude-sonnet-5-5');
  });
  it('d: no score anywhere -> the excluded model band midpoint (3.5) -> fable on the 1.5 tie', () => {
    assert.equal(replaced('claude-opus-5-5', deps()), 'claude-fable-5-2');
  });
  it('without bands but with scores, the replacement is the pick by score, not the next in the list', () => {
    const tests: Record<string, number> = { 'claude-haiku-5-5': 20, 'claude-sonnet-5-5': 30, 'claude-opus-5-5': 45, 'claude-fable-5-2': 60 };
    const scored: ModelResolutionDeps = {
      ...deps(false),
      scores: {
        own: null,
        scores: { version: 1, at: 'x', sources: {}, models: Object.fromEntries(Object.entries(tests).map(([k, t]) => [k, { medium: { tests: t } }])) },
      },
    };
    assert.equal(replaced('claude-opus-5-5', scored, 4), 'claude-fable-5-2');
  });
  it('e: no bands anywhere -> today: the first non-excluded candidate in pool order', () => {
    assert.equal(replaced('claude-opus-5-5', deps(false), 4), 'claude-haiku-5-5');
    assert.equal(replaced('claude-opus-5-5', deps(false)), 'claude-haiku-5-5');
  });
});

// Mutation-hardening fixtures (verifier pass 1): a custom pool so the distance
// rule, the inside-band zero, the unbanded exclusion and the needs-vs-held
// precedence are each pinned by an assertion a one-token mutant cannot pass.
const custom = (live: string[], bands: Record<string, [number, number] | undefined>, def: string): ModelResolutionDeps => ({
  catalog: {
    version: 1, generatedAt: '2026-12-14T00:00:00Z',
    workers: { claude: { live, source: 't', probed: true, default: def, aliases: [] } }, deprecated: {},
  },
  prefs: { model: {} } as ModelResolutionDeps['prefs'],
  runtime: { version: 1, models: Object.fromEntries(live.map((id) => [id, prof(bands[id])])) },
});

describe('Try-again replacement by level: precedence and distance details', () => {
  it('h: the held effort outranks a stale needs score (opus excluded, needs 1, held 4 -> fable, not haiku)', () => {
    const r = applyHopExclusions(bagOn('claude-opus-5-5'), [{ worker: 'claude', model: 'claude-opus-5-5' }], deps(),
      { tier: 'quick_lookup', score: 1 }, { prefer: 'strong', effortScore: 4 });
    assert.equal(r.head?.model, 'claude-fable-5-2');
  });
  it('i: distance is to the NEAREST edge of a band (held 5: the [1,3] band at 2 beats the [2,2] band at 3)', () => {
    const d = custom(['m-ex', 'm-narrow', 'm-wide'], { 'm-ex': [4, 4], 'm-narrow': [2, 2], 'm-wide': [1, 3] }, 'm-ex');
    assert.equal(replaced('m-ex', d, 5), 'm-wide');
  });
  it('j: a band that contains the wanted score is distance 0 (midpoint 3.5 inside [2,5] beats a [3,3] band at 0.5)', () => {
    const d = custom(['m-ex', 'm-near', 'm-cover'], { 'm-ex': [3, 4], 'm-near': [3, 3], 'm-cover': [2, 5] }, 'm-ex');
    assert.equal(replaced('m-ex', d), 'm-cover');
  });
  it('l: the next candidate in pool order is not the nearest level (held 1, pool order puts the [5,5] model before the [2,2] one)', () => {
    const d = custom(['m-ex', 'm-top', 'm-low'], { 'm-ex': [1, 1], 'm-top': [5, 5], 'm-low': [2, 2] }, 'm-ex');
    assert.equal(replaced('m-ex', d, 1), 'm-low');
  });
  it('k: a candidate with no band never wins while a banded one survives, whatever the pool order', () => {
    const d = custom(['m-ex', 'm-nobands', 'm-banded'], { 'm-ex': [3, 4], 'm-banded': [1, 1] }, 'm-ex');
    assert.equal(replaced('m-ex', d, 4), 'm-banded');
  });
});

describe('effortScore rides the brain carry', () => {
  const routed: RouteTurnResult = {
    tier: 'standard', score: 3, chosen: { worker: 'claude' }, chain: [{ worker: 'claude' }],
    hops: [{ worker: 'claude', model: 'claude-opus-5-5' }], effortScore: 4, outcome: 'routed', reason: 'x',
  };
  it('f: carry -> serialize -> parse -> result keeps effortScore 4', () => {
    const c = carryFromRouteTurnResult(routed, undefined)!;
    assert.equal(c.effortScore, 4);
    const back = parseBrainCarry(JSON.parse(serializeBrainCarry(c)))!;
    assert.equal(back.effortScore, 4);
    assert.equal(routeTurnResultFromCarry(back).effortScore, 4);
  });
  it('f: an invalid effortScore is dropped, the carry is kept', () => {
    const base = JSON.parse(serializeBrainCarry(carryFromRouteTurnResult(routed, undefined)!));
    for (const bad of [9, 'x', 2.5, 0]) {
      const got = parseBrainCarry({ ...base, effortScore: bad });
      assert.ok(got, 'carry not rejected for ' + String(bad));
      assert.equal(got.effortScore, undefined);
      assert.equal('effortScore' in got, false);
    }
  });
  it('f: a carry without effortScore serializes byte-identically to before', () => {
    const { effortScore: _drop, ...noScore } = routed;
    const c = carryFromRouteTurnResult(noScore, undefined)!;
    const want: BrainCarry = { v: 1, tier: 'standard', score: 3, chain: ['claude'], hops: [{ worker: 'claude', model: 'claude-opus-5-5' }] };
    assert.equal(serializeBrainCarry(c), JSON.stringify(want));
    assert.equal(routeTurnResultFromCarry(c).effortScore, undefined);
  });
});

describe('applyRetryExclusions passes the effort score through (live-shaped, files under PA_HOME)', () => {
  const written: string[] = [];
  afterEach(() => { for (const f of written.splice(0)) rmSync(f, { force: true }); });
  it('g: the same exclusion replaces differently with and without the held score', () => {
    const cat = modelCatalogPath(); const cap = modelCapabilitiesPath();
    writeFileSync(cat, JSON.stringify(catalog())); written.push(cat);
    writeFileSync(cap, JSON.stringify(overlay(true))); written.push(cap);
    const bag = bagOn('claude-sonnet-5-5');
    const ex = [{ worker: 'claude', model: 'claude-sonnet-5-5' }];
    // Held effort 5: fable. Without it the excluded sonnet's own midpoint (2) ties haiku/opus -> opus.
    assert.equal(applyRetryExclusions(bag, ex, 5).head?.model, 'claude-fable-5-2');
    assert.equal(applyRetryExclusions(bag, ex).head?.model, 'claude-opus-5-5');
  });
});
