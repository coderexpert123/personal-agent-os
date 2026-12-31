// The job over the real script, a real vault and a scratch home. Every value is made up.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { savedPasswordScrubJob } from '../src/lib/maintenance/jobs/saved-password-scrub.js';
import { validateRegistry } from '../src/lib/maintenance/policy.js';
import { resolvePythonCommand } from '../src/lib/python.js';
import { frameworkRootSync } from '../src/lib/roots.js';

const PASSWORD = 'Invented-Pw!7q-scrub';
const ctx = () => ({ now: Date.now(), everyMs: 1_800_000 });

describe('saved-password-scrub job', () => {
  const root = mkdtempSync(join(tmpdir(), 'pa-scrub-job-'));
  const saved = { ...process.env };
  const record = join(root, 'home', '.codex', 'log', 'run.log');

  before(() => {
    for (const d of ['pa', 'home', 'claude-tmp']) mkdirSync(join(root, d));
    // The interpreter itself: `python3` may be a wrapper that finds it through HOME.
    // The gate names its interpreter in PA_PYTHON; the first python3 on PATH may lack `cryptography`.
    const python = execFileSync(process.env.PA_PYTHON?.trim() || resolvePythonCommand(), ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).trim();
    const site = execFileSync(python, ['-c', 'import cryptography,os;print(os.path.dirname(os.path.dirname(cryptography.__file__)))'], { encoding: 'utf8' }).trim();
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('PA_')) delete process.env[name];
    }
    Object.assign(process.env, {
      HOME: join(root, 'home'),
      USERPROFILE: join(root, 'home'),
      PA_HOME: join(root, 'pa'),
      PA_SCRUB_CLAUDE_TMP: join(root, 'claude-tmp'),
      PA_VAULT_REPO_KEY_DIR: join(root, 'repo-key'),
      PA_VAULT_BACKUP_DIR: join(root, 'drive', 'backup'),
      PYTHON: python,
      PYTHONPATH: site,
    });
    execFileSync(python, [join(frameworkRootSync(), 'pa', 'scripts', 'credential_vault.py'), 'set', '--service', 'library-site', '--password-stdin'],
      { input: `${PASSWORD}\n`, stdio: ['pipe', 'pipe', 'pipe'] });
    mkdirSync(dirname(record), { recursive: true });
  });

  after(() => {
    for (const name of Object.keys(process.env)) {
      if (!(name in saved)) delete process.env[name];
    }
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });

  it('is declared as an in-place pa job every 30 minutes', () => {
    assert.equal(savedPasswordScrubJob.host, 'pa');
    assert.equal(savedPasswordScrubJob.everyMs, 1_800_000);
    assert.equal(savedPasswordScrubJob.destructive, false);
    assert.equal(savedPasswordScrubJob.shedWhenDegraded, true);
    assert.deepEqual(savedPasswordScrubJob.targets, []);
    assert.doesNotThrow(() => validateRegistry([savedPasswordScrubJob]));
  });

  it('stars the value in a record and counts the file', async () => {
    writeFileSync(record, `signed in with ${PASSWORD} today\n`);
    const result = await savedPasswordScrubJob.run(ctx());
    assert.equal(result.touched, 1);
    assert.deepEqual(result.detail, { starred: 1, deferred: 0, heldBack: 0, remaining: 0, full: true, unfinished: false });
    assert.ok(readFileSync(record, 'utf8') === `signed in with ${'*'.repeat(PASSWORD.length)} today\n`, 'the record must be starred');
  });

  it('fails with counts only when a file cannot be written', { skip: process.getuid?.() === 0 }, async () => {
    writeFileSync(record, `${PASSWORD}\n`);
    chmodSync(record, 0o400);
    try {
      await assert.rejects(savedPasswordScrubJob.run(ctx()), (err: Error) => {
        assert.equal(err.message, 'saved password clean-up: 1 file(s) failed, 0 changed');
        return true;
      });
    } finally {
      chmodSync(record, 0o600);
    }
  });
});
