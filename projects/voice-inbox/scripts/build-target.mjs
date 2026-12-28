import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

// The ONE place that decides whether a voice-inbox build/test run targets
// the live dist or the separate test copy (dist-test). Side-effect free on
// import. Test builds write dist-test so the live dist/.build-stamp — the
// signal the watchdog restarts the server on — never changes (brief 01,
// 2026-12-16). Lanes already export PA_FREE_STACK_LANE=1 (lane.sh /
// lane-v2.sh), so a lane build/test lands in the test copy automatically;
// no new environment variable is introduced.
export function resolveBuildTarget(argv = [], env = process.env) {
  const hasLive = argv.includes('--live');
  const hasTestCopy = argv.includes('--test-copy');
  if (hasLive && hasTestCopy) {
    throw new Error('build-target: --live and --test-copy are mutually exclusive');
  }
  if (hasLive) return { live: true, dirName: 'dist' };
  if (hasTestCopy || env?.PA_FREE_STACK_LANE === '1') {
    return { live: false, dirName: 'dist-test' };
  }
  return { live: true, dirName: 'dist' };
}

// A deleted or renamed src/tests/*.ts leaves its compiled test behind, and run-tests.mjs runs
// whatever the folder holds (same rule as pa/scripts/build.mjs).
export function pruneStaleTests(pkgRoot, dirName) {
  const outTests = join(pkgRoot, dirName, 'tests');
  if (!existsSync(outTests)) return;
  for (const name of readdirSync(outTests)) {
    if (!name.endsWith('.test.js') || existsSync(join(pkgRoot, 'src', 'tests', `${name.slice(0, -3)}.ts`))) continue;
    try {
      console.error(`build: pruned stale test (no source) — ${dirName}/tests/${name}`);
      unlinkSync(join(outTests, name));
    } catch (e) {
      console.error(`build: could not prune ${dirName}/tests/${name}: ${e?.message ?? e}`);
    }
  }
}
