// The running model is told its own setting (operator, 2026-12-18, vi-fc9b2a6e57e7).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runSettingSection } from '../src/lib/model-router/run-setting.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';

const deps = {} as ModelResolutionDeps;

describe('runSettingSection', () => {
  it('names the model, its level, what the level is for, and what is above', () => {
    const s = runSettingSection('claude-opus-5-5', 'high', deps);
    assert.match(s, /^## This run\n/);
    assert.match(s, /claude-opus-5-5 at high thinking/);
    assert.match(s, /- high thinking on it: /);
    assert.match(s, /more thinking on this model \(xhigh, max\)/);
    assert.match(s, /a stronger model \(claude-fable-5-2\)/);
    assert.doesNotMatch(s, /claude-haiku-5-5|claude-sonnet-5-5|gpt-/);
    assert.match(s, /judged this the right model and thinking level/);
    assert.match(s, /The decision to move up is not yours/);
    assert.match(s, /decides whether this same setting carries on or a stronger one takes over/);
  });
  it('says nothing is above the top setting', () => {
    const s = runSettingSection('claude-fable-5-2', 'max', deps);
    assert.match(s, /Nothing stronger is known above this setting/);
    assert.doesNotMatch(s, /Above this:/);
  });
  it('a light model lists every stronger sibling, cheapest first', () => {
    const s = runSettingSection('claude-haiku-5-5', 'low', deps);
    assert.match(s, /claude-sonnet-5-5, claude-opus-5-5, claude-fable-5-2/);
  });
  it('an unknown model still names itself; no model gives no section', () => {
    assert.match(runSettingSection('mystery-1', 'medium', deps), /mystery-1 at medium thinking/);
    assert.equal(runSettingSection(undefined, 'high', deps), '');
  });
});
