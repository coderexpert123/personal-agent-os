// Settings -> Models shows what the routing brain is given about each model
// (operator, 2026-12-17, vi-79935c373675).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { brainModel, brainOverview } from '../src/lib/model-router/brain-view.js';
import { runModels } from '../src/lib/model-router/run-level.js';
import { SHIPPED_MODEL_GUIDES } from '../src/lib/model-router/model-guides.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';

const deps = (extra: Partial<ModelResolutionDeps> = {}): ModelResolutionDeps => ({
  catalog: {
    version: 1, generatedAt: '2026-12-17T00:00:00Z', deprecated: {},
    workers: {
      claude: { live: ['claude-opus-5-5', 'claude-opus-4-6', 'opus'], aliases: ['opus'], source: 'fixture', probed: true, default: 'claude-opus-5-5' },
      devin: { live: ['swe-2-1-low', 'swe-2-1-max', 'swe-2-1-low-lightning', 'gemini-4-hydrogen', 'swe-2-1'], source: 'fixture', probed: true },
    },
  },
  prefs: { cli: {}, model: {} },
  runtime: null,
  ...extra,
} as unknown as ModelResolutionDeps);
const offer = (worker: string, id: string, d = deps()): string | undefined => brainModel(worker, id, d)?.offer;

describe('brain view', () => {
  it('shows the very texts the routing ask offers', () => {
    const m = brainModel('claude', 'claude-opus-5-5', deps())!;
    const asked = runModels('claude', deps())[0];
    assert.equal(asked.about, `${m.about} Users: ${m.reviews}`);
    assert.deepEqual(m.levels.map((l) => [l.level, l.what]), asked.levels.map((l) => [l.level, l.what]));
  });
  it('says why a model is not offered', () => {
    assert.equal(offer('devin', 'swe-2-1-low'), 'offered');
    assert.equal(offer('devin', 'swe-2-1'), 'offered');
    assert.equal(offer('devin', 'swe-2-1-low-lightning'), 'variant');
    assert.equal(offer('devin', 'gemini-4-hydrogen'), 'no-level');
    assert.equal(offer('claude', 'claude-opus-4-6'), 'no-notes');
    assert.equal(offer('claude', 'claude-opus-5-5', deps({ prefs: { cli: {}, model: { 'claude/claude-opus-5-5': false } } as never })), 'off');
    assert.equal(offer('claude', 'claude-opus-5-5', deps({ benches: { cli: new Set(['claude']), models: new Set() } })), 'resting');
    assert.equal(offer('claude', 'nobody'), undefined);
  });
  it('marks the levels the assistant can really run', () => {
    const m = brainModel('devin', 'swe-2-1-max', deps())!;
    assert.deepEqual(m.levels.filter((l) => l.offered).map((l) => l.level), ['low', 'max']);
    assert.equal(m.about, SHIPPED_MODEL_GUIDES['swe-2-1'].about);
  });
  it('shows the score behind each level, the corrections here and the lowest score per difficulty', () => {
    const d = deps({ scores: {
      scores: { version: 1, at: '2026-12-17T03:45:00Z', sources: { tests: { at: '2026-12-17T03:45:00Z', rows: 1 } }, models: { 'claude-opus-5-5': { medium: { tests: 50, users: 55 } }, 'claude-opus-4-6': { high: { tests: 30 } } } },
      own: { version: 1, at: '', through: '', cells: { 'claude-opus-5-5@medium': { easy: [0, 0], hard: [40, 4] } } },
    } });
    const medium = brainModel('claude', 'claude-opus-5-5', d)!.levels.find((l) => l.level === 'medium')!;
    assert.deepEqual({ ...medium, what: '' }, { level: 'medium', what: '', offered: true, score: 52, basis: 'tests+users', tests: 50, users: 55, own: { n: 40, missed: 4 } });
    assert.equal(offer('claude', 'claude-opus-4-6', d), 'offered', 'a score is enough; notes are not needed');
    const o = brainOverview(['claude'], d, new Map([['claude', { left: 0.5, pace: 1, days: 3 }]]));
    assert.equal(o.bars.length, 5);
    assert.deepEqual(o.scores, { at: '2026-12-17T03:45:00Z', models: 2, tests: '2026-12-17T03:45:00Z' });
    assert.equal(o.workers[0].allowance, '50% left, refills in 3 days, on pace');
  });
  it('the overview counts real models and names the ones without notes', () => {
    const o = brainOverview(['claude', 'devin'], deps());
    assert.deepEqual(o.workers[0], { worker: 'claude', listed: 2, usable: 2, offered: [{ model: 'claude-opus-5-5', levels: ['low', 'medium', 'high', 'xhigh', 'max'], scores: [] }], unnoted: ['claude-opus-4-6'] });
    assert.deepEqual(o.workers[1].offered, [{ model: 'swe-2-1', levels: ['low', 'max'], scores: [] }]);
    assert.match(o.questions.model, /uses the least/);
  });
});
