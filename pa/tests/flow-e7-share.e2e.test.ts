// E7 (operator decision 2026-12-17): the nightly run puts finished changes on the public merge branch by itself, and the
// privacy read comes before anything is public.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWorld, World, FIXTURES, localIso, PRIVATE_TOKEN } from './helpers/flow-world.js';

const T = { timeout: 600_000 };
const NIGHT = { env: { PA_FLOW_NOW: localIso(0, 23, 5) } };
async function world(fn: (w: World) => Promise<void>): Promise<void> {
  const w = await createWorld();
  try { await fn(w); } finally { await w.destroy(); }
}
const tree = (w: World, dir: string, rev: string): string => w.git(dir, ['rev-parse', `${rev}^{tree}`]);
const publicTree = (w: World, b: string): string => w.bare(w.pub, ['rev-parse', `refs/heads/${b}^{tree}`]);

test('a night shares, tests and releases finished changes without a push', T, () => world(async (w) => {
  w.commit(w.mac, { 'projects/voice-inbox/a.txt': 'a\n', 'pa/b.txt': 'b\n', 'pa/c.txt': 'c\n' }, 'private wording of a subject');
  writeFileSync(join(w.mac.trunk, 'unfinished.txt'), 'not committed\n');
  const r = await w.runRelease(NIGHT).done;
  assert.match(r.last, /^RELEASE PROMOTED /, r.stdout + r.stderr);
  assert.equal(publicTree(w, 'main'), tree(w, w.mac.trunk, 'refs/heads/mac'));
  assert.equal(w.publicTip('main'), w.publicTip('merge'));
  const log = w.bare(w.pub, ['log', '--format=%B', `${w.S0}..refs/heads/main`]);
  assert.match(log, /^Nightly update, \d+ \w+ \d{4}\n\nFiles changed in each part:\n- Inbox app: 1\n- Assistant core: 2$/);
  assert.ok(!log.includes('private wording'), 'a private commit subject must not become public');
  assert.ok(!w.bareTry(w.pub, ['cat-file', '-e', 'refs/heads/main:unfinished.txt']).ok, 'unfinished work must not be shared');
  assert.equal(w.pages().length, 0, JSON.stringify(w.pages()));
  const again = await w.runRelease(NIGHT).done;
  assert.match(again.last, /^RELEASE QUIET /, again.stdout + again.stderr);
}));

test('a private string stops the night before anything is public', T, () => world(async (w) => {
  w.commit(w.mac, { 'lib/x.txt': `value ${PRIVATE_TOKEN}\n` }, 'mac change');
  const r = await w.runRelease(NIGHT).done;
  assert.equal(r.last, 'RELEASE STOPPED reason=privacy-hit', r.stdout + r.stderr);
  assert.equal(w.publicTip('merge'), w.S0, 'the shared public copy must not move');
  assert.equal(w.publicTip('main'), w.S0);
  assert.equal(w.tagNames(w.priv, 'approval/').length, 0, 'no approval: the watch job would publish it');
  assert.equal(w.pagesWithSubject('Nightly release stopped: privacy-hit'), 1);
  assert.ok(![...w.transcript, w.ledgerText(), JSON.stringify(w.pages())].join('\n').includes(PRIVATE_TOKEN), 'the private string leaked');
}));

test('work committed during the read is not shared with it', T, () => world(async (w) => {
  const judged = w.commit(w.mac, { 'lib/x.txt': 'clean\n' }, 'mac change');
  // A reader that commits a private string to the branch while it reads, then answers as the fixture reader does.
  const reader = join(w.root, 'late-commit-reader.mjs');
  writeFileSync(reader, `import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
const mark = ${JSON.stringify(join(w.root, 'late-done'))};
if (!existsSync(mark)) {
  writeFileSync(mark, '');
  const git = (...a) => spawnSync('git', a, { cwd: ${JSON.stringify(w.mac.trunk)}, stdio: 'ignore' });
  writeFileSync(${JSON.stringify(join(w.mac.trunk, 'late.txt'))}, ${JSON.stringify(PRIVATE_TOKEN)});
  git('add', 'late.txt'); git('commit', '-q', '-m', 'late'); git('push', '-q', 'private', 'mac');
}
const r = spawnSync(process.execPath, [${JSON.stringify(join(FIXTURES, 'fake-strict-engine.mjs'))}, '--read-piece', process.argv[process.argv.length - 1]], { encoding: 'utf8' });
process.stdout.write(r.stdout);
`);
  const r = await w.pa(w.mac, ['flow', 'share'], { env: { PA_FLOW_READ_CMD: JSON.stringify([process.execPath, reader]) }, timeoutMs: 240_000 });
  assert.match(r.last, /^FLOW SHARE PUBLISHED /, r.stdout + r.stderr);
  assert.notEqual(w.trunkTip(w.mac), judged, 'the late commit must exist for this test to mean anything');
  assert.equal(publicTree(w, 'merge'), tree(w, w.mac.trunk, judged));
}));

test('an earlier publication by hand does not hold the night back', T, () => world(async (w) => {
  w.commit(w.mac, { 'lib/x.txt': 'one\n' }, 'mac change');
  const h = await w.handover(w.mac, w.writeMessage(w.mac, 'By hand\n\nBody.\n'));
  assert.match((await w.publish(h.tag)).last, /^FLOW PUBLISH PUBLISHED /);
  w.commit(w.mac, { 'lib/y.txt': 'two\n' }, 'later change');
  const r = await w.runRelease(NIGHT).done;
  assert.match(r.last, /^RELEASE PROMOTED /, r.stdout + r.stderr);
  assert.ok(w.bareTry(w.pub, ['cat-file', '-e', 'refs/heads/main:lib/y.txt']).ok, 'the later change must be in the release');
}));

// The state of 19-23 Dec 2026: the flow's own publication, whose candidate commit is not in this trunk's history, sat on
// merge and every night said "waits", so nothing finished here was released.
test("another machine's publication does not hold this machine's changes back", T, () => world(async (w) => {
  w.commit(w.win, { 'lib/win.txt': 'from the other machine\n' }, 'win change');
  const h = await w.handover(w.win, w.writeMessage(w.win, 'From the other machine\n\nBody.\n'));
  assert.match((await w.publish(h.tag)).last, /^FLOW PUBLISH PUBLISHED /);
  w.commit(w.mac, { 'lib/mac.txt': 'mine\n' }, 'mac change');
  const r = await w.runRelease(NIGHT).done;
  assert.match(r.last, /^RELEASE PROMOTED /, r.stdout + r.stderr);
  for (const f of ['lib/win.txt', 'lib/mac.txt']) assert.ok(w.bareTry(w.pub, ['cat-file', '-e', `refs/heads/main:${f}`]).ok, f);
}));

test('an outside pull request is released first, this machine follows the next night', T, () => world(async (w) => {
  w.commit(w.mac, { 'lib/x.txt': 'mine\n' }, 'mac change');
  const { q } = w.outsiderMerge({ 'contrib.txt': 'theirs\n' }, 61);
  const first = await w.runRelease(NIGHT).done;
  assert.match(first.last, /^RELEASE PROMOTED /, first.stdout + first.stderr);
  assert.equal(w.publicTip('main'), q);
  const second = await w.runRelease(NIGHT).done;
  assert.match(second.last, /^RELEASE PROMOTED /, second.stdout + second.stderr);
  for (const f of ['lib/x.txt', 'contrib.txt']) assert.ok(w.bareTry(w.pub, ['cat-file', '-e', `refs/heads/main:${f}`]).ok, f);
}));
