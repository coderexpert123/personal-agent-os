/**
 * end-of-day-commit on a two-repository install: the real job over the real
 * sweep, real git and the real deferral store. The job sweeps one repository
 * per call, so one call must not wipe the other's night counts.
 */
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEndOfDayCommit, type EndOfDayCommitDeps } from '../src/lib/maintenance/jobs/end-of-day-commit.js';
import { runBrainSweep, sweepDeferralsPath, type SweepDeferralsStore } from '../src/lib/brain-sweep.js';
import { appendObservation, busRepoSlug } from '../src/lib/observations.js';
import type { RepoEntry } from '../src/lib/git-repo-set.js';

const DAY = 24 * 60 * 60 * 1000;
const START = Date.now();

let base: string;
let F: string;
let P: string;

function sh(dir: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} in ${dir}: ${r.stderr}`);
  return r.stdout.trim();
}

function put(dir: string, file: string, body: string): void {
  writeFileSync(join(dir, file), body);
  const old = new Date(START - 60 * 60 * 1000);
  utimesSync(join(dir, file), old, old);
}

function newRepo(name: string, tracked: string[]): string {
  const d = join(base, name);
  mkdirSync(d, { recursive: true });
  sh(d, 'init', '-q');
  sh(d, 'config', 'user.email', 'test@example.com');
  sh(d, 'config', 'user.name', 'test');
  for (const f of tracked) writeFileSync(join(d, f), 'seed\n');
  sh(d, 'add', '-A');
  sh(d, 'commit', '-q', '-m', 'seed');
  return d;
}

/** One night of the job. `held` names a repository whose lock is taken. */
async function night(n: number, held?: 'framework' | 'profile') {
  const deps: EndOfDayCommitDeps = {
    loadConfigFn: (async () => ({ git_workflow: { enabled: true, commit: 'end_of_day', report: 'quiet' } })) as never,
    gitRemoteUrlFn: async () => null,
    guardFn: (async () => ({ allowed: true, reason: 'ok' })) as never,
    acquireLockFn: (async (key: string) => held !== (key.endsWith('@profile') ? 'profile' : 'framework')) as never,
    releaseLockFn: (async () => {}) as never,
    sweepFn: (opts) => runBrainSweep({ ...opts, now: START + n * DAY }),
    notifyFn: (async () => ({ sent: true })) as never,
    repoSetFn: async (): Promise<RepoEntry[]> => [{ id: 'framework', root: F }, { id: 'profile', root: P }],
  };
  const res = await runEndOfDayCommit({} as never, deps);
  return res.detail!.repos as Record<string, { committed?: unknown[]; deferred?: Array<{ path: string; reason: string }>; skipped?: string }>;
}

function counts(): Record<string, number> {
  const store = JSON.parse(readFileSync(sweepDeferralsPath(), 'utf8')) as SweepDeferralsStore;
  return Object.fromEntries(Object.entries(store).map(([k, v]) => [k, v.count]));
}

/** Files of every commit after the seed, keyed by the label in its subject. */
function commits(dir: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const sha of sh(dir, 'log', '--format=%H').split('\n').slice(0, -1)) {
    const label = sh(dir, 'show', '-s', '--format=%s', sha).split(' — ')[1];
    out[label] = [...(out[label] ?? []), ...sh(dir, 'show', '--name-only', '--format=', sha).split('\n').filter(Boolean)].sort();
  }
  return out;
}

describe('end-of-day-commit, two repositories', () => {
  let savedHome: string | undefined;

  beforeEach(() => {
    savedHome = process.env.PA_HOME;
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'eod-two-')));
    process.env.PA_HOME = join(base, 'home');
    mkdirSync(process.env.PA_HOME, { recursive: true });
    F = newRepo('framework', ['f-tracked.txt', 'same.txt', 'live.txt']);
    P = newRepo('profile', ['p-tracked.txt', 'same.txt', 'live.txt']);
  });

  afterEach(() => {
    process.env.PA_HOME = savedHome;
    rmSync(base, { recursive: true, force: true });
  });

  function dirtyBoth(): void {
    for (const f of ['f-tracked.txt', 'same.txt', 'f-new.txt']) put(F, f, 'F edit\n');
    for (const f of ['p-tracked.txt', 'same.txt', 'p-new.txt']) put(P, f, 'P edit\n');
  }

  it('unclaimed files defer three nights and commit on the fourth, each in its own repository; a live owner holds its file', async () => {
    dirtyBoth();
    put(F, 'live.txt', 'F edit\n');
    put(P, 'live.txt', 'P in progress\n');
    await appendObservation('live-editor', {
      paths: ['live.txt'], source: 'hook', provider: 'claude', session: 'live-editor', pid: process.pid, repo: busRepoSlug(P),
    });

    const fKeys = ['f-new.txt', 'f-tracked.txt', 'live.txt', 'same.txt'];
    const pKeys = ['profile::live.txt', 'profile::p-new.txt', 'profile::p-tracked.txt', 'profile::same.txt'];

    for (const n of [1, 2, 3]) {
      const r = await night(n);
      assert.deepEqual(r.framework.committed, [], `night ${n} framework`);
      assert.deepEqual(r.profile.committed, [], `night ${n} profile`);
      assert.deepEqual(r.framework.deferred!.map((d) => d.path).sort(), fKeys);
      assert.deepEqual(r.profile.deferred!.map((d) => d.path).sort(), pKeys);
      assert.deepEqual(counts(), Object.fromEntries([...fKeys, ...pKeys].map((k) => [k, n])), `night ${n} counts`);
    }

    const r = await night(4);
    assert.deepEqual(commits(F), { unattributed: ['f-tracked.txt', 'live.txt', 'same.txt'], untracked: ['f-new.txt'] });
    assert.deepEqual(commits(P), { unattributed: ['p-tracked.txt', 'same.txt'], untracked: ['p-new.txt'] });
    assert.equal(sh(F, 'show', 'HEAD:same.txt'), 'F edit');
    assert.equal(sh(P, 'show', 'HEAD:same.txt'), 'P edit');
    assert.equal(sh(F, 'status', '--porcelain'), '');
    assert.equal(sh(P, 'status', '--porcelain'), 'M live.txt');
    assert.deepEqual(r.profile.deferred, [{ path: 'profile::live.txt', reason: 'live-owner:live-editor' }]);
    assert.deepEqual(counts(), { 'profile::live.txt': 4 });
  });

  it('a night that skips one repository keeps its counts', async () => {
    dirtyBoth();
    await night(1);
    assert.equal((await night(2, 'framework')).framework.skipped, 'lock-held');
    assert.equal(counts()['same.txt'], 1);
    assert.equal(counts()['profile::same.txt'], 2);
    assert.equal((await night(3, 'profile')).profile.skipped, 'lock-held');
    assert.equal(counts()['same.txt'], 2);
    assert.equal(counts()['profile::same.txt'], 2);
    await night(4);
    await night(5);
    assert.deepEqual(commits(F), { unattributed: ['f-tracked.txt', 'same.txt'], untracked: ['f-new.txt'] });
    assert.deepEqual(commits(P), { unattributed: ['p-tracked.txt', 'same.txt'], untracked: ['p-new.txt'] });
  });

  it('a staged deletion and a path git refuses do not hold back the rest of the batch', async () => {
    const hook = join(F, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\ngit diff --cached --name-only | grep -qx same.txt && exit 1\nexit 0\n');
    chmodSync(hook, 0o755);
    sh(F, 'rm', '-q', 'live.txt');
    for (const f of ['f-tracked.txt', 'same.txt', 'f-new.txt']) put(F, f, 'F edit\n');
    for (const n of [1, 2, 3]) await night(n);
    await assert.rejects(night(4), /same\.txt: git commit failed/);
    assert.deepEqual(commits(F), { unattributed: ['f-tracked.txt', 'live.txt'], untracked: ['f-new.txt'] });
    assert.equal(sh(F, 'status', '--porcelain'), 'M same.txt', 'the refused file is left unstaged');
    assert.deepEqual(counts(), { 'same.txt': 4 });
  });

  /** Commits a second version of `file`, then writes the first one back. */
  function revert(dir: string, file: string): void {
    put(dir, file, 'newer\n');
    sh(dir, 'commit', '-q', '-am', 'newer — setup');
    put(dir, file, 'seed\n');
  }

  it('a file back at an older version is never committed and holds nothing else back', async () => {
    revert(F, 'same.txt');
    put(F, 'f-tracked.txt', 'F edit\n');
    for (const n of [1, 2, 3, 4]) await night(n);
    assert.deepEqual(commits(F), { setup: ['same.txt'], unattributed: ['f-tracked.txt'] });
    assert.equal(sh(F, 'show', 'HEAD:same.txt'), 'newer');
    assert.deepEqual(counts(), { 'same.txt': 4 });
  });

  it('an owner label does not commit a reverted or re-added file, and the alert says how to settle it', async () => {
    revert(P, 'same.txt');
    put(P, 'p-tracked.txt', 'its own content\n'); // or git pairs its deletion with the re-add as a rename
    sh(P, 'commit', '-q', '-m', 'own content — setup', '--', 'p-tracked.txt');
    sh(P, 'rm', '-q', 'live.txt');
    sh(P, 'commit', '-q', '-m', 'drop — setup');
    put(P, 'live.txt', 'seed\n');
    sh(P, 'add', 'live.txt');
    sh(P, 'rm', '-q', 'p-tracked.txt'); // a staged deletion is an ordinary change
    const sent: Array<{ body: string; severity?: string }> = [];
    let res;
    for (const n of [1, 2, 3]) {
      res = await runBrainSweep({
        now: START + n * DAY, scope: 'tracked', skillHeldLock: true, oneRepoOfTwo: true,
        repoSetFn: async () => [{ id: 'profile', root: P }],
        readLedgerFn: async () => [{ ts: '', kind: 'dispatch-close', paths: ['same.txt', 'live.txt', 'p-tracked.txt'], owner_session: 'owner', owner_topic: null, source: 'test', released_at: null } as never],
        notifyFn: (async (_s: string, body: string, o: { severity?: string }) => { sent.push({ body, severity: o.severity }); }) as never,
      });
    }
    assert.deepEqual(res!.deferred.map((d) => `${d.path} ${d.reason}`).sort(), ['profile::live.txt reverted', 'profile::same.txt reverted']);
    assert.equal(sh(P, 'show', 'HEAD:same.txt'), 'newer');
    assert.equal(sh(P, 'status', '--porcelain', '--', 'p-tracked.txt'), '');
    assert.deepEqual(sent.map((s) => s.severity), ['info', 'info', 'warn']);
    assert.match(sent[2].body, /Went back to an older version, so not saved: profile::live\.txt, profile::same\.txt\./);
    assert.match(sent[2].body, /"pa reconcile --restore <path>" \(leave off any profile:: prefix\) or a deliberate commit settles it/);
  });

  it('a repository whose older-version check fails commits nothing; the other one still does', async () => {
    put(F, 'same.txt', 'F edit\n');
    put(P, 'same.txt', 'P edit\n');
    // An earlier night's count must survive a night the check did not run.
    const earlier = { count: 2, firstAt: new Date(START).toISOString(), lastAt: new Date(START).toISOString(), reason: 'unattributed', scope: 'tracked' };
    writeFileSync(sweepDeferralsPath(), JSON.stringify({ 'same.txt': earlier }));
    const sent: Array<{ subject: string; body: string; severity?: string }> = [];
    const res = await runBrainSweep({
      scope: 'tracked', skillHeldLock: true, alert: false,
      notifyFn: (async (subject: string, body: string, o: { severity?: string }) => { sent.push({ subject, body, severity: o.severity }); }) as never,
      repoSetFn: async () => [{ id: 'framework', root: F }, { id: 'profile', root: P }],
      readLedgerFn: async () => [{ ts: '', kind: 'dispatch-close', paths: ['same.txt'], owner_session: 'owner', owner_topic: null, source: 'test', released_at: null } as never],
      detectDriftFn: async (root) => {
        if (root === F) throw new Error('boom');
        return [];
      },
    });
    assert.deepEqual(res.deferred, [{ path: 'same.txt', reason: 'drift-check-failed' }]);
    assert.deepEqual(sent.map((s) => s.severity), ['warn']);
    assert.match(sent[0].subject, /could not check for older versions/);
    assert.match(sent[0].body, /same\.txt: not saved/);
    assert.deepEqual(JSON.parse(readFileSync(sweepDeferralsPath(), 'utf-8'))['same.txt'], earlier);
    assert.deepEqual(commits(F), {});
    assert.deepEqual(res.committed, [{ label: 'owner', paths: ['profile::same.txt'] }]);
  });

  it('a clean repository does not reset the dirty one', async () => {
    put(F, 'same.txt', 'F edit\n');
    for (const n of [1, 2, 3]) {
      await night(n);
      assert.deepEqual(counts(), { 'same.txt': n });
    }
    await night(4);
    assert.deepEqual(commits(F), { unattributed: ['same.txt'] });
    assert.deepEqual(commits(P), {});
  });
});
