// claude-cli-refresh maintenance job tests (2026-12-22).
//
// House style: every test runs in a temp PA_HOME (createTempPaHome) and EVERY
// outside effect of a job run is injected (runClaude, the two catalog readers,
// the two downstream jobs, state, the updates switch). Only the spawnClaude
// suite spawns and writes: a node stand-in in the temp home, never the real CLI. The module under test (and the shared in-flight set) is loaded
// DYNAMICALLY through a computed specifier so the red-first run compiles and
// fails at runtime while it is still unimplemented (noEmitOnError).
// The "reported by return" suite also imports the real autopilot, which reads
// only the temp home or injected seams, so its return shapes are the real ones.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import type { ClaudeModelCatalog } from '../src/lib/maintenance/jobs/cli-model-catalog.js';
import type { ModelCatalogFile } from '../src/lib/model-catalog.js';
import type { MaintenanceJobContext, MaintenanceJobResult } from '../src/lib/maintenance/types.js';
import { runArrivalAutopilot } from '../src/lib/maintenance/jobs/model-arrival-autopilot.js';

const JOB_MODULE_SPEC = '../src/lib/maintenance/jobs/claude-cli-refresh.js';
const IN_FLIGHT_SPEC = '../src/lib/maintenance/in-flight.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadJobMod(): Promise<any> {
  return await import(JOB_MODULE_SPEC);
}

async function loadInFlight(): Promise<Set<string>> {
  return (await import(IN_FLIGHT_SPEC)).IN_FLIGHT;
}

const NOW = new Date('2026-12-22T12:00:00Z').getTime();
const HOUR_MS = 3_600_000;

function ctx(now: number = NOW): MaintenanceJobContext {
  return { now, everyMs: 15 * 60_000 };
}

/** A parsed Claude Code catalog cache file, as readClaudeModelCatalog returns it. */
function claudeDoc(
  ids: string[],
  aliasTargets: Record<string, string[]> = {},
  staleAt: number = NOW + HOUR_MS,
): ClaudeModelCatalog {
  return {
    fileName: 'abc-cc.json',
    fetchedAt: NOW - HOUR_MS,
    staleAt,
    models: ids.map((id) => ({ id })),
    aliasWords: Object.keys(aliasTargets),
    aliasTargets,
  };
}

/** PA's own ~/.pa/model-catalog.json, as readModelCatalogFile returns it. */
function paDoc(entry?: {
  live: string[];
  aliases?: string[];
  aliasTargets?: Record<string, string[]>;
}): ModelCatalogFile {
  return {
    version: 1,
    generatedAt: new Date(NOW).toISOString(),
    workers:
      entry === undefined
        ? {}
        : {
            claude: {
              live: entry.live,
              source: 'test fixture',
              probed: false,
              ...(entry.aliases !== undefined ? { aliases: entry.aliases } : {}),
              ...(entry.aliasTargets !== undefined ? { aliasTargets: entry.aliasTargets } : {}),
            },
          },
    deprecated: {},
  };
}

interface HarnessOptions {
  /** Sequential `claude --version` outputs; the last repeats. */
  versions?: string[];
  updateCode?: number | null;
  refetchCode?: number | null;
  catalog?: ClaudeModelCatalog | null;
  afterRefetch?: ClaudeModelCatalog | null;
  paCatalog?: ModelCatalogFile | null;
  state?: {
    lastUpdateAttemptAt?: number;
    lastUpdateOk?: boolean;
    version?: string;
    autopilotPending?: boolean;
  } | null;
  autopilotThrows?: boolean;
  updatesDisabled?: boolean;
  rebuildThrows?: boolean;
  /** What the autopilot returns; default is a clean `{ touched: 0 }`. */
  autopilot?: (c: MaintenanceJobContext) => Promise<MaintenanceJobResult>;
}

/** What the job's state file held after a run. */
type State = Record<string, unknown>;

interface Harness {
  deps: Record<string, unknown>;
  calls: Array<{ args: string[]; timeoutMs: number }>;
  /** Downstream effects in the order they happened. */
  order: string[];
  rebuilds: number;
  autopilotRuns: number;
  written: Array<Record<string, unknown>>;
  /** IN_FLIGHT as each downstream job saw it while running. */
  inFlightSeen: Record<string, string[]>;
  /** The state file: what the next run would read. */
  state: State | null;
}

function makeHarness(opts: HarnessOptions = {}): Harness {
  const versions = [...(opts.versions ?? ['2.1.355 (Claude Code)'])];
  let catalog = opts.catalog === undefined ? claudeDoc(['claude-opus-5-5']) : opts.catalog;
  const paCatalog =
    opts.paCatalog === undefined
      ? paDoc({ live: ['claude-opus-5-5'], aliases: [] })
      : opts.paCatalog;
  const h: Harness = { deps: {}, calls: [], order: [], rebuilds: 0, autopilotRuns: 0, written: [],
    inFlightSeen: {}, state: opts.state ?? null };
  h.deps = {
    runClaude: async (args: string[], timeoutMs: number) => {
      h.calls.push({ args, timeoutMs });
      if (args[0] === '--version') {
        return { code: 0, stdout: versions.length > 1 ? versions.shift()! : versions[0] };
      }
      if (args[0] === 'update') {
        return { code: opts.updateCode === undefined ? 0 : opts.updateCode, stdout: '' };
      }
      h.order.push('refetch');
      if (opts.afterRefetch !== undefined) catalog = opts.afterRefetch;
      return { code: opts.refetchCode === undefined ? 0 : opts.refetchCode, stdout: '{}' };
    },
    readClaudeCatalog: () => catalog,
    readPaCatalog: () => paCatalog,
    rebuildCatalog: async () => {
      h.rebuilds += 1;
      h.order.push('rebuild');
      h.inFlightSeen.rebuild = [...(await loadInFlight())].sort();
      if (opts.rebuildThrows) throw new Error('rebuild boom');
      return { touched: 0 };
    },
    runAutopilot: async (c: MaintenanceJobContext) => {
      h.autopilotRuns += 1;
      h.order.push('autopilot');
      h.inFlightSeen.autopilot = [...(await loadInFlight())].sort();
      if (opts.autopilotThrows) throw new Error('autopilot boom');
      return opts.autopilot ? await opts.autopilot(c) : { touched: 0 };
    },
    readState: async () => h.state,
    writeState: async (state: Record<string, unknown>) => {
      h.written.push({ ...state });
      h.state = { ...state };
    },
    updatesDisabled: () => opts.updatesDisabled ?? false,
  };
  return h;
}

let home = '';

beforeEach(async () => {
  home = await createTempPaHome();
  (await loadInFlight()).clear();
});

afterEach(async () => {
  (await loadInFlight()).clear();
  await cleanup(home);
});

describe('claude-cli-refresh', () => {
  it('a new Claude model id triggers rebuild then autopilot, in that order', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({
      catalog: claudeDoc(['claude-opus-5-5', 'claude-sonnet-6']),
      state: { lastUpdateAttemptAt: NOW - HOUR_MS },
    });
    const r = await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.deepEqual(h.order, ['rebuild', 'autopilot'], 'rebuild first, autopilot after it');
    assert.equal(r.detail.rebuilt, true);
    assert.deepEqual(r.detail.added, ['claude-sonnet-6']);
    assert.deepEqual(r.detail.removed, []);
    assert.equal(r.detail.deferred, undefined);
    assert.equal(r.touched, 1, 'only the rebuild counts (no update this run)');
  });

  it('an unchanged list triggers nothing', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({ state: { lastUpdateAttemptAt: NOW - HOUR_MS } });
    const r = await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.equal(h.rebuilds, 0);
    assert.equal(h.autopilotRuns, 0);
    assert.equal(r.detail.rebuilt, false);
    assert.equal(r.touched, 0);
  });

  it('a changed alias target triggers the rebuild', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({
      catalog: claudeDoc(['claude-opus-5-5'], { opus: ['claude-opus-5-5'] }),
      paCatalog: paDoc({
        live: ['claude-opus-5-5', 'opus'],
        aliases: ['opus'],
        aliasTargets: { opus: ['claude-opus-5-4'] },
      }),
      state: { lastUpdateAttemptAt: NOW - HOUR_MS },
    });
    await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.equal(h.rebuilds, 1, 'a different opus target is a change');
    assert.equal(h.autopilotRuns, 1);
  });

  it('key order alone in aliasTargets does not trigger the rebuild', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({
      catalog: claudeDoc(['model-a', 'model-b'], { opus: ['model-a'], sonnet: ['model-b'] }),
      paCatalog: paDoc({
        live: ['model-a', 'model-b', 'opus', 'sonnet'],
        aliases: ['opus', 'sonnet'],
        aliasTargets: { sonnet: ['model-b'], opus: ['model-a'] },
      }),
      state: { lastUpdateAttemptAt: NOW - HOUR_MS },
    });
    await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.equal(h.rebuilds, 0, 'same targets, different key order is not a change');
  });

  it('a stale Claude list triggers the exact zero-token /context argument array', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({
      catalog: claudeDoc(['claude-opus-5-5'], {}, NOW - 1),
      afterRefetch: claudeDoc(['claude-opus-5-5']),
      state: { lastUpdateAttemptAt: NOW - HOUR_MS },
    });
    const r = await mod.runClaudeCliRefresh(ctx(), h.deps);
    const refetch = h.calls.find((c) => c.args[0] === '-p');
    assert.ok(refetch, 'the refetch ran');
    assert.deepEqual(refetch!.args, [
      '-p',
      '/context',
      '--output-format',
      'json',
      '--no-session-persistence',
      '--setting-sources=',
      '--strict-mcp-config',
    ]);
    assert.equal(refetch!.timeoutMs, 60_000);
    assert.equal(r.detail.refetched, true);
    assert.equal(r.detail.refetchFailed, undefined);
  });

  it('a fresh Claude list does not refetch', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({ state: { lastUpdateAttemptAt: NOW - HOUR_MS } });
    const r = await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.equal(h.calls.some((c) => c.args[0] === '-p'), false);
    assert.equal(r.detail.refetched, false);
  });

  it('a failed refetch is recorded and the run continues on disk state', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({
      catalog: claudeDoc(['claude-opus-5-5'], {}, NOW - 1),
      afterRefetch: claudeDoc(['claude-opus-5-5']),
      refetchCode: 1,
      state: { lastUpdateAttemptAt: NOW - HOUR_MS },
    });
    const r = await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.equal(r.detail.refetched, false);
    assert.equal(r.detail.refetchFailed, true);
    assert.equal(r.detail.rebuilt, false, 'the unchanged on-disk list rebuilds nothing');
  });

  it('the update is skipped under 6 h and runs at 6 h', async () => {
    const mod = await loadJobMod();
    const recent = makeHarness({ state: { lastUpdateAttemptAt: NOW - 5 * HOUR_MS } });
    await mod.runClaudeCliRefresh(ctx(), recent.deps);
    assert.equal(recent.calls.some((c) => c.args[0] === 'update'), false, 'under 6 h: no update');
    assert.deepEqual(recent.written, []);

    const due = makeHarness({
      versions: ['2.1.347 (Claude Code)', '2.1.355 (Claude Code)'],
      state: { lastUpdateAttemptAt: NOW - 6 * HOUR_MS },
    });
    const r = await mod.runClaudeCliRefresh(ctx(), due.deps);
    assert.equal(due.calls.filter((c) => c.args[0] === 'update').length, 1, 'at 6 h: one update');
    assert.equal(due.calls.find((c) => c.args[0] === 'update')!.timeoutMs, 600_000, 'a slow download gets 10 minutes');
    assert.equal(due.written.length, 1);
    assert.deepEqual(due.written[0], {
      lastUpdateAttemptAt: NOW,
      lastUpdateOk: true,
      version: '2.1.355',
    });
    assert.equal(r.detail.updated, true);
    assert.equal(r.detail.versionFrom, '2.1.347');
    assert.equal(r.detail.versionTo, '2.1.355');
    // The version change alone forces a refetch even with a fresh list.
    assert.equal(due.calls.some((c) => c.args[0] === '-p'), true);
  });

  it('updates disabled: no update and no attempt recorded', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({ updatesDisabled: true, state: null });
    await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.equal(h.calls.some((c) => c.args[0] === 'update'), false);
    assert.deepEqual(h.written, []);
  });

  it('a failed update still refetches and rebuilds, then throws, and the attempt is stored', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({
      versions: ['2.1.347 (Claude Code)', '2.1.355 (Claude Code)'],
      updateCode: 1,
      catalog: claudeDoc(['claude-opus-5-5'], {}, NOW - 1),
      afterRefetch: claudeDoc(['claude-opus-5-5', 'claude-sonnet-6']),
      paCatalog: paDoc({ live: ['claude-opus-5-5'], aliases: [] }),
      state: null,
    });
    await assert.rejects(() => mod.runClaudeCliRefresh(ctx(), h.deps), /claude update failed/);
    assert.equal(h.calls.some((c) => c.args[0] === '-p'), true, 'the refetch still ran');
    assert.equal(h.rebuilds, 1, 'the rebuild still ran');
    assert.equal(h.autopilotRuns, 1);
    const attempt = { lastUpdateAttemptAt: NOW, lastUpdateOk: false, version: '2.1.355' };
    assert.deepEqual(h.written[0], attempt);
    assert.deepEqual(h.state, attempt);
  });

  it('a missing Claude CLI is a silent skip: nothing else runs', async () => {
    const mod = await loadJobMod();
    const h = makeHarness();
    h.deps.runClaude = async (args: string[], timeoutMs: number) => {
      h.calls.push({ args, timeoutMs });
      return { code: null, stdout: '' };
    };
    const r = await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.deepEqual(r, { touched: 0, detail: { skipped: 'claude-unavailable' } });
    assert.deepEqual(h.calls.map((c) => c.args), [['--version']], 'only the version probe ran');
    assert.equal(h.rebuilds, 0);
  });

  it('a busy downstream job defers the rebuild and leaves IN_FLIGHT as it was', async () => {
    const mod = await loadJobMod();
    const inFlight = await loadInFlight();
    inFlight.add('model-arrival-autopilot');
    const h = makeHarness({
      catalog: claudeDoc(['claude-opus-5-5', 'claude-sonnet-6']),
      state: { lastUpdateAttemptAt: NOW - HOUR_MS },
    });
    const r = await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.equal(r.detail.deferred, true);
    assert.equal(h.rebuilds, 0);
    assert.equal(h.autopilotRuns, 0);
    assert.deepEqual([...inFlight], ['model-arrival-autopilot'], 'the pre-existing claim is untouched');
  });

  it('IN_FLIGHT is cleared when the rebuild throws', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({
      catalog: claudeDoc(['claude-opus-5-5', 'claude-sonnet-6']),
      state: { lastUpdateAttemptAt: NOW - HOUR_MS },
      rebuildThrows: true,
    });
    await assert.rejects(() => mod.runClaudeCliRefresh(ctx(), h.deps), /rebuild boom/);
    assert.deepEqual([...(await loadInFlight())], [], 'both claims are released in the finally');
  });
});

const BOTH = ['cli-model-catalog', 'model-arrival-autopilot'];

/** A lineup with one model PA's catalogue does not have yet. */
const newModel = (): ClaudeModelCatalog => claudeDoc(['claude-opus-5-5', 'claude-sonnet-6']);
const recentAttempt = { lastUpdateAttemptAt: NOW - HOUR_MS, lastUpdateOk: true, version: '2.1.355' };

describe('claude-cli-refresh in-flight claims and change detection', () => {
  it('both downstream names are claimed while the rebuild and the autopilot run', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({ catalog: newModel(), state: recentAttempt });
    await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.deepEqual(h.inFlightSeen.rebuild, BOTH);
    assert.deepEqual(h.inFlightSeen.autopilot, BOTH);
    assert.deepEqual([...(await loadInFlight())], []);
  });

  it('a removed model id triggers the rebuild', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({
      paCatalog: paDoc({ live: ['claude-opus-5-5', 'claude-old-1'], aliases: [] }),
      state: recentAttempt,
    });
    const r = await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.deepEqual(r.detail.removed, ['claude-old-1']);
    assert.deepEqual(r.detail.added, []);
    assert.equal(h.rebuilds, 1);
  });

  it('a busy cli-model-catalog defers just like a busy autopilot', async () => {
    const mod = await loadJobMod();
    const inFlight = await loadInFlight();
    inFlight.add('cli-model-catalog');
    const h = makeHarness({ catalog: newModel(), state: recentAttempt });
    const r = await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.equal(r.detail.deferred, true);
    assert.equal(h.rebuilds, 0);
    assert.equal(h.autopilotRuns, 0);
    assert.deepEqual([...inFlight], ['cli-model-catalog']);
  });
});

describe('claude-cli-refresh autopilotPending', () => {
  it('a deferred change is remembered and keeps the update fields', async () => {
    const mod = await loadJobMod();
    (await loadInFlight()).add('cli-model-catalog');
    const h = makeHarness({ catalog: newModel(), state: recentAttempt });
    await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.deepEqual(h.state, { ...recentAttempt, autopilotPending: true });
  });

  it('a successful autopilot removes the flag', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({ catalog: newModel(), state: recentAttempt });
    await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.deepEqual(h.written, [{ ...recentAttempt, autopilotPending: true }, recentAttempt]);
  });

  it('an autopilot that threw after a good rebuild is run again, alone, by the next run', async () => {
    const mod = await loadJobMod();
    const failed = makeHarness({ catalog: newModel(), state: recentAttempt, autopilotThrows: true });
    await assert.rejects(() => mod.runClaudeCliRefresh(ctx(), failed.deps), /autopilot boom/);
    assert.deepEqual(failed.state, { ...recentAttempt, autopilotPending: true });

    // The rebuild succeeded, so the next run sees no difference.
    const next = makeHarness({ state: failed.state });
    const r = await mod.runClaudeCliRefresh(ctx(), next.deps);
    assert.deepEqual(next.order, ['autopilot']);
    assert.deepEqual(next.inFlightSeen.autopilot, BOTH);
    assert.equal(r.detail.autopilotRetried, true);
    assert.equal(r.detail.rebuilt, false);
    assert.equal(r.touched, 1);
    assert.deepEqual(next.state, recentAttempt);
    assert.deepEqual([...(await loadInFlight())], []);
  });

  it('a pending autopilot waits while either name is busy', async () => {
    const mod = await loadJobMod();
    const inFlight = await loadInFlight();
    for (const busy of BOTH) {
      inFlight.clear();
      inFlight.add(busy);
      const h = makeHarness({ state: { ...recentAttempt, autopilotPending: true } });
      const r = await mod.runClaudeCliRefresh(ctx(), h.deps);
      assert.equal(h.autopilotRuns, 0, busy);
      assert.equal(r.detail.deferred, true, busy);
      assert.equal(r.detail.autopilotRetried, undefined, busy);
      assert.deepEqual(h.state, { ...recentAttempt, autopilotPending: true }, busy);
      assert.deepEqual([...inFlight], [busy]);
    }
  });

  it("the update's state write keeps a pending flag, and the retry's write keeps the update fields", async () => {
    const mod = await loadJobMod();
    const h = makeHarness({
      state: { lastUpdateAttemptAt: NOW - 6 * HOUR_MS, autopilotPending: true },
    });
    await mod.runClaudeCliRefresh(ctx(), h.deps);
    const attempt = { lastUpdateAttemptAt: NOW, lastUpdateOk: true, version: '2.1.355' };
    assert.deepEqual(h.written, [{ ...attempt, autopilotPending: true }, attempt]);
  });

  it('an update and a change in one run: every later write keeps the update fields', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({ catalog: newModel(), state: null });
    await mod.runClaudeCliRefresh(ctx(), h.deps);
    const attempt = { lastUpdateAttemptAt: NOW, lastUpdateOk: true, version: '2.1.355' };
    assert.deepEqual(h.written, [attempt, { ...attempt, autopilotPending: true }, attempt]);
  });
});

describe('claude-cli-refresh autopilot failure reported by return (real autopilot)', () => {
  /** The temp PA home has no config.yaml, so the real autopilot stops before any write. */
  const unreadable = (c: MaintenanceJobContext): Promise<MaintenanceJobResult> => runArrivalAutopilot(c);

  /** The real autopilot with every seam injected and the toggle step failing. */
  const toggleStepFails = (c: MaintenanceJobContext): Promise<MaintenanceJobResult> =>
    runArrivalAutopilot(c, {
      readConfigRawFn: async () => '',
      loadConfigFn: async () => ({}) as never,
      writeConfigRawFn: async () => {},
      readCatalogFn: () => paDoc(),
      readCapabilitiesFn: () => null as never,
      writeCapabilitiesFn: async () => {},
      readStoreFn: async () => undefined as never,
      loadPrefsFn: () => {
        throw new Error('prefs boom');
      },
      writePrefsFn: async () => {},
    });

  const pending = { ...recentAttempt, autopilotPending: true };

  it('a returned skipped keeps the flag', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({ catalog: newModel(), state: recentAttempt, autopilot: unreadable });
    const r = await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.equal(r.detail.autopilotIncomplete, 'config-unreadable');
    assert.equal(r.detail.rebuilt, true);
    assert.equal(r.detail.autopilotRetried, undefined);
    assert.equal(r.touched, 1, 'the rebuild still counts');
    assert.deepEqual(h.written, [pending], 'no write clears the flag');
    assert.deepEqual([...(await loadInFlight())], []);
  });

  it('returned stepErrors keep the flag, and a retry is not counted', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({ state: pending, autopilot: toggleStepFails });
    const r = await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.deepEqual(r.detail.autopilotIncomplete, ['toggles: prefs boom']);
    assert.equal(r.detail.autopilotRetried, undefined);
    assert.equal(r.detail.rebuilt, false);
    assert.equal(r.touched, 0);
    assert.deepEqual(h.state, pending);
    assert.deepEqual(h.written, []);
  });

  /** The real autopilot, every seam injected, nothing failing. */
  const clean = (c: MaintenanceJobContext): Promise<MaintenanceJobResult> =>
    runArrivalAutopilot(c, {
      readConfigRawFn: async () => '',
      loadConfigFn: async () => ({}) as never,
      writeConfigRawFn: async () => {},
      readCatalogFn: () => paDoc(),
      readCapabilitiesFn: () => null as never,
      writeCapabilitiesFn: async () => {},
      readStoreFn: async () => undefined as never,
      loadPrefsFn: () => ({ cli: {}, model: {} }),
      writePrefsFn: async () => {},
    });

  it('the next run with a clean result clears the flag', async () => {
    const mod = await loadJobMod();
    const failed = makeHarness({ catalog: newModel(), state: recentAttempt, autopilot: unreadable });
    await mod.runClaudeCliRefresh(ctx(), failed.deps);

    const next = makeHarness({ state: failed.state, autopilot: clean });
    const r = await mod.runClaudeCliRefresh(ctx(), next.deps);
    assert.deepEqual(next.order, ['autopilot']);
    assert.equal(r.detail.autopilotRetried, true);
    assert.equal(r.detail.autopilotIncomplete, undefined);
    assert.equal(r.touched, 1);
    assert.deepEqual(next.state, recentAttempt);
  });

  it('a clean result with an empty stepErrors clears the flag', async () => {
    const mod = await loadJobMod();
    const h = makeHarness({
      state: pending,
      autopilot: async () => ({ touched: 0, detail: { stepErrors: [] } }),
    });
    const r = await mod.runClaudeCliRefresh(ctx(), h.deps);
    assert.equal(r.detail.autopilotRetried, true);
    assert.equal(r.detail.autopilotIncomplete, undefined);
    assert.deepEqual(h.state, recentAttempt);
  });
});

describe('claude-cli-refresh updates switch', () => {
  it('is off when nothing sets it', async () => {
    const { updatesDisabledIn } = await loadJobMod();
    assert.equal(updatesDisabledIn({}, null), false);
    assert.equal(updatesDisabledIn({}, {}), false);
    assert.equal(updatesDisabledIn({}, { env: {} }), false);
  });

  it('reads either variable from the process env or the settings env block', async () => {
    const { updatesDisabledIn } = await loadJobMod();
    for (const key of ['DISABLE_AUTOUPDATER', 'DISABLE_UPDATES']) {
      assert.equal(updatesDisabledIn({ [key]: '1' }, null), true, `env ${key}`);
      assert.equal(updatesDisabledIn({}, { env: { [key]: '1' } }), true, `settings ${key}`);
    }
  });

  it('ignores false-like values', async () => {
    const { updatesDisabledIn } = await loadJobMod();
    for (const value of ['', '0', 'false', 'FALSE', 'no', 'off', false, 0]) {
      assert.equal(updatesDisabledIn({}, { env: { DISABLE_UPDATES: value } }), false, `settings ${String(value)}`);
      if (typeof value === 'string') {
        assert.equal(updatesDisabledIn({ DISABLE_UPDATES: value }, null), false, `env ${value}`);
      }
    }
  });
});

describe('claude-cli-refresh spawnClaude (stand-in command, never the real CLI)', () => {
  /** The stand-in runs in the temp PA home, which is spawnClaude's cwd. */
  const standIn = async (name: string, source: string): Promise<void> => {
    await writeFile(join(home, name), source);
  };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('returns the exit code and stdout of a normal exit', async () => {
    const { spawnClaude } = await loadJobMod();
    await standIn('exit.cjs', "process.stdout.write('hello'); process.exitCode = 3;\n");
    assert.deepEqual(await spawnClaude(['exit.cjs'], 30_000, 'node'), { code: 3, stdout: 'hello' });
  });

  it('a command that hangs resolves with code null at the limit and its process is killed', async () => {
    const { spawnClaude } = await loadJobMod();
    await standIn('sleep.cjs', 'console.log(process.pid); setTimeout(() => {}, 30000);\n');
    let pid = 0;
    try {
      const started = Date.now();
      const r = await spawnClaude(['sleep.cjs'], 1_500, 'node');
      const elapsed = Date.now() - started;
      pid = Number(r.stdout.trim());
      assert.ok(pid > 0, 'the stand-in reported its pid');
      assert.ok(elapsed < 6_000, `resolved in ${elapsed} ms`);
      assert.equal(r.code, null);
      for (let i = 0; i < 50 && alive(pid); i += 1) await new Promise((res) => setTimeout(res, 100));
      assert.equal(alive(pid), false, 'the sleeping process is gone');
    } finally {
      if (pid > 0 && alive(pid)) process.kill(pid);
    }
  });
});

describe('claude-cli-refresh registration', () => {
  it('is declared every 15 minutes for host pa, non-destructive, never idle-gated, no targets', async () => {
    const mod = await loadJobMod();
    const job = mod.claudeCliRefreshJob;
    assert.equal(job.name, 'claude-cli-refresh');
    assert.equal(job.host, 'pa');
    assert.equal(typeof job.everyMs === 'function' ? job.everyMs() : job.everyMs, 900_000);
    assert.equal(job.runWhen, undefined, 'never idle-gated');
    assert.equal(job.destructive, false);
    assert.equal(job.shedWhenDegraded, true);
    assert.deepEqual(job.targets, []);
  });
});
