import './test-env-guard.js';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm, writeFile, readdir } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

// Temp PA_HOME BEFORE any pa-module CALL (drafts/draftsDir resolve it at call
// time). mkdtemp, never a pid-derived name: a killed run (session restart)
// leaves its temp home uncleaned, and pid reuse then seeds stale drafts into a
// later run (observed 2026-10-11: a pre-restart test iteration's PENDING
// quota-contract draft resurfaced as a false skipped-pending-exists).
const PA_HOME = mkdtempSync(join(tmpdir(), 'quota-drift-wiring-test-'));
process.env.PA_HOME = PA_HOME;
process.env.PA_NOTIFY_DISABLED = '1';

import {
  RATE_LIMIT_UNPARSEABLE_FILENAME,
  classificationCatalogPath,
} from '../src/lib/quota-contract-drift.js';
import { writeJsonAtomic } from '../src/lib/atomic-write.js';
import { detectD11 } from '../src/lib/systemic-log-detectors.js';
import { detectorCtx } from './systemic-fixture.js';
import { classifyFamily } from '../src/lib/alert-census.js';
import type { AlertCensus, CensusFamily } from '../src/lib/alert-census.js';
import type { Finding } from '../src/lib/systemic-types.js';
import { SYSTEMIC_FAMILY } from '../src/lib/systemic-types.js';
import { prepareSystemicStage } from '../src/lib/systemic-findings.js';
import type { PreparedSystemic } from '../src/lib/systemic-findings.js';
import { resolveSystemicConfig } from '../src/lib/systemic-types.js';
import { listDrafts } from '../src/drafts.js';
import { decideItem } from '../src/lib/self-improver-decisions.js';
import { collectSubsystemCandidates } from '../src/lib/self-improver-review.js';
import { censusProposals } from '../src/failure-analyzer.js';
import { readReviewsStore } from '../src/lib/self-improver-reviews.js';

const NOW = Date.parse('2026-10-11T12:00:00.000Z');
const H = 3_600_000;
// The real checkout root (compiled to dist/tests → three up = repo root).
// Never a hardcoded machine path: prepareSystemicStage's fileExists seam
// checks code_target against this root, and CI runners have no
// C:/example repo (2026-11-01 CI red, run 41283135188 — the check
// nulled every code_target, so the fix-disposition arms drafted nothing).
const REPO_ROOT = join(__dirname, '..', '..', '..');

function catalogEntry(lastMs: number, classification = 'quota-per-minute') {
  return {
    last_classified_at: new Date(lastMs).toISOString(),
    last_classification: classification,
    classified_total: 1,
  };
}

function ledgerRow(worker: string, atMs: number, raw = 'upstream quota policy v2 rejected'): Record<string, unknown> {
  return { timestamp: new Date(atMs).toISOString(), worker, raw, reason: 'no-session-evidence' };
}

async function writeLedger(ph: string, rows: Array<Record<string, unknown>>): Promise<void> {
  const text = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
  await writeFile(join(ph, RATE_LIMIT_UNPARSEABLE_FILENAME), text, 'utf8');
}

/** Seeds a drifted-then-filed D11 family through the REAL detector: catalog says
 *  the worker classified before the window, the ledger holds 3 in-window misses,
 *  detectD11 runs for real, and the finding is mapped to a census family the same
 *  way alert-census's §3.2 detector mapping does (real classifyFamily, real owner). */
async function driftedFamily(ph: string, worker: string, lastClassifiedMs: number): Promise<CensusFamily> {
  await writeJsonAtomic(classificationCatalogPath(ph), { [worker]: catalogEntry(lastClassifiedMs) });
  await writeLedger(ph, [
    ledgerRow(worker, NOW - 3 * H), ledgerRow(worker, NOW - 2 * H), ledgerRow(worker, NOW - H),
  ]);
  const out = await detectD11(detectorCtx(ph, NOW)).finish();
  assert.equal(out.findings.length, 1, 'fixture must produce exactly one D11 finding');
  const f: Finding = out.findings[0];
  const partial: Omit<CensusFamily, 'classification'> = {
    family: f.family,
    subjectSample: f.family,
    sent: 0, suppressed: 0, other: 0,
    firstSeen: f.firstSeen, lastSeen: f.lastSeen,
    ownerKind: 'subsystem',
    owner: f.owner,
    distinctBodies: 0,
    source: 'detector',
    count: f.count,
    evidence: f.evidence,
    detectorId: f.detector,
    majorRule: f.majorRule,
    stats: f.stats,
  };
  return { ...partial, classification: classifyFamily(partial) };
}

function makeCensus(families: CensusFamily[]): AlertCensus {
  return {
    generatedAt: new Date(NOW).toISOString(),
    windowDays: 7,
    since: new Date(NOW - 7 * 24 * H).toISOString(),
    until: new Date(NOW).toISOString(),
    totalSent: 0, totalSuppressed: 0, sentPerDay: {},
    families,
    maskedFailures: [],
    topLine: 'test top line',
    detectorWindow: { since: new Date(NOW - 24 * H).toISOString(), until: new Date(NOW).toISOString() },
    minorSignals: [],
    detectorErrors: [],
    detectorPartial: [],
  };
}

const RCA_CODE_ROW = JSON.stringify([{
  family: SYSTEMIC_FAMILY.quotaContractDrift,
  diagnosis: 'provider changed its 429 error body shape',
  confidence: 0.9,
  fix_class: 'code',
  code_target: 'pa/src/rate-limits.ts',
}]);

const after_ = (r: string) => async () => ({ result: { success: true, output: r, exitCode: 0 }, worker: 'fake' });

after(async () => {
  try { await rm(PA_HOME, { recursive: true, force: true }); } catch {}
});

describe('quota-contract drift is repaired through the one "Fix tonight" path', () => {
  it('drafts no second proposal; approving "Fix tonight" grants the code fixer that family', async () => {
    const family = await driftedFamily(PA_HOME, 'agy', NOW - 30 * H);
    let calls = 0;
    const answer = after_(RCA_CODE_ROW);
    const runner = (async () => { calls++; return answer(); }) as never;
    const deps = {
      paHome: PA_HOME, repoRoot: REPO_ROOT, nowMs: Date.now(), config: resolveSystemicConfig(), runner,
      readAuditRecordsFn: async () => [], readGrantsFn: async () => readReviewsStore(PA_HOME),
    };

    const tonight = await prepareSystemicStage(makeCensus([family]), deps);
    assert.equal(calls, 1, 'only the diagnosis asks a model');
    assert.deepEqual(await listDrafts('pending'), [], 'a drafted patch had no way to be applied');
    assert.deepEqual(tonight.proposalInput.autoApplyFamilies, []);

    // The nightly review's own producer offers the item; the answer is given on what it offered.
    const census = makeCensus([family]);
    const [offered] = await collectSubsystemCandidates({ config: undefined, census, prepared: tonight, nowMs: Date.now() }, {});
    assert.equal(offered?.key, 'quota-contract-drift', 'the family must be offered for "Fix tonight"');
    const decided = await decideItem({ kind: offered.kind, key: offered.key, choice: 'fix-tonight', via: 'cli', codeTarget: offered.codeTarget ?? undefined });
    assert.equal(decided.status, 'applied', decided.text);

    const next = await prepareSystemicStage(census, { ...deps, nowMs: Date.now() });
    assert.deepEqual(next.proposalInput.autoApplyFamilies, ['quota-contract-drift']);
    const fixes = censusProposals(census, {
      skills: [], maintenanceJobNames: [], repoRoot: REPO_ROOT, jobFileExists: () => true, systemic: next.proposalInput,
    });
    assert.deepEqual(fixes.map((f) => [f.proposal.family, f.proposal.code_target]), [['quota-contract-drift', 'pa/src/rate-limits.ts']]);
  });
});
