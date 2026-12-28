import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { classifyClaudeText } from '../src/rate-limits-claude.js';
import { flushLog } from '../src/lib/log.js';
import { startDetectorRun } from '../src/lib/systemic-detectors.js';
import { familyLabel } from '../src/lib/self-improver-review-text.js';
import { DEFAULT_SYSTEMIC_CONFIG, SYSTEMIC_FAMILY, type LogRow } from '../src/lib/systemic-types.js';

describe('D15 — a reset time written without a time zone', () => {
  let ph: string;
  let prior: string | undefined;
  beforeEach(async () => {
    prior = process.env.PA_HOME;
    ph = await mkdtemp(join(tmpdir(), 'pa-reset-zone-'));
    process.env.PA_HOME = ph;
  });
  afterEach(async () => {
    await flushLog();
    if (prior === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = prior;
    await rm(ph, { recursive: true, force: true });
  });

  /** The nightly run over whatever the parser itself logged. */
  async function nightly(): Promise<Array<{ count: number; excerpts: string }>> {
    await flushLog();
    const text = await readFile(join(ph, 'app.log.jsonl'), 'utf8').catch(() => '');
    const run = startDetectorRun({ paHome: ph, sinceMs: Date.now() - 3_600_000, untilMs: Date.now() + 1000, config: DEFAULT_SYSTEMIC_CONFIG, shadowPath: join(ph, 'none.jsonl') });
    text.split('\n').filter(Boolean).forEach((line, i) => {
      const row = JSON.parse(line) as LogRow;
      run.onLine(row, Date.parse(row.timestamp as string), { shard: 'app.log.jsonl', line: i + 1 });
    });
    return (await run.finish()).findings
      .filter((f) => f.family === SYSTEMIC_FAMILY.resetZoneGuessed)
      .map((f) => ({ count: f.count, excerpts: f.evidence.map((e) => e.excerpt).join(' | ') }));
  }

  it('reports a zoneless date and time whose zone had to be assumed', async () => {
    classifyClaudeText('Your limit will reset at 2099-10-24 20:24:43', 'claude');
    const [f] = await nightly();
    assert.equal(f?.count, 1);
    assert.match(f.excerpts, /claude.*2099-10-24 20:24:43/);
    assert.doesNotMatch(familyLabel(SYSTEMIC_FAMILY.resetZoneGuessed), /sys|zone-/i);
  });

  it('is silent on a stated zone, a relative wait, and the provider whose zone is known', async () => {
    classifyClaudeText('Your limit will reset at 2099-10-24 20:24:43Z', 'claude');
    classifyClaudeText('Your limit will reset at 2099-10-24T20:24:43+08:00', 'claude');
    classifyClaudeText('Your limit resets in 40 minutes', 'claude');
    classifyClaudeText('Usage limit reached for 5 hour', 'claude');
    // Both forms at once: the relative wait sets the cooldown, so no zone was guessed.
    classifyClaudeText('Usage limit reached for 5 hour. Your limit will reset at 2099-10-24 20:24:43', 'claude');
    classifyClaudeText('Your limit will reset at 2099-10-24 20:24:43', 'zclaude');
    assert.deepEqual(await nightly(), []);
  });
});
