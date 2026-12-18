/**
 * async-escalation-router tests (async-work-visibility WP-4, SPEC §5).
 *
 * The centrepiece is the SPEC's can-fail proof (§6 WP-4), restated for the
 * 2026-11-17 contract (no inbox cards, ever): run the job against a fixture
 * with ONE escalated row and assert exactly one ATTENTION-STORE record; run
 * again with the same row and assert zero new records (dedup); age the dedup
 * entry to 25 h and assert the record is written again (re-escalation). A
 * router that always fires and a router that never fires both fail that
 * sequence — which is the point.
 *
 * Everything is injected: the registry read, the dedup path and the clock.
 * The 2026-11-17 discipline: assert the STORE write. There is no delivery
 * seam to fake — the module imports no delivery door at all (the RED case
 * pins that structurally against the compiled router).
 *
 * No real lane, no real card, no real store outside the temp PA_HOME.
 */

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  asyncEscalationRouterJob,
  runAsyncEscalationRouter,
  defaultReadLiveAsyncWork,
  selectEscalations,
  escalationVerdict,
  dedupKeyFor,
  isSuppressed,
  escalationRefId,
  buildEscalationDelivery,
  readInfraAlerts,
  pruneInfraAlerts,
  writeInfraAlerts,
  INFRA_ALERTS_CAP,
  ORIGIN_TASK_RE,
  JOB_EVERY_MS,
  type AsyncWorkRowLike,
  type EscalationCandidate,
  type InfraAlertRecord,
} from '../src/lib/maintenance/jobs/async-escalation-router.js';
import {
  readEscalationDedup,
  pruneEscalationDedup,
  writeEscalationDedup,
  escalationStatePath,
  ESCALATION_DEDUP_RETENTION_MS,
} from '../src/lib/maintenance/jobs/async-escalation-router-state.js';
import {
  appendLaneAdoption,
  readLaneAdoptions,
} from '../src/lib/maintenance/jobs/lane-adoption-state.js';
import {
  ADOPTION_INBOX_CONVERSATION,
  adoptionRefId,
  isNewRunForAdoption,
  isUnboundRunRow,
  selectUnboundRuns,
} from '../src/lib/maintenance/jobs/async-escalation-router.js';
import { findJob } from '../src/lib/maintenance/registry.js';

let tempDir: string;
let statePath: string;
let alertsPath: string;
let adoptPath: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  statePath = join(tempDir, 'async-escalation-router-state.json');
  alertsPath = join(tempDir, 'infra-alerts.json');
  adoptPath = join(tempDir, 'lane-adoption.jsonl');
});

afterEach(async () => {
  await cleanup(tempDir);
});

const NOW = Date.parse('2026-10-28T18:00:00.000Z');
const HOUR_MS = 3_600_000;
const LANE = '01-lane-filelock';
const BRIEF = '14-transcription-resilience';
const TASK = 'vi-abcdef123456';
const KEY = `${LANE}:${BRIEF}`;

/** One registry row (§1.3's shape), escalated by default. */
function row(over: Partial<AsyncWorkRowLike> = {}): AsyncWorkRowLike {
  return {
    laneId: LANE,
    taskId: TASK,
    brief: BRIEF,
    state: 'failed',
    startedAt: '2026-10-28T17:47:05.123Z',
    lastTransitionAt: '2026-10-28T17:55:00.000Z',
    pid: 12345,
    live: true,
    ...over,
  };
}

/** A `taskStates` mock that answers only for the ids it was ASKED for, like
 *  the real `voiceInboxTaskStates`: a constant map would hand the router
 *  owners it never requested and hide a held key whose owner was never read. */
function ledger(states: Record<string, string>) {
  return (ids: readonly string[]): ReadonlyMap<string, { state: string }> =>
    new Map(ids.filter((id) => states[id] !== undefined).map((id) => [id, { state: states[id]! }]));
}

function runWith(rows: AsyncWorkRowLike[], now = NOW) {
  return runAsyncEscalationRouter(now, {
    readLiveAsyncWork: async () => rows,
    statePath: () => statePath,
    alertsPath: () => alertsPath,
  });
}

/** The WP-I pass: same seams as `runWith` plus the adoption store. */
function runWithAll(rows: AsyncWorkRowLike[], now = NOW) {
  return runAsyncEscalationRouter(now, {
    readLiveAsyncWork: async () => rows,
    statePath: () => statePath,
    alertsPath: () => alertsPath,
    adoptPath: () => adoptPath,
  });
}

// ---------------------------------------------------------------------------
// The SPEC's can-fail proof (§6 WP-4)
// ---------------------------------------------------------------------------

describe('async-escalation-router — can-fail proof', () => {
  it('routes once, suppresses the repeat, and re-routes past the 24 h window — always as an attention row', async () => {
    const rows = [row({ note: `failed:escalate:${TASK}:${BRIEF}` })];

    // (1) first pass — exactly one routed escalation, as an attention row.
    const r1 = await runWith(rows);
    assert.deepEqual(r1.detail?.attentionDelivered, [KEY], 'first pass routes exactly once');
    assert.equal(r1.touched, 1, 'touched counts the routed escalation');
    const alerts1 = readInfraAlerts(alertsPath);
    assert.equal(alerts1[KEY].taskId, TASK, 'the task/conversation pointer rides the record');
    assert.match(alerts1[KEY].subject, /transcription resilience/);
    assert.match(alerts1[KEY].body, new RegExp(`Reference: ${LANE}`));

    // The attempt is PERSISTED, not just held in memory.
    const persisted = readEscalationDedup(statePath);
    assert.ok(persisted.entries[KEY], `the state file must carry ${KEY}`);
    assert.ok(Number.isFinite(Date.parse(persisted.entries[KEY])), 'the entry is an ISO instant');

    // (2) the same row one minute later — the dedup suppresses it.
    const r2 = await runWith(rows, NOW + 60_000);
    assert.deepEqual(r2.detail?.attentionDelivered, [], 'second pass must not route again');
    assert.equal(r2.touched, 0);
    assert.deepEqual(r2.detail?.suppressed, [KEY]);

    // (3) the entry ages past the window — the escalation routes again.
    const store = readEscalationDedup(statePath);
    store.entries[KEY] = new Date(NOW - 25 * HOUR_MS).toISOString();
    writeEscalationDedup(statePath, store.entries);

    const r3 = await runWith(rows, NOW + 120_000);
    assert.deepEqual(r3.detail?.attentionDelivered, [KEY], 'a 25 h-old dedup entry must not suppress');
    assert.equal(r3.touched, 1);
    assert.deepEqual(r3.detail?.pruned, [KEY], 'the stale entry is pruned, not merely ignored');

    // The freshly routed entry replaced the stale one.
    const after = readEscalationDedup(statePath);
    assert.ok(Date.parse(after.entries[KEY]) > NOW, 'the entry is re-stamped with the new attempt');
  });
});

// ---------------------------------------------------------------------------
// Row selection (§5.2 step 2, §1.4)
// ---------------------------------------------------------------------------

describe('async-escalation-router — what counts as an escalation', () => {
  it('routes a failed row with the escalate sub-token and skips the halt sub-token', () => {
    const escalated = selectEscalations([row({ note: `failed:escalate:${TASK}:${BRIEF}` })]);
    assert.equal(escalated.length, 1);
    assert.equal(escalated[0].state, 'failed');

    const halted = selectEscalations([row({ note: `failed:halt:${TASK}:${BRIEF}` })]);
    assert.deepEqual(halted, [], 'a HALT is a FAIL verdict the operator reviews, never an escalation');
  });

  it('routes a failed row with no sub-token (the §2.2 writer grammar) rather than going inert', () => {
    // §2.1's async_emit produces `failed:<taskId>:<brief>`; §5.2's filter
    // ("note contains ESCALATE") would match nothing at all. Fail-open.
    assert.equal(escalationVerdict({ note: `failed:${TASK}:${BRIEF}` }), 'unknown');
    assert.equal(escalationVerdict({}), 'unknown');
    const selected = selectEscalations([row({ note: `failed:${TASK}:${BRIEF}` })]);
    assert.equal(selected.length, 1, 'an un-discriminated failed row is still routed');
  });

  it('never reads a brief NAME as a halt sub-token', () => {
    // A brief called `halt-on-error-…` sits exactly where a substring scan
    // would look for the sub-token; suppressing it would silently swallow a
    // real escalation, so HALT is only ever an exact colon-delimited token.
    const c = row({ brief: 'halt-on-error-brief', note: `failed:${TASK}:halt-on-error-brief` });
    assert.equal(escalationVerdict(c), 'unknown');
    assert.equal(selectEscalations([c]).length, 1, 'the brief name must not suppress the escalation');

    assert.equal(escalationVerdict({ note: 'failed:halt' }), 'halt');
    assert.equal(escalationVerdict({ note: 'halt' }), 'halt');
    assert.equal(escalationVerdict({ note: `failed:escalate:${TASK}:${BRIEF}` }), 'escalate');
    assert.equal(escalationVerdict({ note: `failed:${TASK}:escalate-now` }), 'escalate');
  });

  it('routes the lane-terminal escalated row — the copy that survives the run', () => {
    const selected = selectEscalations([
      row({ state: 'escalated', brief: null, taskId: null, note: 'escalated' }),
    ]);
    assert.equal(selected.length, 1);
    assert.equal(selected[0].state, 'escalated');
    assert.equal(dedupKeyFor(selected[0]), LANE, 'the lane-terminal row is keyed on the lane alone');
  });

  it('never routes a non-escalation state', () => {
    for (const state of ['started', 'running', 'blocked', 'done'] as const) {
      assert.deepEqual(selectEscalations([row({ state })]), [], `${state} must not route`);
    }
  });

  it('keys a failed row on lane + brief', () => {
    const c: EscalationCandidate = {
      laneId: LANE,
      brief: BRIEF,
      taskId: TASK,
      state: 'failed',
      lastTransitionAt: '2026-10-28T17:55:00.000Z',
      live: true,
    };
    assert.equal(dedupKeyFor(c), KEY);
  });
});

// ---------------------------------------------------------------------------
// Dedup across the two copies of one escalation (§5.4 + the aggregation rule)
// ---------------------------------------------------------------------------

describe('async-escalation-router — one attention row per escalation', () => {
  it('a per-brief routing suppresses the lane-terminal row that follows it', async () => {
    await runWith([row({ note: `failed:escalate:${TASK}:${BRIEF}` })]);
    assert.ok(readInfraAlerts(alertsPath)[KEY], 'the per-brief escalation is recorded');

    const r2 = await runWith(
      [row({ state: 'escalated', brief: null, taskId: null, note: 'escalated' })],
      NOW + 60_000,
    );
    assert.deepEqual(r2.detail?.attentionDelivered, [], 'the lane-terminal copy must not open a second row');
    assert.deepEqual(r2.detail?.suppressed, [LANE]);
    assert.equal(Object.keys(readInfraAlerts(alertsPath)).length, 1, 'still exactly one row');
  });

  it('a lane-terminal attention row still suppresses a later per-brief row for the same lane', async () => {
    const r1 = await runWith(
      [row({ state: 'escalated', brief: null, taskId: null, note: 'escalated' })],
    );
    assert.deepEqual(r1.detail?.attentionDelivered, [LANE]);

    const r2 = await runWith([row({ note: `failed:escalate:${TASK}:${BRIEF}` })], NOW + 60_000);
    assert.deepEqual(r2.detail?.attentionDelivered, [], 'the lane-level entry covers the whole lane');
    assert.deepEqual(r2.detail?.suppressed, [KEY]);
  });

  it('still routes a DIFFERENT brief of the same lane inside the window', async () => {
    await runWith([row({ note: `failed:escalate:${TASK}:${BRIEF}` })]);
    assert.ok(readInfraAlerts(alertsPath)[KEY]);

    const r2 = await runWith(
      [row({ brief: '15-other-brief', note: `failed:escalate:${TASK}:15-other-brief` })],
      NOW + 60_000,
    );
    assert.deepEqual(
      r2.detail?.attentionDelivered,
      [`${LANE}:15-other-brief`],
      'a second escalated brief is its own escalation',
    );
    assert.equal(r2.touched, 1);
  });
});

// ---------------------------------------------------------------------------
// The escalation record (§5.2 step 4): the alert's text and pointers
// ---------------------------------------------------------------------------

describe('async-escalation-router — the escalation record', () => {
  it('a malformed task id still routes — the raw id rides as the investigate pointer', async () => {
    const r = await runWith(
      [row({ taskId: 'not-a-task-id', note: 'failed:escalate:not-a-task-id:14-transcription-resilience' })],
    );
    assert.deepEqual(r.detail?.attentionDelivered, [KEY]);
    const alerts = readInfraAlerts(alertsPath);
    assert.equal(alerts[KEY].taskId, 'not-a-task-id', 'the raw id rides as the investigate pointer');
    assert.ok(ORIGIN_TASK_RE.test(TASK));
    assert.equal(ORIGIN_TASK_RE.test('not-a-task-id'), false);
  });

  it('mints a conforming, deterministic ref per escalation', () => {
    const c = selectEscalations([row({})])[0];
    const refId = escalationRefId(c);
    assert.match(refId, /^s-[0-9a-f]{12}$/);
    assert.equal(escalationRefId(c), refId, 'the same escalation keeps one ref');
    const other = escalationRefId({ ...c, brief: 'other-brief' });
    assert.notEqual(other, refId, 'a different escalation gets a different ref');
  });

  it('labels a nameless escalation with the generic title (2026-12-17 text)', () => {
    const c = selectEscalations([row({ state: 'escalated', brief: null, taskId: null, note: 'escalated' })])[0];
    const input = buildEscalationDelivery(c);
    assert.equal(input.subject, 'A background job stopped without finishing');
    assert.match(input.body, /The reason was not recorded\./);
    assert.match(input.body, new RegExp(`Reference: ${LANE}`));
  });

  it('a brief-less failed row gets the same generic title', () => {
    const c = selectEscalations([row({ brief: null, note: `failed:${TASK}` })])[0];
    assert.equal(c.state, 'failed');
    assert.equal(buildEscalationDelivery(c).subject, 'A background job stopped without finishing');
  });
});

// ---------------------------------------------------------------------------
// No-junk-threads (2026-10-29) + the 2026-11-17 directive: escalations never
// mint new threads — bound or unbound, every candidate is an attention row
// ---------------------------------------------------------------------------

describe('async-escalation-router — no-junk-threads (can-fail proofs)', () => {
  it('proof 1a: an alert with NO conversation binding → an Attention row appears, carrying the record', async () => {
    const r = await runWith([row({ taskId: null, note: `failed:escalate::${BRIEF}` })]);
    assert.deepEqual(r.detail?.attentionDelivered, [KEY]);
    const alerts = readInfraAlerts(alertsPath);
    assert.equal(Object.keys(alerts).length, 1, 'exactly one attention row');
    const record = alerts[KEY];
    assert.ok(record, 'the row is keyed by the dedup key');
    assert.match(record.subject, /stopped without finishing/);
    assert.match(record.body, /No later run has finished it, and no open conversation is working on it\./,
      'the same plain-language text the thread would have carried');
    assert.match(record.refId, /^s-[0-9a-f]{12}$/, 'the ref pointer is present');
    assert.equal(record.taskId, null, 'the unbound alert carries no task id');
    // The routing is persisted through the attention path too.
    const persisted = readEscalationDedup(statePath);
    assert.ok(persisted.entries[KEY], 'the dedup entry rides the attention path as well');
  });

  it('proof 1b — RED (2026-11-17): a conversation-bound escalation NEVER mints an inbox card — attention entry only, no conversation write anywhere', async () => {
    const r = await runWith([row({ note: `failed:escalate:${TASK}:${BRIEF}` })]);
    // The attention entry EXISTS, with the full record (subject/body as
    // built, taskId recorded, refId set).
    const alerts = readInfraAlerts(alertsPath);
    const record = alerts[KEY];
    assert.ok(record, 'the bound escalation lands on the System attention feed');
    assert.equal(record.taskId, TASK, 'the task/conversation pointer rides the record');
    assert.match(record.refId, /^s-[0-9a-f]{12}$/);
    assert.match(record.subject, /Background job stopped without finishing: transcription resilience/);
    assert.match(record.body, /No later run has finished it/);
    assert.match(record.body, new RegExp(`Reference: ${LANE}`));
    assert.deepEqual(r.detail?.attentionDelivered, [KEY]);
    assert.equal(r.touched, 1);
    // NO card/conversation write anywhere in the fake ledger: the delivery
    // seam is gone from the module — the compiled router references no
    // delivery door at all. (Pre-2026-11-17 this assertion and the
    // attention-entry assertion above both FAILED: the bound arm called
    // deliverOperatorOutput instead of writing the store.)
    const compiled = readFileSync(
      join(__dirname, '..', 'src', 'lib', 'maintenance', 'jobs', 'async-escalation-router.js'),
      'utf8',
    );
    // The SEAM, not the word: the header documents the retired door by name,
    // so a bare /deliverOperatorOutput/ scan would fail on a comment. What
    // must not survive is an import of the door or a call through it.
    assert.ok(
      !/deliverOperatorOutput\s*\(/.test(compiled),
      'the compiled router never calls the delivery door',
    );
    assert.ok(
      !/require\(["'][^"']*operator-output/.test(compiled),
      'the compiled router does not even import the delivery door',
    );
  });

  it('proof 2: two identical alerts in 24 h → still exactly one row (the dedup holds through the attention path)', async () => {
    const rows = [row({ taskId: null, note: `failed:escalate::${BRIEF}` })];
    const r1 = await runWith(rows);
    assert.deepEqual(r1.detail?.attentionDelivered, [KEY]);
    const r2 = await runWith(rows, NOW + 60_000);
    assert.equal(r2.touched, 0);
    assert.deepEqual(r2.detail?.suppressed, [KEY]);
    const alerts = readInfraAlerts(alertsPath);
    assert.equal(Object.keys(alerts).length, 1, 'still exactly one row');
    const at1 = alerts[KEY].at;
    await runWith(rows, NOW + 120_000);
    assert.equal(readInfraAlerts(alertsPath)[KEY].at, at1, 'a suppressed pass rewrites nothing');
  });

  it('re-escalation past the window refreshes the SAME row (never a duplicate)', async () => {
    const rows = [row({ taskId: null, note: `failed:escalate::${BRIEF}` })];
    await runWith(rows);
    const dedup = readEscalationDedup(statePath);
    dedup.entries[KEY] = new Date(NOW - 25 * HOUR_MS).toISOString();
    writeEscalationDedup(statePath, dedup.entries);
    const stale: InfraAlertRecord = {
      ...readInfraAlerts(alertsPath)[KEY],
      at: new Date(NOW - 25 * HOUR_MS).toISOString(),
    };
    writeInfraAlerts(alertsPath, { [KEY]: stale });
    const r = await runWith(rows, NOW + 120_000);
    assert.deepEqual(r.detail?.attentionDelivered, [KEY]);
    const after = readInfraAlerts(alertsPath);
    assert.equal(Object.keys(after).length, 1, 'the row is refreshed, never duplicated');
    assert.ok(Date.parse(after[KEY].at) > NOW, 'the refresh re-stamps the row');
  });

  it('a bound escalation and an unbound one route independently in one pass', async () => {
    const r = await runWith([
      row({ note: `failed:escalate:${TASK}:${BRIEF}` }),
      row({ laneId: 'lane-b', brief: 'brief-b', taskId: null, note: 'failed:escalate::brief-b' }),
    ]);
    assert.deepEqual(
      r.detail?.attentionDelivered,
      [KEY, 'lane-b:brief-b'],
      'both are attention rows — the binding changes only the record taskId',
    );
    const alerts = readInfraAlerts(alertsPath);
    assert.equal(Object.keys(alerts).length, 2);
    assert.equal(alerts[KEY].taskId, TASK);
    assert.equal(alerts['lane-b:brief-b'].taskId, null);
  });
});

// ---------------------------------------------------------------------------
// The infra-alerts store (no-junk-threads)
// ---------------------------------------------------------------------------

describe('async-escalation-router — the infra-alerts store', () => {
  it('a missing or corrupt file reads as empty, never throws', () => {
    assert.deepEqual(readInfraAlerts(join(tempDir, 'nope.json')), {});
    const corruptPath = join(tempDir, 'corrupt-alerts.json');
    writeFileSync(corruptPath, '{not json', 'utf8');
    assert.deepEqual(readInfraAlerts(corruptPath), {});
    writeFileSync(corruptPath, '["nope"]', 'utf8');
    assert.deepEqual(readInfraAlerts(corruptPath), {}, 'an array where an object belongs reads as nothing');
  });

  it('malformed records are dropped, never guessed', () => {
    const path = join(tempDir, 'partial-alerts.json');
    writeFileSync(path, JSON.stringify({
      [KEY]: { subject: 'S', body: 'B', at: new Date(NOW).toISOString(), refId: 's-abc123def456', taskId: null },
      bad: { subject: 'no body', at: new Date(NOW).toISOString() },
      worse: { subject: 'S', body: 'B', at: 'not-a-date' },
    }), 'utf8');
    const alerts = readInfraAlerts(path);
    assert.deepEqual(Object.keys(alerts), [KEY], 'only the well-formed record survives');
    assert.equal(alerts[KEY].refId, 's-abc123def456');
    assert.equal(alerts[KEY].taskId, null);
  });

  it('prune drops entries past the window and caps at INFRA_ALERTS_CAP keeping the newest', () => {
    const fresh = { key: 'fresh', subject: 'S', body: 'B', refId: 'r', laneId: 'l', brief: 'b', taskId: null, at: new Date(NOW - HOUR_MS).toISOString() };
    const stale = { key: 'stale', subject: 'S', body: 'B', refId: 'r', laneId: 'l', brief: 'b', taskId: null, at: new Date(NOW - 25 * HOUR_MS).toISOString() };
    const pruned = pruneInfraAlerts({ fresh, stale }, NOW);
    assert.deepEqual(Object.keys(pruned.entries), ['fresh']);
    assert.deepEqual(pruned.pruned, ['stale']);

    const many: Record<string, InfraAlertRecord> = {};
    for (let i = 0; i < INFRA_ALERTS_CAP + 5; i++) {
      many['k' + i] = { ...fresh, key: 'k' + i, at: new Date(NOW - i * 60_000).toISOString() };
    }
    const capped = pruneInfraAlerts(many, NOW);
    assert.equal(Object.keys(capped.entries).length, INFRA_ALERTS_CAP, 'the cap holds');
    assert.ok(!capped.entries['k' + INFRA_ALERTS_CAP], 'the OLDEST rows overflow first');
    assert.ok(capped.entries['k0'], 'the newest rows survive');
  });

  it('writes atomically with a trailing newline and no tmp residue', () => {
    writeInfraAlerts(alertsPath, {
      [KEY]: { key: KEY, subject: 'S', body: 'B', refId: 'r', laneId: LANE, brief: BRIEF, taskId: null, at: new Date(NOW).toISOString() },
    });
    assert.ok(existsSync(alertsPath));
    const text = readFileSync(alertsPath, 'utf8');
    assert.match(text, /\n$/, 'a trailing newline (the repo state-file idiom)');
    assert.deepEqual(JSON.parse(text)[KEY].key, KEY);
    assert.equal(existsSync(`${alertsPath}.tmp`), false, 'the unique tmp is renamed, never left behind');
  });
});

// ---------------------------------------------------------------------------
// The dedup store (SPEC §5.4)
// ---------------------------------------------------------------------------

describe('async-escalation-router — the dedup store', () => {
  it('resolves to ~/.pa/async-escalation-router-state.json', () => {
    assert.equal(escalationStatePath(), join(tempDir, 'async-escalation-router-state.json'));
  });

  it('reads a missing file as empty and a corrupt file as empty + corrupt', () => {
    const missing = readEscalationDedup(join(tempDir, 'nope.json'));
    assert.deepEqual(missing, { entries: {}, corrupt: false });

    const corruptPath = join(tempDir, 'corrupt.json');
    writeFileSync(corruptPath, '{not json', 'utf8');
    assert.deepEqual(readEscalationDedup(corruptPath), { entries: {}, corrupt: true });

    const arrayPath = join(tempDir, 'array.json');
    writeFileSync(arrayPath, '["nope"]', 'utf8');
    assert.equal(readEscalationDedup(arrayPath).corrupt, true);
  });

  it('drops an entry whose timestamp is unparseable instead of suppressing forever', () => {
    const path = join(tempDir, 'garbage-values.json');
    writeFileSync(path, JSON.stringify({ [KEY]: 'not-a-date', 'lane-2:brief': '2026-10-28T17:00:00.000Z' }), 'utf8');
    const read = readEscalationDedup(path);
    assert.equal(read.entries[KEY], undefined);
    assert.ok(read.entries['lane-2:brief']);
  });

  it('rewrites a corrupt store rather than trusting it, and still routes', async () => {
    writeFileSync(statePath, '{not json at all', 'utf8');
    const r = await runWith([row({ note: `failed:escalate:${TASK}:${BRIEF}` })]);
    assert.deepEqual(r.detail?.attentionDelivered, [KEY], 'a corrupt dedup store must never suppress a routing');
    assert.equal(r.detail?.corruptState, true);
    assert.equal(r.detail?.stateWritten, true);
    assert.ok(readEscalationDedup(statePath).entries[KEY], 'the store is rewritten with the new attempt');
  });

  it('prunes past the window and keeps the rest', () => {
    const fresh = new Date(NOW - HOUR_MS).toISOString();
    const stale = new Date(NOW - 25 * HOUR_MS).toISOString();
    const out = pruneEscalationDedup({ fresh: fresh, stale: stale }, NOW, ESCALATION_DEDUP_RETENTION_MS);
    assert.deepEqual(Object.keys(out.entries), ['fresh']);
    assert.deepEqual(out.pruned, ['stale']);
  });

  it('writes atomically and leaves no tmp file behind', () => {
    writeEscalationDedup(statePath, { [KEY]: new Date(NOW).toISOString() });
    assert.ok(existsSync(statePath));
    const text = readFileSync(statePath, 'utf8');
    assert.match(text, /\n$/, 'a trailing newline (the repo state-file idiom)');
    assert.deepEqual(Object.keys(JSON.parse(text)), [KEY]);
    assert.equal(existsSync(`${statePath}.tmp`), false);
  });

  it('suppression is keyed exactly as the router records', () => {
    const c = selectEscalations([row({})])[0];
    assert.equal(isSuppressed({}, c), false);
    assert.equal(isSuppressed({ [KEY]: new Date(NOW).toISOString() }, c), true);
    assert.equal(isSuppressed({ [LANE]: new Date(NOW).toISOString() }, c), true);
    const laneTerminal = selectEscalations([row({ state: 'escalated', brief: null, note: 'escalated' })])[0];
    assert.equal(isSuppressed({ [KEY]: new Date(NOW).toISOString() }, laneTerminal), true);
    assert.equal(isSuppressed({ other: new Date(NOW).toISOString() }, laneTerminal), false);
  });
});

// ---------------------------------------------------------------------------
// Failure paths — the job never takes the maintenance pass down with it
// ---------------------------------------------------------------------------

describe('async-escalation-router — failure paths', () => {
  it('survives a throwing registry read', async () => {
    const r = await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => {
        throw new Error('observations unreadable');
      },
      statePath: () => statePath,
    });
    assert.equal(r.touched, 0);
    assert.equal(r.detail?.error, 'registry-unreadable');
  });

  it('is inert — not fatal — while the WP-1 registry reader is absent from the build', async () => {
    // Exercises the REAL default seam: observations.js is present but
    // `readLiveAsyncWork` has not landed yet, so the job must read zero rows
    // and record nothing rather than throw into the maintenance runner.
    assert.deepEqual(await defaultReadLiveAsyncWork(NOW), []);
    const r = await runAsyncEscalationRouter(NOW, { statePath: () => statePath });
    assert.equal(r.touched, 0);
    assert.equal(r.detail?.lanes, 0);
  });

  it('routes nothing when the registry is empty', async () => {
    const r = await runWith([]);
    assert.equal(r.touched, 0);
    assert.equal(r.detail?.candidates, 0);
    assert.equal(existsSync(statePath), false, 'a quiet pass writes no state file');
    assert.equal(existsSync(alertsPath), false, 'a quiet pass writes no attention store');
  });
});

// ---------------------------------------------------------------------------
// The declared job (SPEC §5.4)
// ---------------------------------------------------------------------------

describe('async-escalation-router — the declared job', () => {
  it('is registered for host pa at a 1-minute cadence, non-destructive, no targets', () => {
    const job = findJob('async-escalation-router');
    assert.ok(job, 'async-escalation-router must be registered');
    assert.equal(job, asyncEscalationRouterJob);
    assert.equal(job!.host, 'pa');
    assert.equal(job!.everyMs, JOB_EVERY_MS);
    assert.equal(job!.everyMs, 60_000, '§5.2: the escalation must be timely');
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, true);
    assert.deepEqual(job!.targets, [], 'own-state writes are not retention (the non-destructive convention)');
    assert.equal(job!.runWhen, undefined, "§5.2 run_when: always — ungated");
  });

  it('run() is the thin wrapper over the real pass, driven by ctx.now', async () => {
    // The wrapper takes no deps (the convention for every declared job here),
    // so this exercises the REAL seams: with no WP-1 reader in this build it
    // must return a well-formed quiet result, never throw into the runner.
    const r = await asyncEscalationRouterJob.run({ now: NOW, everyMs: JOB_EVERY_MS });
    assert.equal(r.touched, 0);
    assert.equal(r.detail?.lanes, 0);
    assert.equal(r.detail?.candidates, 0);
  });
});

// ---------------------------------------------------------------------------
// WP-I (2026-11-05; silent bookkeeper since 2026-11-11): unbound-run
// bookkeeping. A running/started row whose note carries NO tt-/vi- id is
// UNBOUND — a background run with no conversation to report into. It is
// recorded ONCE per run in the adoption store (dedup keyed laneId + started
// token) with an EMPTY task id. The store still supersedes stale card-era
// turn bindings (lane.sh/lane-v2.sh's `adopted_task_id` can never route a
// relaunched run's progress into a dead pre-fix turn); since 2026-11-17 an
// adopted run's terminal outcome carries the adopted turn as the ATTENTION
// RECORD's taskId trace pointer — never a delivery.
// ---------------------------------------------------------------------------

const TS1 = '2026-11-05T10:00:00.000Z';
const TS2 = '2026-11-05T11:00:00.000Z';
const ADOPT_LANE = 'bare-lane';

/** An unbound registry row: running, no task id anywhere in the note. */
function bareRow(over: Partial<AsyncWorkRowLike> = {}): AsyncWorkRowLike {
  return {
    laneId: ADOPT_LANE,
    taskId: null,
    brief: '09-brief.md',
    state: 'running',
    startedAt: TS1,
    lastTransitionAt: TS1,
    pid: 12345,
    live: true,
    note: 'running::09-brief.md',
    lastStartedAt: TS1,
    ...over,
  };
}

describe('async-escalation-router — WP-I unbound-run adoption', () => {
  it('records an unbound running run exactly once, minting nothing', async () => {
    const r1 = await runWithAll([bareRow()]);

    assert.equal(existsSync(alertsPath), false, 'a running unbound run mints no attention row either');
    const entry = readLaneAdoptions(adoptPath).get(ADOPT_LANE);
    assert.ok(entry, 'the adoption store records the run');
    assert.equal(entry.taskId, '', 'bookkeeping only — no minted turn');
    assert.equal(entry.conversation, ADOPTION_INBOX_CONVERSATION, 'bookkeeping conversation field only');
    assert.equal(entry.startedAt, TS1, 'the run identity witness');
    assert.deepEqual(r1.detail?.adopted, [ADOPT_LANE]);

    // Second pass, same run: still silent, the store unchanged (the dedup holds).
    const before = readLaneAdoptions(adoptPath).get(ADOPT_LANE);
    const r2 = await runWithAll([bareRow()]);
    assert.equal(r2.detail?.adopted, undefined);
    assert.deepEqual(readLaneAdoptions(adoptPath).get(ADOPT_LANE), before, 'no new store line for the same run');
  });

  it('a task-bound row never surfaces (vi- and tt- bindings both count as bound)', async () => {
    const rows = [
      bareRow({ note: 'running:vi-abcdef123456:09-brief.md', taskId: 'vi-abcdef123456' }),
      bareRow({ laneId: 'tt-lane', note: 'running:tt-d30372c4cc4b:WP-1.md', lastStartedAt: TS1 }),
      bareRow({ laneId: 'done-lane', state: 'done', note: 'done::09-brief.md', lastStartedAt: TS1 }),
      bareRow({ laneId: 'blocked-lane', state: 'blocked', note: 'blocked::09-brief.md', lastStartedAt: TS1 }),
    ];
    const r = await runWithAll(rows);
    assert.equal(r.detail?.adopted, undefined);
    assert.equal(existsSync(adoptPath), false, 'a quiet adoption pass writes no store');
  });

  it('a crashed-then-relaunched unbound run records once per NEW run (newer started token)', async () => {
    await runWithAll([bareRow()]);

    // Relaunch: same lane dir, a newer started token. `startedAt` (the registry
    // row's oldest-record field) moves too, but the adoption reads the newest
    // STARTED token.
    const relaunched = bareRow({
      startedAt: TS2,
      lastTransitionAt: TS2,
      lastStartedAt: TS2,
      pid: 999,
    });
    await runWithAll([relaunched]);
    const entry = readLaneAdoptions(adoptPath).get(ADOPT_LANE);
    assert.ok(entry, 'the relaunched run re-records');
    assert.equal(entry.startedAt, TS2, 'latest line wins — the new run is the recorded one');
    assert.equal(entry.taskId, '');

    // Same run again (pass 3): deduped.
    const before = readLaneAdoptions(adoptPath).get(ADOPT_LANE);
    await runWithAll([relaunched]);
    assert.deepEqual(readLaneAdoptions(adoptPath).get(ADOPT_LANE), before, 'the relaunched run dedups on the next pass');
  });

  it('the terminal outcome of an adopted run carries the adopted turn as its attention-record pointer', async () => {
    appendLaneAdoption(adoptPath, {
      laneId: ADOPT_LANE,
      taskId: 'vi-abcdef123456',
      conversation: '0_0',
      startedAt: TS1,
      adoptedAt: new Date(NOW - HOUR_MS).toISOString(),
      refId: 's-000000000001',
    });
    // The escalation candidate itself carries no task id (an unbound lane's
    // failed note), but the adoption store names its turn.
    const rows = [
      bareRow({ state: 'failed', note: 'failed:escalate::09-brief.md', lastTransitionAt: TS2 }),
    ];
    const r = await runWithAll(rows);
    assert.deepEqual(r.detail?.attentionDelivered, [`${ADOPT_LANE}:09-brief.md`], 'the escalation is recorded once');
    const alerts = readInfraAlerts(alertsPath);
    assert.equal(
      alerts[`${ADOPT_LANE}:09-brief.md`].taskId,
      'vi-abcdef123456',
      'the record points at the ADOPTED conversation',
    );
    assert.equal(r.touched, 1);
    assert.equal(r.detail?.adopted, undefined, 'a failed row is not an unbound-surface candidate');
  });

  it('a stale adoption never overrides a candidate that carries its OWN binding', async () => {
    appendLaneAdoption(adoptPath, {
      laneId: ADOPT_LANE,
      taskId: 'vi-000000adopt0',
      conversation: '0_0',
      startedAt: TS1,
      adoptedAt: new Date(NOW - HOUR_MS).toISOString(),
      refId: 's-000000000001',
    });
    // The lane relaunched BOUND: its own note names vi-abcdef123456.
    const rows = [
      bareRow({
        state: 'failed',
        note: 'failed:escalate:vi-abcdef123456:09-brief.md',
        taskId: 'vi-abcdef123456',
        lastTransitionAt: TS2,
      }),
    ];
    const r = await runWithAll(rows);
    assert.equal(r.touched, 1);
    const alerts = readInfraAlerts(alertsPath);
    assert.equal(
      alerts[`${ADOPT_LANE}:09-brief.md`].taskId,
      'vi-abcdef123456',
      'the candidate own binding wins',
    );
    assert.notEqual(alerts[`${ADOPT_LANE}:09-brief.md`].taskId, 'vi-000000adopt0', 'never the stale adopted id');
  });

  it('legacy card-era turn bindings are superseded by a new unbound run', async () => {
    appendLaneAdoption(adoptPath, {
      laneId: ADOPT_LANE,
      taskId: 'vi-00adopted0001',
      conversation: '0_0',
      startedAt: TS1,
      adoptedAt: new Date(NOW - HOUR_MS).toISOString(),
      refId: 's-000000000001',
    });
    // Relaunch: a strictly newer started token makes this a NEW run.
    const relaunched = bareRow({
      startedAt: TS2,
      lastTransitionAt: TS2,
      lastStartedAt: TS2,
      pid: 999,
    });
    const r = await runWithAll([relaunched]);
    assert.deepEqual(r.detail?.adopted, [ADOPT_LANE], 'the new run re-records');
    assert.equal(existsSync(alertsPath), false, 'a running run writes no attention row — cards are gone');
    const entry = readLaneAdoptions(adoptPath).get(ADOPT_LANE);
    assert.ok(entry);
    assert.equal(entry.taskId, '', 'the dead card-era turn is superseded');
    assert.equal(entry.startedAt, TS2, 'lane.sh can never pick the dead turn up again');
  });
});

describe('async-escalation-router — WP-I unbound predicate + adoption identity (pure)', () => {
  it('isUnboundRunRow: only started/running rows with no tt-/vi- id in the note', () => {
    assert.equal(isUnboundRunRow(bareRow()), true);
    assert.equal(isUnboundRunRow(bareRow({ state: 'started', note: 'started', lastStartedAt: TS1 })), true);
    assert.equal(isUnboundRunRow(bareRow({ note: 'running:vi-abcdef123456:09-brief.md', taskId: 'vi-abcdef123456' })), false);
    assert.equal(isUnboundRunRow(bareRow({ note: 'running:tt-d30372c4cc4b:WP-1.md' })), false, 'tt- binds too');
    assert.equal(isUnboundRunRow(bareRow({ taskId: 'vi-abcdef123456' })), false, 'a parsed task id binds even without a note');
    for (const state of ['blocked', 'done', 'failed', 'escalated'] as const) {
      assert.equal(isUnboundRunRow(bareRow({ state, note: `${state}::x.md` })), false, `${state} is not a surface state`);
    }
    assert.equal(isUnboundRunRow(bareRow({ note: undefined })), true, 'a missing note is still unbound');
  });

  it('selectUnboundRuns: one candidate per lane, newest transition wins a collision', () => {
    const rows = [
      bareRow({ lastTransitionAt: TS1 }),
      bareRow({ lastTransitionAt: TS2 }),
      bareRow({ laneId: 'other', lastTransitionAt: TS1 }),
    ];
    const picked = selectUnboundRuns(rows);
    assert.equal(picked.length, 2);
    const bare = picked.find((c) => c.laneId === ADOPT_LANE);
    assert.equal(bare?.lastStartedAt, TS1);
    assert.equal(bare?.lastTransitionAt, TS2, 'the newest copy of the lane wins');
  });

  it('isNewRunForAdoption: only a strictly newer started token is a new run', () => {
    assert.equal(isNewRunForAdoption('', TS2), false, 'no stored witness — never a new run');
    assert.equal(isNewRunForAdoption(TS1, null), false, 'no current witness — never a new run');
    assert.equal(isNewRunForAdoption(TS1, TS1), false, 'same run');
    assert.equal(isNewRunForAdoption(TS1, TS2), true, 'relaunch');
    assert.equal(isNewRunForAdoption(TS2, TS1), false);
  });

  it('adoptionRefId: conforming shape, deterministic per run identity, distinct per relaunch', () => {
    const c = { laneId: ADOPT_LANE, state: 'running' as const, lastStartedAt: TS1, lastTransitionAt: TS1 };
    const refId = adoptionRefId(c);
    assert.match(refId, /^s-[0-9a-f]{12}$/, 'ref shape');
    assert.equal(adoptionRefId({ ...c, lastTransitionAt: TS2 }), refId, 'the same run keeps one ref');
    assert.notEqual(adoptionRefId({ ...c, lastStartedAt: TS2 }), refId, 'a new run gets a new ref');
  });
});

// ---------------------------------------------------------------------------
// 2026-12-17 (operator directive, intent vi-b0cef5174361): escalation rows
// clear themselves. The pass judges every candidate AND every stored row
// against lane-launches.json + the lanes' status files + the vi task ledger:
// resolved by a later run (same briefs dir, END with no later HALT), resolved
// by its owner (done/cancelled), or held by a live owner. Every read failure
// = "not resolved": the row stays.
// ---------------------------------------------------------------------------

import {
  defaultReadLaunches,
  laneStatusSlice,
  resolvedByLaterRun,
  ownerClearance,
  escalationReason,
  statusTokenBrief,
  statusSkipHelper,
  endWithoutLaterHalt,
  sameBriefsDir,
  routerLaneLaunchesPath,
  type LaneLaunchRecordLike,
} from '../src/lib/maintenance/jobs/async-escalation-router.js';

describe('async-escalation-router — self-clearing (2026-12-17)', () => {
  const LDIR = () => join(tempDir, 'logs');

  /** A launch record like launch-lane.ps1 writes (statusFile repointed into
   *  the temp home, one lane-private log dir per label). */
  function mkLaunch(label: string, over: Partial<LaneLaunchRecordLike> = {}): LaneLaunchRecordLike {
    return {
      label,
      briefs: 'D:/repo/plans/some-briefs',
      queue: 'D:/repo/plans/some-briefs/queue.txt',
      statusFile: join(LDIR(), label, 'lane.status'),
      initialLines: 0,
      launchedAt: '2026-12-17T00:00:00Z',
      relaunchCount: 0,
      state: 'done',
      ...over,
    };
  }

  /** Write the temp PA_HOME fixture: lane-launches.json + one status file per
   *  labelled content entry. */
  function writeLaneFixture(
    records: Record<string, LaneLaunchRecordLike>,
    statuses: Record<string, string>,
  ): string {
    const launchesPath = join(tempDir, 'lane-launches.json');
    writeFileSync(launchesPath, JSON.stringify(records, null, 2) + '\n', 'utf8');
    for (const [label, content] of Object.entries(statuses)) {
      const file = join(LDIR(), label, 'lane.status');
      mkdirSync(join(LDIR(), label), { recursive: true });
      writeFileSync(file, content, 'utf8');
    }
    return launchesPath;
  }

  function alertRowFor(laneId: string, brief = '', taskId: string | null = null): InfraAlertRecord {
    return {
      key: brief === '' ? laneId : `${laneId}:${brief}`,
      subject: 'old',
      body: 'old',
      refId: 's-000000000000',
      laneId,
      brief,
      taskId,
      at: new Date(NOW).toISOString(),
    };
  }

  const TS = '12:00:00';
  const L = (s: string) => `${TS} ${s}`;

  it('later run of the same queue ENDed the brief -> the stored row is removed', async () => {
    const records = {
      old: mkLaunch('old', { launchedAt: '2026-12-16T03:00:00Z', initialLines: 0 }),
      later: mkLaunch('later', { launchedAt: '2026-12-16T04:00:00Z', initialLines: 0 }),
    };
    writeLaneFixture(records, {
      old: `${L('STARTUP')} \n${L('ESCALATE 03-verify — free stack exhausted')}\n${L('QUEUE DONE')}\n`,
      later: `${L('START 03-verify (opencode m)')}\n${L('END   03-verify (opencode m) rc=0')}\n${L('QUEUE DONE')}\n`,
    });
    writeInfraAlerts(alertsPath, { old: alertRowFor('old') });
    const r = await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: () => new Map(),
    });
    assert.equal(readInfraAlerts(alertsPath)['old'], undefined, 'a finished-later alert clears itself');
    assert.deepEqual(r.detail?.cleared, ['old']);
    assert.equal(r.detail?.resolved, 1);
  });

  it('later run escalated on the same brief too -> the row stays', async () => {
    const records = {
      old: mkLaunch('old', { launchedAt: '2026-12-16T03:00:00Z' }),
      later: mkLaunch('later', { launchedAt: '2026-12-16T04:00:00Z' }),
    };
    writeLaneFixture(records, {
      old: `${L('ESCALATE 03-verify')}\n`,
      later: `${L('START 03-verify')}\n${L('ESCALATE 03-verify')}\n`,
    });
    writeInfraAlerts(alertsPath, { old: alertRowFor('old') });
    const r = await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: () => new Map(),
    });
    assert.ok(readInfraAlerts(alertsPath)['old'], 'still unresolved — the later run failed the same way');
    assert.equal(r.detail?.resolved, 0);
  });

  it('later run HALTed on that brief after ENDing it -> stays (a HALT is still open)', async () => {
    const records = {
      old: mkLaunch('old', { launchedAt: '2026-12-16T03:00:00Z' }),
      later: mkLaunch('later', { launchedAt: '2026-12-16T04:00:00Z' }),
    };
    writeLaneFixture(records, {
      old: `${L('ESCALATE 03-verify')}\n`,
      later: `${L('END   03-verify (opencode m) rc=0')}\n${L('HALT 03-verify — a FAIL verdict')}\n`,
    });
    writeInfraAlerts(alertsPath, { old: alertRowFor('old') });
    await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: () => new Map(),
    });
    assert.ok(readInfraAlerts(alertsPath)['old'], 'a later HALT keeps the alert open');
  });

  it('an EARLIER run ENDing the brief never resolves the row', async () => {
    const records = {
      old: mkLaunch('old', { launchedAt: '2026-12-16T05:00:00Z' }),
      earlier: mkLaunch('earlier', { launchedAt: '2026-12-16T04:00:00Z' }),
    };
    writeLaneFixture(records, {
      old: `${L('ESCALATE 03-verify')}\n`,
      earlier: `${L('END   03-verify (opencode m) rc=0')}\n`,
    });
    writeInfraAlerts(alertsPath, { old: alertRowFor('old') });
    await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: () => new Map(),
    });
    assert.ok(readInfraAlerts(alertsPath)['old']);
  });

  it('a different briefs dir with the same brief name does not resolve it', async () => {
    const records = {
      old: mkLaunch('old', { launchedAt: '2026-12-16T03:00:00Z' }),
      other: mkLaunch('other', {
        launchedAt: '2026-12-16T04:00:00Z',
        briefs: 'D:/repo/plans/other-briefs',
      }),
    };
    writeLaneFixture(records, {
      old: `${L('ESCALATE 03-verify')}\n`,
      other: `${L('END   03-verify (opencode m) rc=0')}\n`,
    });
    writeInfraAlerts(alertsPath, { old: alertRowFor('old') });
    await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: () => new Map(),
    });
    assert.ok(readInfraAlerts(alertsPath)['old'], 'different queue, same brief name — not resolved');
  });

  it('a same-label relaunch that ENDed the brief after the last ESCALATE resolves it', async () => {
    const records = {
      lane: mkLaunch('lane', { launchedAt: '2026-12-16T04:00:00Z', relaunchCount: 1, initialLines: 6 }),
    };
    writeLaneFixture(records, {
      lane: [
        L('STARTUP'),
        L('ESCALATE 03-verify — first life'),
        L('QUEUE DONE'),
        L('STARTUP'),
        L('START 03-verify (opencode m)'),
        L('END   03-verify (opencode m) rc=0'),
        L('QUEUE DONE'),
      ].join('\n') + '\n',
    });
    writeInfraAlerts(alertsPath, { lane: alertRowFor('lane') });
    await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: () => new Map(),
    });
    assert.equal(readInfraAlerts(alertsPath)['lane'], undefined, 'the relaunch finished what the first life could not');
  });

  it('owner done -> the stored row is removed', async () => {
    writeLaneFixture({ lane: mkLaunch('lane') }, { lane: `${L('ESCALATE b1')}\n` });
    writeInfraAlerts(alertsPath, { lane: alertRowFor('lane', '', TASK) });
    const r = await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: ledger({ [TASK]: 'done' }),
    });
    assert.equal(readInfraAlerts(alertsPath)['lane'], undefined);
    assert.equal(r.detail?.resolved, 1);
  });

  it('owner cancelled counts as resolved too', async () => {
    writeLaneFixture({ lane: mkLaunch('lane') }, { lane: `${L('ESCALATE b1')}\n` });
    writeInfraAlerts(alertsPath, { lane: alertRowFor('lane', '', TASK) });
    await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: ledger({ [TASK]: 'cancelled' }),
    });
    assert.equal(readInfraAlerts(alertsPath)['lane'], undefined);
  });

  it('owner running -> candidate writes NO row and NO dedup entry; owner failed -> the row appears', async () => {
    writeLaneFixture({ [LANE]: mkLaunch(LANE) }, { [LANE]: `${L('ESCALATE ' + BRIEF)}\n` });
    const rows = [row({ note: `failed:escalate:${TASK}:${BRIEF}` })];
    let state = 'running';
    const run = () =>
      runAsyncEscalationRouter(NOW, {
        readLiveAsyncWork: async () => rows,
        statePath: () => statePath,
        alertsPath: () => alertsPath,
        taskStates: ledger({ [TASK]: state }),
      });
    const r1 = await run();
    assert.deepEqual(readInfraAlerts(alertsPath), {}, 'a live owner holds the row out of sight');
    assert.equal(readEscalationDedup(statePath).entries[KEY], undefined, 'a held escalation leaves no dedup trace');
    assert.equal(r1.detail?.held, 1);
    state = 'failed';
    const r2 = await run();
    assert.ok(readInfraAlerts(alertsPath)[KEY], 'the row comes back when the owner fails');
    assert.ok(readEscalationDedup(statePath).entries[KEY]);
    assert.equal((r2.detail?.attentionDelivered as string[]).length, 1);
  });

  it('a stored row with a live owner is removed WITH its dedup entry; owner failed -> the row comes back', async () => {
    writeLaneFixture({ [LANE]: mkLaunch(LANE) }, { [LANE]: `${L('ESCALATE ' + BRIEF)}\n` });
    writeInfraAlerts(alertsPath, { [KEY]: alertRowFor(LANE, BRIEF, TASK) });
    writeEscalationDedup(statePath, { [KEY]: new Date(NOW).toISOString() });
    const rows = [row({ note: `failed:escalate:${TASK}:${BRIEF}` })];
    let state = 'awaiting_input';
    const run = () =>
      runAsyncEscalationRouter(NOW, {
        readLiveAsyncWork: async () => rows,
        statePath: () => statePath,
        alertsPath: () => alertsPath,
        taskStates: ledger({ [TASK]: state }),
      });
    const r1 = await run();
    assert.equal(readInfraAlerts(alertsPath)[KEY], undefined, 'a held row is removed');
    assert.equal(readEscalationDedup(statePath).entries[KEY], undefined, 'and its dedup entry drops with it');
    assert.deepEqual(r1.detail?.cleared, [KEY]);
    assert.equal(r1.detail?.held, 1);
    state = 'failed';
    await run();
    assert.ok(readInfraAlerts(alertsPath)[KEY], 'the row is back the moment the owner fails');
  });

  it('every read failure = "not resolved": corrupt launches file, unreadable status, failed ledger', async () => {
    // Corrupt launches file -> resolved-by-later-run can never judge -> stays.
    writeFileSync(join(tempDir, 'lane-launches.json'), '{not json', 'utf8');
    writeInfraAlerts(alertsPath, { lane: alertRowFor('lane') });
    await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: () => new Map(),
    });
    assert.ok(readInfraAlerts(alertsPath)['lane'], 'corrupt launches file: the row stays');

    // Unreadable status file -> no known briefs -> stays.
    rmSync(join(tempDir, 'lane-launches.json'), { force: true });
    writeLaneFixture({ lane: mkLaunch('lane') }, {});
    writeInfraAlerts(alertsPath, { lane: alertRowFor('lane') });
    await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      readStatusText: () => null,
      taskStates: () => new Map(),
    });
    assert.ok(readInfraAlerts(alertsPath)['lane'], 'unreadable status file: the row stays');

    // Ledger failure -> owner clearance is 'none' (never 'held', never 'resolved').
    writeInfraAlerts(alertsPath, { lane: alertRowFor('lane', '', TASK) });
    const r = await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: () => null,
    });
    assert.ok(readInfraAlerts(alertsPath)['lane'], 'failed ledger: the row stays');
    assert.equal(r.detail?.held, 0);
    assert.equal(r.detail?.resolved, 0);
  });

  it('a throwing readLaunches dep is a read failure too', async () => {
    writeInfraAlerts(alertsPath, { lane: alertRowFor('lane') });
    await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      readLaunches: () => {
        throw new Error('boom');
      },
      taskStates: () => new Map(),
    });
    assert.ok(readInfraAlerts(alertsPath)['lane']);
  });

  it('two failed briefs of which only one finished later -> the row stays', async () => {
    const records = {
      old: mkLaunch('old', { launchedAt: '2026-12-16T03:00:00Z' }),
      later: mkLaunch('later', { launchedAt: '2026-12-16T04:00:00Z' }),
    };
    writeLaneFixture(records, {
      old: `${L('ESCALATE b1')}\n${L('ESCALATE b2')}\n`,
      later: `${L('END   b1 (opencode m) rc=0')}\n`,
    });
    writeInfraAlerts(alertsPath, { old: alertRowFor('old') });
    await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: () => new Map(),
    });
    assert.ok(readInfraAlerts(alertsPath)['old'], 'b2 is still open — the alert stays');
  });

  it('a held row comes back when the owner fails AND a held candidate never suppresses a later one', async () => {
    writeLaneFixture({ [LANE]: mkLaunch(LANE) }, { [LANE]: `${L('ESCALATE ' + BRIEF)}\n` });
    let state = 'running';
    const run = () =>
      runAsyncEscalationRouter(NOW, {
        readLiveAsyncWork: async () => [row({ note: `failed:escalate:${TASK}:${BRIEF}` })],
        statePath: () => statePath,
        alertsPath: () => alertsPath,
        taskStates: ledger({ [TASK]: state }),
      });
    await run(); // held: nothing written
    assert.deepEqual(readInfraAlerts(alertsPath), {});
    state = 'failed';
    await run();
    assert.ok(readInfraAlerts(alertsPath)[KEY], 'held never suppresses the eventual row');
  });

  it('lane-watchdog rows are never touched by the router', async () => {
    writeLaneFixture({ lane: mkLaunch('lane') }, { lane: `${L('ESCALATE b1')}\n` });
    writeInfraAlerts(alertsPath, {
      'lane-watchdog:lane:relaunch:2026-12-16T00:00:00.000Z': alertRowFor('lane-watchdog:lane:relaunch:2026-12-16T00:00:00.000Z'),
      'lane-watchdog:lane:stopped': alertRowFor('lane-watchdog:lane:stopped'),
    });
    await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: ledger({ [LANE]: 'done' }),
    });
    assert.ok(readInfraAlerts(alertsPath)['lane-watchdog:lane:stopped'], 'the watchdog sweeps its own family');
  });

  it('pure helpers: token lines, skip helpers, briefs-dir compare, owner states', () => {
    // The status-line grammar the clearing rules are built on.
    assert.equal(statusTokenBrief('09:35:52 ESCALATE 03-verify — x', ['ESCALATE']), '03-verify');
    assert.equal(statusTokenBrief('10:19:48 END   03-verify (opencode m) rc=0', ['END']), '03-verify');
    assert.equal(statusTokenBrief('10:19:48 HALT 03-verify — x', ['HALT']), '03-verify');
    assert.equal(statusTokenBrief('ESCALATEd 03-verify', ['ESCALATE']), null, 'the token needs its space');
    assert.equal(statusSkipHelper('00:08:57 SKIP b (opencode opencode/tidepool-alpha-free) — probe failed'), 'opencode opencode/tidepool-alpha-free');
    assert.equal(statusSkipHelper('00:20:45 SKIP b (z.ai: weekday quiet window 11:30-15:30)'), null);
    assert.equal(sameBriefsDir('D:/x/y', 'd:\\x\\y\\'), true);
    assert.equal(sameBriefsDir('', ''), false);
    assert.equal(endWithoutLaterHalt(['END   b x', 'HALT b — y'], 'b'), false);
    assert.equal(endWithoutLaterHalt(['HALT b — y', 'END   b x'], 'b'), true);
    assert.equal(endWithoutLaterHalt(['START b x'], 'b'), false);
    // ownerClearance: live owner = held; failed/unknown/no owner = none.
    const live = new Map([[TASK, { state: 'running' }]]);
    assert.equal(ownerClearance(TASK, live), 'held');
    assert.equal(ownerClearance(TASK, new Map([[TASK, { state: 'done' }]])), 'resolved');
    assert.equal(ownerClearance(TASK, new Map([[TASK, { state: 'failed' }]])), 'none');
    assert.equal(ownerClearance(TASK, new Map([[TASK, { state: 'transcribe_failed' }]])), 'none');
    assert.equal(ownerClearance(TASK, new Map()), 'none');
    assert.equal(ownerClearance('not-a-vi-id', live), 'none');
    assert.equal(ownerClearance(null, live), 'none');
    assert.equal(ownerClearance(TASK, null), 'none', 'a read failure is never held/resolved');
    assert.equal(routerLaneLaunchesPath(), join(tempDir, 'lane-launches.json'));
    assert.equal(defaultReadLaunches(join(tempDir, 'missing.json')) !== null, true, 'a missing file reads as empty, not corrupt');
  });
});

// ---------------------------------------------------------------------------
// The checker's gaps (2026-12-17, second pass): each fix has its test first,
// RED against the code as it stood.
// ---------------------------------------------------------------------------

describe('async-escalation-router — the checker gaps (2026-12-17)', () => {
  const LDIR = () => join(tempDir, 'logs');

  function mkLaunch(label: string, over: Partial<LaneLaunchRecordLike> = {}): LaneLaunchRecordLike {
    return {
      label,
      briefs: 'D:/repo/plans/some-briefs',
      queue: 'D:/repo/plans/some-briefs/queue.txt',
      statusFile: join(LDIR(), label, 'lane.status'),
      initialLines: 0,
      launchedAt: '2026-12-17T00:00:00Z',
      relaunchCount: 0,
      state: 'done',
      ...over,
    };
  }

  function writeLaunches(records: Record<string, LaneLaunchRecordLike>): string {
    const launchesPath = join(tempDir, 'lane-launches.json');
    writeFileSync(launchesPath, JSON.stringify(records, null, 2) + '\n', 'utf8');
    return launchesPath;
  }

  function writeStatus(label: string, content: string): string {
    const file = join(LDIR(), label, 'lane.status');
    mkdirSync(join(LDIR(), label), { recursive: true });
    writeFileSync(file, content, 'utf8');
    return file;
  }

  function alertRowFor(laneId: string, brief = '', taskId: string | null = null): InfraAlertRecord {
    return {
      key: brief === '' ? laneId : `${laneId}:${brief}`,
      subject: 'old',
      body: 'old',
      refId: 's-000000000000',
      laneId,
      brief,
      taskId,
      at: new Date(NOW).toISOString(),
    };
  }

  const TS = '12:00:00';
  const L = (s: string) => `${TS} ${s}`;
  const runClear = (
    over: Partial<{
      readLiveAsyncWork: (now?: number) => Promise<AsyncWorkRowLike[]>;
      taskStates: (ids: readonly string[]) => ReadonlyMap<string, { state: string }> | null;
      machineClosed: () => ReadonlySet<string>;
    }> = {},
  ) =>
    runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: () => new Map(),
      ...over,
    });

  it("F1: END evidence from a SHARED log directory proves nothing about which queue finished", async () => {
    const shared = join(LDIR(), 'urb-logs', 'lane.status');
    writeLaunches({
      'lane-a': mkLaunch('lane-a', { statusFile: shared, launchedAt: '2026-12-16T03:00:00Z', initialLines: 0 }),
      'lane-c': mkLaunch('lane-c', { statusFile: shared, launchedAt: '2026-12-16T04:00:00Z', initialLines: 1 }),
    });
    mkdirSync(join(LDIR(), 'urb-logs'), { recursive: true });
    writeFileSync(shared, `${L('ESCALATE 03-verify')}\n${L('END   03-verify (opencode m) rc=0')}\n`, 'utf8');
    writeInfraAlerts(alertsPath, { 'lane-a': alertRowFor('lane-a') });
    await runClear();
    assert.ok(readInfraAlerts(alertsPath)['lane-a'], 'the END line in a shared dir may belong to another lane');
  });

  it("F2: a row about a brief the lane never failed is never resolved by another brief's END", async () => {
    writeLaunches({
      L: mkLaunch('L', { launchedAt: '2026-12-16T03:00:00Z' }),
      later: mkLaunch('later', { launchedAt: '2026-12-16T04:00:00Z' }),
    });
    writeStatus('L', `${L('ESCALATE 03-other')}\n`);
    writeStatus('later', `${L('END   03-other (opencode m) rc=0')}\n`);
    writeInfraAlerts(alertsPath, { 'L:03-mine': alertRowFor('L', '03-mine') });
    await runClear();
    assert.ok(readInfraAlerts(alertsPath)['L:03-mine'], 'the row is about 03-mine, which no later run finished');
  });

  it("F2: the candidate's own brief gates the later-run rule too", async () => {
    writeLaunches({
      L: mkLaunch('L', { launchedAt: '2026-12-16T03:00:00Z' }),
      later: mkLaunch('later', { launchedAt: '2026-12-16T04:00:00Z' }),
    });
    writeStatus('L', `${L('ESCALATE 03-other')}\n`);
    writeStatus('later', `${L('END   03-other (opencode m) rc=0')}\n`);
    const r = await runClear({
      readLiveAsyncWork: async () => [
        row({ laneId: 'L', brief: '03-mine', taskId: null, note: 'failed:escalate::03-mine' }),
      ],
    });
    assert.deepEqual(r.detail?.attentionDelivered, ['L:03-mine']);
  });

  it('F3: a held alert survives the 2 h registry window, is rebuilt from the dedup file, and surfaces once', async () => {
    writeLaunches({ L: mkLaunch('L') });
    writeStatus('L', `${L('ESCALATE 03-verify')}\n`);
    let owner = 'running';
    const rows = () => [
      row({ laneId: 'L', brief: '03-verify', taskId: TASK, note: `failed:escalate:${TASK}:03-verify` }),
    ];
    const run = (now: number, r: AsyncWorkRowLike[]) =>
      runAsyncEscalationRouter(now, {
        readLiveAsyncWork: async () => r,
        statePath: () => statePath,
        alertsPath: () => alertsPath,
        taskStates: ledger({ [TASK]: owner }),
      });
    const heldKeys = () =>
      Object.keys(readEscalationDedup(statePath).entries).filter((k) => k.startsWith('held|'));
    await run(NOW, rows());
    assert.deepEqual(readInfraAlerts(alertsPath), {}, 'held: nothing shown');
    assert.equal(heldKeys().length, 1, 'the held alert is remembered in the dedup file');
    // Ten minutes later: a held key younger than 1 h is NOT re-stamped (no rewrite).
    const quiet = await run(NOW + 10 * 60_000, []);
    assert.equal(quiet.detail?.stateWritten, false, 'the held key is not rewritten every pass');
    // 3 h later the registry has forgotten the run; the owner is still running.
    await run(NOW + 3 * HOUR_MS, []);
    assert.deepEqual(readInfraAlerts(alertsPath), {}, 'still held after the registry window');
    assert.equal(heldKeys().length, 1, 'and still remembered');
    // Hourly passes up to 29 h: the 24 h prune never drops a held key.
    for (let h = 4; h <= 29; h++) await run(NOW + h * HOUR_MS, []);
    assert.equal(heldKeys().length, 1, 'the held key survives the 24 h prune');
    owner = 'failed';
    await run(NOW + 30 * HOUR_MS, []);
    assert.deepEqual(Object.keys(readInfraAlerts(alertsPath)), ['L:03-verify'], 'the row appears once the owner failed');
    assert.equal(heldKeys().length, 0, 'and the held key is gone');
    await run(NOW + 31 * HOUR_MS, []);
    assert.deepEqual(Object.keys(readInfraAlerts(alertsPath)), ['L:03-verify'], 'exactly once');
  });

  it('F3: owner done -> no row and the held key is gone', async () => {
    writeLaunches({ L: mkLaunch('L') });
    writeStatus('L', `${L('ESCALATE 03-verify')}\n`);
    let owner = 'running';
    const run = (now: number, r: AsyncWorkRowLike[]) =>
      runAsyncEscalationRouter(now, {
        readLiveAsyncWork: async () => r,
        statePath: () => statePath,
        alertsPath: () => alertsPath,
        taskStates: ledger({ [TASK]: owner }),
      });
    await run(NOW, [row({ laneId: 'L', brief: '03-verify', taskId: TASK, note: `failed:escalate:${TASK}:03-verify` })]);
    assert.equal(
      Object.keys(readEscalationDedup(statePath).entries).filter((k) => k.startsWith('held|')).length,
      1,
      'held: remembered',
    );
    owner = 'done';
    await run(NOW + HOUR_MS, []);
    assert.deepEqual(readInfraAlerts(alertsPath), {}, 'resolved: no row');
    assert.deepEqual(
      Object.keys(readEscalationDedup(statePath).entries).filter((k) => k.startsWith('held|')),
      [],
      'the held key is dropped',
    );
  });

  it('F4: a turn closed by the machine is not handled', async () => {
    writeLaunches({ L: mkLaunch('L') });
    writeStatus('L', `${L('ESCALATE 03-verify')}\n`);
    writeInfraAlerts(alertsPath, { L: alertRowFor('L', '', TASK) });
    writeFileSync(
      join(tempDir, 'orchestration-turn-close-state.json'),
      JSON.stringify({ deadSince: {}, closed: { [TASK]: new Date(NOW).toISOString() } }),
      'utf8',
    );
    await runClear({ taskStates: ledger({ [TASK]: 'done' }) });
    assert.ok(readInfraAlerts(alertsPath)['L'], 'the machine closed the turn because the work died: the row stays');
  });

  it('F4: a corrupt close state is a read failure (empty), so a person-done turn is resolved', async () => {
    writeLaunches({ L: mkLaunch('L') });
    writeStatus('L', `${L('ESCALATE 03-verify')}\n`);
    writeInfraAlerts(alertsPath, { L: alertRowFor('L', '', TASK) });
    writeFileSync(join(tempDir, 'orchestration-turn-close-state.json'), '{not json', 'utf8');
    await runClear({ taskStates: ledger({ [TASK]: 'done' }) });
    assert.equal(readInfraAlerts(alertsPath)['L'], undefined, 'done by a person: handled');
  });

  it('F4: the machineClosed dep overrides the file read', async () => {
    writeLaunches({ L: mkLaunch('L') });
    writeStatus('L', `${L('ESCALATE 03-verify')}\n`);
    writeInfraAlerts(alertsPath, { L: alertRowFor('L', '', TASK) });
    await runClear({
      taskStates: ledger({ [TASK]: 'done' }),
      machineClosed: () => new Set([TASK]),
    });
    assert.ok(readInfraAlerts(alertsPath)['L']);
  });

  it('F5: a resolved alert leaves no dedup entry, so a re-ESCALATE after its END shows again', async () => {
    writeLaunches({ L: mkLaunch('L') });
    writeStatus('L', `${L('ESCALATE 03-verify')}\n${L('END   03-verify (opencode m) rc=0')}\n`);
    const rows = [row({ laneId: 'L', brief: '03-verify', taskId: null, note: 'failed:escalate::03-verify' })];
    const run = (now: number) =>
      runAsyncEscalationRouter(now, {
        readLiveAsyncWork: async () => rows,
        statePath: () => statePath,
        alertsPath: () => alertsPath,
        taskStates: () => new Map(),
      });
    await run(NOW);
    assert.deepEqual(readInfraAlerts(alertsPath), {}, 'resolved: no row');
    assert.equal(readEscalationDedup(statePath).entries['L:03-verify'], undefined, 'resolved: no dedup entry');
    writeStatus('L', `${L('ESCALATE 03-verify')}\n${L('END   03-verify (opencode m) rc=0')}\n${L('ESCALATE 03-verify')}\n`);
    await run(NOW + 60_000);
    assert.ok(readInfraAlerts(alertsPath)['L:03-verify'], 'a new escalation after the END is shown');
  });

  it('F5: two passes over the same resolved candidate write the state file once and touch nothing', async () => {
    writeLaunches({ L: mkLaunch('L') });
    writeStatus('L', `${L('ESCALATE 03-verify')}\n${L('END   03-verify (opencode m) rc=0')}\n`);
    writeEscalationDedup(statePath, { 'L:03-verify': new Date(NOW - HOUR_MS).toISOString() });
    const rows = [row({ laneId: 'L', brief: '03-verify', taskId: null, note: 'failed:escalate::03-verify' })];
    const run = (now: number) =>
      runAsyncEscalationRouter(now, {
        readLiveAsyncWork: async () => rows,
        statePath: () => statePath,
        alertsPath: () => alertsPath,
        taskStates: () => new Map(),
      });
    const r1 = await run(NOW);
    assert.equal(r1.detail?.stateWritten, true, 'the stale entry is dropped');
    const r2 = await run(NOW + 60_000);
    assert.equal(r2.detail?.stateWritten, false, 'nothing left to write');
    assert.equal(r2.touched, 0);
  });

  it('G2: a lane with a per-brief and a lane-terminal held key yields ONE row, in both key orders', async () => {
    const stamp = new Date(NOW).toISOString();
    const heldPerBrief = `held|L|03-verify|${TASK}`;
    const heldLane = `held|L||${TASK}`;
    for (const order of [
      { [heldPerBrief]: stamp, [heldLane]: stamp },
      { [heldLane]: stamp, [heldPerBrief]: stamp },
    ]) {
      writeEscalationDedup(statePath, { ...order });
      writeInfraAlerts(alertsPath, {});
      const r = await runClear({ taskStates: ledger({ [TASK]: 'failed' }) });
      assert.deepEqual(
        Object.keys(readInfraAlerts(alertsPath)).length,
        1,
        `one row when ${Object.keys(order)[0]} is judged first`,
      );
      assert.equal((r.detail?.attentionDelivered as string[]).length, 1);
    }
  });

  it('G3: an unreadable owner keeps a held alert for 2 h, then surfaces it exactly once', async () => {
    writeLaunches({ L: mkLaunch('L') });
    writeStatus('L', `${L('ESCALATE 03-verify')}\n`);
    const rows = [row({ laneId: 'L', brief: '03-verify', taskId: TASK, note: `failed:escalate:${TASK}:03-verify` })];
    let states: (ids: readonly string[]) => ReadonlyMap<string, { state: string }> | null = ledger({ [TASK]: 'running' });
    const run = (now: number, r: AsyncWorkRowLike[]) =>
      runAsyncEscalationRouter(now, {
        readLiveAsyncWork: async () => r,
        statePath: () => statePath,
        alertsPath: () => alertsPath,
        taskStates: states,
      });
    const heldKeys = () =>
      Object.keys(readEscalationDedup(statePath).entries).filter((k) => k.startsWith('held|'));
    await run(NOW, rows);
    assert.equal(heldKeys().length, 1, 'held first');
    const heldKey = heldKeys()[0]!;
    const stamp = readEscalationDedup(statePath).entries[heldKey];
    // One unreadable pass (voiceInboxTaskStates answers an empty map): no row,
    // the key kept, and its stamp NOT refreshed.
    states = () => new Map();
    await run(NOW + 10 * 60_000, []);
    assert.deepEqual(readInfraAlerts(alertsPath), {}, 'a failed read shows nothing');
    assert.equal(readEscalationDedup(statePath).entries[heldKey], stamp, 'the failed read never re-stamps');
    // Healthy again: still held.
    states = ledger({ [TASK]: 'running' });
    await run(NOW + 20 * 60_000, []);
    assert.deepEqual(readInfraAlerts(alertsPath), {}, 'still held after the read recovers');
    // Unreadable past the 2 h bound: the row appears, once.
    states = () => new Map();
    await run(NOW + 2 * HOUR_MS + 60_000, []);
    assert.deepEqual(Object.keys(readInfraAlerts(alertsPath)), ['L:03-verify'], 'the 2 h bound surfaces it');
    assert.deepEqual(heldKeys(), [], 'and the key is gone');
    await run(NOW + 2 * HOUR_MS + 120_000, []);
    assert.deepEqual(Object.keys(readInfraAlerts(alertsPath)), ['L:03-verify'], 'exactly once');
  });

  it('G3: a live candidate with an unreadable held owner stays held, not re-rowed', async () => {
    writeLaunches({ L: mkLaunch('L') });
    writeStatus('L', `${L('ESCALATE 03-verify')}\n`);
    const rows = [row({ laneId: 'L', brief: '03-verify', taskId: TASK, note: `failed:escalate:${TASK}:03-verify` })];
    let states: (ids: readonly string[]) => ReadonlyMap<string, { state: string }> | null = ledger({ [TASK]: 'running' });
    const run = (now: number) =>
      runAsyncEscalationRouter(now, {
        readLiveAsyncWork: async () => rows,
        statePath: () => statePath,
        alertsPath: () => alertsPath,
        taskStates: states,
      });
    await run(NOW);
    states = () => new Map();
    await run(NOW + 10 * 60_000);
    assert.deepEqual(readInfraAlerts(alertsPath), {}, 'no row while the owner read fails inside 2 h');
    assert.equal(
      Object.keys(readEscalationDedup(statePath).entries).filter((k) => k.startsWith('held|')).length,
      1,
      'the held memory is kept',
    );
  });

  it('G4: a held key survives the 24 h prune, so a later owner failure still surfaces the row', async () => {
    writeLaunches({ L: mkLaunch('L') });
    writeStatus('L', `${L('ESCALATE 03-verify')}\n`);
    const rows = [row({ laneId: 'L', brief: '03-verify', taskId: TASK, note: `failed:escalate:${TASK}:03-verify` })];
    await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => rows,
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: ledger({ [TASK]: 'running' }),
    });
    // No pass for 25 h. The owner then fails; the registry has forgotten the run.
    const r = await runAsyncEscalationRouter(NOW + 25 * HOUR_MS, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: ledger({ [TASK]: 'failed' }),
    });
    assert.deepEqual(r.detail?.pruned, [], 'a held key is never age-pruned');
    assert.ok(readInfraAlerts(alertsPath)['L:03-verify'], 'the held row still surfaces after the window');
  });
});

// ---------------------------------------------------------------------------
// The operator-facing text (2026-12-17 §B): plain English, no lane label, no
// machinery words. The app shows the title plus ~200 chars of body.
// ---------------------------------------------------------------------------

describe('async-escalation-router — the 2026-12-17 message text', () => {
  const c: EscalationCandidate = {
    laneId: 'pastwork15b-20261217',
    brief: '15-mask-scope',
    taskId: null,
    state: 'escalated',
    lastTransitionAt: '',
    live: false,
  };
  const FORBIDDEN = [/free stack/i, /waterfall/i, /escalat/i, /\bbrief\b/i, /QUEUE/];
  const stripRef = (body: string) => body.split('\n').filter((l) => !l.startsWith('Reference:')).join('\n');

  it('INCOMPLETE evidence only -> the stopped-before-final-result sentence', () => {
    const { subject, body } = buildEscalationDelivery(c, {
      names: ['mask scope'],
      incomplete: true,
      skipHelpers: 0,
    });
    assert.equal(subject, 'Background job stopped without finishing: mask scope');
    assert.match(body, /A helper started the work but stopped before giving a final result\./);
    assert.doesNotMatch(body, /reached their limits/, 'an INCOMPLETE line alone never claims a limit');
  });

  it('SKIP evidence only -> the could-not-take-the-work sentence naming N helpers', () => {
    const { body } = buildEscalationDelivery(c, { names: ['x'], incomplete: false, skipHelpers: 8 });
    assert.match(body, /None of the 8 helpers it tried could take the work: they had reached their limits or did not answer\./);
    assert.doesNotMatch(body, /started the work but stopped/);
  });

  it('both -> both sentences; neither -> "The reason was not recorded."', () => {
    const both = buildEscalationDelivery(c, { names: ['x'], incomplete: true, skipHelpers: 3 });
    assert.match(both.body, /stopped before giving a final result\./);
    assert.match(both.body, /None of the 3 helpers/);
    const neither = buildEscalationDelivery(c, { names: ['x'], incomplete: false, skipHelpers: 0 });
    assert.match(neither.body, /The reason was not recorded\./);
  });

  it('no name known -> the generic title', () => {
    assert.equal(
      buildEscalationDelivery(c, { names: [], incomplete: false, skipHelpers: 0 }).subject,
      'A background job stopped without finishing',
    );
  });

  it('every case is free of the forbidden machinery words and the lane label', () => {
    for (const reason of [
      { names: ['mask scope'], incomplete: true, skipHelpers: 0 },
      { names: ['mask scope'], incomplete: false, skipHelpers: 8 },
      { names: [], incomplete: false, skipHelpers: 0 },
    ]) {
      const { subject, body } = buildEscalationDelivery(c, reason);
      const visible = `${subject}\n${stripRef(body)}`;
      for (const re of FORBIDDEN) {
        assert.doesNotMatch(visible, re, `forbidden word ${re} in: ${visible}`);
      }
      assert.doesNotMatch(visible, new RegExp(c.laneId), 'the lane label stays out of the visible text');
      assert.match(body, new RegExp(`Reference: ${c.laneId}`), 'the pointer is the one place the label lives');
    }
  });

  it('escalationReason reads the reason off the status slice (distinct helpers, per-brief lines)', () => {
    const lines = [
      '22:55:00 SKIP 13-masking (opencode opencode/muse-ember-1.1-free) — probe failed/rate-limited',
      '22:55:17 START 13-masking (opencode opencode/subq-savant-1.4-free) attempt=1',
      '00:08:57 SKIP 13-masking (opencode opencode/tidepool-alpha-free) — probe failed/rate-limited',
      '00:09:02 SKIP 13-masking (kgzclaude glm-5.3-flash) — probe failed/rate-limited',
      '00:09:07 ESCALATE 13-masking — free stack exhausted',
      '00:19:52 INCOMPLETE 15-mask-scope (dclaude swe2) rc=1 — no final verdict in log',
      '00:20:45 SKIP 15-mask-scope (z.ai: weekday quiet window 11:30-15:30)',
    ];
    const info = { lines, failedBriefs: ['13-masking'] };
    const r = escalationReason(info, ['13-masking']);
    assert.equal(r.skipHelpers, 3, 'three distinct cli+model helpers for this brief');
    assert.equal(r.incomplete, false, 'INCOMPLETE on another brief does not count');
    const r2 = escalationReason({ lines, failedBriefs: ['15-mask-scope'] }, []);
    assert.equal(r2.incomplete, true);
    assert.equal(r2.skipHelpers, 0, 'a prose SKIP line is not a helper');
  });

  it('F6: a brief given as a path displays its last part without .md, then the number rule', () => {
    assert.deepEqual(
      escalationReason({ lines: [], failedBriefs: ['D:/x/brief-01-receipt-flush-local.md'] }, []).names,
      ['brief 01 receipt flush local'],
    );
    assert.deepEqual(escalationReason({ lines: [], failedBriefs: ['03-verify'] }, []).names, ['verify']);
  });

  it('F6: exactly one helper gets the singular sentence', () => {
    const { body } = buildEscalationDelivery(c, { names: ['x'], incomplete: false, skipHelpers: 1 });
    assert.match(
      body,
      /The one helper it tried could not take the work: it had reached its limit or did not answer\./,
    );
    assert.doesNotMatch(body, /None of the 1 helpers/);
  });
});

// ---------------------------------------------------------------------------
// REPLAY — the real rows of 2026-12-17 (the incident that named this change):
// the real lane-launches records and lane.status contents of tbc3, tbc4,
// pastwork13, pastwork15, 15b, 15c, 15d, 15e plus today's stored rows. After
// ONE router pass + ONE watchdog pass the store must be EMPTY.
// ---------------------------------------------------------------------------

import { runLaneSilenceWatchdog } from '../src/lib/maintenance/jobs/lane-silence-watchdog.js';

describe('REPLAY: the seven rows of 2026-12-17 all clear', () => {
  const PB = 'D:/my project/plans/2026-12-16-past-work-recall-briefs';
  const TB = 'D:/repo/plans/2026-12-16-test-builds-separate-copy-briefs';
  const O1 = 'vi-68c72d49aee7';
  const O2 = 'vi-5c488c3b9841';

  /** The real launch records (statusFile repointed into the temp home). */
  function replayRecords(dir: string): Record<string, LaneLaunchRecordLike> {
    const sf = (label: string) => join(dir, 'logs', label, 'lane.status');
    return {
      'tbc3-20261216': { label: 'tbc3-20261216', briefs: TB, queue: `${TB}/queue-3.txt`, statusFile: sf('tbc3-20261216'), initialLines: 1, launchedAt: '2026-12-16T03:21:36Z', relaunchCount: 0, state: 'done' },
      'tbc4-20261216': { label: 'tbc4-20261216', briefs: TB, queue: `${TB}/queue-3.txt`, statusFile: sf('tbc4-20261216'), initialLines: 4, launchedAt: '2026-12-16T04:31:54Z', relaunchCount: 0, state: 'done' },
      'pastwork13-20261216': { label: 'pastwork13-20261216', briefs: PB, queue: `${PB}/queue13.txt`, statusFile: sf('pastwork13-20261216'), initialLines: 2, launchedAt: '2026-12-16T18:36:50Z', relaunchCount: 1, state: 'done' },
      'pastwork15-20261217': { label: 'pastwork15-20261217', briefs: PB, queue: `${PB}/queue15.txt`, statusFile: sf('pastwork15-20261217'), initialLines: 0, launchedAt: '2026-12-16T18:34:57Z', relaunchCount: 0, state: 'done' },
      'pastwork15b-20261217': { label: 'pastwork15b-20261217', briefs: PB, queue: `${PB}/queue15.txt`, statusFile: sf('pastwork15b-20261217'), initialLines: 1, launchedAt: '2026-12-16T18:41:39Z', relaunchCount: 0, state: 'done' },
      'pastwork15c-20261217': { label: 'pastwork15c-20261217', briefs: PB, queue: `${PB}/queue15.txt`, statusFile: sf('pastwork15c-20261217'), initialLines: 1, launchedAt: '2026-12-16T18:50:44Z', relaunchCount: 0, state: 'cancelled' },
      'pastwork15d-20261217': { label: 'pastwork15d-20261217', briefs: PB, queue: `${PB}/queue15.txt`, statusFile: sf('pastwork15d-20261217'), initialLines: 1, launchedAt: '2026-12-17T00:19:17Z', relaunchCount: 0, state: 'done' },
      'pastwork15e-20261217': { label: 'pastwork15e-20261217', briefs: PB, queue: `${PB}/queue15.txt`, statusFile: sf('pastwork15e-20261217'), initialLines: 1, launchedAt: '2026-12-17T00:23:34Z', relaunchCount: 0, state: 'done' },
    };
  }

  /** The real lane.status contents, verbatim from scratch/urb-logs/<label>/. */
  const REPLAY_STATUS: Record<string, string> = {
    'tbc3-20261216': [
      '08:51:32 STARTUP queue=D:/repo/plans/2026-12-16-test-builds-separate-copy-briefs/queue-3.txt LANE_TASK_ID=UNSET',
      '08:51:40 PICK 03-verify zclaude:glm-5.3-flash opencode:opencode/muse-ember-1.1-free (source=brief)',
      '08:51:53 SKIP 03-verify (zclaude glm-5.3-flash) — shared verdict until 03:22 UTC (set by lane:tbc2-20261216)',
      '08:52:14 START 03-verify (opencode opencode/muse-ember-1.1-free) attempt=1',
      '09:35:42 INCOMPLETE 03-verify (opencode opencode/muse-ember-1.1-free) rc=0 — no final verdict in log; next candidate',
      '09:35:52 ESCALATE 03-verify — manual pick did not complete (picked zclaude:glm-5.3-flash opencode:opencode/muse-ember-1.1-free — every picked candidate was rate-limited/down; no reset <= 300s advertised); orchestrator: fall back to the global waterfall',
      '09:36:27 QUEUE DONE D:/repo/plans/2026-12-16-test-builds-separate-copy-briefs/queue-3.txt',
    ].join('\n'),
    'tbc4-20261216': [
      '09:44:41 STARTUP queue=D:/repo/plans/2026-12-16-test-builds-separate-copy-briefs/queue-3.txt LANE_TASK_ID=UNSET',
      '09:44:48 PICK 03-verify zclaude:glm-5.3-flash opencode:opencode/muse-ember-1.1-free (source=brief)',
      '09:48:08 SKIP 03-verify (zclaude glm-5.3-flash) — probe failed/rate-limited',
      '09:48:29 START 03-verify (opencode opencode/muse-ember-1.1-free) attempt=1',
      '10:04:58 SKIP 03-verify (opencode opencode/flint-v1.1-free) — probe failed/rate-limited',
      '10:05:12 START 03-verify (opencode opencode/muse-ember-1.1-free) attempt=1',
      '10:19:48 END   03-verify (opencode opencode/muse-ember-1.1-free) rc=0',
      '10:20:19 QUEUE DONE D:/repo/plans/2026-12-16-test-builds-separate-copy-briefs/queue-3.txt',
    ].join('\n'),
    'pastwork13-20261216': [
      '22:55:00 SKIP 13-masking (opencode opencode/muse-ember-1.1-free) — probe failed/rate-limited',
      '22:55:17 START 13-masking (opencode opencode/subq-savant-1.4-free) attempt=1',
      '00:07:15 SKIP 13-masking (opencode opencode/muse-ember-1.1-free) — probe failed/rate-limited',
      '00:07:36 SKIP 13-masking (opencode opencode/subq-savant-1.4-free) — probe failed/rate-limited',
      '00:07:59 SKIP 13-masking (opencode opencode/deepseek-v4.1-flash-free) — probe failed/rate-limited',
      '00:08:20 SKIP 13-masking (opencode opencode/mimo-v2.6-flash-free) — probe failed/rate-limited',
      '00:08:41 SKIP 13-masking (opencode opencode/flint-v1.1-free) — probe failed/rate-limited',
      '00:08:57 SKIP 13-masking (opencode opencode/tidepool-alpha-free) — probe failed/rate-limited',
      '00:09:02 SKIP 13-masking (kgzclaude glm-5.3-flash) — probe failed/rate-limited',
      '00:09:07 SKIP 13-masking (kgqclaude qwen3.8-27b) — probe failed/rate-limited',
      '00:09:07 ESCALATE 13-masking — free stack exhausted (all candidates rate-limited/down; no reset <= 300s advertised); orchestrator: fall back to the global waterfall',
      '00:09:38 QUEUE DONE D:/my project/plans/2026-12-16-past-work-recall-briefs/queue13.txt',
    ].join('\n'),
    'pastwork15-20261217': [
      '00:05:17 SKIP 15-mask-scope (opencode opencode/muse-ember-1.1-free) — probe failed/rate-limited',
      '00:05:34 SKIP 15-mask-scope (opencode opencode/subq-savant-1.4-free) — probe failed/rate-limited',
      '00:05:50 SKIP 15-mask-scope (opencode opencode/deepseek-v4.1-flash-free) — probe failed/rate-limited',
      '00:06:07 SKIP 15-mask-scope (opencode opencode/mimo-v2.6-flash-free) — probe failed/rate-limited',
      '00:06:25 SKIP 15-mask-scope (opencode opencode/flint-v1.1-free) — probe failed/rate-limited',
      '00:06:43 SKIP 15-mask-scope (opencode opencode/tidepool-alpha-free) — probe failed/rate-limited',
      '00:06:49 SKIP 15-mask-scope (kgzclaude glm-5.3-flash) — probe failed/rate-limited',
      '00:06:59 SKIP 15-mask-scope (kgqclaude qwen3.8-27b) — probe failed/rate-limited',
      '00:06:59 ESCALATE 15-mask-scope — free stack exhausted (all candidates rate-limited/down; no reset <= 300s advertised); orchestrator: fall back to the global waterfall',
      '00:07:31 QUEUE DONE D:/my project/plans/2026-12-16-past-work-recall-briefs/queue15.txt',
    ].join('\n'),
    'pastwork15b-20261217': [
      '00:11:38 STARTUP queue=D:/my project/plans/2026-12-16-past-work-recall-briefs/queue15.txt LANE_TASK_ID=UNSET',
      '00:11:40 PICK 15-mask-scope dclaude:swe2 (source=env)',
      '00:11:59 START 15-mask-scope (dclaude swe2) attempt=1',
      '00:19:52 INCOMPLETE 15-mask-scope (dclaude swe2) rc=1 — no final verdict in log; next candidate',
      '00:19:54 ESCALATE 15-mask-scope — manual pick did not complete (picked dclaude:swe2 — every picked candidate was rate-limited/down; no reset <= 300s advertised); orchestrator: fall back to the global waterfall',
      '00:20:24 QUEUE DONE D:/my project/plans/2026-12-16-past-work-recall-briefs/queue15.txt',
    ].join('\n'),
    'pastwork15c-20261217': [
      '00:20:42 STARTUP queue=D:/my project/plans/2026-12-16-past-work-recall-briefs/queue15.txt LANE_TASK_ID=UNSET',
      '00:20:45 PICK 15-mask-scope dclaude:swe2 (source=env)',
      '00:20:50 START 15-mask-scope (dclaude swe2) attempt=1',
      '00:31:11 CANCELLED 15-mask-scope — lane stopped by signal TERM; partial edits may remain: 0 path(s) changed since brief start',
    ].join('\n'),
    'pastwork15d-20261217': [
      '05:49:16 STARTUP queue=D:/my project/plans/2026-12-16-past-work-recall-briefs/queue15.txt LANE_TASK_ID=vi-5c488c3b9841',
      '05:49:18 PICK 15-mask-scope dclaude:swe2 (source=env)',
      '05:49:33 SKIP 15-mask-scope (dclaude swe2) — probe failed/rate-limited',
      '05:49:34 ESCALATE 15-mask-scope — manual pick did not complete (picked dclaude:swe2 — every picked candidate was rate-limited/down; no reset <= 300s advertised); orchestrator: fall back to the global waterfall',
      '05:50:05 QUEUE DONE D:/my project/plans/2026-12-16-past-work-recall-briefs/queue15.txt',
    ].join('\n'),
    'pastwork15e-20261217': [
      '05:53:33 STARTUP queue=D:/my project/plans/2026-12-16-past-work-recall-briefs/queue15.txt LANE_TASK_ID=vi-5c488c3b9841',
      '05:53:34 PICK 15-mask-scope dclaude:--swe2 (source=env)',
      '05:53:48 START 15-mask-scope (dclaude --swe2) attempt=1',
      '06:16:56 END   15-mask-scope (dclaude --swe2) rc=0',
      '06:17:27 QUEUE DONE D:/my project/plans/2026-12-16-past-work-recall-briefs/queue15.txt',
    ].join('\n'),
  };

  function replayRow(laneId: string, taskId: string | null): InfraAlertRecord {
    return {
      key: laneId,
      subject: `Background lane ${laneId} escalated: (lane finished with an escalation)`,
      body: 'x',
      refId: 's-000000000000',
      laneId,
      brief: '',
      taskId,
      at: '2026-12-17T02:30:00Z',
    };
  }

  /** Seed the fixture into the temp PA_HOME (launches + status files + the
   *  stored rows) and run one router pass + one watchdog pass. */
  async function replay(opts?: { dropTbc4?: boolean }) {
    const dir = join(tempDir, 'replay');
    const records = replayRecords(dir);
    if (opts?.dropTbc4) delete records['tbc4-20261216'];
    writeFileSync(join(tempDir, 'lane-launches.json'), JSON.stringify(records, null, 2) + '\n', 'utf8');
    for (const [label, content] of Object.entries(REPLAY_STATUS)) {
      if (opts?.dropTbc4 && label === 'tbc4-20261216') continue;
      mkdirSync(join(dir, 'logs', label), { recursive: true });
      writeFileSync(join(dir, 'logs', label, 'lane.status'), content + '\n', 'utf8');
    }
    // The rows of today: the 7 the operator pressed "fix these" on + the newer
    // winstart relaunch row.
    writeInfraAlerts(alertsPath, {
      'tbc3-20261216': replayRow('tbc3-20261216', null),
      'pastwork13-20261216': replayRow('pastwork13-20261216', O1),
      'pastwork15-20261217': replayRow('pastwork15-20261217', O1),
      'pastwork15b-20261217': replayRow('pastwork15b-20261217', null),
      'pastwork15d-20261217': replayRow('pastwork15d-20261217', O2),
      'lane-watchdog:pastwork6-20261216:relaunch:2026-12-16T15:31:20.557Z': {
        ...replayRow('pastwork6-20261216', null),
        key: 'lane-watchdog:pastwork6-20261216:relaunch:2026-12-16T15:31:20.557Z',
      },
      'lane-watchdog:pastwork13-20261216:relaunch:2026-12-16T18:36:46.339Z': {
        ...replayRow('pastwork13-20261216', O1),
        key: 'lane-watchdog:pastwork13-20261216:relaunch:2026-12-16T18:36:46.339Z',
      },
      'lane-watchdog:winstart-20261217:relaunch:2026-12-17T02:07:58.892Z': {
        ...replayRow('winstart-20261217', null),
        key: 'lane-watchdog:winstart-20261217:relaunch:2026-12-17T02:07:58.892Z',
      },
    });
    const routerResult = await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => [],
      statePath: () => statePath,
      alertsPath: () => alertsPath,
      taskStates: ledger({ [O1]: 'done', [O2]: 'done' }),
    });
    const watchdogResult = await runLaneSilenceWatchdog(NOW, {
      isPidAlive: () => false,
      statusFiles: () => [],
      notifyUser: async () => {},
      readQuotaStates: async () => ({}),
      relaunch: async () => {
        throw new Error('must never relaunch a finished/cancelled lane');
      },
      killPid: () => true,
      pidStartMs: () => null,
      log: () => {},
    });
    return { routerResult, watchdogResult, alerts: readInfraAlerts(alertsPath) };
  }

  it('one router pass + one watchdog pass -> the store is EMPTY', async () => {
    const { routerResult, watchdogResult, alerts } = await replay();
    assert.equal(Object.keys(alerts).length, 0, `rows left: ${JSON.stringify(Object.keys(alerts))}`);
    assert.equal(routerResult.detail?.resolved, 5, 'tbc3 + 15b (later run) + 13/15/15d (owner or later run)');
    const swept = (watchdogResult.detail?.['launch-silent'] as { alertsSwept?: string[] } | undefined)?.alertsSwept ?? [];
    assert.equal(swept.length, 3, 'the three relaunch leftovers are swept');
  });

  it('the same fixture without tbc4 keeps exactly the tbc3 row', async () => {
    const { alerts } = await replay({ dropTbc4: true });
    assert.deepEqual(Object.keys(alerts), ['tbc3-20261216'], 'nothing resolved tbc3 without the later run');
  });
});
