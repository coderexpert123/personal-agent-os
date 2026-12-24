import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'path';
import { runFlowPullback } from '../src/lib/maintenance/jobs/flow-pullback.js';
import { runFlowExchange } from '../src/lib/maintenance/jobs/flow-exchange.js';
import { runFlowWatch } from '../src/lib/maintenance/jobs/flow-watch.js';
import { runReleaseNightly } from '../src/lib/maintenance/jobs/release-nightly.js';
import { appendNight, readNights, type NightRow } from '../src/lib/flow/nights.js';
import { runEndOfDayCommit } from '../src/lib/maintenance/jobs/end-of-day-commit.js';
import type { EndOfDayCommitDeps } from '../src/lib/maintenance/jobs/end-of-day-commit.js';
import { resolveFlow } from '../src/lib/git-cadence.js';
import { diskBelowFloor } from '../src/lib/flow/watch.js';
import type { GitWorkflowConfig } from '../src/types.js';
import type { RepoEntry } from '../src/lib/git-repo-set.js';
import type { FlowContext } from '../src/lib/flow/run-git.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';

// --- branch-merge-flow WP-17 (build-spec 2.9) --------------------------------
// The three new flow jobs plus the end-of-day dispatch argv of 2.9. Every
// config-reading default (flowContextFn) and every side effect (spawn, git,
// cycle) is injected, so the suite never touches a live config or remote.
// PA_FLOW_DISK_FREE_GB and PA_FLOW_NOTIFY_CMD are the flow's own 2.5/2.12 seams;
// the page sink is the flow E2E's page-recorder fixture, so a disk page is
// asserted as a real page (subject + dedup key), not as a boolean.

const REPO_ROOT = join(__dirname, '..', '..', '..'); // pa/dist/tests → repo root
const PAGE_RECORDER = join(REPO_ROOT, 'pa', 'tests', 'fixtures', 'flow', 'page-recorder.mjs');

const shellq = (s: string): string =>
  process.platform === 'win32' ? `"${s.replace(/"/g, '\\"')}"` : `'${s.replace(/'/g, `'\\''`)}'`;

/** Fixed clocks against a 22:00 → 06:00 window (local time). */
const IN_WINDOW = new Date(2026, 11, 5, 23, 0, 0); // night 2026-12-05
const PAST_MIDNIGHT = new Date(2026, 11, 6, 1, 0, 0); // still night 2026-12-05
const OUT_OF_WINDOW = new Date(2026, 11, 5, 12, 0, 0);
const NIGHT = '2026-12-05';

interface Pages {
  read(): Array<{ subject: string; severity: string; dedupKey: string; body: string }>;
}

let home: string;
let pagesFile: string;
let pages: Pages;

function ctxAt(now: Date): MaintenanceJobContext {
  return { now: now.getTime(), everyMs: 300_000 };
}

function flowCtx(opts: {
  /** `'none'` means the config has NO `role` / no `nightly` block at all — an
   *  explicit undefined would trip the destructuring default and land on the
   *  fixture default ('publisher' / the 22:00→06:00 window). */
  role?: 'publisher' | 'peer' | 'none';
  nightly?: { start: string; deadline: string } | 'none';
} = {}): FlowContext {
  const { role = 'publisher' } = opts;
  const nightly = opts.nightly === undefined ? { start: '22:00', deadline: '06:00' } : opts.nightly;
  const gw = {
    flow: { ...(role !== 'none' ? { role } : {}), ...(typeof nightly === 'object' ? { nightly } : {}) },
  } as GitWorkflowConfig;
  return {
    trunk: join(home, 'trunk'),
    refs: {
      machine: 'mac',
      private_remote: 'origin',
      machine_branch: 'main',
      public_remote: 'public',
      merge_branch: 'merge',
      release_branch: 'main',
    },
    flow: resolveFlow(gw),
    paHome: home,
    degenerate: false,
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'wp17-flow-jobs-'));
  mkdirSync(join(home, 'flow'), { recursive: true });
  pagesFile = join(home, 'pages.jsonl');
  process.env.PA_HOME = home;
  process.env.PA_FLOW_DISK_FREE_GB = '100';
  process.env.PA_FLOW_NOTIFY_CMD =
    `${shellq(process.execPath)} ${shellq(PAGE_RECORDER)} --pages-file ${shellq(pagesFile)}`;
  pages = {
    read() {
      if (!existsSync(pagesFile)) return [];
      return readFileSync(pagesFile, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as { subject: string; severity: string; dedupKey: string; body: string });
    },
  };
});

afterEach(() => {
  delete process.env.PA_FLOW_DISK_FREE_GB;
  delete process.env.PA_FLOW_PAGE_FILE_GB;
  delete process.env.PA_FLOW_NOTIFY_CMD;
  rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------- release-nightly

describe('release-nightly (2.9)', () => {
  function harness(flow: FlowContext) {
    const spawns: FlowContext[] = [];
    const deps = {
      flowContextFn: () => flow,
      spawnCadenceFn: (ctx: FlowContext) => {
        spawns.push(ctx);
        return true;
      },
    };
    return { spawns, deps };
  }

  it('dispatches once inside the window and records the dispatched row; a second pass in the same window never dispatches', async () => {
    const flow = flowCtx();
    const { spawns, deps } = harness(flow);

    const first = await runReleaseNightly(ctxAt(IN_WINDOW), deps);
    assert.equal(first.touched, 1, JSON.stringify(first.detail));
    assert.deepEqual(first.detail, { dispatched: true, night: NIGHT });
    assert.equal(spawns.length, 1, 'the wrapper is dispatched once');

    const second = await runReleaseNightly(ctxAt(IN_WINDOW), deps);
    assert.equal(second.touched, 0);
    assert.equal((second.detail as { skipped?: string }).skipped, 'already-dispatched');
    assert.equal(spawns.length, 1, 'never twice in a night');
  });

  it('dispatches the wrapper with --force (the dispatched row is the once-per-night guard)', async () => {
    const flow = flowCtx();
    const extras: string[][] = [];
    const r = await runReleaseNightly(ctxAt(IN_WINDOW), {
      flowContextFn: () => flow,
      spawnCadenceFn: (_ctx: FlowContext, extra: string[]) => { extras.push(extra); return true; },
    });
    assert.equal(r.touched, 1, JSON.stringify(r.detail));
    assert.deepEqual(extras, [['--force']]);
  });

  it('a window that crosses midnight dispatches for the night it started (past 00:00)', async () => {
    const flow = flowCtx();
    const { spawns, deps } = harness(flow);

    const r = await runReleaseNightly(ctxAt(PAST_MIDNIGHT), deps);
    assert.equal(r.touched, 1, JSON.stringify(r.detail));
    assert.deepEqual(r.detail, { dispatched: true, night: NIGHT });
    assert.equal(spawns.length, 1);
  });

  it('never dispatches outside the window', async () => {
    const flow = flowCtx();
    const { spawns, deps } = harness(flow);

    const r = await runReleaseNightly(ctxAt(OUT_OF_WINDOW), deps);
    assert.equal(r.touched, 0);
    assert.equal((r.detail as { skipped?: string }).skipped, 'outside-window');
    assert.equal(spawns.length, 0, 'nothing is dispatched at midday');
  });

  it('never dispatches without flow.nightly', async () => {
    const flow = flowCtx({ nightly: 'none' });
    const { spawns, deps } = harness(flow);

    const r = await runReleaseNightly(ctxAt(IN_WINDOW), deps);
    assert.equal(r.touched, 0);
    assert.equal((r.detail as { skipped?: string }).skipped, 'no-nightly');
    assert.equal(spawns.length, 0);
  });

  it('never dispatches with role peer or with no role at all', async () => {
    const peer = flowCtx({ role: 'peer' });
    const peerRun = harness(peer);
    const r1 = await runReleaseNightly(ctxAt(IN_WINDOW), peerRun.deps);
    assert.equal((r1.detail as { skipped?: string }).skipped, 'not-publisher');
    assert.equal(peerRun.spawns.length, 0);

    const none = flowCtx({ role: 'none' });
    const noneRun = harness(none);
    const r2 = await runReleaseNightly(ctxAt(IN_WINDOW), noneRun.deps);
    assert.equal((r2.detail as { skipped?: string }).skipped, 'no-role');
    assert.equal(noneRun.spawns.length, 0);
  });

  it('below the disk floor it pages the flow disk alarm and dispatches nothing; above the floor the dispatch happens (can-fail pair)', async () => {
    process.env.PA_FLOW_DISK_FREE_GB = '2';
    const flow = flowCtx();
    const { spawns, deps } = harness(flow);

    const below = await runReleaseNightly(ctxAt(IN_WINDOW), deps);
    assert.equal(below.touched, 0);
    assert.equal((below.detail as { skipped?: string }).skipped, 'disk-floor');
    assert.equal(spawns.length, 0, 'a below-floor machine never dispatches the release');

    const diskPages = pages.read().filter((p) => p.dedupKey === 'flow:disk:mac');
    assert.equal(diskPages.length, 1, JSON.stringify(pages.read()));
    assert.equal(diskPages[0].subject, 'Release flow alarm: disk below 8 GiB on mac');
    assert.equal(diskPages[0].severity, 'error');
    // An error page is minted as a failed card (2026-12-10): the only new card the phone rings for.
    assert.equal((diskPages[0] as { failed?: boolean }).failed, true, 'an error page passes --failed');

    // Can-fail: the same pass with a healthy disk dispatches (the floor check is
    // what stopped it above, not the window or the ledger).
    process.env.PA_FLOW_DISK_FREE_GB = '100';
    const healthy = await runReleaseNightly(ctxAt(IN_WINDOW), deps);
    assert.equal(healthy.touched, 1, JSON.stringify(healthy.detail));
    assert.equal(spawns.length, 1);
  });
});

// A night that ended STOPPED or DEFERRED is started again by the same job until it is PROMOTED or QUIET.
describe('release-nightly finishes a failed night', () => {
  const MIN = 60_000;
  const ENDED = new Date(2026, 11, 6, 1, 0, 0); // the first run of night 2026-12-05 ended at 01:00
  const after = (min: number): Date => new Date(ENDED.getTime() + min * MIN);
  const row = (event: NightRow['event'], at: Date, over: Partial<NightRow> = {}): void => appendNight(home, {
    v: 1, night: NIGHT, event, at: at.toISOString(), runId: 'r', result: null, class: null, reason: null, detail: null, ...over,
  });
  const failed = (at: Date, reason: string, over: Partial<NightRow> = {}): void =>
    row('terminal', at, { result: 'DEFERRED', class: 'minor', reason, ...over });
  const night = (reason: string, over: Partial<NightRow> = {}): void => {
    row('dispatched', new Date(2026, 11, 5, 22, 0, 0), { detail: 'release-nightly-dispatch' });
    failed(ENDED, reason, over);
  };
  const journal = (doc: Record<string, unknown>): void => {
    const dir = join(home, 'push-flow-journal', 'framework.release');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'pf-20261205-220000-aaaa.json'), JSON.stringify({ runId: 'pf-20261205-220000-aaaa', ...doc }));
  };
  function job() {
    const spawns: string[][] = [];
    const flow = flowCtx();
    return {
      spawns,
      run: async (now: Date) => (await runReleaseNightly(ctxAt(now), {
        flowContextFn: () => flow,
        spawnCadenceFn: (_c: FlowContext, extra: string[]) => { spawns.push(extra); return true; },
      })).detail as { skipped?: string; dispatched?: boolean; night?: string; retry?: number },
    };
  }

  for (const [reason, over] of [
    ['ci-timeout', {}], ['ci-infra', {}], ['privacy-unfinished', {}], ['not-on-ac-power', {}],
    ['red-after-fixes', { result: 'STOPPED', class: 'major' }], ['crashed', { result: 'STOPPED', class: 'major' }],
  ] as Array<[string, Partial<NightRow>]>) {
    it(`starts the release again 15 minutes after ${reason}`, async () => {
      night(reason, over);
      const j = job();
      assert.equal((await j.run(after(14))).skipped, 'backoff');
      const r = await j.run(after(15));
      assert.deepEqual([r.dispatched, r.night, r.retry], [true, NIGHT, 1]);
      assert.deepEqual(j.spawns, [['--force']], 'a fresh run, not a resumed journal');
      const last = readNights(home).pop();
      assert.deepEqual([last?.event, last?.night], ['dispatched', NIGHT], 'the retry belongs to the night it finishes');
      assert.equal((await j.run(after(20))).skipped, 'already-dispatched', 'one retry per failure');
    });
  }

  it('waits 15, 30, 60, 120, then every 240 minutes', async () => {
    night('ci-timeout');
    const j = job();
    let end = ENDED;
    for (const wait of [15, 30, 60, 120, 240, 240]) {
      assert.equal((await j.run(new Date(end.getTime() + (wait - 1) * MIN))).skipped, 'backoff', `before ${wait}`);
      const at = new Date(end.getTime() + wait * MIN);
      assert.equal((await j.run(at)).dispatched, true, `after ${wait}`);
      end = new Date(at.getTime() + MIN);
      failed(end, 'ci-timeout');
    }
  });

  for (const reason of ['privacy-hit', 'main-not-ancestor', 'unexplained-public-commit', 'publisher-key']) {
    it(`never retries ${reason}: only a person can clear it`, async () => {
      night(reason, { result: 'STOPPED', class: 'major' });
      const j = job();
      assert.equal((await j.run(after(600))).skipped, 'human-needed');
      assert.equal(j.spawns.length, 0);
    });
  }

  it('leaves a released or quiet night alone', async () => {
    for (const [result, cls] of [['PROMOTED', 'ok'], ['QUIET', 'quiet']] as const) {
      night('', { result, class: cls, reason: null });
      const j = job();
      assert.equal((await j.run(after(300))).skipped, 'released', result);
      assert.equal(j.spawns.length, 0);
    }
  });

  it('starts nothing within three hours of the next window', async () => {
    night('ci-timeout');
    const j = job();
    assert.equal((await j.run(new Date(2026, 11, 6, 19, 1, 0))).skipped, 'near-next-window');
    assert.equal((await j.run(new Date(2026, 11, 6, 19, 0, 0))).dispatched, true, '19:00 is exactly three hours before 22:00');
  });

  it('never doubles a run that is still working, not even at the start of the next window', async () => {
    const now = new Date(2026, 11, 6, 22, 5, 0);
    night('ci-timeout');
    row('dispatched', after(15), { detail: 'release-nightly-retry' });
    journal({ status: 'running', startedAtMs: after(16).getTime(), heartbeatAtMs: now.getTime() - MIN });
    const j = job();
    assert.equal((await j.run(now)).skipped, 'runner-live');
    journal({ status: 'succeeded', startedAtMs: after(16).getTime(), heartbeatAtMs: now.getTime() - MIN });
    assert.deepEqual((await j.run(now)), { dispatched: true, night: '2026-12-06' }, 'the new night starts once the run has ended');
  });

  it('pages once per night, on the third failed run in a row', async () => {
    night('ci-timeout');
    const j = job();
    await j.run(after(1));
    failed(after(2), 'not-on-ac-power');
    await j.run(after(3));
    assert.equal(pages.read().length, 0, 'two failures stay quiet');
    failed(after(4), 'red-after-fixes', { result: 'STOPPED', class: 'major' });
    await j.run(after(5));
    failed(after(6), 'ci-timeout');
    await j.run(after(7));
    assert.deepEqual(pages.read().map((p) => [p.subject, p.dedupKey]),
      [['Nightly release failed 3 times in a row: red-after-fixes', `flow:failing:${NIGHT}`]]);
  });

  it('stops after three runs of a night that spent their repairs', async () => {
    night('red-after-fixes', { result: 'STOPPED', class: 'major' });
    const j = job();
    let end = ENDED;
    for (const wait of [15, 30]) {
      const at = new Date(end.getTime() + wait * MIN);
      assert.equal((await j.run(at)).dispatched, true);
      end = new Date(at.getTime() + MIN);
      failed(end, 'red-after-fixes', { result: 'STOPPED', class: 'major' });
    }
    assert.equal((await j.run(new Date(end.getTime() + 300 * MIN))).skipped, 'repair-limit');
    assert.equal(j.spawns.length, 2);
  });

  it('does not count a main gate that died toward the repair limit', async () => {
    const died = { result: 'STOPPED', class: 'major', detail: 'gate died without GATE_EXIT (code 137)' } as const;
    night('crashed', died);
    const j = job();
    let end = ENDED;
    for (const wait of [15, 30, 60]) {
      const at = new Date(end.getTime() + wait * MIN);
      assert.equal((await j.run(at)).dispatched, true);
      end = new Date(at.getTime() + MIN);
      failed(end, 'crashed', died);
    }
  });

  it('counts a repair gate that died without a verdict toward the repair limit', async () => {
    const died = { result: 'STOPPED', class: 'major', detail: 'fixgate died without GATE_EXIT (code 124, cap)' } as const;
    night('crashed', died);
    const j = job();
    let end = ENDED;
    for (const wait of [15, 30]) {
      const at = new Date(end.getTime() + wait * MIN);
      assert.equal((await j.run(at)).dispatched, true);
      end = new Date(at.getTime() + MIN);
      failed(end, 'crashed', died);
    }
    assert.equal((await j.run(new Date(end.getTime() + 300 * MIN))).skipped, 'repair-limit');
    assert.equal(j.spawns.length, 2);
  });

  it('pages a stop only a person can clear, once, under the runner\'s own key', async () => {
    night('privacy-hit', { result: 'STOPPED', class: 'major' });
    const j = job();
    await j.run(after(5));
    await j.run(after(600));
    assert.deepEqual(pages.read().map((p) => [p.subject, p.dedupKey]),
      [['Nightly release stopped: privacy-hit', `flow:stopped:${NIGHT}`]]);
  });

  it('a dispatch that never became a run counts as a failure after 45 minutes; an unfinished journal does not', async () => {
    row('dispatched', ENDED, { detail: 'release-nightly-dispatch' });
    const j = job();
    assert.equal((await j.run(after(44))).skipped, 'already-dispatched');
    journal({ status: 'running', startedAtMs: after(1).getTime(), heartbeatAtMs: after(2).getTime() });
    assert.equal((await j.run(after(46))).skipped, 'already-dispatched', 'push-flow-resume owns an unfinished journal');
    rmSync(join(home, 'push-flow-journal'), { recursive: true });
    assert.equal((await j.run(after(46))).skipped, 'backoff');
    assert.deepEqual([readNights(home).pop()?.event, readNights(home).pop()?.reason], ['terminal', 'run-lost']);
    assert.equal((await j.run(after(61))).dispatched, true);
  });
});

// --------------------------------------------------------------------- flow-watch

describe('flow-watch (2.9)', () => {
  function harness(flow: FlowContext) {
    const watched: string[] = [];
    const peered: string[] = [];
    const deps = {
      flowContextFn: () => flow,
      watchCycleFn: async (_ctx: FlowContext, emit: (l: string) => void) => {
        watched.push('watch');
        emit('FLOW WATCH cycle');
      },
      peerCycleFn: async (_ctx: FlowContext, emit: (l: string) => void) => {
        peered.push('peer');
        emit('FLOW PEER cycle');
      },
    };
    return { watched, peered, deps };
  }

  it('runs one publisher cycle for role publisher', async () => {
    const { watched, peered, deps } = harness(flowCtx({ role: 'publisher' }));
    const r = await runFlowWatch(ctxAt(IN_WINDOW), deps);
    assert.deepEqual(watched, ['watch'], 'exactly one publisher cycle');
    assert.deepEqual(peered, [], 'a publisher never runs the peer cycle');
    assert.equal(r.touched, 1);
    assert.deepEqual(r.detail, { cycle: 'publisher' });
  });

  it('runs one peer cycle for role peer', async () => {
    const { watched, peered, deps } = harness(flowCtx({ role: 'peer' }));
    const r = await runFlowWatch(ctxAt(IN_WINDOW), deps);
    assert.deepEqual(peered, ['peer'], 'exactly one peer cycle');
    assert.deepEqual(watched, [], 'a peer never runs the publisher cycle');
    assert.equal(r.touched, 1);
    assert.deepEqual(r.detail, { cycle: 'peer' });
  });

  it('a config with no flow.role runs no cycle', async () => {
    const { watched, peered, deps } = harness(flowCtx({ role: 'none' }));
    const r = await runFlowWatch(ctxAt(IN_WINDOW), deps);
    assert.equal((r.detail as { skipped?: string }).skipped, 'no-role');
    assert.deepEqual(watched, []);
    assert.deepEqual(peered, []);
  });

  it('below the disk floor it pages the flow disk alarm and runs no cycle', async () => {
    process.env.PA_FLOW_DISK_FREE_GB = '2';
    const { watched, peered, deps } = harness(flowCtx({ role: 'publisher' }));
    const r = await runFlowWatch(ctxAt(IN_WINDOW), deps);
    assert.equal((r.detail as { skipped?: string }).skipped, 'disk-floor');
    assert.deepEqual(watched, [], 'no cycle below the floor');
    assert.deepEqual(peered, [], 'no cycle below the floor');
    const diskPages = pages.read().filter((p) => p.dedupKey === 'flow:disk:mac');
    assert.equal(diskPages.length, 1, JSON.stringify(pages.read()));
    assert.equal(diskPages[0].subject, 'Release flow alarm: disk below 8 GiB on mac');
  });
});

// ------------------------------------------------------------------ flow-pullback

describe('flow-pullback (2.9)', () => {
  const SHA_A = 'a'.repeat(40);
  const SHA_B = 'b'.repeat(40);

  interface PullbackHarness {
    gitCalls: string[][];
    spawns: Array<{ args: string[]; cwd: string; detached?: boolean; unref?: boolean }>;
    deps: NonNullable<Parameters<typeof runFlowPullback>[1]>;
  }

  function harness(
    flow: FlowContext,
    git: (args: string[], cwd: string) => { code: number; stdout: string; stderr: string },
  ): PullbackHarness {
    const gitCalls: string[][] = [];
    const spawns: PullbackHarness['spawns'] = [];
    const deps = {
      flowContextFn: () => flow,
      gitFn: (args: string[], cwd: string) => {
        gitCalls.push(args);
        return git(args, cwd);
      },
      spawnFn: ((_cmd: string, args: string[], opts: { cwd: string; detached?: boolean }) => {
        spawns.push({ args, cwd: opts.cwd, detached: opts.detached, unref: false });
        return { unref() { spawns[spawns.length - 1]!.unref = true; } };
      }) as never,
    };
    return { gitCalls, spawns, deps };
  }

  /** trunk tip == public tip, or the public tip is an ancestor of the trunk. */
  const upToDate = (publicTip: string, trunkTip: string) => (_args: string[], _cwd: string) =>
    _args[0] === 'ls-remote'
      ? { code: 0, stdout: `${publicTip}\trefs/heads/main\n`, stderr: '' }
      : _args[0] === 'rev-parse'
        ? { code: 0, stdout: `${trunkTip}\n`, stderr: '' }
        : { code: 0, stdout: '', stderr: '' }; // merge-base --is-ancestor: exit 0

  it('acts only when the release tip is not in the trunk: `pa update --from release` detached in the trunk', async () => {
    const flow = flowCtx();
    // release tip exists remotely, but the trunk does not have it (merge-base exits 128/1)
    const h = harness(flow, (args) =>
      args[0] === 'ls-remote'
        ? { code: 0, stdout: `${SHA_B}\trefs/heads/main\n`, stderr: '' }
        : args[0] === 'rev-parse'
          ? { code: 0, stdout: `${SHA_A}\n`, stderr: '' }
          : { code: 1, stdout: '', stderr: 'fatal: not an ancestor' },
    );
    const r = await runFlowPullback(ctxAt(IN_WINDOW), h.deps);
    assert.equal(r.touched, 1, JSON.stringify(r.detail));
    assert.equal(h.spawns.length, 1, 'exactly one detached update');
    const s = h.spawns[0]!;
    assert.equal(s.args[0], join(REPO_ROOT, 'pa', 'dist', 'bin', 'pa.js'), 'the pa CLI entry');
    assert.deepEqual(s.args.slice(1), ['update', '--from', 'release']);
    assert.equal(s.cwd, flow.trunk, 'the update runs against the trunk');
    assert.equal(s.detached, true, 'detached: the maintenance lane never blocks on the build');
    assert.equal(s.unref, true, 'the child is unref()d');
  });

  it('skips when the release tip is the trunk tip or an ancestor of it', async () => {
    const flow = flowCtx();
    const same = harness(flow, upToDate(SHA_A, SHA_A));
    const r1 = await runFlowPullback(ctxAt(IN_WINDOW), same.deps);
    assert.equal((r1.detail as { skipped?: string }).skipped, 'up-to-date');
    assert.equal(same.spawns.length, 0);

    const ancestor = harness(flow, upToDate(SHA_A, SHA_B));
    const r2 = await runFlowPullback(ctxAt(IN_WINDOW), ancestor.deps);
    assert.equal((r2.detail as { skipped?: string }).skipped, 'up-to-date');
    assert.equal(ancestor.spawns.length, 0, 'a trunk that already contains main never pulls');
  });

  it('an unreachable public remote is a cannot-check skip, never an act', async () => {
    const flow = flowCtx();
    const h = harness(flow, () => ({ code: 128, stdout: '', stderr: 'fatal: could not read Username' }));
    const r = await runFlowPullback(ctxAt(IN_WINDOW), h.deps);
    assert.equal((r.detail as { skipped?: string }).skipped, 'cannot-check');
    assert.equal(h.spawns.length, 0);
  });

  it('a config with no flow.role never queries git at all', async () => {
    const flow = flowCtx({ role: 'none' });
    const h = harness(flow, upToDate(SHA_A, SHA_A));
    const r = await runFlowPullback(ctxAt(IN_WINDOW), h.deps);
    assert.equal((r.detail as { skipped?: string }).skipped, 'no-role');
    assert.deepEqual(h.gitCalls, [], 'no ls-remote without a role');
    assert.equal(h.spawns.length, 0);
  });

  it('below the disk floor it pages the flow disk alarm before any git query', async () => {
    process.env.PA_FLOW_DISK_FREE_GB = '2';
    const flow = flowCtx();
    const h = harness(flow, () => { throw new Error('git must not run below the floor'); });
    const r = await runFlowPullback(ctxAt(IN_WINDOW), h.deps);
    assert.equal((r.detail as { skipped?: string }).skipped, 'disk-floor');
    assert.deepEqual(h.gitCalls, [], 'the disk check runs before the git queries');
    assert.equal(h.spawns.length, 0);
    const diskPages = pages.read().filter((p) => p.dedupKey === 'flow:disk:mac');
    assert.equal(diskPages.length, 1, JSON.stringify(pages.read()));
    assert.equal(diskPages[0].subject, 'Release flow alarm: disk below 8 GiB on mac');
  });
});

describe('flow-exchange (machines share framework changes)', () => {
  const OWN = 'a'.repeat(40);
  const PEER = 'b'.repeat(40);
  const withPeers = (): FlowContext => { const f = flowCtx(); return { ...f, flow: { ...f.flow, machines: ['mac', 'windows'] } }; };
  function run(flow: FlowContext, git: (args: string[]) => { code: number; stdout: string; stderr: string }) {
    const gitCalls: string[][] = [];
    const spawns: Array<{ args: string[]; cwd: string; detached?: boolean; unref?: boolean }> = [];
    const deps = {
      flowContextFn: () => flow,
      gitFn: (args: string[]) => { gitCalls.push(args); return git(args); },
      spawnFn: ((_c: string, args: string[], o: { cwd: string; detached?: boolean }) => {
        spawns.push({ args, cwd: o.cwd, detached: o.detached, unref: false });
        return { unref() { spawns[spawns.length - 1]!.unref = true; } };
      }) as never,
    };
    return { gitCalls, spawns, deps };
  }
  const remote = (own: string, peer: string | null, ancestor: boolean) => (args: string[]) =>
    args[0] === 'rev-parse' ? { code: 0, stdout: `${OWN}\n`, stderr: '' }
      : args[0] === 'ls-remote'
        ? { code: 0, stdout: `${own}\trefs/heads/main\n${peer ? `${peer}\trefs/heads/windows\n` : ''}`, stderr: '' }
        : { code: ancestor ? 0 : 1, stdout: '', stderr: '' };

  it('does nothing when this branch is shared and the other machine has nothing new', async () => {
    const h = run(withPeers(), remote(OWN, PEER, true));
    const r = await runFlowExchange(ctxAt(IN_WINDOW), h.deps);
    assert.equal((r.detail as { skipped?: string }).skipped, 'up-to-date');
    assert.equal(h.spawns.length, 0);
  });

  it('spawns `pa update --from peers` detached when the other machine has commits the trunk lacks', async () => {
    const flow = withPeers();
    const h = run(flow, remote(OWN, PEER, false));
    const r = await runFlowExchange(ctxAt(IN_WINDOW), h.deps);
    assert.equal(r.touched, 1, JSON.stringify(r.detail));
    assert.deepEqual((r.detail as { reasons?: string[] }).reasons, ['from:windows']);
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(h.spawns[0]!.args.slice(1), ['update', '--from', 'peers']);
    assert.equal(h.spawns[0]!.cwd, flow.trunk);
    assert.equal(h.spawns[0]!.detached, true);
    assert.equal(h.spawns[0]!.unref, true);
  });

  it('spawns when this machine branch is not yet in the private repo', async () => {
    const h = run(withPeers(), remote(PEER, null, true));
    const r = await runFlowExchange(ctxAt(IN_WINDOW), h.deps);
    assert.deepEqual((r.detail as { reasons?: string[] }).reasons, ['share:main']);
    assert.equal(h.spawns.length, 1);
  });

  it('pages once the exchange has failed for over two hours, only while there is something to exchange', async () => {
    const state = (failingSince: string | null) =>
      writeFileSync(join(home, 'flow', 'exchange-state.json'), JSON.stringify({ v: 1, at: '2026-12-09T10:00:00Z', ok: failingSince === null, word: 'REFUSED-OVERLAP', failingSince }));
    const now = Date.parse('2026-12-09T12:00:00Z');
    const pagesOf = () => pages.read().filter((p) => p.dedupKey === 'flow-exchange-stalled:mac');
    state('2026-12-09T09:30:00Z'); // 2.5 h of failures, and Windows has new commits
    const stuck = run(withPeers(), remote(OWN, PEER, false));
    const r1 = await runFlowExchange(ctxAt(IN_WINDOW), { ...stuck.deps, nowMs: now });
    assert.equal((r1.detail as { stalled?: boolean }).stalled, true);
    assert.equal(pagesOf().length, 1, JSON.stringify(pages.read()));
    assert.match(pagesOf()[0].body, /failing since 2026-12-09T09:30:00Z/);
    assert.equal(stuck.spawns.length, 1, 'it still tries again');
    state('2026-12-09T11:00:00Z'); // one hour of failures: not yet
    const young = run(withPeers(), remote(OWN, PEER, false));
    await runFlowExchange(ctxAt(IN_WINDOW), { ...young.deps, nowMs: now });
    assert.equal(pagesOf().length, 1);
    state('2026-12-09T09:30:00Z'); // nothing to exchange: a quiet machine is never stuck
    const quiet = run(withPeers(), remote(OWN, PEER, true));
    await runFlowExchange(ctxAt(IN_WINDOW), { ...quiet.deps, nowMs: now });
    assert.equal(pagesOf().length, 1);
    // ...and the quiet round forgets the old failure, so new work days later is not called stuck at once.
    const after = JSON.parse(readFileSync(join(home, 'flow', 'exchange-state.json'), 'utf8'));
    assert.equal(after.failingSince, null);
    const later = run(withPeers(), remote(OWN, PEER, false));
    await runFlowExchange(ctxAt(IN_WINDOW), { ...later.deps, nowMs: now + 3 * 86_400_000 });
    assert.equal(pagesOf().length, 1, 'no stale stuck page');
  });

  it('an unreachable private remote is a cannot-check skip, and one machine alone has no peers', async () => {
    const down = run(withPeers(), (args) => args[0] === 'rev-parse' ? { code: 0, stdout: `${OWN}\n`, stderr: '' } : { code: 128, stdout: '', stderr: 'fatal' });
    const r1 = await runFlowExchange(ctxAt(IN_WINDOW), down.deps);
    assert.equal((r1.detail as { skipped?: string }).skipped, 'cannot-check');
    assert.equal(down.spawns.length, 0);
    const alone = run(flowCtx(), remote(OWN, PEER, false));
    const r2 = await runFlowExchange(ctxAt(IN_WINDOW), alone.deps);
    assert.equal((r2.detail as { skipped?: string }).skipped, 'no-peers');
    assert.deepEqual(alone.gitCalls, []);
  });
});

// ------------------------------------------------------- end-of-day dispatch argv

describe('end-of-day-commit dispatch argv (2.9)', () => {
  // Distinct root strings only: commit 'manual' skips every git call, and the
  // harness injects guard + remote lookup, so these never touch a work tree.
  const F = join(tmpdir(), 'wp17-roots', 'framework');
  const P = join(tmpdir(), 'wp17-roots', 'profile');
  /** The LOCAL YYYY-MM-DD the job's idempotence guard stamps (same formula). */
  function todayLocal(): string {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function eod(gitWorkflow: Record<string, unknown>, repoSet: () => Promise<RepoEntry[]>) {
    const spawns: Array<{ args: string[]; cwd: string }> = [];
    const deps: EndOfDayCommitDeps = {
      loadConfigFn: (async () => ({ git_workflow: gitWorkflow })) as never,
      gitRemoteUrlFn: async () => null,
      guardFn: async () => ({ allowed: true, reason: 'ok' }),
      spawnFn: ((_c: string, args: string[], o: { cwd: string }) => {
        spawns.push({ args, cwd: o.cwd });
        return { unref() {} };
      }) as never,
      repoSetFn: repoSet,
    };
    return { spawns, deps, run: (over: EndOfDayCommitDeps = {}) => runEndOfDayCommit({ now: Date.now(), everyMs: 86_400_000 }, { ...deps, ...over }) };
  }

  const TWO = async (): Promise<RepoEntry[]> => [{ id: 'framework', root: F }, { id: 'profile', root: P }];
  const ONE = async (): Promise<RepoEntry[]> => [{ id: 'framework', root: F }];

  it('a non-degenerate ref map dispatches framework as --repo framework --flow backup and profile as --repo profile --flow backup, each with --repo-root', async () => {
    const h = eod(
      {
        enabled: true,
        commit: 'manual',
        push: true,
        refs: { public_remote: 'public', merge_branch: 'merge', release_branch: 'main' },
      },
      TWO,
    );
    const r = await h.run();
    assert.equal(h.spawns.length, 2, JSON.stringify(r.detail));
    assert.deepEqual(h.spawns.map((s) => s.args.slice(1)), [
      ['--repo', 'framework', '--flow', 'backup', '--repo-root', F],
      ['--repo', 'profile', '--flow', 'backup', '--repo-root', P],
    ]);
    assert.deepEqual(h.spawns.map((s) => s.cwd), [F, P]);
    assert.ok(h.spawns.every((s) => s.args[0] === join(F, 'pa', 'scripts', 'push-cadence.mjs')));
  });

  it('a degenerate ref map dispatches framework as --flow release (no --repo) with --repo-root', async () => {
    const h = eod({ enabled: true, commit: 'manual', push: true }, ONE);
    const r = await h.run();
    assert.equal(h.spawns.length, 1, JSON.stringify(r.detail));
    assert.deepEqual(h.spawns[0]!.args.slice(1), ['--flow', 'release', '--repo-root', F]);
    assert.equal(h.spawns[0]!.cwd, F);
  });

  it('the in-flight guard reads the pair state file, not a flat one', async () => {
    const h = eod({ enabled: true, commit: 'manual', push: true }, ONE);
    // framework.release is the pair the degenerate map dispatches above.
    writeFileSync(join(home, 'push-cadence-state.framework.release.json'), JSON.stringify({
      version: 2,
      lastDispatchDay: todayLocal(),
      lastDispatchAtMs: Date.now(),
      inFlight: false,
    }), 'utf8');
    const r = await h.run();
    assert.equal(h.spawns.length, 0, 'the pair state file is the in-flight/idempotence source');
    assert.equal((r.detail as { push?: { skipped?: string } }).push?.skipped, 'already-dispatched');
  });
});

// ------------------------------------------------- disk floor: the page says why
// The drive under its floor pages on the first reading, and the body names the
// Windows memory file when its size is known: on Windows the page file is the
// usual cause of a sudden shortage.

describe('disk floor page names the Windows memory file (2.9)', () => {
  const lowFlow = (over: Partial<FlowContext['flow']> = {}, machine = 'windows'): FlowContext => {
    const f = flowCtx();
    return { ...f, refs: { ...f.refs, machine }, flow: { ...f.flow, ...over } };
  };
  const diskPages = () => pages.read().filter((p) => p.dedupKey.startsWith('flow:disk:'));
  const withEnv = <T>(env: Record<string, string | undefined>, fn: () => T): T => {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(env)) {
      saved[k] = process.env[k];
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    try { return fn(); } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  };

  it('A: the first reading under the floor pages once, with the memory-file size in the body', () => {
    withEnv({ PA_FLOW_PAGE_FILE_GB: '17.4', PA_FLOW_DISK_FREE_GB: '3.79' }, () => {
      assert.equal(diskBelowFloor(lowFlow({ disk_floor_gb: 5 })).below, true);
      const p = diskPages();
      assert.equal(p.length, 1, JSON.stringify(pages.read()));
      assert.equal(p[0].subject, 'Release flow alarm: disk below 5 GiB on windows');
      assert.equal(p[0].body,
        "Only 3.7 GB is free on this machine's drive (minimum 5 GB). The Windows memory file is 17.4 GB and grows when many programs run. Release checks here are paused. No work is lost, and they restart by themselves when space returns.");
      assert.equal(p[0].severity, 'error');
      assert.equal((p[0] as { failed?: boolean }).failed, true, 'an error page is a failed card');
      assert.ok(p[0].subject.length + 1 + p[0].body.length <= 300,
        `subject + body = ${p[0].subject.length + 1 + p[0].body.length}`);
    });
  });

  it('B: PA_FLOW_PAGE_FILE_GB=none leaves the memory-file sentence out', () => {
    withEnv({ PA_FLOW_PAGE_FILE_GB: 'none', PA_FLOW_DISK_FREE_GB: '3.79' }, () => {
      diskBelowFloor(lowFlow({ disk_floor_gb: 5 }));
      const p = diskPages();
      assert.equal(p.length, 1, JSON.stringify(pages.read()));
      assert.equal(p[0].body,
        "Only 3.7 GB is free on this machine's drive (minimum 5 GB). Release checks here are paused. No work is lost, and they restart by themselves when space returns.");
    });
  });

  it('C: a faked disk with no page-file seam leaves the sentence out and never spawns a shell', () => {
    withEnv({ PA_FLOW_PAGE_FILE_GB: undefined, PA_FLOW_DISK_FREE_GB: '3.79' }, () => {
      diskBelowFloor(lowFlow({ disk_floor_gb: 5 }));
      const p = diskPages();
      assert.equal(p.length, 1, JSON.stringify(pages.read()));
      assert.equal(p[0].body,
        "Only 3.7 GB is free on this machine's drive (minimum 5 GB). Release checks here are paused. No work is lost, and they restart by themselves when space returns.");
    });
  });
});
