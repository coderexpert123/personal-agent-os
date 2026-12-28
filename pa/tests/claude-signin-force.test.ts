import { it } from 'node:test';
import assert from 'node:assert/strict';
import { runRelogin } from '../src/lib/auth/relogin-driver.js';
import { CLI_AUTH_PROFILES } from '../src/lib/auth/provider-registry.js';

it('--force goes straight to the login command, without asking whether the sign-in is live', async () => {
  const spawned: string[][] = [];
  const io = { spawnInteractive: (argv: string[]) => { spawned.push(argv); throw new Error('stop here'); } };
  await runRelogin(CLI_AUTH_PROFILES.claude, io as any, { force: true });
  await runRelogin(CLI_AUTH_PROFILES.claude, io as any, {});
  assert.deepEqual(spawned, [['claude', 'auth', 'login'], ['claude', 'auth', 'status']]);
});
