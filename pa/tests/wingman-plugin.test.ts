import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  wingmanPlugin,
  wingmanLockCheck,
  WINGMAN_BROWSER_LOCK,
  WINGMAN_LOCK_CONTEXT_ENV,
} from '../src/lib/wingman-plugin.js';

// dist/tests -> dist -> pa (mirrors dist-guard.test.ts's resolution).
const WINGMAN_PKG_SCRIPT = join(__dirname, '..', '..', 'scripts', 'wingman_pkg.mjs');

async function loadWingmanPkg() {
  return await import(pathToFileURL(WINGMAN_PKG_SCRIPT).href);
}

describe('wingmanPlugin', () => {
  it('carries the lock check and turn-taking, and neither a Jev client nor a logger', () => {
    assert.deepEqual(Object.keys(wingmanPlugin).sort(), ['lockCheck', 'name', 'takenTabs', 'turn']);
  });

  it('no browser-session lock allows the call', async () => {
    const result = await wingmanLockCheck({}, async () => []);
    assert.deepEqual(result, { ok: true });
  });

  it('a lock held by another run refuses with lock-held', async () => {
    const result = await wingmanLockCheck(
      { [WINGMAN_LOCK_CONTEXT_ENV]: 'my-context' },
      async () => [{ resource: WINGMAN_BROWSER_LOCK, contextId: 'other-context' }],
    );
    assert.deepEqual(result, { ok: false, reason: 'lock-held' });
  });

  it("a lock held by this run's context allows the call", async () => {
    const result = await wingmanLockCheck(
      { [WINGMAN_LOCK_CONTEXT_ENV]: 'my-context' },
      async () => [{ resource: WINGMAN_BROWSER_LOCK, contextId: 'my-context' }],
    );
    assert.deepEqual(result, { ok: true });
  });

  it('an unreadable blackboard refuses (fail closed)', async () => {
    const result = await wingmanLockCheck({}, async () => {
      throw new Error('blackboard read failed');
    });
    assert.deepEqual(result, { ok: false, reason: 'lock-held' });
  });

  it('wingman_pkg resolves the env vars first, then the global npm root', async () => {
    const { wingmanPackageDir, wingmanDistDir } = await loadWingmanPkg();
    const fakeRoot = () => join('fake', 'npm', 'root');

    assert.equal(wingmanPackageDir({}, fakeRoot), join(fakeRoot(), 'jev-browser-wingman'));
    assert.equal(wingmanPackageDir({ WINGMAN_PKG_DIR: '/set/pkg' }, fakeRoot), '/set/pkg');
    assert.equal(wingmanDistDir({}, fakeRoot), join(fakeRoot(), 'jev-browser-wingman', 'dist'));
    assert.equal(wingmanDistDir({ WINGMAN_DIST_DIR: '/set/dist' }, fakeRoot), '/set/dist');
  });
});
