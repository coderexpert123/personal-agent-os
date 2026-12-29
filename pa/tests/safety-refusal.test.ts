import './test-env-guard.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempConfig, createTempSecrets } from './helpers.js';
import { runWithFailover } from '../src/workers.js';
import { isSafetyRefusal, withoutResume, SAFETY_REFUSED_ERROR } from '../src/lib/safety-refusal.js';
import { getWorkerCooldown, clearRateLimitCache } from '../src/rate-limits.js';

const refusal = `API Error: Opus 5.6's safeguards flagged this message (https://www.anthropic.com/legal/aup). This sometimes happens with safe, normal conversations. Claude Code can't respond to this message with Opus 5.6.
Details: [general_harms]`;

describe('safety refusal', () => {
  it('isSafetyRefusal recognises the refusal text and nothing ordinary', () => {
    assert.ok(isSafetyRefusal(refusal));
    assert.ok(!isSafetyRefusal('API Error: something else'));
    assert.ok(!isSafetyRefusal('This is fine'));
    assert.ok(!isSafetyRefusal('safeguards flagged this message somewhere else'));
  });

  it('withoutResume strips --resume and its value', () => {
    const args = ['--resume', 'abc', '--model', 'x'];
    const result = withoutResume(args);
    assert.deepStrictEqual(result, ['--model', 'x']);

    const args2 = ['--resume', 'abc'];
    const result2 = withoutResume(args2);
    assert.deepStrictEqual(result2, []);

    const args3 = ['--model', 'x', '--resume', 'abc'];
    const result3 = withoutResume(args3);
    assert.deepStrictEqual(result3, ['--model', 'x']);

    const args4 = ['--model', 'x'];
    const result4 = withoutResume(args4);
    assert.deepStrictEqual(result4, ['--model', 'x']);

    const args5: string[] | undefined = undefined;
    const result5 = withoutResume(args5);
    assert.strictEqual(result5, undefined);

    const args6 = undefined as string[] | undefined;
    const result6 = withoutResume(args6);
    assert.strictEqual(result6, undefined);
  });
});
describe('a claude run the model refused under its safety rules', () => {
  let dir: string;
  const old = process.env.PA_HOME;
  before(async () => { dir = await mkdtemp(join(tmpdir(), 'pa-refusal-')); process.env.PA_HOME = dir; });
  after(async () => { if (old === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = old; await rm(dir, { recursive: true, force: true }); });

  /** claude refuses when `refuseWhen` (JS over its argv `a`) holds; every call's argv is recorded. */
  async function workers(refuseWhen: string, refusalText = refusal, stdin = false): Promise<void> {
    clearRateLimitCache();
    await rm(join(dir, 'calls.jsonl'), { force: true });
    const read = stdin ? "require('node:fs').readFileSync(0,'utf8')" : "''";
    const record = (name: string) => `const a=process.argv.slice(2);require('node:fs').appendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))},JSON.stringify({w:'${name}',a,p:${read}})+'\\n');`;
    const input = stdin ? { input_mode: 'stdin-text' } : {};
    const claude = join(dir, 'claude.cjs');
    await writeFile(claude, `${record('claude')}if(${refuseWhen}){console.log(${JSON.stringify(refusalText)});process.exit(1)}console.log('from claude')`);
    const next = join(dir, 'w2.cjs');
    await writeFile(next, `${record('w2')}console.log('from w2')`);
    await createTempSecrets(dir, '');
    await createTempConfig(dir, [
      { name: 'claude', command: 'node', args: [claude], ...input, check: 'echo ok', priority: 1, rate_limit_patterns: [] },
      { name: 'w2', command: 'node', args: [next], ...input, check: 'echo ok', priority: 2, rate_limit_patterns: [] },
    ]);
  }
  const calls = async (): Promise<{ w: string; a: string[]; p: string }[]> =>
    (await readFile(join(dir, 'calls.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));

  function assertRetriedFresh(seen: { w: string; a: string[] }[]): void {
    assert.deepEqual(seen.map((c) => c.w), ['claude', 'claude']);
    assert.ok(seen[0].a.includes('--resume'));
    assert.ok(!seen[1].a.includes('--resume') && !seen[1].a.includes('abc'));
    assert.equal(seen[1].a[seen[1].a.indexOf('--model') + 1], 'x');
  }

  it('retries the same worker once without --resume, even under noFallback', async () => {
    await workers("a.includes('--resume')");
    const { result, worker } = await runWithFailover('q', {
      timeout: 10, noFallback: true, getExtraArgs: () => ['--resume', 'abc', '--model', 'x'],
    });
    assert.equal(result.success, true);
    assert.equal(worker, 'claude');
    assertRetriedFresh(await calls());
  });

  it('still refused under noFallback: says so plainly, two calls, no cooldown', async () => {
    await workers('true');
    const { result, worker } = await runWithFailover('q', {
      timeout: 10, noFallback: true, getExtraArgs: () => ['--resume', 'abc', '--model', 'x'],
    });
    assert.equal(result.success, false);
    assert.equal(worker, 'claude');
    assert.equal(result.error, SAFETY_REFUSED_ERROR);
    assert.equal(result.safetyRefused, true);
    assertRetriedFresh(await calls());
    assert.ok(!(await getWorkerCooldown('claude')));
  });

  it('still refused with fallback allowed: the next worker serves', async () => {
    await workers('true');
    const reasons: string[] = [];
    const { result, worker } = await runWithFailover('q', {
      timeout: 10, getExtraArgs: (w) => (w.name === 'claude' ? ['--resume', 'abc', '--model', 'x'] : []),
      onWorkerSwitch: async (p) => { reasons.push(p.reasonText); },
    });
    assert.equal(worker, 'w2');
    assert.match(result.output, /from w2/);
    assert.deepEqual((await calls()).map((c) => c.w), ['claude', 'claude', 'w2']);
    assert.deepEqual(reasons, [SAFETY_REFUSED_ERROR]);
  });

  it('retries fresh with options.extraArgs and leaves the caller\'s array alone', async () => {
    await workers("a.includes('--resume')");
    const extraArgs = ['--resume', 'abc', '--model', 'x'];
    const { result } = await runWithFailover('q', { timeout: 10, noFallback: true, extraArgs });
    assert.equal(result.success, true);
    assertRetriedFresh(await calls());
    assert.deepEqual(extraArgs, ['--resume', 'abc', '--model', 'x']);
  });

  const resumedDispatch = {
    timeout: 10,
    getExtraArgs: (w: { name: string }) => (w.name === 'claude' ? ['--resume', 'abc'] : []),
    handoverSection: (ranBefore: string | undefined) => `handover after ${ranBefore ?? 'nobody'}`,
  };

  const stopped = 'An earlier attempt at this turn was stopped. Check what is already done before repeating any action.';

  it('the fresh retry is sent freshPrompt, the first attempt and the next worker the original', async () => {
    await workers('true', refusal, true);
    await runWithFailover('resumed words', { ...resumedDispatch, freshPrompt: 'fresh words' });
    assert.deepEqual((await calls()).map((c) => [c.w, c.p]), [
      ['claude', 'resumed words\n\nhandover after nobody'],
      ['claude', `fresh words\n\n${stopped}`],
      ['w2', 'resumed words\n\nhandover after nobody'],
    ]);
  });

  it('without freshPrompt the fresh retry keeps the original prompt', async () => {
    await workers("a.includes('--resume')", refusal, true);
    await runWithFailover('resumed words', { ...resumedDispatch, noFallback: true });
    assert.deepEqual((await calls()).map((c) => c.p), [
      'resumed words\n\nhandover after nobody',
      `resumed words\n\n${stopped}`,
    ]);
  });

  it('a reply that only quotes the sentence is not a refusal', async () => {
    await workers('true', 'The log said "safeguards flagged this message" and then stopped.');
    const { result } = await runWithFailover('q', { timeout: 10, noFallback: true, extraArgs: ['--resume', 'abc'] });
    assert.equal(result.success, false);
    assert.notEqual(result.safetyRefused, true);
    assert.notEqual(result.error, SAFETY_REFUSED_ERROR);
    assert.equal((await calls()).length, 1);
  });
});
