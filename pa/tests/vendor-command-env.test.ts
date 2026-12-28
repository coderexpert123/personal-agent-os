import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm } from 'fs/promises';
import { delimiter, join } from 'path';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { spawnClaude } from '../src/lib/maintenance/jobs/claude-cli-refresh.js';
import { readClaudeSignin } from '../src/lib/auth/claude-signin.js';
import { pollAgyUsage, pollDevinUsage } from '../src/lib/model-router/quota-sources.js';
import { subscriptionIds } from '../src/lib/subscription-id.js';
import { probeBinary } from '../src/lib/cli-fleet.js';
import { vendorCommandEnv } from '../src/lib/vendor-env.js';

// pa starts vendor programs for version, usage and sign-in checks. They get the
// same treatment as a helper run: no password they were not given. Stand-in
// programs on PATH write down the environment they received.
describe('vendor commands do not inherit stored passwords', { skip: process.platform === 'win32' }, () => {
  const KEY = 'EXAMPLE_API_KEY';
  const PLAIN = 'EXAMPLE_PLAIN_SETTING';
  let home: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    home = await createTempPaHome();
    await createTempSecrets(home, `${KEY}=invented-0123456789\n`);
    for (const k of ['PATH', KEY, PLAIN, 'CLAUDE_CODE_OAUTH_TOKEN']) saved[k] = process.env[k];
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env[KEY] = 'invented-0123456789';
    process.env[PLAIN] = 'plain';
    process.env.PATH = home + delimiter + process.env.PATH;
    for (const name of ['claude', 'devin', 'agy']) {
      await writeFile(join(home, name), `#!/bin/sh\nenv > "${join(home, name + '.env')}"\necho '{"loggedIn":true}'\n`, { mode: 0o755 });
    }
  });

  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await cleanup(home);
  });

  const q = (command?: string[]) => ({ source: 'agy-usage', ...(command ? { command } : {}) }) as unknown as Parameters<typeof pollAgyUsage>[1];

  const checks: Array<[string, string, () => unknown]> = [
    ['the Claude CLI update run', 'claude', () => spawnClaude(['--version'], 20_000)],
    ['the Claude sign-in check', 'claude', () => readClaudeSignin()],
    ['the Devin usage read', 'devin', () => pollDevinUsage('devin', q(['devin', 'usage']))],
    ['the Antigravity usage read', 'agy', () => pollAgyUsage('agy', q())],
    ['the subscription check', 'devin', () => subscriptionIds(['devin'])],
    ['the CLI version probe', 'devin', () => probeBinary({ binary: 'devin', version_probe: 'devin --version' })],
  ];

  it('a plain setting stays as the caller gave it, also when secrets.env names it too', async () => {
    const plain = ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'HTTPS_PROXY'];
    const before = plain.map((k) => process.env[k]);
    await createTempSecrets(home, `${KEY}=invented-0123456789\n` + plain.map((k) => `${k}=from-the-file\n`).join(''));
    for (const k of plain) process.env[k] = 'from-the-host';
    try {
      const env = vendorCommandEnv('claude', { PATH: 'p', HOME: 'h', [KEY]: 'x', CLAUDE_CONFIG_DIR: 'this-profile', HTTPS_PROXY: 'from-the-host' });
      assert.deepEqual(env, { PATH: 'p', HOME: 'h', CLAUDE_CONFIG_DIR: 'this-profile', HTTPS_PROXY: 'from-the-host' });
      // The sign-in check removes every other way to sign in; it must stay removed.
      await readClaudeSignin();
      const got = await readFile(join(home, 'claude.env'), 'utf8');
      assert.doesNotMatch(got, /^ANTHROPIC_BASE_URL=/m);
      assert.match(got, /^HTTPS_PROXY=from-the-host$/m);
    } finally {
      plain.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; });
    }
  });

  for (const [what, name, run] of checks) {
    it(what, async () => {
      await rm(join(home, name + '.env'), { force: true });
      await run();
      const got = (await readFile(join(home, name + '.env'), 'utf8')).split('\n');
      assert.ok(!got.some((l) => l.startsWith(KEY + '=')), 'the password was passed on');
      assert.ok(got.includes(PLAIN + '=plain'), 'an ordinary setting must stay');
    });
  }
});
