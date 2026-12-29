import './test-env-guard.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempConfig, createTempSecrets } from './helpers.js';
import {
  CLAUDE_SIGNED_OUT_MESSAGE, isClaudeSigninFailure, judgeSignin, noteSignedIn, _setRecoverDepsForTest,
} from '../src/lib/auth/claude-signin.js';
import { runWithFailover } from '../src/workers.js';
import { getWorkerCooldown, clearRateLimitCache } from '../src/rate-limits.js';
import { CLI_AUTH_PROFILES } from '../src/lib/auth/provider-registry.js';

const NOW = Date.parse('2026-12-25T00:00:00Z');
const DAY = 86_400_000;
const signin = (days: number, loggedIn = true) => ({ loggedIn, expiresAt: new Date(NOW + days * DAY).toISOString() });
const CODE_MODE = "Failed to resume session: This session is in Code Mode (experimental), which isn't available right now: Claude Code couldn't read your organization's settings or policy";

describe('claude sign-in', () => {
  it('recognises the real failure texts and nothing ordinary', () => {
    assert.ok(isClaudeSigninFailure(CODE_MODE));
    assert.ok(isClaudeSigninFailure('Failed to authenticate: this login reached its time limit and cannot be renewed.'));
    assert.ok(isClaudeSigninFailure('Not logged in · Please run /login'));
    assert.ok(!isClaudeSigninFailure('Exited with code 1'));
  });

  it('judges: fine, ending in the last 3 days, signed out, unreadable', () => {
    assert.equal(judgeSignin(signin(20), NOW), 'fine');
    assert.equal(judgeSignin(signin(2), NOW), 'ending');
    assert.equal(judgeSignin(signin(20, false), NOW), 'signed-out');
    assert.equal(judgeSignin({ loggedIn: true, expiresAt: null }, NOW), 'fine');
    assert.equal(judgeSignin(null, NOW), 'unreadable');
  });

  it('the card reads the link the CLI prints now', () => {
    assert.match('https://claude.ai/oauth/authorize?z-abc', new RegExp(CLI_AUTH_PROFILES.claude.url_re!));
    assert.match('https://claude.com/cai/oauth/authorize?x=1', new RegExp(CLI_AUTH_PROFILES.claude.url_re!));
  });

});

describe('a claude run that failed on its sign-in', () => {
  let dir: string;
  const old = process.env.PA_HOME;
  let oldToken: string | undefined;
  before(async () => {
    oldToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    dir = await mkdtemp(join(tmpdir(), 'pa-signin-'));
    process.env.PA_HOME = dir;
  });
  after(async () => {
    _setRecoverDepsForTest(null);
    if (old === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = old;
    if (oldToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = oldToken;
    await rm(dir, { recursive: true, force: true });
  });
  let cards = 0;
  beforeEach(async () => {
    clearRateLimitCache();
    await rm(join(dir, 'claude-oauth-token'), { force: true });
    await noteSignedIn();
    cards = 0;
    _setRecoverDepsForTest({ read: async () => signin(0, false), card: async () => { cards++; } });
    const claude = join(dir, 'claude.cjs');
    await writeFile(claude, `if(process.env.CLAUDE_CODE_OAUTH_TOKEN==='year'){console.log('from claude');process.exit(0)}console.error(${JSON.stringify(CODE_MODE)});process.exit(1)`);
    const next = join(dir, 'w2.cjs');
    await writeFile(next, "console.log('from w2 '+(process.env.CLAUDE_CODE_OAUTH_TOKEN?'has-token':'clean'))");
    await createTempSecrets(dir, '');
    await createTempConfig(dir, [
      { name: 'claude', command: 'node', args: [claude], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
      { name: 'w2', command: 'node', args: [next], check: 'echo ok', priority: 2, rate_limit_patterns: [] },
    ]);
  });
  it('carries on with claude on the one-year token, and later runs use it at once', async () => {
    await writeFile(join(dir, 'claude-oauth-token'), 'year\n');
    for (let i = 0; i < 2; i++) {
      const { result, worker } = await runWithFailover('q', { timeout: 10 });
      assert.equal(worker, 'claude');
      assert.match(result.output, /from claude/);
    }
    assert.equal(cards, 1);
  });
  it('without a token: says so, skips claude and moves on', async () => {
    const reasons: string[] = [];
    const { result, worker } = await runWithFailover('q', { timeout: 10, onWorkerSwitch: async (p) => { reasons.push(p.reasonText); } });
    assert.equal(worker, 'w2');
    assert.match(result.output, /from w2 clean/);
    assert.deepEqual(reasons, [CLAUDE_SIGNED_OUT_MESSAGE]);
    assert.equal((await getWorkerCooldown('claude'))?.classification, 'auth-error');
    assert.equal(cards, 1);
  });
  it('tries claude only once more when a token does not help either', async () => {
    await writeFile(join(dir, 'claude-oauth-token'), 'stale\n');
    const { worker } = await runWithFailover('q', { timeout: 10 });
    assert.equal(worker, 'w2');
  });
});
