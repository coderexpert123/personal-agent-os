// Resolution seam unit tests (SPEC 2026-10-29 §1 WP1, R0-R4).
// Pure: deps are constructed as literals; NO real spawns, NO IO beyond the
// one loadModelResolutionDeps(temp-home) end-to-end read.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveHopModel, loadModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import { modelTag } from '../src/lib/model-concurrency.js';
import { paidModelBenchTag } from '../src/lib/availability-store.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import type { ModelCatalogFile } from '../src/lib/model-catalog.js';
import type { ModelCapabilitiesFile } from '../src/lib/model-capabilities.js';
import type { ModelPrefs } from '../src/model-prefs.js';

const EMPTY_PREFS: ModelPrefs = { cli: {}, model: {} };

function zclaudeCatalog(): ModelCatalogFile {
  return {
    version: 1,
    generatedAt: '2026-10-29T00:00:00Z',
    workers: {
      zclaude: {
        live: ['glm-5.3', 'glm-5.3[1m]', 'glm-5.3-flash'],
        source: 'spec-fixture',
        probed: true,
        default: 'glm-5.3',
        aliases: ['glm-5.3[1m]'],
      },
    },
    deprecated: {},
  };
}

function agyCatalog(): ModelCatalogFile {
  return {
    version: 1,
    generatedAt: '2026-10-29T00:00:00Z',
    workers: {
      agy: {
        live: ['gemini-3.8-flash-high', 'gemini-3.8-flash-low'],
        source: 'spec-fixture',
        probed: true,
        default: 'gemini-3.8-flash-high',
        aliases: [],
      },
    },
    deprecated: {},
  };
}

const zclaudeDeps: ModelResolutionDeps = { catalog: zclaudeCatalog(), prefs: EMPTY_PREFS, runtime: null };
const agyDeps: ModelResolutionDeps = { catalog: agyCatalog(), prefs: EMPTY_PREFS, runtime: null };

// ---------------------------------------------------------------------------

describe('resolveHopModel — R0 (fail-open floor)', () => {
  it('a worker with no catalog entry resolves to none (source none, not allDisabled)', () => {
    const r = resolveHopModel('not-a-worker', { tier: 'quick_lookup', score: 2 }, zclaudeDeps);
    assert.equal(r.model, undefined);
    assert.deepEqual(r.candidates, []);
    assert.equal(r.source, 'none');
    assert.equal(r.allDisabled, false);
  });

  it('a null catalog resolves to none', () => {
    const deps: ModelResolutionDeps = { catalog: null, prefs: EMPTY_PREFS, runtime: null };
    const r = resolveHopModel('zclaude', undefined, deps);
    assert.equal(r.model, undefined);
    assert.equal(r.source, 'none');
    assert.equal(r.allDisabled, false);
  });
});

describe('resolveHopModel — R1 (candidate pool: prefs filter + alias tail-demotion)', () => {
  it('prefs-disabled models drop out of the candidate pool', () => {
    const prefs: ModelPrefs = { cli: {}, model: { 'zclaude/glm-5.3': false, 'zclaude/glm-5.3[1m]': false } };
    const deps: ModelResolutionDeps = { catalog: zclaudeCatalog(), prefs, runtime: null };
    const r = resolveHopModel('zclaude', { tier: 'quick_lookup', score: 2 }, deps);
    assert.equal(r.allDisabled, false);
    assert.ok(!r.candidates.includes('glm-5.3'), 'disabled live model excluded');
    assert.ok(!r.candidates.includes('glm-5.3[1m]'), 'disabled alias excluded');
    assert.deepEqual(r.candidates, ['glm-5.3-flash'], 'only the enabled model remains');
  });

  it('with all enabled, aliases are stable-partitioned to the tail of the pool', () => {
    const r = resolveHopModel('zclaude', { tier: 'quick_lookup', score: 2 }, zclaudeDeps);
    assert.deepEqual(r.candidates, ['glm-5.3', 'glm-5.3-flash', 'glm-5.3[1m]'], 'glm-5.3[1m] demoted to the tail');
  });
});

describe('resolveHopModel — R2 (all-disabled)', () => {
  it('every live model disabled => allDisabled, no model, source none', () => {
    const prefs: ModelPrefs = {
      cli: {},
      model: {
        'zclaude/glm-5.3': false,
        'zclaude/glm-5.3[1m]': false,
        'zclaude/glm-5.3-flash': false,
      },
    };
    const deps: ModelResolutionDeps = { catalog: zclaudeCatalog(), prefs, runtime: null };
    const r = resolveHopModel('zclaude', { tier: 'quick_lookup', score: 2 }, deps);
    assert.equal(r.allDisabled, true);
    assert.equal(r.model, undefined);
    assert.equal(r.source, 'none');
    assert.deepEqual(r.candidates, []);
  });
});

describe('resolveHopModel — R3 (tier rule)', () => {
  it('zclaude speed tier (score 2) -> glm-5.3-flash', () => {
    const r = resolveHopModel('zclaude', { tier: 'quick_lookup', score: 2 }, zclaudeDeps);
    assert.equal(r.model, 'glm-5.3-flash');
    assert.equal(r.source, 'tier-rule');
  });

  it('zclaude deep tier (score 5) -> glm-5.3', () => {
    const r = resolveHopModel('zclaude', { tier: 'rich_toolchain', score: 5 }, zclaudeDeps);
    assert.equal(r.model, 'glm-5.3');
    assert.equal(r.source, 'tier-rule');
  });

  it('zclaude mid tier (score 3) -> catalog default glm-5.3', () => {
    const r = resolveHopModel('zclaude', { tier: 'standard', score: 3 }, zclaudeDeps);
    assert.equal(r.model, 'glm-5.3');
    assert.equal(r.source, 'catalog-default');
  });

  it('needs undefined -> catalog default (R3 default arm)', () => {
    const r = resolveHopModel('zclaude', undefined, zclaudeDeps);
    assert.equal(r.model, 'glm-5.3');
    assert.equal(r.source, 'catalog-default');
  });

  it('agy speed tier (score 2) -> gemini-3.8-flash-low', () => {
    const r = resolveHopModel('agy', { tier: 'quick_lookup', score: 2 }, agyDeps);
    assert.equal(r.model, 'gemini-3.8-flash-low');
    assert.equal(r.source, 'tier-rule');
  });

  it('agy deep tier (score 5) -> gemini-3.8-flash-high', () => {
    const r = resolveHopModel('agy', { tier: 'rich_toolchain', score: 5 }, agyDeps);
    assert.equal(r.model, 'gemini-3.8-flash-high');
    assert.equal(r.source, 'tier-rule');
  });
});

describe('resolveHopModel — R3 default arm edge cases', () => {
  it('a disabled catalog default is never returned at score 3 (falls to candidates[0])', () => {
    const prefs: ModelPrefs = { cli: {}, model: { 'zclaude/glm-5.3': false } };
    const deps: ModelResolutionDeps = { catalog: zclaudeCatalog(), prefs, runtime: null };
    const r = resolveHopModel('zclaude', { tier: 'standard', score: 3 }, deps);
    assert.equal(r.model, 'glm-5.3-flash', 'disabled default excluded; first candidate wins');
    assert.equal(r.source, 'candidates-first');
  });
});

describe('resolveHopModel — R4 (safety)', () => {
  it('chosen model is always a member of candidates (every arm)', () => {
    for (const score of [2, 3, 5] as const) {
      const r = resolveHopModel('zclaude', { tier: 'standard', score }, zclaudeDeps);
      assert.ok(r.model, `expected a model at score ${score}`);
      assert.ok(r.candidates.includes(r.model!), `chosen ${r.model} must be in candidates`);
    }
  });
});

describe('loadModelResolutionDeps — end-to-end read (temp PA_HOME)', () => {
  let home = '';
  before(() => { home = mkdtempSync(join(tmpdir(), 'mr-res-')); });
  after(() => { rmSync(home, { recursive: true, force: true }); });

  it('absent catalog file => null catalog, empty prefs => null runtime => R0', () => {
    const deps = loadModelResolutionDeps(home);
    assert.equal(deps.catalog, null);
    assert.deepEqual(deps.prefs, { cli: {}, model: {} });
    assert.equal(deps.runtime, null);
    const r = resolveHopModel('zclaude', undefined, deps);
    assert.equal(r.source, 'none');
    assert.equal(r.allDisabled, false);
    assert.equal(r.model, undefined);
  });

  it('present catalog file resolves the seam end-to-end', () => {
    writeFileSync(join(home, 'model-catalog.json'), JSON.stringify(zclaudeCatalog()));
    const deps = loadModelResolutionDeps(home);
    assert.deepEqual(deps.catalog?.workers.zclaude.live, ['glm-5.3', 'glm-5.3[1m]', 'glm-5.3-flash']);
    const r = resolveHopModel('zclaude', { tier: 'quick_lookup', score: 2 }, deps);
    assert.equal(r.model, 'glm-5.3-flash', 'speed tier picks the fast variant from the loaded catalog');
  });
});

// ---------------------------------------------------------------------------
// Verifier-finding gap tests (2026-10-29 WP1.5): the runtime-overlay REPLACE
// precedence, the two R3 fallback arms, and the R4 never-throws contract.

/** Shipped seed facts this block relies on (profiles-shipped.ts): glm-5.3 and
 *  glm-5.3[1m] are {reasoning .8, agentic .8, speed .5}/medium; glm-5.3-flash
 *  is {agentic .8, tool_use .7, speed 1}/fast. Candidate pool order with empty
 *  prefs: ['glm-5.3', 'glm-5.3-flash', 'glm-5.3[1m]'] (alias demoted). */

function overlay(models: Record<string, ModelCapabilitiesFile['models'][string]>): ModelCapabilitiesFile {
  return { version: 1, models };
}

describe('resolveHopModel — runtime overlay is a per-model REPLACE (verifier finding 2)', () => {
  it('overriding ONE id replaces that id entirely; other ids fall through to shipped profiles', () => {
    // The replacement carries NO speed and slow latency: under MERGE semantics
    // the shipped speed:1 would survive and glm-5.3-flash would still win at
    // score 2 — this assertion therefore discriminates REPLACE from MERGE.
    const runtime = overlay({
      'glm-5.3-flash': {
        aliases: [], strengths: { reasoning: 0.9 }, latency: 'slow',
        quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29',
      },
    });
    const deps: ModelResolutionDeps = { catalog: zclaudeCatalog(), prefs: EMPTY_PREFS, runtime };
    const fast = resolveHopModel('zclaude', { tier: 'quick_lookup', score: 2 }, deps);
    assert.equal(fast.model, 'glm-5.3', 'the overlaid id lost its shipped speed => no fast candidate => candidates[0]');
    assert.equal(fast.source, 'tier-rule');
    const deep = resolveHopModel('zclaude', { tier: 'rich_toolchain', score: 5 }, deps);
    assert.equal(deep.model, 'glm-5.3', 'a NON-overlaid id still resolves via its shipped profile (reasoning .8)');
    assert.equal(deep.source, 'tier-rule');
  });
});

describe('resolveHopModel — R3 fallback arms (verifier finding 3)', () => {
  it('score<=2 with NO fast candidate in the pool => candidates[0]', () => {
    const runtime = overlay({
      'glm-5.3': {
        aliases: [], strengths: { reasoning: 0.5 }, latency: 'slow',
        quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29',
      },
      'glm-5.3[1m]': {
        aliases: [], strengths: { reasoning: 0.5 }, latency: 'slow',
        quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29',
      },
      'glm-5.3-flash': {
        aliases: [], strengths: { reasoning: 0.5 }, latency: 'medium',
        quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29',
      },
    });
    const deps: ModelResolutionDeps = { catalog: zclaudeCatalog(), prefs: EMPTY_PREFS, runtime };
    const r = resolveHopModel('zclaude', { tier: 'quick_lookup', score: 2 }, deps);
    assert.equal(r.model, 'glm-5.3', 'no profile is fast => pool-order head');
    assert.equal(r.source, 'tier-rule');
  });

  it('score>=4 with an ALL-speed-only pool => the two-step fallback chain lands on candidates[0]', () => {
    const speedOnly = (): ModelCapabilitiesFile['models'][string] => ({
      aliases: [], strengths: { speed: 1 }, latency: 'fast',
      quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29',
    });
    const runtime = overlay({
      'glm-5.3': speedOnly(),
      'glm-5.3[1m]': speedOnly(),
      'glm-5.3-flash': speedOnly(),
    });
    const deps: ModelResolutionDeps = { catalog: zclaudeCatalog(), prefs: EMPTY_PREFS, runtime };
    const r = resolveHopModel('zclaude', { tier: 'deep_reasoning', score: 5 }, deps);
    assert.equal(r.model, 'glm-5.3', 'step 1 (strong AND not speed-only) and step 2 (not speed-only) both empty => candidates[0]');
    assert.equal(r.source, 'tier-rule');
  });
});

describe('resolveHopModel — R4 never throws on malformed/partial deps (verifier finding 3d)', () => {
  const R0 = { model: undefined, candidates: [], source: 'none', allDisabled: false };

  it('deps entirely undefined => R0', () => {
    const r = resolveHopModel('zclaude', { tier: 'standard', score: 3 }, undefined as unknown as ModelResolutionDeps);
    assert.deepEqual(r, R0);
  });

  it('prefs null (throws inside R1) => caught => R0', () => {
    const deps = { catalog: zclaudeCatalog(), prefs: null, runtime: null } as unknown as ModelResolutionDeps;
    const r = resolveHopModel('zclaude', { tier: 'standard', score: 3 }, deps);
    assert.deepEqual(r, R0);
  });

  it('catalog entry whose live is not an array (throws inside R1) => caught => R0', () => {
    const bad: ModelCatalogFile = {
      version: 1,
      generatedAt: '2026-10-29T00:00:00Z',
      workers: {
        zclaude: { live: 42 as unknown as string[], source: 'broken', probed: true, default: 'glm-5.3' },
      },
      deprecated: {},
    };
    const deps: ModelResolutionDeps = { catalog: bad, prefs: EMPTY_PREFS, runtime: null };
    const r = resolveHopModel('zclaude', { tier: 'standard', score: 3 }, deps);
    assert.deepEqual(r, R0);
  });
});

// ---------------------------------------------------------------------------
// Bench-aware candidate pool (devin quota hotfix, operator-directed
// 2026-11-12): resolveHopModel must DROP candidates whose CLI carries an
// ACTIVE rate-limit bench (cli-level bench drops the whole pool; a model
// bench drops that model only). Fail-open: deps without `benches` (or empty
// sets) behave byte-identically to before. R3's cost-aware ordering is
// applied AFTER the drop and stays intact.

function benchDeps(benches: { cli: Set<string>; models: Set<string> } | undefined): ModelResolutionDeps {
  return { catalog: devinBenchCatalog(), prefs: EMPTY_PREFS, runtime: devinBenchOverlay(), ...(benches ? { benches } : {}) };
}

function devinBenchCatalog(): ModelCatalogFile {
  return {
    version: 1,
    generatedAt: '2026-11-12T00:00:00Z',
    workers: {
      devin: {
        live: ['swe-2-flash-medium', 'claude-fable-5-2-high'],
        source: 'spec-fixture',
        probed: true,
        default: 'claude-fable-5-2-high',
        aliases: [],
        details: {
          'swe-2-flash-medium': { label: 'SWE-2 Flash Medium', family: 'SWE-2 Flash', free: true },
          'claude-fable-5-2-high': { label: 'Claude Fable 5.2 High', family: 'Claude Fable 5.2', free: false },
        },
      },
    },
    deprecated: {},
  };
}

function devinBenchOverlay(): ModelCapabilitiesFile {
  return {
    version: 1,
    models: {
      'swe-2-flash-medium': { strengths: { speed: 1, agentic: 0.5 }, latency: 'fast', cost: { kind: 'per_token', inputPerM: 0, outputPerM: 0 } },
      'claude-fable-5-2-high': { strengths: { reasoning: 0.9, agentic: 0.9 }, latency: 'slow', cost: { kind: 'per_token', inputPerM: 10, outputPerM: 50 } },
    },
  } as unknown as ModelCapabilitiesFile;
}

describe('resolveHopModel — bench-aware candidate pool', () => {
  it('MB1: a cli-level bench drops the WHOLE pool (allDisabled semantics: worker ineligible)', () => {
    const r = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, benchDeps({ cli: new Set(['devin']), models: new Set() }));
    assert.deepEqual(r.candidates, []);
    assert.equal(r.model, undefined);
    assert.equal(r.allDisabled, true, 'an empty pool after the bench drop makes the worker ineligible');
    assert.equal(r.source, 'none');
  });

  it('MB2: a model-level bench drops ONLY that model; the R3 cost-aware pick survives on the rest', () => {
    // No bench: score 5 (strong) picks the paid fable despite cost (only strong candidate);
    // score 2 (fast) picks free swe.
    const none = benchDeps(undefined);
    assert.equal(resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, none).model, 'claude-fable-5-2-high');
    assert.equal(resolveHopModel('devin', { tier: 'quick_lookup', score: 2 }, none).model, 'swe-2-flash-medium');
    // Bench the paid model: strong turns fall to the remaining candidate, fast turns unaffected.
    const benched = benchDeps({ cli: new Set(), models: new Set(['devin-claude-fable-5-2-high']) });
    assert.equal(resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, benched).model, 'swe-2-flash-medium');
    assert.equal(resolveHopModel('devin', { tier: 'quick_lookup', score: 2 }, benched).model, 'swe-2-flash-medium');
    // Bench the FREE model instead: strong turns keep the paid pick (drop is per-model, not cascade).
    const freeBenched = benchDeps({ cli: new Set(), models: new Set(['devin-swe-2-flash-medium']) });
    assert.equal(resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, freeBenched).model, 'claude-fable-5-2-high');
  });

  it('MB2b: the paid-pool bench drops paid rows but never Free rows', () => {
    const deps = benchDeps({ cli: new Set(), models: new Set(['devin-__paid__']) });
    assert.equal(resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, deps).model, 'swe-2-flash-medium');
    assert.deepEqual(resolveHopModel('devin', { tier: 'quick_lookup', score: 2 }, deps).candidates, ['swe-2-flash-medium']);
    assert.equal(deps.catalog!.workers.devin!.details!['swe-2-flash-medium']!.free, true, 'fixture keeps a positive Free row');
    assert.equal(deps.catalog!.workers.devin!.details!['claude-fable-5-2-high']!.free, false, 'fixture keeps a positive paid row');
  });

  it('MB3: an empty/unreadable benches seam (deps without benches) behaves byte-identically to today', () => {
    const a = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, benchDeps(undefined));
    const b = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, benchDeps({ cli: new Set(), models: new Set() }));
    assert.deepEqual(b, a, 'empty bench sets filter nothing');
  });

  it('MB4: an all-benched pool empties => the R2 ineligible return, never a benched pick', () => {
    const r = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, benchDeps({ cli: new Set(), models: new Set(['devin-swe-2-flash-medium', 'devin-claude-fable-5-2-high']) }));
    assert.deepEqual(r.candidates, []);
    assert.equal(r.allDisabled, true);
  });

  it('MB5: a free-pool bench drops positively-free rows and keeps paid rows dispatchable (2026-12-20)', () => {
    const deps = benchDeps({ cli: new Set(), models: new Set(['devin-__free__']) });
    const r = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, deps);
    assert.deepEqual(r.candidates, ['claude-fable-5-2-high'], 'the paid row survives, the free row drops');
    assert.equal(r.model, 'claude-fable-5-2-high');
    assert.equal(r.allDisabled, false);
    // Mirror of MB2's shape: the same fixture with the PAID pool benched keeps
    // the free row — the two pool benches never overlap.
    const paid = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, benchDeps({ cli: new Set(), models: new Set(['devin-__paid__']) }));
    assert.deepEqual(paid.candidates, ['swe-2-flash-medium']);
  });

  it('MB6: an all-free pool under a free-pool bench empties => the R2 ineligible return', () => {
    // Only the free row is enabled (prefs gate the paid row out): the
    // free-pool bench empties the pool, so the worker is ineligible for new
    // routing instead of re-picking a spent free lane.
    const prefs: ModelPrefs = { cli: {}, model: { 'devin/claude-fable-5-2-high': false } };
    const deps: ModelResolutionDeps = {
      catalog: devinBenchCatalog(),
      prefs,
      runtime: devinBenchOverlay(),
      benches: { cli: new Set(), models: new Set(['devin-__free__']) },
    };
    const r = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, deps);
    assert.deepEqual(r.candidates, []);
    assert.equal(r.allDisabled, true);
  });
});

describe('loadModelResolutionDeps — wires the bench seam (end-to-end)', () => {
  it('an active rate-limit-state bench reaches resolveHopModel through the loaded deps', () => {
    const home = mkdtempSync(join(tmpdir(), 'mr-res-bench-'));
    try {
      writeFileSync(join(home, 'model-catalog.json'), JSON.stringify(devinBenchCatalog()));
      const until = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
      writeFileSync(join(home, 'rate-limit-state.json'), JSON.stringify({
        devin: { cooldown_until: until, last_event: until, reason: '[account-exhausted] devin-text', classification: 'account-exhausted' },
        'devin::claude-fable-5-2-high': { cooldown_until: until, last_event: until, reason: '[account-exhausted] devin-text', classification: 'account-exhausted' },
      }));
      const deps = loadModelResolutionDeps(home);
      assert.ok(deps.benches, 'the loaded deps carry the bench snapshot');
      assert.ok(deps.benches!.cli.has('devin'));
      const r = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, deps);
      assert.deepEqual(r.candidates, [], 'cli bench drops the whole pool through the real read path');
      // And a model-only bench drops just that model.
      writeFileSync(join(home, 'rate-limit-state.json'), JSON.stringify({
        'devin::claude-fable-5-2-high': { cooldown_until: until, last_event: until, reason: 'x', classification: 'account-exhausted' },
      }));
      const deps2 = loadModelResolutionDeps(home);
      const r2 = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, deps2);
      assert.deepEqual(r2.candidates, ['swe-2-flash-medium']);
      assert.equal(r2.model, 'swe-2-flash-medium');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a free-model pool bench reaches resolveHopModel and drops only the free rows (2026-12-20)', () => {
    const home = mkdtempSync(join(tmpdir(), 'mr-res-free-bench-'));
    try {
      writeFileSync(join(home, 'model-catalog.json'), JSON.stringify(devinBenchCatalog()));
      const until = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
      // The recordRateLimit free-pool shape: devin::__free__ (+ the claimed
      // model), no bare devin key — paid rows stay dispatchable.
      writeFileSync(join(home, 'rate-limit-state.json'), JSON.stringify({
        'devin::__free__': { cooldown_until: until, last_event: until, reason: '[free-tier-exhausted] devin-text', classification: 'free-tier-exhausted' },
        'devin::swe-2-flash-medium': { cooldown_until: until, last_event: until, reason: '[free-tier-exhausted] devin-text', classification: 'free-tier-exhausted' },
      }));
      const deps = loadModelResolutionDeps(home);
      assert.ok(deps.benches!.models.has('devin-__free__'), 'peekActiveBenches derives the free-pool tag from the :: key');
      assert.equal(deps.benches!.cli.has('devin'), false, 'no cli-wide bench');
      const r = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, deps);
      assert.deepEqual(r.candidates, ['claude-fable-5-2-high'], 'the paid row survives through the real read path');
      assert.equal(r.model, 'claude-fable-5-2-high');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('loadModelResolutionDeps — a spent paid plan window rests the paid models (end-to-end)', () => {
  const HOUR = 60 * 60 * 1000;
  const iso = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();
  const paidWeekly = (over: Record<string, unknown> = {}) => ({
    minutes: 10080, label: 'Pro weekly', usedPct: 100, resetsAt: iso(3 * 24 * HOUR), scope: 'paid', ...over,
  });
  const quotaFile = (windows: unknown[], over: Record<string, unknown> = {}) => ({
    schemaVersion: 1, worker: 'devin', at: iso(-5 * 60 * 1000), source: 'provider-api',
    windows, headroom: 'unknown', confidence: 'measured', ...over,
  });
  const withHome = (setup: (home: string) => void, check: (home: string) => void): void => {
    const home = mkdtempSync(join(tmpdir(), 'mr-res-spent-'));
    try {
      writeFileSync(join(home, 'model-catalog.json'), JSON.stringify(devinBenchCatalog()));
      mkdirSync(join(home, 'quota-state'), { recursive: true });
      setup(home);
      check(home);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };
  const put = (home: string, name: string, body: unknown): void =>
    writeFileSync(join(home, 'quota-state', name), typeof body === 'string' ? body : JSON.stringify(body));
  const resolveDeep = (home: string) => {
    const deps = loadModelResolutionDeps(home);
    return { deps, r: resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, deps) };
  };

  it('a fresh spent paid weekly window drops the paid models but leaves a free one', () => {
    withHome(
      (home) => put(home, 'devin.json', quotaFile([paidWeekly(), { minutes: 0, label: 'Daily', usedPct: 0, resetsAt: iso(5 * HOUR) }])),
      (home) => {
        const { deps, r } = resolveDeep(home);
        assert.ok(deps.benches!.models.has(paidModelBenchTag('devin')), 'the paid-pool tag is benched');
        assert.equal(deps.benches!.cli.has('devin'), false, 'the worker itself is not benched');
        assert.deepEqual(r.candidates, ['swe-2-flash-medium']);
        assert.equal(r.model, 'swe-2-flash-medium');
      },
    );
  });

  it('adds the paid tag next to a live rate-limit bench and keeps that bench', () => {
    withHome(
      (home) => {
        put(home, 'devin.json', quotaFile([paidWeekly()]));
        const until = iso(4 * HOUR);
        writeFileSync(join(home, 'rate-limit-state.json'), JSON.stringify({
          'devin::swe-2-flash-medium': { cooldown_until: until, last_event: until, reason: 'x', classification: 'account-exhausted' },
        }));
      },
      (home) => {
        const { deps, r } = resolveDeep(home);
        assert.ok(deps.benches!.models.has(paidModelBenchTag('devin')));
        assert.ok(deps.benches!.models.has(modelTag('devin', 'swe-2-flash-medium')), 'the live bench survives');
        assert.deepEqual(r.candidates, []);
      },
    );
  });

  it('adds nothing for a stale file, 99 percent, a null or past reset, or a spent window that is not paid', () => {
    const cases: Array<[string, unknown]> = [
      ['stale', quotaFile([paidWeekly()], { at: iso(-61 * 60 * 1000 - 1000) })],
      ['99 percent', quotaFile([paidWeekly({ usedPct: 99 })])],
      ['null reset', quotaFile([paidWeekly({ resetsAt: null })])],
      ['past reset', quotaFile([paidWeekly({ resetsAt: iso(-HOUR) })])],
      ['unparseable reset', quotaFile([paidWeekly({ resetsAt: 'soon' })])],
      ['not paid scope', quotaFile([paidWeekly({ scope: undefined })])],
      ['wrong schema', quotaFile([paidWeekly()], { schemaVersion: 2 })],
      ['bad source', quotaFile([paidWeekly()], { source: 'guess' })],
    ];
    for (const [label, body] of cases) {
      withHome(
        (home) => put(home, 'devin.json', body),
        (home) => {
          const { deps, r } = resolveDeep(home);
          assert.equal(deps.benches!.models.has(paidModelBenchTag('devin')), false, label);
          assert.deepEqual(r.candidates, ['swe-2-flash-medium', 'claude-fable-5-2-high'], label);
        },
      );
    }
  });

  it('a corrupt quota file beside a live rate-limit bench keeps that bench; a missing rate-limit file keeps the quota part', () => {
    withHome(
      (home) => {
        put(home, 'broken.json', '{not json');
        const until = iso(4 * HOUR);
        writeFileSync(join(home, 'rate-limit-state.json'), JSON.stringify({
          'devin::claude-fable-5-2-high': { cooldown_until: until, last_event: until, reason: 'x', classification: 'account-exhausted' },
        }));
      },
      (home) => {
        const { deps } = resolveDeep(home);
        assert.ok(deps.benches!.models.has(modelTag('devin', 'claude-fable-5-2-high')));
        assert.equal(deps.benches!.models.has(paidModelBenchTag('devin')), false);
      },
    );
    withHome(
      (home) => put(home, 'devin.json', quotaFile([paidWeekly()])),
      (home) => {
        const { deps } = resolveDeep(home);
        assert.ok(deps.benches!.models.has(paidModelBenchTag('devin')), 'no rate-limit-state.json');
      },
    );
  });
});

// ---------------------------------------------------------------------------
// Score-band rule (2026-12-14): overlay scoreBand picks the model per effort score.

type Prof = ModelCapabilitiesFile['models'][string];
function bandProf(over: Partial<Prof>): Prof {
  return {
    aliases: [], strengths: { reasoning: 0.9 }, latency: 'medium', quotaBurn: 'light',
    cost: { kind: 'flat', basis: 'subscription' }, asOf: '2026-12-14', ...over,
  };
}
function claudeCatalog(): ModelCatalogFile {
  return {
    version: 1, generatedAt: '2026-12-14T00:00:00Z',
    workers: { claude: { live: ['m-opus', 'm-fable', 'm-sonnet', 'm-haiku'], source: 'spec-fixture', probed: true, default: 'm-opus', aliases: [] } },
    deprecated: {},
  };
}
function bandOverlay(bands: Record<string, unknown>): ModelCapabilitiesFile {
  const mk = (id: string, extra: Partial<Prof>): Prof => bandProf({ ...extra, ...(id in bands ? { scoreBand: bands[id] as never } : {}) });
  return { version: 1, models: {
    'm-opus': mk('m-opus', {}),
    'm-fable': mk('m-fable', { strengths: { reasoning: 0.95 } }),
    'm-sonnet': mk('m-sonnet', {}),
    'm-haiku': mk('m-haiku', { latency: 'fast', strengths: { speed: 1 } }),
  } };
}
const GOOD_BANDS = { 'm-haiku': [1, 1], 'm-sonnet': [2, 2], 'm-opus': [3, 4], 'm-fable': [5, 5] };
const needsAt = (score: 1 | 2 | 3 | 4 | 5) => ({ tier: 'quick_lookup' as const, score });
const bandDeps = (bands: Record<string, unknown>, prefs: ModelPrefs = EMPTY_PREFS): ModelResolutionDeps =>
  ({ catalog: claudeCatalog(), prefs, runtime: bandOverlay(bands) });

describe('resolveHopModel — R3 score band', () => {
  it('a: bands haiku[1,1] sonnet[2,2] opus[3,4] fable[5,5] map scores 1..5', () => {
    const got = ([1, 2, 3, 4, 5] as const).map((s) => resolveHopModel('claude', needsAt(s), bandDeps(GOOD_BANDS)).model);
    assert.deepEqual(got, ['m-haiku', 'm-sonnet', 'm-opus', 'm-opus', 'm-fable']);
    assert.equal(resolveHopModel('claude', needsAt(2), bandDeps(GOOD_BANDS)).source, 'tier-rule');
  });

  it('b: effortScore overrides needs.score', () => {
    const r = resolveHopModel('claude', needsAt(1), bandDeps(GOOD_BANDS), 4);
    assert.equal(r.model, 'm-opus');
  });

  it('c: no bands anywhere keeps the pre-band rules', () => {
    const deps = bandDeps({});
    assert.equal(resolveHopModel('claude', needsAt(1), deps).model, 'm-haiku', 'fast model');
    assert.equal(resolveHopModel('claude', needsAt(3), deps).model, 'm-opus', 'catalog default');
    assert.equal(resolveHopModel('claude', needsAt(5), deps).model, 'm-opus', 'first strong in pool order');
  });

  it('d: a prefs-disabled banded model leaves the pool and the old rule applies', () => {
    const prefs: ModelPrefs = { cli: {}, model: { 'claude/m-haiku': false } };
    const r = resolveHopModel('claude', needsAt(1), bandDeps(GOOD_BANDS, prefs));
    assert.ok(!r.candidates.includes('m-haiku'));
    // No exact band left for score 1: the nearest level (sonnet, level 2) wins, not candidates[0].
    assert.equal(r.model, 'm-sonnet');
    assert.equal(r.source, 'tier-rule');
  });

  it('g: nearest level when the exact level is unavailable (disabled / benched), ties go higher', () => {
    const off = (id: string): ModelPrefs => ({ cli: {}, model: { [`claude/${id}`]: false } });
    assert.equal(resolveHopModel('claude', needsAt(1), bandDeps(GOOD_BANDS, off('m-haiku'))).model, 'm-sonnet');
    // sonnet gone, score 2: haiku and opus both at distance 1 -> the higher band (opus).
    assert.equal(resolveHopModel('claude', needsAt(2), bandDeps(GOOD_BANDS, off('m-sonnet'))).model, 'm-opus');
    // fable disabled, score 5 -> opus (distance 1).
    assert.equal(resolveHopModel('claude', needsAt(5), bandDeps(GOOD_BANDS, off('m-fable'))).model, 'm-opus');
    // fable benched (model tag), score 5 -> opus.
    const benched: ModelResolutionDeps = {
      ...bandDeps(GOOD_BANDS),
      benches: { cli: new Set(), models: new Set([modelTag('claude', 'm-fable')]) },
    };
    assert.equal(resolveHopModel('claude', needsAt(5), benched).model, 'm-opus');
    // held effort feeds the same rule.
    assert.equal(resolveHopModel('claude', needsAt(3), bandDeps(GOOD_BANDS, off('m-fable')), 5).model, 'm-opus');
  });

  it('h: no bands anywhere stays byte-identical for scores 1, 3, 5 (regression guard)', () => {
    const deps = bandDeps({});
    const got = ([1, 3, 5] as const).map((s) => { const r = resolveHopModel('claude', needsAt(s), deps); return [r.model, r.source]; });
    assert.deepEqual(got, [['m-haiku', 'tier-rule'], ['m-opus', 'catalog-default'], ['m-opus', 'tier-rule']]);
  });

  it('e: two banded candidates for one score: cheaper per-token wins; equal flat keeps pool order', () => {
    const cheap = { ...GOOD_BANDS, 'm-sonnet': [5, 5] };
    const overlayModels = bandOverlay(cheap);
    overlayModels.models['m-fable'] = { ...overlayModels.models['m-fable'], cost: { kind: 'per-token', inputPerM: 10, outputPerM: 50 } };
    overlayModels.models['m-sonnet'] = { ...overlayModels.models['m-sonnet'], cost: { kind: 'per-token', inputPerM: 3, outputPerM: 15 } };
    const priced: ModelResolutionDeps = { catalog: claudeCatalog(), prefs: EMPTY_PREFS, runtime: overlayModels };
    assert.equal(resolveHopModel('claude', needsAt(5), priced).model, 'm-sonnet', 'cheaper per-token wins');
    const flat = bandDeps({ ...GOOD_BANDS, 'm-sonnet': [5, 5] });
    assert.equal(resolveHopModel('claude', needsAt(5), flat).model, 'm-fable', 'equal flat cost: pool order (fable before sonnet)');
  });

  it('f: malformed bands are ignored without throwing', () => {
    for (const bad of [[3], [4, 2], 'x', [1, 'a'], [Number.NaN, 5]]) {
      const deps = bandDeps({ 'm-haiku': bad });
      const r = resolveHopModel('claude', needsAt(1), deps);
      assert.equal(r.model, 'm-haiku', 'old fast rule still picks haiku (not via band)');
      const r5 = resolveHopModel('claude', needsAt(5), deps);
      assert.equal(r5.model, 'm-opus');
    }
    // Discriminating: a malformed band on sonnet must not capture score 2 via the band path.
    const r = resolveHopModel('claude', needsAt(3), bandDeps({ 'm-sonnet': [3] }));
    assert.equal(r.source, 'catalog-default');
    assert.equal(r.model, 'm-opus');
  });
});

// The pick from measured scores and live prices. Scores and prices are invented.
// `a-lab/newcomer` sorts first and nothing is known about it; the overlay holds
// a wrong price of 0 for the dear, weak model.
describe('resolveHopModel — the scored pick', () => {
  const NEWCOMER = 'a-lab/newcomer';
  const WEAK = 'b-lab/dear-weak';
  const GOOD = 'c-lab/good';
  const STRONG = 'd-lab/strong';
  const FREE = 'e-lab/strongest:free';
  const price = (outputPerM: number) => ({ inputPerM: outputPerM / 5, outputPerM, free: false, effortLevels: ['medium'] });
  const profile = (inputPerM: number, outputPerM: number) => ({
    aliases: [], strengths: { reasoning: 0.9 }, latency: 'fast' as const, quotaBurn: 'light' as const,
    cost: { kind: 'per-token' as const, inputPerM, outputPerM }, asOf: '2026-12-28',
  });
  const deps = (o: { live?: string[]; scores?: Record<string, number> } = {}): ModelResolutionDeps => ({
    catalog: {
      version: 1, generatedAt: '2026-12-28T00:00:00Z', deprecated: {},
      workers: {
        opencode: {
          live: o.live ?? [NEWCOMER, WEAK, GOOD, STRONG], source: 'fixture', probed: true,
          details: {
            [NEWCOMER]: price(5), [WEAK]: price(40), [GOOD]: price(2), [STRONG]: price(10),
            [FREE]: { inputPerM: 0, outputPerM: 0, free: true, effortLevels: ['medium'] },
          },
        },
      },
    },
    prefs: EMPTY_PREFS,
    runtime: { version: 1, models: { [NEWCOMER]: profile(1, 5), [WEAK]: profile(0, 0), [GOOD]: profile(1, 2), [STRONG]: profile(2, 10) } },
    ...(o.scores ? {
      scores: {
        own: null,
        scores: {
          version: 1 as const, at: 'x', sources: {},
          models: Object.fromEntries(Object.entries(o.scores).map(([k, tests]) => [k, { medium: { tests } }])),
        },
      },
    } : {}),
  });
  const SCORES = { 'dear-weak': 20, good: 40, strong: 60 };
  const pick = (d: ModelResolutionDeps, score: 1 | 3 | 5, exclude?: ReadonlySet<string>) =>
    resolveHopModel('opencode', { tier: 'standard', score }, d, undefined, exclude);

  it('takes the cheapest model that clears the difficulty, else the strongest', () => {
    assert.equal(pick(deps({ scores: SCORES }), 1).model, GOOD);
    assert.equal(pick(deps({ scores: SCORES }), 3).model, GOOD);
    assert.equal(pick(deps({ scores: SCORES }), 5).model, STRONG);
  });

  it('takes a free marketplace model only when nothing else has a score', () => {
    const live = [NEWCOMER, GOOD, FREE];
    assert.equal(pick(deps({ live, scores: { good: 40, strongest: 70 } }), 5).model, GOOD);
    assert.equal(pick(deps({ live, scores: { strongest: 70 } }), 5).model, FREE);
  });

  it('without scores, a live price beats a wrong stored one', () => {
    assert.equal(pick(deps({ live: [WEAK, GOOD] }), 3).model, GOOD);
  });

  it('gives the next best by the same rule for an excluded model, and none when all are excluded', () => {
    assert.equal(pick(deps({ scores: SCORES }), 3, new Set([GOOD])).model, STRONG);
    const none = pick(deps({ scores: SCORES }), 3, new Set([NEWCOMER, WEAK, GOOD, STRONG]));
    assert.equal(none.model, undefined);
    assert.equal(none.allDisabled, false);
  });

  it('judges a model at the level it will run at, not at its best level', () => {
    const d = deps({ scores: SCORES });
    const live = ['cheap-small', 'dear-large'];
    const effortLevels = ['low', 'medium', 'high', 'max'];
    d.catalog!.workers = { claude: { live, source: 'fixture', probed: true, details: {
      'cheap-small': { inputPerM: 1, outputPerM: 5, free: false, effortLevels },
      'dear-large': { inputPerM: 5, outputPerM: 25, free: false, effortLevels },
    } } };
    // Difficulty 4 runs at high: there only the larger model is good enough.
    d.scores!.scores!.models = {
      'cheap-small': { high: { tests: 30 }, max: { tests: 45 } },
      'dear-large': { high: { tests: 42 }, max: { tests: 50 } },
    };
    assert.equal(resolveHopModel('claude', { tier: 'standard', score: 4 }, d).model, 'dear-large');
  });
});
