// The owner-only rules check (rulesets with their bypass lists, and deploy keys) runs on the machine named by
// flow.owner_checks_machine. GitHub shows those settings only to a repository's owner or admins, and a repository
// owned by a personal account has no admin role, so the check belongs on the machine that signs in as the owner.
// The other machine skips it and drops any standing alarm the check left behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import { createWorld, World } from './helpers/flow-world.js';
import { expectedRulesets } from '../src/lib/flow/rulesets.js';

const T = { timeout: 600_000 };
const STAMP = '2026-12-05T10:00:00Z';

async function world(fn: (w: World) => Promise<void>): Promise<void> {
  const w = await createWorld();
  try { await fn(w); } finally { await w.destroy(); }
}

type Json = Record<string, any>;
const readJson = (p: string, dflt: Json): Json => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : dflt);
const ghStatePath = (w: World): string => join(w.root, 'gh-state.json');
const keyCalls = (w: World): number => (readJson(ghStatePath(w), { calls: [] }).calls as string[][])
  .filter((c) => c[0] === 'api' && /\/keys$/.test(c[1] ?? '')).length;

function setGhState(w: World, patch: Json): void {
  const s = readJson(ghStatePath(w), { prs: [], calls: [] });
  writeFileSync(ghStatePath(w), JSON.stringify({ ...s, ...patch }));
}

test('owner-only rules check runs on the owner machine only', T, () => world(async (w) => {
  const macCfgPath = join(w.mac.home, 'config.yaml');
  const macCfg = yamlParse(readFileSync(macCfgPath, 'utf8'));
  const ghBin = macCfg.git_workflow.flow.gh_bin as string;
  macCfg.git_workflow.flow.owner_checks_machine = 'windows';
  writeFileSync(macCfgPath, yamlStringify(macCfg));
  const winCfgPath = join(w.win.home, 'config.yaml');
  const winCfg = yamlParse(readFileSync(winCfgPath, 'utf8'));
  winCfg.git_workflow.flow.owner_checks_machine = 'windows';
  winCfg.git_workflow.flow.gh_bin = ghBin;
  writeFileSync(winCfgPath, yamlStringify(winCfg));

  const expected = expectedRulesets({ merge_branch: 'merge', release_branch: 'main' } as any);
  const live = expected.map((e, i) => { const { short: _s, ...rest } = e; return { ...rest, id: 900 + i, updated_at: STAMP }; });
  setGhState(w, { rulesets: live, keys: [{ id: 1, title: 'pa-publisher-mac', read_only: false }] });

  // The Mac carries the standing alarm a contributor-only sign-in leaves: twelve and more unreadable checks, paged.
  const now = new Date().toISOString();
  writeFileSync(join(w.mac.home, 'flow', 'detector-state.json'), JSON.stringify({
    v: 1,
    alarms: { 'rulesets:cannot-check': { since: now, last: now, paged: true } },
    failedFetches: { rulesets: 13 }, lastEval: {}, lastDay: {},
    rulesetsUpdatedAt: Object.fromEntries(expected.map((e) => [e.short, STAMP])),
    lastProbe: now, backupSeen: {}, scanSpawnedAtMs: {}, lastPeerAlive: null, explained: [], seenTips: {},
  }));

  const mac = await w.pa(w.mac, ['flow', 'watch']);
  assert.ok(mac.lines.includes('FLOW WATCH rulesets SKIP owner-checks-on-windows'), mac.stdout + mac.stderr);
  assert.ok(mac.lines.some((l) => l.startsWith('FLOW WATCH probe SKIP not-due')), mac.stdout);
  const macState = readJson(join(w.mac.home, 'flow', 'detector-state.json'), {});
  assert.equal(macState.alarms['rulesets:cannot-check'], undefined, 'the Mac drops the standing rules alarm');
  assert.equal(macState.failedFetches.rulesets ?? 0, 0);
  assert.equal(keyCalls(w), 0, 'the Mac never reads the deploy keys');

  const p1 = await w.pa(w.win, ['flow', 'peer']);
  assert.ok(p1.lines.includes('FLOW PEER rulesets OK EQUAL'), p1.stdout + p1.stderr);
  assert.ok(keyCalls(w) > 0, 'the owner machine reads the deploy keys');

  // A second deploy key would bypass the write-path rules: the owner machine must see it.
  setGhState(w, { keys: [{ id: 1, title: 'pa-publisher-mac', read_only: false }, { id: 2, title: 'stranger', read_only: false }] });
  const p2 = await w.pa(w.win, ['flow', 'peer']);
  const alarm = p2.lines.find((l) => l.startsWith('FLOW PEER rulesets ALARM '));
  assert.ok(alarm && alarm.includes('deploy_keys'), p2.stdout + p2.stderr);
}));
