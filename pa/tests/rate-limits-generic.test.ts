// Generic (no-family) worker rate-limit classification — the 2026-12-20
// routing incident: grok's free-usage limit, deepseek's 402 insufficient
// balance and aclaude's credit-balance fault all fell to the unknown-worker
// default (2 minutes), so the router re-picked each one every 2 minutes
// instead of resting them until their real window. classifyGenericRateLimitText
// (rate-limits-generic.ts) is the LAST classifier stage of classifyRateLimit —
// only workers with no dedicated family reach it, always behind the
// isRateLimited pattern gate.

import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, rm, readFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

const PA_HOME = join(tmpdir(), `rate-limits-generic-test-${process.pid}`);
process.env.PA_HOME = PA_HOME;
process.env.PA_NOTIFY_DISABLED = '1';

import { classifyGenericRateLimitText, GENERIC_EXHAUSTED_BENCH_MINUTES, GENERIC_FREE_TIER_COOLDOWN_MINUTES } from '../src/rate-limits-generic.js';
import { classifyRateLimit, isWorkerCoolingDown, getWorkerCooldown } from '../src/rate-limits.js';
import { flushLog } from '../src/lib/log.js';
import { runWithFailover } from '../src/workers.js';
import { createTempPaHome, createTempConfig, createTempSecrets, cleanup } from './helpers.js';
import type { WorkerConfig } from '../src/types.js';

// REAL captured texts (rate-limit-state rows 2026-12-20).
const GROK_FREE_LIMIT =
  "or: You've reached your free Grok Build usage limit for now. Get SuperGrok for much higher limits, or try again later: https://grok.com";
const DEEPSEEK_BALANCE =
  'API Error: 402 Insufficient Balance (request_id: 52442f23-c682-4a40-8632-21a3f7554fd8) ⚠ claude.ai connectors are d';
const ACLAUDE_BALANCE =
  'Credit balance is too low · Add funds: clau.de/add-funds ⚠ claude.ai connectors are disabled b';

describe('classifyGenericRateLimitText', () => {
  it('classifies the grok free-usage limit as free-tier-exhausted (bounded re-probe, not 2 min)', () => {
    const result = classifyGenericRateLimitText(GROK_FREE_LIMIT);
    assert.ok(result);
    assert.equal(result.classification, 'free-tier-exhausted');
    assert.equal(result.minutes, GENERIC_FREE_TIER_COOLDOWN_MINUTES);
    assert.equal(result.source, 'generic-text');
    assert.match(result.raw ?? '', /free Grok Build usage limit/i);
  });

  it('classifies the deepseek 402 as account-exhausted (terminal billing fault)', () => {
    const result = classifyGenericRateLimitText(DEEPSEEK_BALANCE);
    assert.ok(result);
    assert.equal(result.classification, 'account-exhausted');
    assert.equal(result.minutes, GENERIC_EXHAUSTED_BENCH_MINUTES);
    assert.match(result.raw ?? '', /Insufficient Balance/i);
  });

  it('classifies the aclaude credit-balance fault as account-exhausted', () => {
    const result = classifyGenericRateLimitText(ACLAUDE_BALANCE);
    assert.ok(result);
    assert.equal(result.classification, 'account-exhausted');
    assert.equal(result.minutes, GENERIC_EXHAUSTED_BENCH_MINUTES);
  });

  it('returns null for unrelated text and empty input', () => {
    assert.equal(classifyGenericRateLimitText(''), null);
    assert.equal(classifyGenericRateLimitText('some random error'), null);
    assert.equal(classifyGenericRateLimitText('build succeeded with warnings'), null);
    assert.equal(classifyGenericRateLimitText('Error: 402 contract version mismatch'), null, 'a bare 402 without balance wording stays unclassified');
  });
});

describe('classifyRateLimit — the generic arm fires for no-family workers', () => {
  beforeEach(async () => {
    await rm(PA_HOME, { recursive: true, force: true }).catch(() => {});
  });
  afterEach(async () => {
    await rm(PA_HOME, { recursive: true, force: true }).catch(() => {});
  });

  it('grok free-limit text → free-tier-exhausted through the real classifier', async () => {
    const result = await classifyRateLimit('grok', GROK_FREE_LIMIT, '');
    assert.ok(result, 'the grok text must classify');
    assert.equal(result!.classification, 'free-tier-exhausted');
    assert.equal(result!.minutes, GENERIC_FREE_TIER_COOLDOWN_MINUTES);
    assert.equal(result!.source, 'generic-text');
  });

  it('deepseek 402 text → account-exhausted through the real classifier', async () => {
    const result = await classifyRateLimit('deepseek', DEEPSEEK_BALANCE, '');
    assert.ok(result);
    assert.equal(result!.classification, 'account-exhausted');
    assert.equal(result!.minutes, GENERIC_EXHAUSTED_BENCH_MINUTES);
  });

  it('aclaude credit-balance text → account-exhausted through the real classifier', async () => {
    const result = await classifyRateLimit('aclaude', `${ACLAUDE_BALANCE}\nExited with code 1`, '');
    assert.ok(result);
    assert.equal(result!.classification, 'account-exhausted');
  });

  it('family workers never reach the generic arm (claude-family session path stays authoritative)', async () => {
    const result = await classifyRateLimit('zclaude', DEEPSEEK_BALANCE, '');
    // zclaude has session evidence only: no session errors here → null (the
    // generic arm must NOT rescue it with a text verdict).
    assert.equal(result, null);
  });
});

describe('generic benches through the real failover loop (end-to-end)', () => {
  let tempDir: string;
  let scriptDir: string;

  beforeEach(async () => {
    tempDir = await createTempPaHome();
    await createTempSecrets(tempDir, '');
    scriptDir = join(tmpdir(), `pa-test-generic-bench-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    await mkdir(scriptDir, { recursive: true });
  });
  afterEach(async () => {
    await flushLog();
    await cleanup(tempDir);
    try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
  });

  async function failingWorker(name: string, stderr: string, patterns: string[]): Promise<WorkerConfig> {
    const script = join(scriptDir, `${name}.js`);
    await writeFile(script, `process.stderr.write(${JSON.stringify(stderr)}); process.exit(1);`, 'utf8');
    return {
      name,
      command: 'node',
      args: [script],
      check: 'echo ok',
      priority: 1,
      rate_limit_patterns: patterns,
      input_mode: 'arg',
      check_timeout: 5,
    } as unknown as WorkerConfig;
  }

  async function backup(): Promise<WorkerConfig> {
    const script = join(scriptDir, 'backup.js');
    await writeFile(script, 'process.stdout.write("backup answered");', 'utf8');
    return {
      name: 'w2', command: 'node', args: [script], check: 'echo ok', priority: 2,
      rate_limit_patterns: [], input_mode: 'arg', check_timeout: 5,
    } as unknown as WorkerConfig;
  }

  async function benchPageAttempts(dedupFragment: string): Promise<number> {
    await flushLog();
    let raw = '';
    try { raw = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8'); } catch { return 0; }
    return raw.split('\n').filter((l) => l.includes('"attempting"') && l.includes(dedupFragment)).length;
  }

  it('grok free-limit refusal → the worker rests for the 2 h re-probe, failover answers', async () => {
    await createTempConfig(tempDir, [await failingWorker('grok', GROK_FREE_LIMIT, ['usage limit']), await backup()]);
    const { result, worker } = await runWithFailover('hello', { timeout: 30, resource: 'generic-grok-1' });
    assert.equal(worker, 'w2');
    assert.ok(result.output.includes('backup answered'));
    assert.equal(await isWorkerCoolingDown('grok'), true, 'grok rests on a real bench');
    const bench = await getWorkerCooldown('grok');
    assert.ok(bench);
    assert.equal(bench!.classification, 'free-tier-exhausted');
    const minutes = (new Date(bench!.cooldown_until).getTime() - Date.now()) / 60_000;
    assert.ok(minutes > 115 && minutes <= 121, `2 h re-probe expected, got ~${minutes.toFixed(0)} min`);
    assert.equal(await benchPageAttempts('worker-account-exhausted:grok'), 0, 'a free allowance self-heals — no page');
  });

  it('deepseek 402 refusal → the 4 h terminal bench + the operator page, failover answers', async () => {
    await createTempConfig(tempDir, [await failingWorker('deepseek', DEEPSEEK_BALANCE, ['insufficient balance']), await backup()]);
    const { worker } = await runWithFailover('hello', { timeout: 30, resource: 'generic-deepseek-1' });
    assert.equal(worker, 'w2');
    assert.equal(await isWorkerCoolingDown('deepseek'), true);
    const bench = await getWorkerCooldown('deepseek');
    assert.ok(bench);
    assert.equal(bench!.classification, 'account-exhausted');
    const minutes = (new Date(bench!.cooldown_until).getTime() - Date.now()) / 60_000;
    assert.ok(minutes > 235 && minutes <= 241, `4 h bench expected, got ~${minutes.toFixed(0)} min`);
    assert.equal(await benchPageAttempts('worker-account-exhausted:deepseek'), 1, 'a billing fault needs the operator — the page must fire');
  });
});
