// DeepSeek (dsclaude) is the plain Claude Code CLI with DeepSeek's endpoint
// and key, so its transcripts live in the same ~/.claude/projects store as
// the claude-family workers. These tests pin that a deepseek session is
// captured, validated, discovered and resumed on its own worker — and never
// handed across providers through RESUME_COMPATIBLE.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LANE_SESSION_TTL_MS,
  _clearCodeModeMemoryForTest,
  _setSessionHomeDirForTest,
  captureLaneSession,
  claudeSessionPath,
  cwdToClaudeProjectDir,
  isLaneSessionCodeMode,
  isLaneSessionValid,
  laneSessionTranscriptPath,
  resumeArgsForWorker,
  sessionFileExists,
} from '../src/lib/lane-engine/session-resume.js';
import type { ThreadSessionInfo } from '../src/lib/lane-engine/thread-store.js';
import type { CommandResult } from '../src/types.js';

describe('lane session resume: deepseek shares the claude transcript store', () => {
  let home: string;
  let workdir: string;

  const session = (over: Partial<ThreadSessionInfo> = {}): ThreadSessionInfo => ({
    session_id: 'ds-1',
    worker: 'deepseek',
    started_at: new Date().toISOString(),
    ...over,
  });

  const result = (over: Partial<CommandResult> = {}): CommandResult => ({
    success: true,
    output: '',
    exitCode: 0,
    ...over,
  });

  function seedTranscript(sessionId: string, cwd: string): void {
    const projDir = join(home, '.claude', 'projects', cwdToClaudeProjectDir(cwd));
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(projDir, `${sessionId}.jsonl`),
      '{"type":"api-request-route","provider":"customEndpoint"}\n',
      'utf8',
    );
  }

  beforeEach(() => {
    _clearCodeModeMemoryForTest();
    home = mkdtempSync(join(tmpdir(), 'lane-sess-ds-home-'));
    workdir = mkdtempSync(join(tmpdir(), 'lane-sess-ds-wd-'));
    _setSessionHomeDirForTest(home);
  });

  afterEach(() => {
    _setSessionHomeDirForTest(undefined);
    rmSync(home, { recursive: true, force: true });
    rmSync(workdir, { recursive: true, force: true });
  });

  it('captureLaneSession takes a deepseek run result sessionId', async () => {
    const got = await captureLaneSession('deepseek', result({ sessionId: 'ds-1', success: false }), 'pwa-0_4-th153');
    assert.deepEqual(got, { session_id: 'ds-1', worker: 'deepseek', started_at: got?.started_at });
    assert.ok(got?.started_at);
    assert.equal(await captureLaneSession('deepseek', result({ sessionId: undefined }), 'r'), undefined);
  });

  it('isLaneSessionValid checks the claude transcript path for deepseek', async () => {
    seedTranscript('ds-ok', workdir);
    assert.equal(await isLaneSessionValid(session({ session_id: 'ds-ok' }), workdir), true);
    assert.equal(await sessionFileExists(session({ session_id: 'ds-ok' }), workdir), true);
    assert.equal(await isLaneSessionValid(session({ session_id: 'ds-absent' }), workdir), false);
    assert.equal(
      await isLaneSessionValid(
        session({ session_id: 'ds-ok', started_at: new Date(Date.now() - LANE_SESSION_TTL_MS - 60_000).toISOString() }),
        workdir,
      ),
      false,
    );
    assert.equal(await isLaneSessionCodeMode(session({ session_id: 'ds-ok' }), workdir), false);
  });

  it('laneSessionTranscriptPath names the claude transcript for deepseek', async () => {
    seedTranscript('ds-ok', workdir);
    assert.equal(
      await laneSessionTranscriptPath(session({ session_id: 'ds-ok' }), workdir),
      claudeSessionPath('ds-ok', workdir),
    );
  });

  it('resumeArgsForWorker resumes deepseek on deepseek only (no cross-provider handoff)', () => {
    const s = session({ session_id: 'ds-ok' });
    assert.deepEqual(resumeArgsForWorker(s, 'deepseek'), ['--resume', 'ds-ok']);
    for (const other of ['claude', 'zclaude', 'aclaude', 'devin', 'codex', 'kilo']) {
      assert.equal(resumeArgsForWorker(s, other), undefined, `deepseek session is not resume-compatible with ${other}`);
    }
    assert.equal(resumeArgsForWorker(session({ worker: 'claude', session_id: 'c-1' }), 'deepseek'), undefined);
  });
});
