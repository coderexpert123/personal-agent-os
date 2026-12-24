// The night's judges with retries: one night can hold several dispatched and terminal rows, and a run can work past the
// end of the window. The last row decides, and a run with a fresh heartbeat is never reported missing or stopped.
import './test-env-guard.js';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'path';
import { resolveFlow } from '../src/lib/git-cadence.js';
import { evalMorning, evalOnHost, judgeOffHost, resetCapsCache, type StatusWithAge } from '../src/lib/flow/detectors.js';
import type { NightRow } from '../src/lib/flow/nights.js';
import type { FlowContext } from '../src/lib/flow/run-git.js';
import type { GitWorkflowConfig } from '../src/types.js';

const NIGHT = '2026-12-05';
const MIN = 60_000;
const at = (day: number, h: number, m: number): Date => new Date(2026, 11, day, h, m, 0);
const row = (event: NightRow['event'], when: Date, over: Partial<NightRow> = {}): NightRow => ({
  v: 1, night: NIGHT, event, at: when.toISOString(), runId: 'r', result: null, class: null, reason: null, detail: null, ...over,
});
const DISPATCHED = row('dispatched', at(5, 23, 0));
const FAILED = row('terminal', at(5, 23, 30), { result: 'DEFERRED', class: 'minor', reason: 'ci-timeout' });
const RETRY = row('dispatched', at(5, 23, 45), { detail: 'release-nightly-retry' });
const PROMOTED = row('terminal', at(6, 2, 0), { result: 'PROMOTED', class: 'ok' });

let home: string;
let ctx: FlowContext;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'flow-detectors-night-'));
  resetCapsCache();
  ctx = {
    trunk: home, paHome: home, degenerate: false,
    refs: { machine: 'mac', private_remote: 'private', machine_branch: 'mac', public_remote: 'public', merge_branch: 'merge', release_branch: 'main' },
    flow: resolveFlow({ flow: { role: 'publisher', nightly: { start: '23:00', deadline: '06:00' }, backup_machines: [] } } as unknown as GitWorkflowConfig),
  };
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); resetCapsCache(); });

function journal(startedAt: Date, heartbeatAt: Date, over: Record<string, unknown> = {}): void {
  const dir = join(home, 'push-flow-journal', 'framework.release');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pf-20261205-230000-aaaa.json'), JSON.stringify({
    runId: 'pf-20261205-230000-aaaa', status: 'running', startedAtMs: startedAt.getTime(), heartbeatAtMs: heartbeatAt.getTime(),
    currentStep: 'ci', currentStepAtMs: heartbeatAt.getTime() - MIN, steps: {}, ...over,
  }));
}
const onHost = (now: Date, nights: NightRow[]): string[] => evalOnHost(ctx, now, { nights }).alarms.map((a) => a.reason);
const status = (phase: string, heartbeatAt: Date, night = NIGHT): StatusWithAge => ({
  v: 1, machine: 'mac', at: heartbeatAt.toISOString(), phase, run: 'r', heartbeatAt: heartbeatAt.toISOString(), night, result: null, ageMin: 0,
});
const offHost = (now: Date, s: StatusWithAge | null): string[] => judgeOffHost(ctx, now, s).alarms.map((a) => a.reason);

describe('on the release machine', () => {
  it('a run that works past 06:00 raises nothing while its heartbeat is fresh', () => {
    journal(at(5, 23, 0), at(6, 6, 4));
    assert.deepEqual(onHost(at(6, 6, 5), [DISPATCHED]), []);
  });
  it('a run that went silent still alarms: heartbeat-stale in the window, no-terminal after it', () => {
    journal(at(5, 23, 0), at(6, 1, 0));
    assert.deepEqual(onHost(at(6, 1, 30), [DISPATCHED]), ['heartbeat-stale']);
    assert.deepEqual(onHost(at(6, 6, 5), [DISPATCHED]), ['no-terminal']);
  });
  it('a retry is judged on its own: the first run\'s terminal row does not cover it', () => {
    journal(at(5, 23, 45), at(5, 23, 50));
    assert.deepEqual(onHost(at(6, 0, 30), [DISPATCHED, FAILED, RETRY]), ['heartbeat-stale']);
    assert.deepEqual(onHost(at(6, 2, 5), [DISPATCHED, FAILED, RETRY, PROMOTED]), []);
  });
  it('a retry sent after the deadline is not missing its result in its first 20 minutes', () => {
    const late = [DISPATCHED, row('terminal', at(6, 5, 49), { result: 'DEFERRED', class: 'minor', reason: 'ci-timeout' }), row('dispatched', at(6, 6, 5), { detail: 'release-nightly-retry' })];
    const morning = (now: Date): string[] => evalMorning(ctx, now, null, { nights: late }).alarms.map((a) => a.reason);
    assert.deepEqual(onHost(at(6, 6, 6), late), []);
    assert.deepEqual(morning(at(6, 6, 6)), []);
    assert.deepEqual(onHost(at(6, 6, 26), late), ['no-terminal']);
    assert.deepEqual(morning(at(6, 6, 30)), ['no-terminal']);
  });
  it('last night\'s run that is still working is not a missing dispatch of the new night', () => {
    journal(at(6, 21, 0), at(6, 23, 19));
    assert.deepEqual(onHost(at(6, 23, 20), [DISPATCHED]), []);
  });
  it('a fix step that outlives its own cap alarms, whatever its attempt number', () => {
    journal(at(5, 23, 0), at(6, 1, 0), { currentStep: 'fixcheck-2', currentStepAtMs: at(6, 0, 55).getTime() });
    assert.deepEqual(onHost(at(6, 1, 1), [DISPATCHED]), ['step-overrun:fixcheck-2']);
  });
  it('a step that has just begun is not judged by the time of the last finished step', () => {
    journal(at(5, 23, 0), at(6, 1, 0), { currentStep: 'power', currentStepAtMs: at(6, 1, 0).getTime(), steps: { precheck: { status: 'done', completedAtMs: at(5, 23, 1).getTime() } } });
    assert.deepEqual(onHost(at(6, 1, 0), [DISPATCHED]), []);
  });
});

describe('on the other machine', () => {
  it('a fresh heartbeat past 06:00 raises nothing; a stale one does', () => {
    assert.deepEqual(offHost(at(6, 6, 5), status('release-running:ci', at(6, 6, 0))), []);
    assert.deepEqual(offHost(at(6, 6, 5), status('release-running:ci', at(6, 5, 0))), ['no-terminal']);
    assert.deepEqual(offHost(at(6, 1, 0), status('release-running:ci', at(6, 0, 0))), ['heartbeat-stale']);
  });
  it('a run that still finishes the night before is not a night that never started', () => {
    assert.deepEqual(offHost(at(6, 23, 20), status('release-running:ci', at(6, 23, 18))), []);
    assert.deepEqual(offHost(at(6, 23, 20), status('release-done:DEFERRED', at(6, 23, 18))), ['not-started']);
  });
});

describe('the morning note', () => {
  it('lists a deferred night only when no later run made it good', () => {
    const items = (nights: NightRow[]): number => evalMorning(ctx, at(6, 7, 30), null, { nights }).items?.length ?? 0;
    assert.equal(items([DISPATCHED, FAILED]), 1);
    assert.equal(items([DISPATCHED, FAILED, RETRY, PROMOTED]), 0);
  });
  it('a night whose run is still working has no missing verdict', () => {
    journal(at(5, 23, 45), at(6, 7, 29));
    assert.deepEqual(evalMorning(ctx, at(6, 7, 30), null, { nights: [DISPATCHED, FAILED, RETRY] }).alarms, []);
  });
});
