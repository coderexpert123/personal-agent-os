import './test-env-guard.js';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'os';
import { join } from 'path';

const PA_HOME = join(tmpdir(), `rate-limits-devin-test-${process.pid}`);
process.env.PA_HOME = PA_HOME;
process.env.PA_NOTIFY_DISABLED = '1';

import { classifyDevinError, parseDevinResetMinutes, DEVIN_FREE_REPROBE_MINUTES } from '../src/rate-limits-devin.js';
import { DEFAULT_COOLDOWN_MINUTES } from '../src/rate-limits.js';

describe('classifyDevinError', () => {
  it('returns null for empty or unrelated stderr', () => {
    assert.equal(classifyDevinError(''), null);
    assert.equal(classifyDevinError('some random error'), null);
    assert.equal(classifyDevinError('build succeeded with warnings'), null);
  });

  it('classifies "retry after N minutes" as quota-per-minute', () => {
    const result = classifyDevinError('Rate limit exceeded, please retry after 2 minutes');
    assert.ok(result);
    assert.equal(result!.classification, 'quota-per-minute');
    assert.equal(result!.minutes, 2);
    assert.equal(result!.source, 'devin-text');
  });

  it('classifies "retry in N min" as quota-per-minute', () => {
    const result = classifyDevinError('Rate limited — retry in 5 min');
    assert.ok(result);
    assert.equal(result!.classification, 'quota-per-minute');
    assert.equal(result!.minutes, 5);
  });

  it('classifies "retry after N seconds" as quota-per-minute (rounded up)', () => {
    const result = classifyDevinError('Rate limit hit, retry after 90 seconds');
    assert.ok(result);
    assert.equal(result!.classification, 'quota-per-minute');
    assert.equal(result!.minutes, 2);
  });

  it('classifies "retry after 30s" as 1 minute', () => {
    const result = classifyDevinError('Too many requests. Retry after 30s');
    assert.ok(result);
    assert.equal(result!.classification, 'quota-per-minute');
    assert.equal(result!.minutes, 1);
  });

  it('classifies bare "quota exceeded" as unknown with default cooldown', () => {
    const result = classifyDevinError('quota exceeded');
    assert.ok(result);
    assert.equal(result!.classification, 'unknown');
    assert.equal(result!.minutes, DEFAULT_COOLDOWN_MINUTES);
    assert.equal(result!.source, 'devin-text');
  });

  // 2026-11-12 operator hotfix: the free-lane doctrine benches an exhausted
  // quota for 4 h (model-verdicts.sh, operator 2026-11-11) — the 6 h guess is
  // retired; every devin exhaustion bench is 240 minutes.
  it('classifies account-exhausted messages as account-exhausted (240 min = 4 h bench)', () => {
    const result = classifyDevinError('Insufficient balance or out of credits');
    assert.ok(result);
    assert.equal(result!.classification, 'account-exhausted');
    assert.equal(result!.minutes, 240);
    assert.equal(result!.source, 'devin-text');
  });

  // 2026-11-12 incident fixture (REAL captured stderr, spawn-failed row
  // 2026-11-11T21:27Z + the 06:02/06:35 UTC refusals classified the same
  // minute): the refusal carries the gRPC enum AND "retryable": true — the
  // classifier must still land the terminal exhaustion class (the free-lane
  // 4 h bench), never a transient reading.
  const REAL_EXHAUSTED_STDERR = [
    'Error: Agent error: Your weekly usage quota has been exhausted. Visit https://app.devin.ai/settings/usage to purchase on-demand usage or turn on auto-reload.: {',
    '  "cognition.ai/errorKind": "resource_exhausted",',
    '  "cognition.ai/retryable": true',
    '}',
  ].join('\n');

  it('classifies the REAL full exhausted stderr (enum + retryable JSON tail) as a 4 h exhaustion', () => {
    const result = classifyDevinError(REAL_EXHAUSTED_STDERR);
    assert.ok(result, 'the real exhausted stderr must classify');
    assert.equal(result!.classification, 'account-exhausted');
    assert.equal(result!.minutes, 240, 'free-lane doctrine: exhausted quota benches 4 h');
    assert.equal(result!.source, 'devin-text');
    assert.match(result!.raw ?? '', /quota has been exhausted/i);
  });

  // 2026-09-19 production incident: devin's real weekly-quota stderr is
  // "Error: Agent error: Your weekly usage quota has been exhausted. Visit
  // https://app.devin.ai/settings/…" — config.yaml's rate_limit_patterns were
  // extended to match it, but classifyDevinError had no marker, so every
  // dispatch fell to 'no-session-evidence' and no cooldown was ever written.
  it('classifies the real "weekly usage quota has been exhausted" text as account-exhausted', () => {
    const result = classifyDevinError(
      'Error: Agent error: Your weekly usage quota has been exhausted. Visit https://app.devin.ai/settings/usage'
    );
    assert.ok(result, 'weekly-quota text already classified (2026-09-21 fix); the bench scope was the gap');
    assert.equal(result!.classification, 'account-exhausted');
    assert.equal(result!.minutes, 240);
    assert.equal(result!.source, 'devin-text');
    assert.match(result!.raw ?? '', /quota has been exhausted/i);
  });

  it('classifies bare "quota exhausted" as account-exhausted', () => {
    const result = classifyDevinError('quota exhausted — try again next week');
    assert.ok(result);
    assert.equal(result!.classification, 'account-exhausted');
    assert.equal(result!.minutes, 240);
  });

  it('classifies the gRPC "resource_exhausted" enum as account-exhausted', () => {
    const result = classifyDevinError('upstream error: RESOURCE_EXHAUSTED while calling Codeium');
    assert.ok(result);
    assert.equal(result!.classification, 'account-exhausted');
    assert.equal(result!.minutes, 240);
    const lower = classifyDevinError('error status: resource_exhausted');
    assert.ok(lower);
    assert.equal(lower!.classification, 'account-exhausted');
  });

  it('lets an explicit retry window beat the bare RESOURCE_EXHAUSTED enum', () => {
    // The gRPC enum is ambiguous — it also surfaces on self-healing
    // per-minute quota hits. A stated retry window must win, or a transient
    // 429 would bench devin for 6 h and page a false account-exhausted alert.
    const result = classifyDevinError('RESOURCE_EXHAUSTED: retry after 5 minutes');
    assert.ok(result);
    assert.equal(result!.classification, 'quota-per-minute');
    assert.equal(result!.minutes, 5);
    const lower = classifyDevinError('gRPC status resource_exhausted, retry in 120s');
    assert.ok(lower);
    assert.equal(lower!.classification, 'quota-per-minute');
    assert.equal(lower!.minutes, 2);
  });

  it('still classifies "quota exceeded" (transient) as unknown, not account-exhausted', () => {
    const result = classifyDevinError('quota exceeded');
    assert.ok(result);
    assert.equal(result!.classification, 'unknown');
    assert.equal(result!.minutes, DEFAULT_COOLDOWN_MINUTES);
  });

  it('classifies bare "rate limit" as unknown with default cooldown', () => {
    const result = classifyDevinError('rate limit: try again later');
    assert.ok(result);
    assert.equal(result!.classification, 'unknown');
    assert.equal(result!.minutes, DEFAULT_COOLDOWN_MINUTES);
    assert.equal(result!.source, 'devin-text');
  });

  it('classifies HTTP 429 as unknown with default cooldown', () => {
    const result = classifyDevinError('429 Too Many Requests');
    assert.ok(result);
    assert.equal(result!.classification, 'unknown');
    assert.equal(result!.minutes, DEFAULT_COOLDOWN_MINUTES);
    assert.equal(result!.source, 'devin-text');
  });

  it('classifies usage limit as unknown with default cooldown', () => {
    const result = classifyDevinError('usage limit reached for this session');
    assert.ok(result);
    assert.equal(result!.classification, 'unknown');
    assert.equal(result!.minutes, DEFAULT_COOLDOWN_MINUTES);
  });

  // ── 2026-12-20 routing incident: the free-model allowance text fell through
  // to the generic 'rate limit' marker → 'unknown' → 2-minute bench, so the
  // router re-picked free SWE-2.1 every 2 minutes instead of waiting for the
  // provider's stated reset (the same window at 13:01 UTC across rows). ──

  describe('free-model rate limit (2026-12-20)', () => {
    // REAL captured stderr (rate-limit-state rows 2026-12-20, swe-2-1-low/xhigh/max).
    const REAL_FREE_LIMIT =
      'Error: Agent error: Reached free model rate limit. Upgrade to Max for higher limits, ' +
      'or switch to a different model. Your limit will reset in 1 hour 40 minutes (at 13:01 UTC).';

    it('classifies the real free-limit text as free-tier-exhausted with the parsed reset', () => {
      const result = classifyDevinError(REAL_FREE_LIMIT);
      assert.ok(result, 'the real free-limit stderr must classify');
      assert.equal(result!.classification, 'free-tier-exhausted');
      assert.equal(result!.source, 'devin-text');
      assert.ok(result!.minutes >= 1, 'the stated reset is recorded, never the 2-minute default');
      assert.notEqual(result!.minutes, DEFAULT_COOLDOWN_MINUTES);
      assert.match(result!.raw ?? '', /free model rate limit/i);
    });

    it('beats the generic rate-limit marker (free-limit wording is the stronger evidence)', () => {
      const result = classifyDevinError('Reached free model rate limit. Upgrade to Max.');
      assert.ok(result);
      assert.equal(result!.classification, 'free-tier-exhausted');
      assert.equal(result!.minutes, DEVIN_FREE_REPROBE_MINUTES, 'unparseable reset → bounded re-probe');
    });

    it('parseDevinResetMinutes: the absolute UTC boundary is truer on a fresh message', () => {
      const now = Date.UTC(2026, 11, 20, 12, 47, 0); // 12:47 UTC
      assert.equal(parseDevinResetMinutes('Your limit will reset in 1 hour 40 minutes (at 13:01 UTC).', now), 14, 'absolute (14) beats the stale-relative figure (100)');
    });

    it('parseDevinResetMinutes: an aged text trusts the relative figure over a passed boundary (no ~24 h park)', () => {
      const after = Date.UTC(2026, 11, 20, 14, 0, 0); // 13:01 already passed
      assert.equal(parseDevinResetMinutes('Your limit will reset in 10 minutes (at 13:01 UTC).', after), 10, 'the rolled-over absolute (~24 h) loses to the stated 10 minutes');
      const justBefore = Date.UTC(2026, 11, 20, 12, 58, 0); // 2 min before the boundary
      assert.equal(parseDevinResetMinutes('Your limit will reset in 10 minutes (at 13:01 UTC).', justBefore), 3, 'inside the window the absolute boundary is truer');
    });

    it('parseDevinResetMinutes: relative durations parse in prose and compact shapes', () => {
      assert.equal(parseDevinResetMinutes('Your limit will reset in 2 hours 15 minutes.'), 135);
      assert.equal(parseDevinResetMinutes('Your limit will reset in 14 minutes.'), 14);
      assert.equal(parseDevinResetMinutes('Resets in 3h31m52s.'), 212, 'compact agy-style duration');
      assert.equal(parseDevinResetMinutes('no window here'), null);
    });

    it('a NON-free stated reset window classifies usage-limit-session (stated window wins)', () => {
      const result = classifyDevinError('Error: usage limit reached. Your limit will reset in 2 hours 5 minutes.');
      assert.ok(result);
      assert.equal(result!.classification, 'usage-limit-session');
      assert.equal(result!.minutes, 125);
      assert.equal(result!.source, 'devin-text');
    });

    it('an explicit retry window still beats the reset-window branch', () => {
      const result = classifyDevinError('rate limit exceeded, retry after 3 minutes; resets in 2 hours');
      assert.ok(result);
      assert.equal(result!.classification, 'quota-per-minute');
      assert.equal(result!.minutes, 3);
    });
  });
});
