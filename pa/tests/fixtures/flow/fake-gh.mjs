#!/usr/bin/env node
// Stand-in for the gh CLI (WP-10): `node fake-gh.mjs --world <W> <gh args...>`.
// State file <W>/gh-state.json: {prs: [{number, merge_commit_sha, merged_at}], calls: [...]}.
// Supported: auth status; api repos/<r>/commits/<sha>/pulls; pr list|edit|comment; run list|rerun.
// When the state carries `rulesets` / `keys` arrays: api repos/<r>/rulesets[/<id>] and api repos/<r>/keys answer them.
// Any other `api` call answers an empty list. Every call is appended to state.calls.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

let args = process.argv.slice(2);
let world;
if (args[0] === '--world') { world = args[1]; args = args.slice(2); }
if (!world) { process.stderr.write('fake-gh: --world missing\n'); process.exit(2); }
const statePath = join(world, 'gh-state.json');
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { prs: [], calls: [] };
state.calls = state.calls || [];
state.calls.push(args);
writeFileSync(statePath, JSON.stringify(state));
const out = (v) => process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v)}\n`);

const [a, b] = args;
if (a === 'auth') { out('Logged in (fake-gh)'); process.exit(0); }
if (a === 'api') {
  const rs = /^repos\/[^/]+\/[^/]+\/rulesets(?:\/(\d+))?$/.exec(b || '');
  if (rs && Array.isArray(state.rulesets)) {
    if (!rs[1]) { out(state.rulesets); process.exit(0); }
    const r = state.rulesets.find((x) => String(x.id) === rs[1]);
    if (!r) { process.stderr.write('fake-gh: no such ruleset\n'); process.exit(1); }
    out(r);
    process.exit(0);
  }
  if (/^repos\/[^/]+\/[^/]+\/keys$/.test(b || '') && Array.isArray(state.keys)) { out(state.keys); process.exit(0); }
  const m = /^repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{7,40})\/pulls/.exec(b || '');
  if (m) {
    out((state.prs || []).filter((p) => p.merge_commit_sha === m[1])
      .map((p) => ({ number: p.number, state: 'closed', merged_at: p.merged_at, merge_commit_sha: p.merge_commit_sha })));
  } else {
    out([]);
  }
  process.exit(0);
}
if (a === 'pr') { if (b === 'list') out([]); process.exit(0); }
if (a === 'run') {
  if (b === 'list') out([{ name: 'CI', status: 'completed', conclusion: 'success', databaseId: 1 }]);
  process.exit(0);
}
process.stderr.write(`fake-gh: unsupported ${args.join(' ')}\n`);
process.exit(1);
