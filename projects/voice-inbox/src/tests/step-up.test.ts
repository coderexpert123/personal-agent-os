import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STEP_UP_REQUEST_MAX_AGE_MS, takeStepUpRequest } from '../step-up.js';

// In-turn step up (operator, 2026-12-18, vi-63317cb50b8e): the request reader.
describe('takeStepUpRequest', () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), 'step-up-'));
    mkdirSync(join(dir, 'step-up'));
    const put = (id: string, body: unknown) => writeFileSync(join(dir, 'step-up', `${id}.json`), typeof body === 'string' ? body : JSON.stringify(body));
    return { dir, put, has: (id: string) => existsSync(join(dir, 'step-up', `${id}.json`)) };
  };
  const now = Date.parse('2026-12-18T00:00:00Z');

  it('takes the newest live request of the given tasks and deletes every request of them', () => {
    const { dir, put, has } = setup();
    try {
      put('vi-a', { reason: 'older', at: '2026-12-17T23:00:00Z' });
      put('vi-b', { reason: 'newer', notes: 'n', from: 'm at low', at: '2026-12-17T23:30:00Z' });
      put('vi-c', { reason: 'other task', at: '2026-12-17T23:59:00Z' });
      const r = takeStepUpRequest(['vi-a', 'vi-b'], dir, now);
      assert.deepEqual(r, { taskId: 'vi-b', reason: 'newer', notes: 'n', from: 'm at low', at: '2026-12-17T23:30:00Z' });
      assert.equal(has('vi-a'), false);
      assert.equal(has('vi-b'), false);
      assert.equal(has('vi-c'), true, 'another task keeps its request');
      assert.equal(takeStepUpRequest(['vi-a', 'vi-b'], dir, now), undefined, 'a taken request never fires twice');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('drops a stale, empty, torn or oddly named request without taking it, and never throws', () => {
    const { dir, put, has } = setup();
    try {
      put('vi-old', { reason: 'r', at: new Date(now - STEP_UP_REQUEST_MAX_AGE_MS - 1000).toISOString() });
      put('vi-empty', { reason: '  ', at: '2026-12-17T23:30:00Z' });
      put('vi-torn', '{"reason": "r", "at"');
      assert.equal(takeStepUpRequest(['vi-old', 'vi-empty', 'vi-torn', '../x'], dir, now), undefined);
      assert.equal(has('vi-old') || has('vi-empty') || has('vi-torn'), false, 'dead requests are cleared');
      assert.equal(takeStepUpRequest(['vi-a'], join(dir, 'missing'), now), undefined);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
