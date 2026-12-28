/**
 * Quota contract-drift self-heal (AI-413, 2026-10-11; spec
 * plans/2026-10-05-quota-contract-drift-selfheal-SPEC.md).
 *
 * Provider contract drift degrades a worker's rate-limit parsing to silent
 * misses (`rate-limit-unparseable.jsonl` rows) — fail-closed and safe, but
 * invisible. This module carries the deterministic pieces of the self-heal
 * loop:
 *
 *  1. **Catalog** — `rate-limit-classification-catalog.json`, per worker the
 *     last time `classifyRateLimit` produced a REAL classification
 *     (classification !== 'unknown', source !== 'default'). This is the
 *     "previously classified" baseline the drift signal is measured against;
 *     a worker that never classified has no baseline and cannot drift.
 *  2. **Drift evaluation** — a worker DRIFTED when the catalog shows it
 *     classified before the detector window started AND the window holds
 *     >= QUOTA_CONTRACT_DRIFT_MIN_MISSES ledger misses for it (zero
 *     classifications in the window for a catalog that previously
 *     classified). Pure function; the D11 detector in systemic-log-detectors
 *     feeds it the parsed ledger rows.
 *  3. **Fix** — there is no separate drafter. The family goes through the same
 *     root-cause step as every systemic family; when that names a code defect,
 *     the operator's "Fix tonight" lets the code fixer try the family once,
 *     under its build, test and revert floor.
 */
import { readFile } from 'fs/promises';
import { join } from 'path';
import { writeJsonAtomic } from './atomic-write.js';

/** Catalog file under PA_HOME — the "previously classified" baseline. */
export const RATE_LIMIT_CLASSIFICATION_CATALOG_FILENAME = 'rate-limit-classification-catalog.json';

/** The miss ledger written by rate-limit-unparseable-log.ts's appendUnparseableRateLimit. */
export const RATE_LIMIT_UNPARSEABLE_FILENAME = 'rate-limit-unparseable.jsonl';

/** Census family key (SYSTEMIC_FAMILY.quotaContractDrift; dispatch contract AI-413). */
export const QUOTA_CONTRACT_DRIFT_FAMILY = 'quota-contract-drift';

/** Misses required inside the window before a stale catalog fires (SPEC WP-1's >=3). */
export const QUOTA_CONTRACT_DRIFT_MIN_MISSES = 3;

export interface ClassificationCatalogEntry {
  last_classified_at: string; // ISO
  last_classification: string;
  classified_total: number;
}

export type ClassificationCatalog = Record<string, ClassificationCatalogEntry>;

export function classificationCatalogPath(paHome: string): string {
  return join(paHome, RATE_LIMIT_CLASSIFICATION_CATALOG_FILENAME);
}

/** Tolerant read: missing OR corrupt catalog = {} (drift detection degrades to
 *  silent, never crashes the detector run). */
export async function readClassificationCatalog(paHome: string): Promise<ClassificationCatalog> {
  try {
    const raw = await readFile(classificationCatalogPath(paHome), 'utf8');
    const parsed = JSON.parse(raw) as ClassificationCatalog;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Record one REAL classification for the worker. Best-effort read-modify-write
 * (no lock): rate-limit events are rare and the catalog is alert metadata, not
 * state of record — a lost update at worst delays drift detection by a window.
 * Never throws (a catalog write failure must not change dispatch behavior).
 */
export async function recordRateLimitClassification(
  paHome: string,
  worker: string,
  classification: string,
  atMs: number = Date.now(),
): Promise<void> {
  try {
    const catalog = await readClassificationCatalog(paHome);
    const prior = catalog[worker];
    catalog[worker] = {
      last_classified_at: new Date(atMs).toISOString(),
      last_classification: classification,
      classified_total: (prior?.classified_total ?? 0) + 1,
    };
    await writeJsonAtomic(classificationCatalogPath(paHome), catalog);
  } catch {
    // best-effort by contract
  }
}

export interface QuotaContractLedgerRow {
  worker?: string;
  timestamp?: string;
  raw?: string;
  reason?: string;
}

export interface DriftCandidate {
  worker: string;
  misses: number;
  firstMiss: string; // ISO
  lastMiss: string; // ISO
  lastClassifiedAt: string; // ISO, from the catalog
  samples: string[]; // ≤5 raw excerpts, oldest first
}

/**
 * Pure drift evaluation. A worker is drifted when:
 *  - the catalog holds a baseline for it (it classified SOMETIME), AND
 *  - its last classification is OLDER than the window start (zero
 *    classifications inside the window), AND
 *  - the window holds >= minMisses ledger rows for it.
 */
export function evaluateQuotaContractDrift(opts: {
  catalog: ClassificationCatalog;
  ledgerRows: QuotaContractLedgerRow[];
  sinceMs: number;
  untilMs: number;
  minMisses?: number;
}): DriftCandidate[] {
  const minMisses = opts.minMisses ?? QUOTA_CONTRACT_DRIFT_MIN_MISSES;
  const inWindow = new Map<string, { count: number; first: string; last: string; samples: string[] }>();
  for (const row of opts.ledgerRows) {
    const worker = row.worker;
    const ts = row.timestamp;
    if (!worker || !ts) continue;
    const ms = Date.parse(ts);
    if (!Number.isFinite(ms) || ms < opts.sinceMs || ms > opts.untilMs) continue;
    const g = inWindow.get(worker) ?? { count: 0, first: ts, last: ts, samples: [] as string[] };
    g.count++;
    if (ts < g.first) g.first = ts;
    if (ts > g.last) g.last = ts;
    if (g.samples.length < 5 && row.raw) g.samples.push(row.raw.slice(0, 200));
    inWindow.set(worker, g);
  }

  const drifted: DriftCandidate[] = [];
  for (const [worker, entry] of inWindow) {
    const baseline = opts.catalog[worker];
    if (!baseline) continue;
    const lastClassifiedMs = Date.parse(baseline.last_classified_at);
    if (!Number.isFinite(lastClassifiedMs) || lastClassifiedMs >= opts.sinceMs) continue;
    if (entry.count < minMisses) continue;
    drifted.push({
      worker,
      misses: entry.count,
      firstMiss: entry.first,
      lastMiss: entry.last,
      lastClassifiedAt: baseline.last_classified_at,
      samples: entry.samples,
    });
  }
  return drifted;
}
