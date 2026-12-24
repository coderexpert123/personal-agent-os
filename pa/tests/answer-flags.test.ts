// Flags on earlier settings steer the routing brain (operator, 2026-12-23).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { flagExamples, readAnswerFlags } from '../src/lib/model-router/answer-flags.js';
import type { AnswerFlag } from '../src/lib/model-router/answer-flags.js';

const flag = (task: string, asked: string, extra: Partial<AnswerFlag> = {}): AnswerFlag =>
  ({ at: '2026-12-23T00:00:00Z', task, conversation: 'c', asked, model: 'm', effort: 'max', fit: 'heavy', ...extra });

describe('answer flags', () => {
  it('the newest line of a task counts, an empty one takes it back, a torn line is skipped', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flags-'));
    try {
      const path = join(dir, 'f.jsonl');
      const { fit: _f, ...empty } = flag('b', 'two');
      writeFileSync(path, [flag('a', 'one'), flag('b', 'two'), flag('a', 'one', { fit: 'light' }), empty, flag('c', 'three')].map((x) => JSON.stringify(x)).join('\n') + '\n{"task":');
      assert.deepEqual(readAnswerFlags(path).map((f) => [f.task, f.fit]), [['c', 'heavy'], ['a', 'light']]);
      assert.deepEqual(readAnswerFlags(join(dir, 'none')), []);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('shows the most similar first, then the newest, at most eight', () => {
    const many = Array.from({ length: 12 }, (_, i) => flag(`t${i}`, i === 11 ? 'rename the settings button' : `other ${i}`));
    const out = flagExamples('please rename this button', many);
    assert.equal(out.length, 8);
    assert.equal(out[0].asked, 'rename the settings button');
    assert.equal(out[1].asked, 'other 0');
    assert.equal(out[0].ran, 'm at max');
  });
});
