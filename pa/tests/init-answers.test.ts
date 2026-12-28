import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';

// The unattended set-up, through the real command: nobody is at the keyboard, so every ladder
// question is answered from the file.
const PA_BIN = join(__dirname, '..', 'bin', 'pa.js');

function setUp(answers: string, flags = ['--provision']) {
  const root = mkdtempSync(join(tmpdir(), 'pa-init-answers-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  mkdirSync(join(root, 'home', '.claude'), { recursive: true }); // the CLI has run once
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho 1.0.0\n');
  chmodSync(join(bin, 'claude'), 0o755);
  const file = join(root, 'answers.yaml');
  writeFileSync(file, answers);
  const r = spawnSync(process.execPath, [PA_BIN, 'init', ...flags, '--answers', file], {
    cwd: root,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: join(root, 'home'), PA_HOME: join(root, 'pa') },
    input: '',
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { root, r };
}

const ALL = 'connect: yes\nkeep_settings: yes\nhooks: no\nharness: no\nfree_tiers: no\nkeep_copy: no\n';

describe('pa init --provision --answers', { skip: process.platform === 'win32' }, () => {
  it('sets up from the file with nobody at the keyboard', () => {
    const { root, r } = setUp(ALL);
    try {
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /may the assistant connect to it\?.* yes/);
      const settings = JSON.parse(readFileSync(join(root, 'home', '.claude', 'settings.json'), 'utf8'));
      assert.ok(settings.mcpServers['pa-mcp'], 'the accepted CLI is connected');
      assert.equal(settings.hooks, undefined, 'the refused hooks are not added');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a file that leaves a question out is refused before anything is written', () => {
    const { root, r } = setUp(ALL.replace('keep_copy: no\n', ''));
    try {
      assert.notEqual(r.status, 0);
      assert.match(r.stdout + r.stderr, /keep_copy/);
      assert.equal(existsSync(join(root, 'pa')), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('an answers file without --provision is refused, not ignored', () => {
    const { root, r } = setUp(ALL, []);
    try {
      assert.notEqual(r.status, 0);
      assert.match(r.stdout + r.stderr, /--provision --answers/);
      assert.equal(existsSync(join(root, 'pa')), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
