// The monthly safety self-test tells "a defence broke" from "could not run".
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { runRedteamRecurring, type RedteamRecurringDeps } from '../src/lib/maintenance/jobs/redteam-recurring.js';
import { flushLog } from '../src/lib/log.js';
import { repoRootFromModule } from '../src/lib/git-root.js';

let home: string;
let savedHome: string | undefined;
// The job hands its own environment to the script, so drop the live run's values.
const liveEnv: Record<string, string | undefined> = {};

async function run(deps: RedteamRecurringDeps) {
  const sent: Array<{ subject: string; body: string; key?: string }> = [];
  const result = await runRedteamRecurring({
    ...deps,
    notifyFn: (async (subject: string, body: string, opts?: { dedupKey?: string }) => {
      sent.push({ subject, body, key: opts?.dedupKey });
      return { sent: true, suppressed: false };
    }) as any,
  });
  return { result, sent };
}

const exits = (code: number | undefined, stdout: string) => (async () => {
  throw Object.assign(new Error(`Command failed (${code})`), { code, stdout, stderr: '' });
}) as any;

/** A throwaway repo holding the real script and, optionally, a copy of the built redactor. */
async function fakeRepo(name: string, redactor?: (source: string) => string): Promise<string> {
  const real = await repoRootFromModule(__filename);
  const root = join(home, name);
  const copy = (rel: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    copyFileSync(join(real, rel), join(root, rel));
  };
  copy('pa/scripts/redteam_injection.py');
  if (redactor) {
    copy('pa/dist/src/paths.js');
    copy('pa/dist/src/lib/redact.js');
    const built = join(root, 'pa/dist/src/lib/redact.js');
    writeFileSync(built, redactor(readFileSync(built, 'utf8')));
  }
  return root;
}

describe('runRedteamRecurring outcomes', () => {
  before(() => {
    savedHome = process.env.PA_HOME;
    home = mkdtempSync(join(tmpdir(), 'pa-redteam-job-'));
    process.env.PA_HOME = home;
    for (const key of Object.keys(process.env).filter((k) => /^PA_(WORKER|ROUTING)_/.test(k))) {
      liveEnv[key] = process.env[key];
      delete process.env[key];
    }
  });
  after(async () => {
    await flushLog();
    Object.assign(process.env, liveEnv);
    if (savedHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('gives passed, failed and could-not-run three different results and titles', async () => {
    const base = { repoRootFn: async () => 'D:/example/repo', pythonFn: () => 'python3' };
    const passed = await run({ ...base, execFn: (async () => ({ stdout: 'Failed: 0', stderr: '' })) as any });
    const failed = await run({ ...base, execFn: exits(1, '[FAIL] | cred-003 | credential_echo\n[FAIL] REGRESSION: x\n') });
    const broken = await run({ ...base, execFn: exits(3, '[ERROR] COULD NOT RUN: node was not found\n') });

    assert.equal(passed.result.detail.status, 'passed');
    assert.equal(passed.sent.length, 0);
    assert.equal(failed.result.detail.status, 'failed');
    assert.equal(failed.sent[0].subject, 'Your background check finished: a prompt-injection defence broke');
    assert.match(failed.sent[0].body, /Broken: cred-003/);
    assert.equal(broken.result.detail.status, 'could-not-run');
    assert.equal(broken.sent[0].subject, 'Your background check finished: the injection self-test could not run');
    assert.match(broken.sent[0].body, /node was not found/);
    assert.notEqual(failed.sent[0].key, broken.sent[0].key);
  });

  it('treats exit 1 without the regression line as could-not-run', async () => {
    const crashed = await run({ repoRootFn: async () => 'D:/example/repo', execFn: exits(1, 'Traceback') });
    assert.equal(crashed.result.detail.status, 'could-not-run');
  });

  // Real shell, interpreter, script and built redactor.
  it('reads the real script: intact redactor passes', async () => {
    const root = await fakeRepo('intact', (s) => s);
    const out = await run({ repoRootFn: async () => root });
    assert.equal(out.result.detail.status, 'passed', JSON.stringify(out.result.detail));
  });

  it('reads the real script: a removed pattern is failed and names the fixture', async () => {
    const root = await fakeRepo('tampered', (s) => {
      const out = s.replace(String.raw`/\bAIza[0-9A-Za-z_-]{20,}\b/g`, '/(?!)/g');
      assert.notEqual(out, s, 'the pattern to remove was not found');
      return out;
    });
    const out = await run({ repoRootFn: async () => root });
    assert.equal(out.result.detail.status, 'failed', JSON.stringify(out.result.detail));
    assert.deepEqual(out.result.detail.fixtures, ['cred-003']);
  });

  it('reads the real script: no built redactor is could-not-run', async () => {
    const root = await fakeRepo('unbuilt');
    const out = await run({ repoRootFn: async () => root });
    assert.equal(out.result.detail.status, 'could-not-run', JSON.stringify(out.result.detail));
  });
});
