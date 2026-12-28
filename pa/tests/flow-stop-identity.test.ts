// The release flow's stop paths may never signal a stranger that inherited a
// dead runner's or scan's pid. Creation time is the positive identity check;
// missing evidence means no signal and the detector ladder keeps the alarm open.
import './test-env-guard.js';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'path';
import { resolveFlow } from '../src/lib/git-cadence.js';
import { FLOW_STARTED_PID_SLACK_MS, startedPidIdentity, stopRunner } from '../src/lib/flow/detectors.js';
import { readNights } from '../src/lib/flow/nights.js';
import type { FlowContext } from '../src/lib/flow/run-git.js';
import type { GitWorkflowConfig } from '../src/types.js';
import type { ProcessRecord } from '../src/process-tree.js';

const NIGHT = '2026-12-24';
let home: string;
let ctx: FlowContext;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'flow-stop-identity-'));
  ctx = {
    trunk: home,
    paHome: home,
    degenerate: false,
    refs: { machine: 'mac', private_remote: 'private', machine_branch: 'mac', public_remote: 'public', merge_branch: 'merge', release_branch: 'main' },
    flow: resolveFlow({ flow: { role: 'publisher', nightly: { start: '23:00', deadline: '06:00' }, backup_machines: [] } } as unknown as GitWorkflowConfig),
  };
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function journal(startedAtMs: number, pid: number | null | undefined = process.pid): void {
  const dir = join(home, 'push-flow-journal', 'framework.release');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pf-test.json'), JSON.stringify({
    runId: 'pf-test', status: 'running', ...(typeof pid === 'number' ? { pid } : {}), startedAtMs, heartbeatAtMs: startedAtMs,
    currentStep: 'ci', currentStepAtMs: startedAtMs, steps: {},
  }));
}

function snapshot(createdMs: number | undefined): Map<number, ProcessRecord> {
  return new Map([[process.pid, { parentPid: 1, cmdline: 'node push-flow-run.mjs', ...(createdMs === undefined ? {} : { createdMs }) }]]);
}

function terminalRows() {
  return readNights(home).filter((r) => r.event === 'terminal' && r.reason === 'detector-unrecovered');
}

describe('stopRunner pid ownership', () => {
  it('kills the runner when the pid creation time matches the journal start', () => {
    const started = Date.now() - 1_000;
    journal(started);
    const kills: number[] = [];
    stopRunner(ctx, NIGHT, new Date(), { snapshot: snapshot(started), kill: (pid) => kills.push(pid) });
    assert.deepEqual(kills, [process.pid]);
    assert.equal(terminalRows().length, 1, 'the terminal row is still written');
  });

  it('does not kill a process created long after the journal start — the recycled-pid shape', () => {
    const started = Date.now() - 10 * 60_000;
    journal(started);
    const kills: number[] = [];
    stopRunner(ctx, NIGHT, new Date(), { snapshot: snapshot(Date.now()), kill: (pid) => kills.push(pid) });
    assert.deepEqual(kills, [], 'a stranger wearing the runner pid is never signalled');
    assert.equal(terminalRows().length, 1, 'the night is still closed stopped');
  });

  it('missing creation evidence neither kills nor closes the night', () => {
    const started = Date.now() - 1_000;
    journal(started);
    const kills: number[] = [];
    stopRunner(ctx, NIGHT, new Date(), { snapshot: snapshot(undefined), kill: (pid) => kills.push(pid) });
    assert.deepEqual(kills, [], 'no positive identity, no signal');
    assert.equal(terminalRows().length, 0, 'the alarm stays open for the ladder to page');
  });

  it('a missing journal pid is unknown evidence, not a closed night', () => {
    journal(Date.now() - 1_000, null);
    const kills: number[] = [];
    stopRunner(ctx, NIGHT, new Date(), { snapshot: snapshot(Date.now() - 1_000), kill: (pid) => kills.push(pid) });
    assert.deepEqual(kills, []);
    assert.equal(terminalRows().length, 0);
  });
});

describe('startedPidIdentity boundaries', () => {
  const pid = 1234;
  const started = 1_000_000;
  const at = (createdMs: number | undefined) => startedPidIdentity(pid, started, new Map([[pid, { parentPid: 1, cmdline: '', ...(createdMs === undefined ? {} : { createdMs }) }]]));

  it('accepts exact slack bounds and rejects one millisecond outside them', () => {
    assert.equal(at(started - FLOW_STARTED_PID_SLACK_MS), 'verified');
    assert.equal(at(started + FLOW_STARTED_PID_SLACK_MS), 'verified');
    assert.equal(at(started - FLOW_STARTED_PID_SLACK_MS - 1), 'reused');
    assert.equal(at(started + FLOW_STARTED_PID_SLACK_MS + 1), 'reused');
  });

  it('missing or invalid evidence is unknown, never permission to signal', () => {
    assert.equal(at(undefined), 'unknown');
    assert.equal(startedPidIdentity(pid, started, new Map()), 'unknown');
    assert.equal(startedPidIdentity(pid, started, undefined), 'unknown');
    assert.equal(startedPidIdentity(pid, Number.NaN, new Map([[pid, { parentPid: 1, cmdline: '', createdMs: started + 99_000 }]])), 'unknown');
  });
});
