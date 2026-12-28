// E2 (build-spec section 6; operator decision 2026-12-10): the ONE privacy read. Publication into the merge branch
// needs no verdict; the publisher's read before merge moves to main (`pa flow privacy-check`) judges the tree
// and every public commit message, and no other machine starts a read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import { createWorld, launcherPath, standInWorker, World, PRIVATE_TOKEN } from './helpers/flow-world.js';

const T = { timeout: 300_000 };
// No Windows machine starts a privacy read (operator decision 2026-12-10), so the picker behind the read is covered on
// the systems that run it. There each picker call also ends with a process snapshot of 3 s or more on Windows.
const PICKER = process.platform !== 'win32';
const TP = { ...T, skip: PICKER ? false : 'the privacy read never runs on Windows' };
const MSG = 'Add a helper file\n\nAdds one new helper file.\n';

/** `realPicker`: the read goes through the assistant's own CLI picker. Only the tests about the picker, plus one hit, pay for it. */
async function world(fn: (w: World) => Promise<void>, o: { realPicker?: boolean } = {}): Promise<void> {
  const w = await createWorld();
  w.realPicker = o.realPicker ?? false;
  try { await fn(w); } finally { await w.destroy(); }
}

/** mac commit + handover + publication (no read before merge); returns the approval tag. */
async function published(w: World, files: Record<string, string>, message = MSG): Promise<string> {
  w.commit(w.mac, files, 'mac change');
  const h = await w.handover(w.mac, w.writeMessage(w.mac, message));
  assert.match(h.run.last, /^FLOW HANDOVER OK /, h.run.stdout + h.run.stderr);
  const pub = await w.publish(h.tag, 0);
  assert.match(pub.last, /^FLOW PUBLISH PUBLISHED /, pub.stdout + pub.stderr);
  assert.equal(pub.status, 0);
  return h.tag;
}

/** The nightly read over S0..merge on the publisher. */
async function nightlyRead(w: World): Promise<{ last: string; status: number }> {
  const r = await w.pa(w.mac, ['flow', 'privacy-check', '--commit', w.publicTip(), '--since', w.S0]);
  return { last: r.last, status: r.status };
}

// `messageCarriesToken`: the private string sits in the public message itself, and the approval tag holds that
// message verbatim by contract (2.2), so the tag scan skips approval tags there; every record the flow itself
// writes, every output and every ledger line is still scanned.
function assertNoLeak(w: World, messageCarriesToken = false): void {
  assert.ok(w.transcript.length > 0, 'no process output was captured');
  const everything = [...w.transcript, w.allPrivateTagMessages({ skipApprovals: messageCarriesToken }), w.ledgerText()].join('\n');
  assert.ok(!everything.includes(PRIVATE_TOKEN), 'the private token leaked into an output, tag message or ledger line');
}

test('a clean publication passes the nightly read without any earlier read', T, () => world(async (w) => {
  const tag = await published(w, { 'lib/x.txt': 'clean file\n' });
  assert.equal(w.tagNames(w.priv, 'verdict/').length, 0, 'publication must not wait for or record a verdict');
  const r = await nightlyRead(w);
  assert.equal(r.last, 'FLOW PRIVACY CLEAN commits=1');
  assert.equal(r.status, 0);
  assert.deepEqual([...judgedBy(w)], ['fixture-reader']);
  assert.ok(tag);
}));

test('a private string in the tree stops the nightly read (can-fail pair of the clean case)', T, () => world(async (w) => {
  await published(w, { 'lib/x.txt': `value ${PRIVATE_TOKEN}\n` });
  const r = await nightlyRead(w);
  assert.match(r.last, /^FLOW PRIVACY HIT locations=\d+$/);
  assert.equal(r.status, 6);
  assertNoLeak(w);
  assert.deepEqual([...judgedBy(w)], [PICKER ? 'stand-in' : 'fixture-reader']);
}, { realPicker: PICKER }));

test('a private string in a publication message stops the nightly read', T, () => world(async (w) => {
  await published(w, { 'lib/x.txt': 'clean file\n' }, `Mention ${PRIVATE_TOKEN}\n\nBody.\n`);
  const r = await nightlyRead(w);
  assert.match(r.last, /^FLOW PRIVACY HIT locations=\d+$/);
  assert.equal(r.status, 6);
  assertNoLeak(w, true);
}));

test('a read whose engine is refused names the reason, so the nightly alert says why', TP, () => world(async (w) => {
  await published(w, { 'lib/x.txt': 'clean file\n' });
  const engine = launcherPath(join(w.root, 'bin'), 'strict-engine');
  writeFileSync(engine, process.platform === 'win32'
    ? '@echo off\r\necho 429 rate limit\r\nexit /b 1\r\n'
    : '#!/bin/sh\necho "429 rate limit"\nexit 1\n');
  const r = await nightlyRead(w);
  assert.match(r.last, /^FLOW PRIVACY FAILED reason=scan-incomplete detail=strict judged 0\/\d+, stopped class=quota$/);
  assert.equal(r.status, 1);
}, { realPicker: true }));

test('a read that cannot start names the reason too', T, () => world(async (w) => {
  await published(w, { 'lib/x.txt': 'clean file\n' });
  unlinkSync(join(w.mac.home, 'pii-tripwires.txt'));
  const r = await nightlyRead(w);
  assert.equal(r.last, 'FLOW PRIVACY FAILED reason=scan-incomplete detail=no tripwire list');
  assert.equal(r.status, 1);
}));

/** A second CLI in front of the stand-in one, answering with `sh` (POSIX) or `cmd` (Windows) lines. */
function addFirstCli(w: World, sh: string, cmd: string): void {
  const bin = launcherPath(join(w.root, 'bin'), 'first-cli');
  writeFileSync(bin, process.platform === 'win32' ? `@echo off\r\n${cmd}\r\n` : `#!/bin/sh\n${sh}\n`, { mode: 0o755 });
  const cfgFile = join(w.mac.home, 'config.yaml');
  const cfg = yamlParse(readFileSync(cfgFile, 'utf8'));
  cfg.workers.unshift(standInWorker(w.root, 'first-cli', 'first-cli'));
  writeFileSync(cfgFile, yamlStringify(cfg));
}
const judgedBy = (w: World): Set<string> => new Set(
  readFileSync(join(w.mac.home, 'flow', 'strict', 'results.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map((l) => JSON.parse(l)).filter((r) => r.chunk).map((r) => r.engine));

test('a CLI without quota hands the read to the next CLI', TP, () => world(async (w) => {
  await published(w, { 'lib/x.txt': 'clean file\n' });
  addFirstCli(w, 'echo "429 rate limit"; exit 1', 'echo 429 rate limit\r\nexit /b 1');
  const r = await nightlyRead(w);
  assert.equal(r.last, 'FLOW PRIVACY CLEAN commits=1');
  assert.deepEqual([...judgedBy(w)], ['stand-in']);
}, { realPicker: true }));

test('a CLI that is switched off in Settings is never asked', TP, () => world(async (w) => {
  await published(w, { 'lib/x.txt': 'clean file\n' });
  const asked = join(w.root, 'first-cli-asked');
  addFirstCli(w, `echo x >> "${asked}"; echo CLEAN`, `echo x>>"${asked}"\r\necho CLEAN`);
  writeFileSync(join(w.mac.home, 'model-prefs.json'), JSON.stringify({ cli: { 'first-cli': false }, model: {} }));
  const r = await nightlyRead(w);
  assert.equal(r.last, 'FLOW PRIVACY CLEAN commits=1');
  assert.ok(!existsSync(asked), 'a switched-off CLI was asked');
  assert.deepEqual([...judgedBy(w)], ['stand-in']);
}, { realPicker: true }));

test('the Windows peer starts no privacy read', T, () => world(async (w) => {
  w.commit(w.mac, { 'lib/x.txt': 'clean file\n' }, 'mac change');
  const h = await w.handover(w.mac, w.writeMessage(w.mac, MSG));
  assert.match(h.run.last, /^FLOW HANDOVER OK /, h.run.stdout + h.run.stderr);
  const v = w.verdictRef('windows', h.tag);
  assert.equal(await w.peerUntil(() => w.hasTag(v), 15_000), false, 'the peer must not record a verdict');
  assert.equal(w.tagNames(w.priv, 'verdict/').length, 0);
}));

test('publisher hook refuses a push without a ledger intent', T, () => world(async (w) => {
  const pc = `${w.mac.home}/flow/publisher.git`;
  const tip = w.bare(pc, ['rev-parse', 'refs/heads/merge']);
  const raw = w.bare(pc, ['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'raw push']);
  const r = await w.spawnProc('git', ['--git-dir', pc, 'push', 'public', `${raw}:refs/heads/merge`],
    { cwd: w.mac.trunk, env: w.env(w.mac) }).done;
  assert.ok(!r.timedOut, 'the raw push hung');
  assert.notEqual(r.status, 0, 'the raw push must be refused');
  assert.ok(r.stderr.includes('PUBLISHER HOOK REFUSED refs/heads/merge'), r.stderr);
  assert.equal(w.publicTip(), w.S0);
}));
