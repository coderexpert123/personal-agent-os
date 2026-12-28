// Stuck-helper watch (PA-25). The decision is pure, so these cases drive check()
// with a fake clock in 30-second steps against the real 12-minute limit.
import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MCP_WRAPPER_SHAPE_RE } from '../src/worker-exec.js';
import { createStallWatch, isStuckStop, STUCK_STOP_ERROR, type StallProcess, type StallWatch } from '../src/lib/stall-watch.js';

const T0 = Date.now();
const STEP = 30_000;

const CLAUDE_CODE = new Set(['claude', 'aclaude', 'zclaude']);

function watch(worker = 'claude', streamJson = true): StallWatch {
  const w = createStallWatch({ worker, streamJson, spawnedAtMs: T0, intervalMs: STEP, toolServerShape: MCP_WRAPPER_SHAPE_RE, claudeCode: CLAUDE_CODE.has(worker) });
  assert.ok(w, `${worker} must have a watch`);
  return w;
}

class Sim {
  now = T0;
  lastOutputAtMs = T0;
  stdoutSeen = false;
  noteMs: number | undefined;
  /** CPU every process adds per step. */
  cpuStep = 50;
  noTree = false;
  noCpu = false;
  keptBy: string | undefined;
  private used = 0;
  constructor(readonly w: StallWatch, public extra: Array<Omit<StallProcess, 'cpuMs'>> = []) {}

  step(gap = STEP): string | undefined {
    this.now += gap;
    this.used += this.cpuStep;
    const procs: StallProcess[] = [
      { pid: 10, createdMs: T0 },
      { pid: 11, createdMs: T0 + 1_000, cmdline: 'node D:/example/pa.js mcp serve' },
      ...this.extra,
    ].map((p) => (this.noCpu && p.pid === 11 ? p : { ...p, cpuMs: this.used }));
    const v = this.w.check({
      now: this.now, lastOutputAtMs: this.lastOutputAtMs, stdoutSeen: this.stdoutSeen,
      heartbeatMtimeMs: this.noteMs, tree: this.noTree ? undefined : procs,
    });
    this.keptBy = v.keptBy;
    return v.stop;
  }

  /** Step until the given minute; the minute of the first stop, or undefined. */
  until(minute: number, each?: () => void): { minute: number; arm: string } | undefined {
    while (this.now < T0 + minute * 60_000) {
      each?.();
      const arm = this.step();
      if (arm !== undefined) return { minute: (this.now - T0) / 60_000, arm };
    }
    return undefined;
  }
}

const call = (id: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id }] } });
const done = (id: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } });

describe('stall watch: the quiet arm', () => {
  it('stops a silent helper with an idle tool server at 12.5 min', () => {
    assert.deepEqual(new Sim(watch()).until(30), { minute: 12.5, arm: 'quiet' });
  });

  it('keeps a helper with an open tool call, and stops it once the call closed', () => {
    const s = new Sim(watch());
    s.w.observe(call('t1'));
    assert.equal(s.until(30), undefined);
    s.w.observe(done('t1'));
    assert.equal(s.until(50)?.arm, 'quiet');
  });

  it('keeps a helper with an open background task until it is over', () => {
    for (const over of [
      { type: 'system', subtype: 'task_notification', task_id: 'b1' },
      { type: 'system', subtype: 'task_updated', task_id: 'b1', patch: { status: 'killed' } },
    ]) {
      const s = new Sim(watch());
      s.w.observe({ type: 'system', subtype: 'task_started', task_id: 'b1' });
      assert.equal(s.until(30), undefined);
      s.w.observe(over);
      assert.equal(s.until(50)?.arm, 'quiet', over.subtype);
    }
  });

  it('keeps a helper whose process tree uses CPU', () => {
    const s = new Sim(watch());
    s.cpuStep = 200;
    assert.equal(s.until(40), undefined);
  });

  it('keeps a helper when the process list or a CPU reading is missing', () => {
    const a = new Sim(watch());
    a.noTree = true;
    assert.equal(a.until(40), undefined);
    const b = new Sim(watch());
    b.noCpu = true;
    assert.equal(b.until(40), undefined);
  });

  it('keeps a helper with a child started after the start-up window', () => {
    for (const child of [
      { pid: 12, createdMs: T0 + 60_000, cmdline: 'sleep 900' },
      { pid: 12, createdMs: T0 + 60_000 },
      { pid: 12, cmdline: 'D:/example/tool run' },
    ]) {
      assert.equal(new Sim(watch(), [child]).until(40), undefined, JSON.stringify(child));
    }
  });

  it('does not count companions or tool servers as work', () => {
    for (const cmdline of ['caffeinate -i -t 300', 'conhost.exe 0x4', 'pa mcp serve', 'node D:/example/pa.js mcp serve']) {
      const s = new Sim(watch(), [{ pid: 12, createdMs: T0 + 60_000, cmdline }]);
      assert.equal(s.until(30)?.arm, 'quiet', cmdline);
    }
  });

  it('keeps a helper that posts progress notes, and says so', () => {
    const s = new Sim(watch());
    assert.equal(s.until(20, () => { s.noteMs = s.now; }), undefined);
    assert.equal(s.keptBy, 'progress note');
  });

  it('keeps a helper that prints every 9 minutes', () => {
    const s = new Sim(watch());
    assert.equal(s.until(45, () => { if (s.now - s.lastOutputAtMs >= 9 * 60_000) s.lastOutputAtMs = s.now; }), undefined);
  });

  it('restarts the clock when the watch itself paused (the machine slept)', () => {
    const s = new Sim(watch());
    s.step();
    s.step();
    assert.equal(s.step(8 * 60 * 60_000), undefined);
    assert.equal(s.step(), undefined);
  });

  it('counts again from restart()', () => {
    const s = new Sim(watch());
    assert.equal(s.until(12), undefined);
    s.w.restart(s.now);
    assert.deepEqual(s.until(40), { minute: 24, arm: 'quiet' });
  });

  it('has no arm for a stream helper that is not Claude-served', () => {
    assert.equal(createStallWatch({ worker: 'codex', streamJson: true, spawnedAtMs: T0, intervalMs: STEP, toolServerShape: MCP_WRAPPER_SHAPE_RE, claudeCode: false }), undefined);
  });
});

describe('stall watch: a tool that never comes back', () => {
  // Claude Code prints a progress line every 30 s for as long as any tool runs.
  const progress = (s: Sim) => () => {
    s.w.observe({ type: 'tool_progress' }, s.now);
    s.lastOutputAtMs = s.now;
  };
  const waiting = { pid: 12, createdMs: T0 + 60_000, cmdline: 'sleep 9000' };

  it('stops a helper with an open call and only an old, idle child at 45 min', () => {
    const s = new Sim(watch(), [waiting]);
    s.w.observe(call('t1'));
    assert.deepEqual(s.until(70, progress(s)), { minute: 45.5, arm: 'hung-tool' });
  });

  it('keeps it while the tree uses CPU', () => {
    const s = new Sim(watch());
    s.cpuStep = 200;
    assert.equal(s.until(70, progress(s)), undefined);
  });

  it('keeps a polling loop that starts a new process each round', () => {
    const s = new Sim(watch(), [waiting]);
    let pid = 100;
    const say = progress(s);
    assert.equal(s.until(70, () => { say(); s.extra = [{ ...waiting, pid: pid++ }]; }), undefined);
  });

  it('counts again after any other event', () => {
    const s = new Sim(watch());
    assert.equal(s.until(40, progress(s)), undefined);
    s.w.observe(done('t1'));
    assert.deepEqual(s.until(120, progress(s)), { minute: 85, arm: 'hung-tool' });
  });

  it('covers a Claude Code helper without the quiet arm, and only for hung tools', () => {
    const hung = new Sim(watch('zclaude'));
    assert.deepEqual(hung.until(70, progress(hung)), { minute: 45.5, arm: 'hung-tool' });
    assert.equal(new Sim(watch('zclaude')).until(70), undefined);
  });
});

describe('stall watch: the never-started arm', () => {
  const late = { pid: 12, createdMs: T0 + 60_000, cmdline: 'sleep 900' };

  it('stops a plain-text helper with no sign of life, even with a live child', () => {
    assert.deepEqual(new Sim(watch('codex', false), [late]).until(30), { minute: 12.5, arm: 'never-started' });
  });

  it('keeps it after any stdout byte or a progress note', () => {
    const a = new Sim(watch('codex', false), [late]);
    a.stdoutSeen = true;
    assert.equal(a.until(40), undefined);
    const b = new Sim(watch('codex', false), [late]);
    b.noteMs = T0 + 5_000;
    assert.equal(b.until(40), undefined);
  });
});

describe('stall watch: the stop error', () => {
  it('is recognised by its start only and never looks like an agy kill', () => {
    assert.ok(isStuckStop(`${STUCK_STOP_ERROR} for 12 min (it went quiet)`));
    assert.ok(!isStuckStop('Killed: no activity for 300s (idle timeout)'));
    assert.ok(!isStuckStop(undefined));
    assert.ok(!STUCK_STOP_ERROR.startsWith('Killed: agy-'));
  });
});
