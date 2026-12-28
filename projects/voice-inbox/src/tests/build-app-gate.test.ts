/**
 * build_app.mjs release gate, over real git folders: an app for the phones is not built while app changes are
 * uncommitted or are only on another computer. Every run ends without an Android SDK, so "no Android SDK found"
 * means the gate let it through. No network: the "private" remote is a folder.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = 'projects/voice-inbox/android/app';
const SCRIPT = 'projects/voice-inbox/scripts/build_app.mjs';
const THROUGH = /no Android SDK found/;
const REFUSED = /not ready for a release/;

function realScript(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, 'scripts', 'build_app.mjs'))) dir = dirname(dir);
  return join(dir, 'scripts', 'build_app.mjs');
}

/** A computer "here" and another one, "there", sharing code through private.git; "there" has one app change more. */
function makeComputers() {
  const root = mkdtempSync(join(tmpdir(), 'vi-build-gate-'));
  const config = join(root, 'gitconfig');
  writeFileSync(config, '');
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: root, USERPROFILE: root, LOCALAPPDATA: root, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  delete env.ANDROID_HOME;
  delete env.ANDROID_SDK_ROOT;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, stdio: 'pipe' });
  const shared = join(root, 'private.git');
  git(root, 'init', '--quiet', '--bare', shared);

  const here = join(root, 'here');
  git(root, 'init', '--quiet', here);
  mkdirSync(join(here, APP), { recursive: true });
  mkdirSync(dirname(join(here, SCRIPT)), { recursive: true });
  copyFileSync(realScript(), join(here, SCRIPT));
  writeFileSync(join(here, APP, 'Main.java'), '// one\n');
  git(here, 'add', '.');
  git(here, 'commit', '--quiet', '-m', 'first');
  git(here, 'remote', 'add', 'private', shared);
  git(here, 'push', '--quiet', 'private', 'HEAD:refs/heads/here');

  const there = join(root, 'there');
  git(root, 'clone', '--quiet', '--branch', 'here', shared, there);
  appendFileSync(join(there, APP, 'Main.java'), '// the fix made there\n');
  git(there, 'commit', '--quiet', '-am', 'the fix made on the other computer');
  git(there, 'push', '--quiet', 'origin', 'HEAD:refs/heads/there');

  const run = (runEnv: NodeJS.ProcessEnv, extra: string[]) => {
    const r = spawnSync(process.execPath, [join(here, SCRIPT), '--gateway', 'https://gateway.example/', ...extra], { env: runEnv, encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  return {
    root, here,
    git: (...args: string[]) => git(here, ...args),
    build: (...extra: string[]) => run(env, extra),
    buildWithoutGit: () => run({ ...env, PATH: root, Path: root }, []),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe('build_app.mjs release gate', () => {
  it('stops a release while a change is only on another computer, and only warns for a trial build', () => {
    const c = makeComputers();
    try {
      const release = c.build();
      assert.equal(release.status, 1);
      assert.match(release.out, /the fix made on the other computer/);
      assert.match(release.out, REFUSED);
      assert.doesNotMatch(release.out, THROUGH);

      const trial = c.build('--out', join(c.root, 'trial'));
      assert.match(trial.out, REFUSED);
      assert.match(trial.out, THROUGH);

      c.git('fetch', '--quiet', 'private');
      c.git('cherry-pick', 'private/there');
      const brought = c.build();
      assert.doesNotMatch(brought.out, REFUSED);
      assert.match(brought.out, THROUGH);
    } finally {
      c.cleanup();
    }
  });

  it('stops a release with an uncommitted app file or an unreachable other computer', () => {
    const c = makeComputers();
    try {
      c.git('pull', '--quiet', 'private', 'there');
      writeFileSync(join(c.here, APP, 'New.java'), '// not committed\n');
      const dirty = c.build();
      assert.equal(dirty.status, 1);
      assert.match(dirty.out, REFUSED);
      assert.match(dirty.out, /New\.java/);
      assert.doesNotMatch(dirty.out, THROUGH);

      rmSync(join(c.here, APP, 'New.java'));
      c.git('remote', 'set-url', 'private', join(c.root, 'gone.git'));
      const offline = c.build();
      assert.equal(offline.status, 1);
      assert.match(offline.out, REFUSED);
      assert.doesNotMatch(offline.out, THROUGH);
    } finally {
      c.cleanup();
    }
  });

  it('sees every computer although this clone follows one branch only, and forgets a computer that is gone', () => {
    const c = makeComputers();
    try {
      c.git('config', 'remote.private.fetch', '+refs/heads/here:refs/remotes/private/here');
      const narrow = c.build();
      assert.equal(narrow.status, 1);
      assert.match(narrow.out, /the fix made on the other computer/);

      c.git('push', '--quiet', 'private', ':refs/heads/there');
      const gone = c.build();
      assert.doesNotMatch(gone.out, REFUSED);
      assert.match(gone.out, THROUGH);
    } finally {
      c.cleanup();
    }
  });

  it('stops a release when git itself does not run', () => {
    const c = makeComputers();
    try {
      const blind = c.buildWithoutGit();
      assert.equal(blind.status, 1);
      assert.match(blind.out, REFUSED);
      c.git('remote', 'remove', 'private');
      assert.match(c.buildWithoutGit().out, THROUGH);
    } finally {
      c.cleanup();
    }
  });

  it('leaves a clone without a "private" remote alone', () => {
    const c = makeComputers();
    try {
      c.git('remote', 'remove', 'private');
      writeFileSync(join(c.here, APP, 'New.java'), '// not committed\n');
      const own = c.build();
      assert.doesNotMatch(own.out, REFUSED);
      assert.match(own.out, THROUGH);
    } finally {
      c.cleanup();
    }
  });
});
