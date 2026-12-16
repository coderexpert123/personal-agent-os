// The routing brain picks a picked helper's thinking level from its config guide
// (operator, 2026-12-16). Drives the REAL decideLaneDispatch with injected seams.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';
import { parseTunables } from '../src/config.js';
import { decideLaneDispatch } from '../src/lib/model-router/dispatch-decision.js';
import type { LaneDispatchInput } from '../src/lib/model-router/dispatch-decision.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import type { RouteTurnResult } from '../src/lib/model-router/router.js';
import type { TypeSafeRequest, TypeSafeResult } from '../src/lib/typesafe-client.js';
import type { ModelPrefs } from '../src/model-prefs.js';

let tempDir = '';
beforeEach(async () => { tempDir = await createTempPaHome(); });
afterEach(async () => { await cleanup(tempDir); });

const GUIDE = { off: '12 of 20 right, quickest', low: '18 of 20 right', high: '16 of 20 right, slowest' };
const effort = parseTunables({ effort: { args: ['--variant', '{value}'], default: 'low', values: ['off', 'low', 'high'], description: 'local model', guide: GUIDE } }, 'localw');
const bare = (): ModelResolutionDeps => ({
  catalog: null, prefs: { cli: {}, model: {} } as ModelPrefs, runtime: null,
  benches: { cli: new Set<string>(), models: new Set<string>() },
});
const ROUTED: RouteTurnResult = {
  tier: 'standard', score: 3, chosen: { worker: 'other', outcome: 'applied' },
  chain: [{ worker: 'other' }], hops: [{ worker: 'other', effort: 'medium' }], outcome: 'routed', reason: 'table-rank',
};

function input(over: Record<string, unknown>, asks: TypeSafeRequest[], answer: string | null = 'high', router: unknown = {}): LaneDispatchInput {
  return {
    laneKey: '0_0', taskIds: ['vi-0123456789ab'], laneText: 'Work out the visa dates',
    config: { workers: [{ name: 'localw', tunables: effort }, { name: 'plainw' }, { name: 'other' }], ...(router ? { model_router: router } : {}) },
    routeTurnFn: async () => ROUTED, readRequests: () => new Map(), depsFn: bare,
    pickAvailabilityFn: async () => true,
    readContext: () => ({ priorTurns: [{ role: 'user', text: 'earlier hard work' }] }),
    manualSelects: { 'vi-0123456789ab': '{"cli":"localw"}' },
    ask: async (req: TypeSafeRequest): Promise<TypeSafeResult> => {
      asks.push(req);
      return answer === null
        ? { ok: false, error: 'timeout', latencyMs: 1, retries: 0 } as TypeSafeResult
        : { ok: true, answers: { thinking: { type: 'choice', choice: answer, confidence: 0.9 } }, latencyMs: 1, retries: 0 } as unknown as TypeSafeResult;
    },
    ...over,
  } as unknown as LaneDispatchInput;
}
const hop = (d: Awaited<ReturnType<typeof decideLaneDispatch>>, w: string) => d.bag?.hops.find((h) => h.worker === w);

describe('thinking level of a picked helper', () => {
  it('TL-1: the guide, the message and the context reach the ask; the answer rides the picked hop only', async () => {
    const asks: TypeSafeRequest[] = [];
    const d = await decideLaneDispatch(input({}, asks));
    assert.equal(asks.length, 1);
    const q = asks[0].questions.thinking as { criteria: Record<string, { what: string }> };
    assert.deepEqual(Object.fromEntries(Object.entries(q.criteria).map(([k, v]) => [k, v.what])), GUIDE);
    assert.match(JSON.stringify(asks[0].state), /Work out the visa dates/);
    assert.match(JSON.stringify(asks[0].state), /earlier hard work/);
    assert.equal(hop(d, 'localw')?.effort, 'high');
    assert.equal(hop(d, 'other')?.effort, 'medium');
    assert.equal(d.manualSelect?.effort, undefined, 'the pick stays what the operator picked');
  });

  it('TL-2: no answer, or an answer outside the guide, leaves the worker default', async () => {
    for (const a of [null, 'xhigh']) {
      const d = await decideLaneDispatch(input({}, [], a));
      assert.equal(hop(d, 'localw')?.effort, undefined);
      assert.deepEqual(d.bag?.candidateOrder, ['localw', 'other']);
    }
  });

  it('TL-3: no ask without a pick, without a guide, or for a pick that cannot serve', async () => {
    const asks: TypeSafeRequest[] = [];
    await decideLaneDispatch(input({ manualSelects: {} }, asks));
    await decideLaneDispatch(input({ manualSelects: { 'vi-0123456789ab': '{"cli":"plainw"}' } }, asks));
    await decideLaneDispatch(input({ pickAvailabilityFn: async () => false }, asks));
    assert.equal(asks.length, 0);
  });

  it('TL-4: with no router the resolved pick carries the level', async () => {
    const d = await decideLaneDispatch(input({}, [], 'off', null));
    assert.equal(d.bag, undefined);
    assert.equal(d.manualSelect?.effort, 'off');
  });

  it('TL-5: config keeps the guide and drops a malformed one', () => {
    assert.deepEqual(effort?.effort.guide, GUIDE);
    assert.equal(parseTunables({ effort: { args: ['{value}'], guide: ['a'] } }, 'w')?.effort.guide, undefined);
  });
});
