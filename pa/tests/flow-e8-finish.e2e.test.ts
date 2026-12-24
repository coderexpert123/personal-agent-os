// E8: a night that ends without a release is started again by the release-nightly job, through the real dispatch chain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWorld, World, localIso, waitFor } from './helpers/flow-world.js';

const T = { timeout: 600_000 };
async function world(fn: (w: World) => Promise<void>): Promise<void> {
  const w = await createWorld();
  try { await fn(w); } finally { await w.destroy(); }
}

test('a night deferred on battery is finished by the same job once power is back', T, () => world(async (w) => {
  w.commit(w.mac, { 'lib/x.txt': 'one\n' }, 'mac change');
  const terminals = (): Array<{ night: string; result: string; reason: string | null }> => {
    const p = join(w.mac.home, 'flow', 'nights.jsonl');
    return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.event === 'terminal') : [];
  };
  const job = (hh: number, mm: number, env: NodeJS.ProcessEnv = {}) =>
    w.pa(w.mac, ['maintenance', 'run', 'release-nightly'], { env: { PA_FLOW_NOW: localIso(0, hh, mm), ...env }, timeoutMs: 300_000 });
  const battery = join(w.root, 'battery.mjs');
  writeFileSync(battery, "process.stdout.write(\"Now drawing from 'Battery Power'\\n\");\n");
  await job(23, 5, { PA_PUSH_FLOW_POWER_CMD: `"${process.execPath}" "${battery}"` });
  assert.ok(await waitFor(() => terminals().length === 1, 120_000), 'the first run must end');
  assert.equal(terminals()[0].reason, 'not-on-ac-power');
  const r = await job(23, 30);
  assert.ok(await waitFor(() => terminals().length === 2, 300_000), r.stdout + r.stderr);
  assert.deepEqual([terminals()[1].result, terminals()[1].night], ['PROMOTED', terminals()[0].night]);
  assert.ok(w.bareTry(w.pub, ['cat-file', '-e', 'refs/heads/main:lib/x.txt']).ok);
}));
