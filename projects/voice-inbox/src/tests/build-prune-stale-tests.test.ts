/** A compiled test whose source was deleted or renamed must not keep running (AI-516). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

describe('build: stale compiled tests', () => {
  it('removes a compiled test with no source and keeps the others', async () => {
    const { pruneStaleTests } = await import(new URL('../../scripts/build-target.mjs', import.meta.url).href);
    const root = mkdtempSync(join(tmpdir(), 'vi-prune-'));
    try {
      for (const dir of ['src/tests', 'dist-test/tests']) mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, 'src/tests/kept.test.ts'), '');
      for (const name of ['kept.test.js', 'gone.test.js', 'helper.js']) writeFileSync(join(root, 'dist-test/tests', name), '');
      pruneStaleTests(root, 'dist-test');
      assert.deepEqual(
        ['kept.test.js', 'gone.test.js', 'helper.js'].map((n) => existsSync(join(root, 'dist-test/tests', n))),
        [true, false, true],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
