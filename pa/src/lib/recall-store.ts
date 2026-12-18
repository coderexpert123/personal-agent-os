/**
 * recall-store.ts — FTS5 index and query engine for `pa recall`.
 *
 * Single-file, in-process TypeScript store over `better-sqlite3` (already a
 * `pa` dependency; no Python, no spawn — see
 * the 2026-08-24 recall-traces spec §3.3/C1, C8).
 *
 * better-sqlite3 is synchronous by design, so any single statement here still
 * blocks the thread it runs on. What changed after the 2026-09-26/27 catchup-
 * loop incident: indexing is no longer ONE synchronous run over every source.
 * Work is split into bounded UNITS (a chunk of JSONL lines, one markdown file,
 * a batch of decision rows), each unit is its OWN `db.transaction(...)`, and
 * the pass `await yieldToEventLoop()` BETWEEN units — never inside one, because
 * a better-sqlite3 transaction is synchronous and cannot be awaited mid-flight.
 *
 * 2026-09-27 amendment (in-loop freeze regression): the FIRST version of this
 * split bounded each unit by a fixed row/line count alone (500). That bounds
 * OP COUNT, not WALL TIME — under real machine load (low free RAM, disk queue
 * 12-31) per-doc cost measured ~127ms vs ~6.8ms unloaded, so a single 500-row
 * chunk still ran ~63s synchronously, long enough on its own to stall the
 * catchup-loop heartbeat past the watchdog's kill threshold. The JSONL and
 * decisions units now ALSO stop early once `unitTimeBudgetMs()` elapses
 * (checked after every row, always making forward progress before the first
 * check), so a chunk's wall time is bounded even when per-op cost spikes.
 * This bounds the JSONL (`conversation`/`trace`) and `decisions` sources —
 * the ones that scale with an ever-growing log/table. It does NOT cover the
 * whole-file sources (`brain`/`kb`/`review`/`profile`, `reindexOneFile`
 * below): one file is still one `db.transaction(...)` with no per-row time
 * budget, because §3.3/C3 rebuilds a changed file's doc set from scratch on
 * every touch (a resumable cursor mid-file would need to detect a PARTIAL
 * re-render, which the mtime+size→sha256 cursor discipline doesn't support).
 * Measured 2026-09-27 against real files under `~/.pa` and the Ecosystem KB:
 * the largest topic-brains `BRAIN.md` is ~30 KB / 40 `## ` sections, the
 * largest KB file (`Preferences & Decisions.md`) is ~40 KB / 9 sections, and
 * `profile.json` is ~6 KB — all "tens of sections", not the "few hundred"
 * that would risk a single-unit stretch near the JSONL/decisions budget.
 * `reindexOneFile` was deliberately NOT restructured to a chunked/resumable
 * form on this evidence; if a future file plausibly reaches hundreds of
 * sections, re-measure and revisit. So: no single synchronous stretch on the
 * conversation/trace/decisions sources outlives one unit's time budget, and
 * every real whole-file source measured to date is small enough that its one
 * unbounded transaction stays far under the budget in practice — but that is
 * an empirical headroom claim about today's files, not a structural
 * guarantee the way the chunked sources have. `recall-index` (host: 'pa')
 * has not been observed to stall the catchup loop's heartbeat long enough
 * for the launcher watchdog to `taskkill` it since this fix landed.
 *
 * Consequence for callers: the public API below is async — `indexRecall`,
 * `rebuildRecall` and `queryRecall` return Promises. File reads still use the
 * `node:fs` sync API; only the boundaries between units yield. This module is
 * still never imported bot-side.
 *
 * Sources are indexed, keyed by the `docs.source` column:
 *   conversation | trace | brain | kb | review | decisions | profile | inbox
 * See §3.3/C3 in the spec for the exact per-source doc-unit / doc_id /
 * cursor rules this file implements. `inbox` (2026-12-16) is the voice-inbox
 * app's ledger: one doc per finished operator task, so app conversations are
 * searchable without touching the frozen conversation-history archive.
 */

import type Database from 'better-sqlite3';
import { openSqliteDb } from './sqlite-driver.js';
import {
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  closeSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { dirname, join, basename, resolve as resolvePath, sep as pathSep } from 'node:path';
import { createHash } from 'node:crypto';
import type { SqlParam } from './db.js'; // reuse, do not redeclare
import { maskBeside, redactCredentials } from './redact.js';
import { logger } from './log.js';
import { OPERATOR_BRAIN_DIR_RE } from './knowledge-spaces.js';
import { voiceInboxLedgerPath } from './voice-inbox-ledger.js';
import { paHome } from '../paths.js';
import {
  ensureMeaningSchema,
  loadMeaningEmbedder,
  refreshMeaningVectors,
  searchByMeaning,
  type MeaningEmbedder,
  type MeaningMatch,
} from './recall-meaning.js';

export const RECALL_SCHEMA_VERSION = 1;
export const RECALL_MAX_LIMIT = 50;
export const RECALL_REFRESH_MS = 600_000;

/** Unit sizes for the time-sliced index pass. Every unit is exactly one
 *  transaction followed by an event-loop yield, so these numbers bound the
 *  longest synchronous stretch a pass can impose on its host process —
 *  ASSUMING per-op cost stays near its unloaded benchmark. It doesn't always:
 *  the 2026-09-27 in-loop freeze regression measured per-doc cost at ~127ms
 *  under real machine load (low free RAM, disk queue 12-31) vs ~6.8ms
 *  unloaded, a ~19x blowup. A fixed-row-count unit bounds OP COUNT, not WALL
 *  TIME, so under that load a single 500-row/500-op chunk still ran ~63s
 *  synchronously inside one db.transaction(...) — long enough on its own to
 *  starve the catchup-loop heartbeat past the watchdog's kill threshold, even
 *  though the chunking added in the first freeze fix (see UNIT_TIME_BUDGET_MS
 *  below) was already in place. These constants stay as the per-unit CEILING;
 *  the time budget is what actually bounds wall time under load. */
export const JSONL_INDEX_CHUNK_LINES = 500;
export const DECISIONS_CHUNK_ROWS = 500;

/** Wall-clock ceiling per unit, checked INSIDE the transaction after each row
 *  so a unit still bounded by JSONL_INDEX_CHUNK_LINES/DECISIONS_CHUNK_ROWS
 *  under the benchmarked op cost also bounds itself under real load: a unit
 *  stops (and yields) once EITHER the row-count ceiling OR this budget is hit,
 *  whichever comes first. Always processes at least one row per transaction
 *  (checked only after the first row), so a single row slower than the whole
 *  budget still makes forward progress instead of looping on an empty slice.
 *  Read fresh via PA_RECALL_UNIT_BUDGET_MS so tests can shrink it without
 *  waiting on real per-op slowness. 500ms (coordinator-reviewed 2026-09-27,
 *  tightened from an initial 1.5s for extra heartbeat headroom on a
 *  memory-constrained host) keeps a worst-case unit (budget + one slow op)
 *  far under both the 60s heartbeat-renewal interval and the 300s watchdog
 *  kill threshold, at negligible throughput cost — more, smaller transactions
 *  and yields, not less total work. */
export const DEFAULT_UNIT_TIME_BUDGET_MS = 500;

function unitTimeBudgetMs(): number {
  const raw = process.env.PA_RECALL_UNIT_BUDGET_MS;
  if (raw) {
    const n = parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_UNIT_TIME_BUDGET_MS;
}

/** Test/measurement seam (AI-366, BUGWAVE WP8 2026-10-10): every unit
 *  transaction reports through here. `overBudgetCommits` is the durable
 *  measurement the open-bugs audit asked for — AI-366 was decided WITHOUT a
 *  discriminating measurement; these counters make any real breach visible in
 *  production logs, not just in a one-off benchmark. Capped so a pathological
 *  run (a slow trigger, real disk contention) cannot grow it unbounded. */
export const __recallDiagnostics = {
  sourcePassCount: 0,
  unitCommits: 0,
  totalCommitMs: 0,
  checkpointCommits: 0,
  checkpointTotalMs: 0,
  overBudgetCommits: [] as Array<{ label: string; ms: number; budget: number }>,
  lastFullPassAt: null as string | null,
  reset(): void {
    this.sourcePassCount = 0;
    this.unitCommits = 0;
    this.totalCommitMs = 0;
    this.checkpointCommits = 0;
    this.checkpointTotalMs = 0;
    this.overBudgetCommits = [];
    this.lastFullPassAt = null;
  },
};

function recordOverBudget(label: string, ms: number, budget: number): void {
  if (__recallDiagnostics.overBudgetCommits.length < 200) {
    __recallDiagnostics.overBudgetCommits.push({ label, ms, budget });
  }
  logger.warn('recall-store', 'unit commit over time budget', { label, ms, budget });
}

/** Run one unit's work as its own transaction, timing the WHOLE unit including
 *  its COMMIT step (AI-366): the commit is the part the per-row time budget
 *  inside the callback cannot see. Logging (and recording) only the
 *  over-budget cases keeps this free in the common path.
 *
 *  AI-366 fix (2026-10-10, measurement-gated): the first real measurement
 *  showed jsonl-chunk units breaching the 500 ms budget at ~1.0-1.3 s during a
 *  full rebuild — the row-budget checks inside the callback accounted for the
 *  row work, so the overshoot was the COMMIT running SQLite's INLINE
 *  auto-checkpoint (every 500-row unit pushes the WAL past the 1000-page
 *  threshold). openStore now disables the auto-checkpoint and this helper runs
 *  an explicit PASSIVE checkpoint OUTSIDE the unit transaction, timed and
 *  over-budget-logged under its own label — the unbounded commit spike becomes
 *  a bounded, attributable step of at most one threshold's worth of frames. */
function timedUnit<T>(label: string, db: Database.Database, fn: () => T): T {
  const t0 = Date.now();
  const result = db.transaction(fn)();
  const ms = Date.now() - t0;
  const budget = unitTimeBudgetMs();
  __recallDiagnostics.unitCommits++;
  __recallDiagnostics.totalCommitMs += ms;
  if (ms > budget) recordOverBudget(label, ms, budget);

  const ckptStart = Date.now();
  db.pragma('wal_checkpoint(PASSIVE)');
  const ckptMs = Date.now() - ckptStart;
  __recallDiagnostics.checkpointCommits++;
  __recallDiagnostics.checkpointTotalMs += ckptMs;
  if (ckptMs > budget) recordOverBudget(`${label}:wal-checkpoint`, ckptMs, budget);

  return result;
}

/** Hand the event loop back so timers, I/O and the catchup heartbeat can run.
 *  `setImmediate` (check phase), NOT `Promise.resolve()`: a microtask yield
 *  never returns to the event loop, so timers and I/O would still starve —
 *  which is exactly the stall this exists to prevent. */
function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

export interface RecallSources {
  conversation: { live: string; archiveDir: string } | null;
  traces: { live: string; archiveDir: string } | null;
  topicBrains: { dir: string } | null;
  kb: { dir: string } | null;
  reviewDigest: { path: string } | null;
  decisions: { dbPath: string } | null;
  profile: { path: string } | null;
  /** Voice-inbox ledger. OPTIONAL (2026-12-16) so every existing RecallSources
   *  literal compiles unchanged; a caller that omits it gets no inbox source. */
  inbox?: { ledgerPath: string } | null;
}

export interface RecallQuery {
  q: string;
  limit?: number;
  thread?: number;
  source?: string;
  role?: 'user' | 'assistant';
  since?: string;
  until?: string;
}

export interface RecallHit {
  doc_id: string;
  source: string;
  ts: string | null;
  thread_id: number | null;
  role: string | null;
  title: string;
  snippet: string;
  ref: Record<string, unknown>;
  rescue: boolean;
}

export interface IndexStats {
  added: number;
  updated: number;
  deleted: number;
  ms: number;
}

export interface RecallQueryResult {
  ok: true;
  total: number;
  limit: number;
  note: string | null;
  indexed: IndexStats | null;
  hits: RecallHit[];
  /** Meaning-search neighbours of the query (`pa recall "<words>"` CLI path
   *  only, 2026-12-16). ABSENT when no embedder was handed in. */
  conversations?: MeaningConversation[];
}

/** One earlier conversation found by meaning, for the CLI query result. */
export interface MeaningConversation {
  conversation_id: string;
  title: string | null;
  recap: string | null;
  last_at: string | null;
  score: number;
}

/** Optional meaning dependency of queryRecall: PRESENT only when a caller
 *  explicitly hands an embedder in. queryRecall itself never loads the model,
 *  so the 10-minute index job and the long-running bot can never load it. */
export interface RecallQueryDeps {
  meaningEmbedder?: MeaningEmbedder | null;
}

export interface RecallIndexResult {
  ok: true;
  indexed: IndexStats;
  sources: Record<string, IndexStats>;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported so they are unit-testable without a DB — §3.3/C1,C4)
// ---------------------------------------------------------------------------

// TS equivalent of Python's re.UNICODE \w+ (store/fts.py pattern reference).
const FTS_TOKEN_RE = /[\p{L}\p{N}_]+/gu;

/** Tokenize and wrap each term in double quotes (implicit AND), or null when
 *  the query has no usable terms. Disables FTS5 operator/column syntax. */
export function ftsSanitize(q: string): string | null {
  const tokens = (q ?? '').match(FTS_TOKEN_RE);
  if (!tokens || tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"`).join(' ');
}

/** OR-joined form for the rescue pass, or null when a fallback can't differ
 *  from the AND form (0 or 1 tokens). */
export function ftsOrForm(q: string): string | null {
  const tokens = (q ?? '').match(FTS_TOKEN_RE);
  if (!tokens || tokens.length < 2) return null;
  return tokens.map((t) => `"${t}"`).join(' OR ');
}

const FTS_VOWELS = ['a', 'e', 'i', 'o', 'u'];
const FTS_SPELLING_CAP = 64;

/** Single-vowel-edit spelling variants of a letters-only token (>= 5 letters),
 *  so a voice-transcribed "colour" can reach an indexed "color". Deletions
 *  first (keeping length >= 4), then interior insertions, left to right. */
export function ftsSpellingVariants(token: string): string[] {
  if (!/^\p{L}{5,}$/u.test(token)) return [];
  const t = token.toLowerCase();
  const out: string[] = [];
  const seen = new Set<string>([t]);
  const add = (v: string): void => {
    if (!seen.has(v) && out.length < FTS_SPELLING_CAP) {
      seen.add(v);
      out.push(v);
    }
  };
  for (let i = 0; i < t.length; i++) {
    if (FTS_VOWELS.includes(t[i]) && t.length - 1 >= 4) add(t.slice(0, i) + t.slice(i + 1));
  }
  for (let i = 1; i < t.length; i++) {
    for (const v of FTS_VOWELS) add(t.slice(0, i) + v + t.slice(i));
  }
  return out;
}

/** AND of per-token groups ("tok" OR "v1" OR ...) for the spelling pass, or
 *  null when no token has variants (the pass could not differ from AND). */
export function ftsSpellingForm(q: string): string | null {
  const tokens = (q ?? '').match(FTS_TOKEN_RE);
  if (!tokens || tokens.length === 0) return null;
  let any = false;
  const groups = tokens.map((t) => {
    const vs = ftsSpellingVariants(t);
    if (vs.length === 0) return `"${t}"`;
    any = true;
    return '(' + [t, ...vs].map((x) => `"${x}"`).join(' OR ') + ')';
  });
  return any ? groups.join(' AND ') : null;
}

export function clampLimit(n: unknown): number {
  const num = Number(n);
  const base = Number.isFinite(num) ? Math.trunc(num) : 10;
  return Math.max(1, Math.min(base, RECALL_MAX_LIMIT));
}

/** lowercase, non-[a-z0-9]+ runs -> '-', trimmed of leading/trailing '-',
 *  truncated to 60 chars. */
export function slugHeading(h: string): string {
  const collapsed = (h ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const trimmed = collapsed.replace(/^-+|-+$/g, '');
  return trimmed.slice(0, 60);
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface DocRow {
  doc_id: string;
  source: string;
  ref_json: string;
  ts: string | null;
  thread_id: number | null;
  role: string | null;
  title: string;
  text: string;
}

export interface UpsertStmts {
  exists: Database.Statement;
  upsertDoc: Database.Statement;
  deleteDoc: Database.Statement;
  deleteFts: Database.Statement;
  insertFts: Database.Statement;
  /** Extra handle for the rekeyed layout (AI-364): the doc_id-keyed scan, kept
   *  as the orphan fallback when the fast rowid delete matches nothing. */
  deleteFtsByDocId: Database.Statement;
  /** True once meta `fts_rowid_rekey` = '1' — deleteFts/insertFts are then the
   *  rowid-aligned forms. Unmigrated stores keep today's statements untouched. */
  ftsRekeyed: boolean;
}

// ---------------------------------------------------------------------------
// Schema (§3.3/C2 — frozen)
// ---------------------------------------------------------------------------

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS docs (
  doc_id    TEXT PRIMARY KEY,
  source    TEXT NOT NULL,
  ref_json  TEXT NOT NULL,
  ts        TEXT,
  thread_id INTEGER,
  role      TEXT,
  title     TEXT NOT NULL DEFAULT '',
  text      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS docs_source_ts  ON docs(source, ts);
CREATE INDEX IF NOT EXISTS docs_thread_ts  ON docs(thread_id, ts);
CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(doc_id UNINDEXED, title, text);
CREATE TABLE IF NOT EXISTS cursors (
  source      TEXT PRIMARY KEY,
  cursor_json TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
`;

function createSchema(db: Database.Database): void {
  db.exec(SCHEMA_SQL);
  db.prepare(`INSERT OR REPLACE INTO meta (k, v) VALUES ('schema_version', ?)`).run(
    String(RECALL_SCHEMA_VERSION)
  );
}

function dropDataTables(db: Database.Database): void {
  db.exec(`
    DROP TABLE IF EXISTS docs_fts;
    DROP TABLE IF EXISTS docs;
    DROP TABLE IF EXISTS cursors;
  `);
}

function ensureSchemaCurrent(db: Database.Database): void {
  const hasMeta = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='meta'`)
    .get();
  if (!hasMeta) {
    createSchema(db);
    return;
  }
  const row = db.prepare(`SELECT v FROM meta WHERE k = 'schema_version'`).get() as
    | { v: string }
    | undefined;
  const version = row?.v ?? null;
  if (version !== String(RECALL_SCHEMA_VERSION)) {
    // Foreign or missing schema_version: derived data, so rebuild rather than
    // migrate or fail (§3.3/C2).
    dropDataTables(db);
    createSchema(db);
  }
}

/** Store busy timeout, overridable for tests (PA_RECALL_BUSY_TIMEOUT_MS) so a
 *  lock-contention test does not wait the production 5 s per attempt. */
export const DEFAULT_RECALL_BUSY_TIMEOUT_MS = 5000;

function recallBusyTimeoutMs(): number {
  const raw = process.env.PA_RECALL_BUSY_TIMEOUT_MS;
  if (raw) {
    const n = parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return DEFAULT_RECALL_BUSY_TIMEOUT_MS;
}

function openStore(dbPath: string): Database.Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = openSqliteDb(dbPath);
  db.pragma(`busy_timeout = ${recallBusyTimeoutMs()}`);
  db.pragma('journal_mode = WAL');
  // AI-366 (BUGWAVE WP8, 2026-10-10, measurement-gated): the inline WAL
  // auto-checkpoint ran INSIDE whichever unit transaction pushed the WAL past
  // its threshold, so a commit's cost was unbounded by the per-unit time
  // budget (measured: jsonl-chunk units at ~1.0-1.3 s vs the 500 ms budget
  // during a full rebuild). Disabled here; timedUnit runs an explicit,
  // timed PASSIVE checkpoint outside the unit transaction instead. The size
  // limit is the backstop for the disabled auto-checkpoint: if a passive
  // checkpoint is blocked by a long-lived external reader, the WAL file is
  // truncated back at the next successful one instead of growing forever.
  // Both are per-connection settings — other processes keep their defaults.
  db.pragma('wal_autocheckpoint = 0');
  db.pragma('journal_size_limit = 33554432');
  ensureSchemaCurrent(db);
  return db;
}

/** Meta key for the one-time FTS re-key (AI-364, BUGWAVE WP8). Deliberately
 *  separate from `schema_version`: bumping THAT would make ensureSchemaCurrent
 *  DROP and rebuild the store on the next open, destroying the migrated index.
 *  '1' means docs_fts rowids are aligned to docs.rowid and the rowid-keyed
 *  statements below are safe. Old binaries keep working on a rekeyed store —
 *  the doc_id column is retained, so only speed differs. */
const FTS_REKEY_META_KEY = 'fts_rowid_rekey';

function ftsRekeyed(db: Database.Database): boolean {
  const row = db.prepare(`SELECT v FROM meta WHERE k = ?`).get(FTS_REKEY_META_KEY) as
    | { v: string }
    | undefined;
  return row?.v === '1';
}

/** Exported for the WP-6 member-trace purge tests: the pinned
 *  `purgeMemberTraceDocs(db, stmts, tokens)` signature needs a real statement
 *  set matching the store's rekey state — tests construct it through this
 *  same factory the production callers use. */
export function prepareUpsertStmts(db: Database.Database): UpsertStmts {
  const rekeyed = ftsRekeyed(db);
  return {
    exists: db.prepare('SELECT 1 FROM docs WHERE doc_id = ?'),
    upsertDoc: db.prepare(`
      INSERT INTO docs (doc_id, source, ref_json, ts, thread_id, role, title, text)
      VALUES (@doc_id, @source, @ref_json, @ts, @thread_id, @role, @title, @text)
      ON CONFLICT(doc_id) DO UPDATE SET
        source=excluded.source, ref_json=excluded.ref_json, ts=excluded.ts,
        thread_id=excluded.thread_id, role=excluded.role, title=excluded.title, text=excluded.text
    `),
    deleteDoc: db.prepare('DELETE FROM docs WHERE doc_id = ?'),
    // Pre-rekey: the historical doc_id-keyed form (an FTS scan over an
    // UNINDEXED column — 6.8 ms/op at 22k rows). Post-rekey: an O(log n)
    // rowid lookup, exact because the migration aligned docs_fts.rowid to
    // docs.rowid and an upsert's DO UPDATE preserves the docs rowid.
    deleteFts: rekeyed
      ? db.prepare(
          'DELETE FROM docs_fts WHERE rowid = (SELECT rowid FROM docs WHERE doc_id = ?)'
        )
      : db.prepare('DELETE FROM docs_fts WHERE doc_id = ?'),
    deleteFtsByDocId: db.prepare('DELETE FROM docs_fts WHERE doc_id = ?'),
    // Post-rekey, take the new FTS rowid from the docs row so alignment holds
    // for every future insert too (the docs row always exists by insert time —
    // upsertDoc runs first). Named params (the file's existing upsert style)
    // let doc_id bind to BOTH the rowid subquery and the doc_id column from
    // one object. Pre-rekey, today's plain positional form, byte-compatible.
    insertFts: rekeyed
      ? db.prepare(
          'INSERT INTO docs_fts (rowid, doc_id, title, text) VALUES ((SELECT rowid FROM docs WHERE doc_id = @doc_id), @doc_id, @title, @text)'
        )
      : db.prepare('INSERT INTO docs_fts (doc_id, title, text) VALUES (?, ?, ?)'),
    ftsRekeyed: rekeyed,
  };
}

/** Remove every FTS row for one doc_id. On a rekeyed store the fast rowid
 *  delete normally matches exactly one row; zero matches can only mean an
 *  orphan (an FTS row whose docs row is gone, so the subquery resolves to
 *  NULL) — fall back to the doc_id scan so no stale FTS twin ever survives
 *  (AI-364). On an unmigrated store this IS the doc_id scan, unchanged. */
function deleteFtsForDoc(stmts: UpsertStmts, docId: string): void {
  const res = stmts.deleteFts.run(docId);
  if (stmts.ftsRekeyed && res.changes === 0) stmts.deleteFtsByDocId.run(docId);
}

/** Redacts title/text/ref_json, then upserts one doc into `docs` + `docs_fts`.
 *  Returns whether this doc_id already existed.
 *
 *  ref_json redaction (verifier fix, 2026-08-24 — spec §3.3/C1 did not call
 *  this out, matching the same "spec-gap defensive" reasoning the indexer's
 *  own title/text redaction already carries): for `conversation`/`trace`
 *  sources ref_json is ID-only or already redacted upstream (turn-traces.jsonl
 *  is redacted by appendTurnTrace before it ever hits disk), so this is a
 *  no-op there. For `review`, ref_json is the WHOLE raw review-digest-pending
 *  entry (§3.3/C3) including new_text/existing_text — memory_consolidation.py
 *  never redacts fact text before writing that file, so a secret-shaped fact
 *  value would otherwise sit in plaintext in ~/.pa/recall.sqlite at rest even
 *  though every query-time surface (snippet, and the CLI's redactCredentials(result)
 *  pass) already redacts it. Confirmed via a live probe: a planted secret in a
 *  review entry's new_text reached ref_json unredacted before this fix.
 *  ref_json is JSON, so it is masked after JSON.parse — masking the raw
 *  string could leave the JSON torn (a masked range can span a quoting or
 *  escape boundary); only a ref_json that does not parse is masked as a
 *  string, as before. The title counts as a neighbouring field for the text:
 *  a password word in it ("Router password admin settings") also covers a
 *  value in doc.text where the word itself never appears. ref_json gets the
 *  same neighbour rule through redactCredentials' object walk. */
function upsertDoc(stmts: UpsertStmts, doc: DocRow): 'added' | 'updated' {
  const title = redactCredentials(doc.title) as string;
  const text = maskBeside(doc.title, doc.text);
  let ref_json: string;
  try {
    ref_json = JSON.stringify(redactCredentials(JSON.parse(doc.ref_json)));
  } catch {
    ref_json = redactCredentials(doc.ref_json) as string;
  }
  const existed = !!stmts.exists.get(doc.doc_id);
  stmts.upsertDoc.run({ ...doc, title, text, ref_json });
  deleteFtsForDoc(stmts, doc.doc_id);
  // Rekeyed stores bind doc_id twice (rowid subquery + column) from one
  // named-param object; unmigrated stores keep the 3-positional form.
  if (stmts.ftsRekeyed) stmts.insertFts.run({ doc_id: doc.doc_id, title, text });
  else stmts.insertFts.run(doc.doc_id, title, text);
  return existed ? 'updated' : 'added';
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (ch) => '\\' + ch);
}

/** Exclusive upper bound for a prefix RANGE seek over `doc_id`: the prefix with
 *  its last character incremented. Every caller passes a prefix ending in ASCII
 *  ':' (`brain:<topic>:`, `kb:<file>:`, `review:`, `profile:`, `decision:`),
 *  and incrementing an ASCII character is a single-byte UTF-8 increment, so
 *  `[prefix, prefixRange(prefix))` under SQLite's BINARY (byte-order) collation
 *  is EXACTLY the set of ids whose bytes start with `prefix` — byte-identical
 *  to the `LIKE 'prefix%'` this replaced, but a covering-index RANGE seek
 *  instead of a table scan (measured 213–219 ms -> 108–117 ms over 78 calls on
 *  a 22 082-row `docs`). Throws rather than degrading if a future caller passes
 *  a prefix whose last char cannot be incremented within one byte (0x7F or any
 *  non-ASCII code unit — a multi-byte tail would not round-trip), because a
 *  silently-wrong bound would drop docs and a silently-scanned one would
 *  reintroduce the stall. */
function prefixRange(prefix: string): string {
  const last = prefix.charCodeAt(prefix.length - 1);
  if (prefix.length === 0 || last > 0x7e) {
    throw new Error(
      `listDocIdsByPrefix: prefix must end in an incrementable ASCII byte, got ${JSON.stringify(prefix)}`
    );
  }
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

function listDocIdsByPrefix(db: Database.Database, prefix: string): string[] {
  const rows = db
    .prepare('SELECT doc_id FROM docs WHERE doc_id >= ? AND doc_id < ?')
    .all(prefix, prefixRange(prefix)) as { doc_id: string }[];
  return rows.map((r) => r.doc_id);
}

function deleteDocIds(stmts: UpsertStmts, ids: Iterable<string>): void {
  for (const id of ids) {
    // FTS row first: the rowid-keyed delete resolves docs.rowid via the docs
    // row, which deleteDoc would remove.
    deleteFtsForDoc(stmts, id);
    stmts.deleteDoc.run(id);
  }
}

function zeroStats(): IndexStats {
  return { added: 0, updated: 0, deleted: 0, ms: 0 };
}

function addInto(target: IndexStats, delta: IndexStats): void {
  target.added += delta.added;
  target.updated += delta.updated;
  target.deleted += delta.deleted;
}

function combineStats(all: IndexStats[]): IndexStats {
  const total = zeroStats();
  for (const s of all) addInto(total, s);
  return total;
}

// ---------------------------------------------------------------------------
// Cursors
// ---------------------------------------------------------------------------

function getCursorRaw(db: Database.Database, key: string): Record<string, unknown> | null {
  const row = db.prepare('SELECT cursor_json FROM cursors WHERE source = ?').get(key) as
    | { cursor_json: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.cursor_json);
  } catch {
    return null;
  }
}

function setCursor(db: Database.Database, key: string, valueJson: string): void {
  db.prepare(
    `INSERT INTO cursors (source, cursor_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(source) DO UPDATE SET cursor_json=excluded.cursor_json, updated_at=excluded.updated_at`
  ).run(key, valueJson, new Date().toISOString());
}

function deleteCursor(db: Database.Database, key: string): void {
  db.prepare('DELETE FROM cursors WHERE source = ?').run(key);
}

// ---------------------------------------------------------------------------
// JSONL sources: conversation, trace (§3.3/C3 — append-only, byte-offset cursor)
// ---------------------------------------------------------------------------

interface RawLine {
  offset: number;
  raw: string;
}

/** Byte-exact reader: reads from `fromOffset` to EOF, splits on '\n'. A
 *  trailing partial line (no '\n') is left unread and does not advance the
 *  offset. If the file has shrunk below `fromOffset` (rotation), resets to 0
 *  and re-reads the whole file (§3.3/C3, R4). */
function readNewLinesSync(
  filePath: string,
  fromOffset: number
): { lines: RawLine[]; newOffset: number; size: number } {
  const st = statSync(filePath);
  let start = fromOffset;
  if (st.size < start) start = 0;
  if (st.size <= start) return { lines: [], newOffset: start, size: st.size };

  const length = st.size - start;
  const buf = Buffer.alloc(length);
  const fd = openSync(filePath, 'r');
  try {
    readSync(fd, buf, 0, length, start);
  } finally {
    closeSync(fd);
  }

  const lines: RawLine[] = [];
  let pos = 0;
  let cursor = start;
  for (;;) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1) break; // partial trailing line — stop, do not advance past it
    const raw = buf.subarray(pos, nl).toString('utf8');
    lines.push({ offset: cursor, raw });
    cursor += nl - pos + 1;
    pos = nl + 1;
  }
  return { lines, newOffset: cursor, size: st.size };
}

const CONVERSATION_TEXT_CAP = 20_000;

/** Cut text for indexing so a secret on the cut line is masked whole, not left
 *  as a readable fragment: cut to `cap + 400` first, mask that (the value
 *  finder needs a bounded tail — PASSWORD_VALUE_MAX is 400), then cut to the
 *  cap. Texts no longer than the cap skip the mask — upsertDoc masks them
 *  anyway. */
function maskedCut(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return (redactCredentials(text.slice(0, cap + 400)) as string).slice(0, cap);
}

function buildConversationDoc(parsed: unknown, filePath: string, offset: number): DocRow | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const turn = parsed as Record<string, unknown>;
  const rawText = typeof turn.text === 'string' ? turn.text : '';
  const text = maskedCut(rawText, CONVERSATION_TEXT_CAP);
  if (text.trim().length === 0) return null;

  const role = turn.role === 'user' || turn.role === 'assistant' ? turn.role : null;
  const threadId = typeof turn.thread_id === 'number' ? turn.thread_id : null;
  const title = threadId !== null ? `${role ?? 'unknown'} · thread ${threadId}` : `${role ?? 'unknown'}`;

  const ref: Record<string, unknown> = { file: filePath, offset };
  for (const key of ['message_id', 'refId', 'session_id', 'update_id', 'run_id', 'worker'] as const) {
    if (turn[key] !== undefined) ref[key] = turn[key];
  }

  return {
    doc_id: `conv:${basename(filePath)}:${offset}`,
    source: 'conversation',
    ref_json: JSON.stringify(ref),
    ts: typeof turn.timestamp === 'string' ? turn.timestamp : null,
    thread_id: threadId,
    role,
    title,
    text,
  };
}

function buildTraceDoc(parsed: unknown): DocRow | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const t = parsed as Record<string, unknown>;
  // WP-6 C22 (account-isolation §3.8, 2026-11-26): a member-tenant dispatch's
  // trace row is stamped `tenant_role: 'member'` (turn-trace.ts, WP-18) and
  // carries no content by construction — it yields no recall doc.
  if (t.tenant_role === 'member') return null;
  const runId = typeof t.run_id === 'string' ? t.run_id : null;
  if (!runId) return null;

  const worker = typeof t.worker === 'string' ? t.worker : 'unknown';
  const origin = typeof t.origin === 'string' ? t.origin : 'other';
  const outcome = typeof t.outcome === 'string' ? t.outcome : 'unknown';
  const title = `${worker} · ${origin} · ${outcome}`;

  const toolCalls = Array.isArray(t.tool_calls) ? (t.tool_calls as unknown[]) : [];
  const toolLines = toolCalls.map((tc) => {
    const c = (tc ?? {}) as Record<string, unknown>;
    return `${typeof c.name === 'string' ? c.name : 'unknown'}: ${typeof c.arg === 'string' ? c.arg : ''}`;
  });
  const commands = Array.isArray(t.commands) ? (t.commands as unknown[]).map((c) => String(c)) : [];
  const errors = Array.isArray(t.errors) ? (t.errors as unknown[]).map((e) => String(e)) : [];
  const text = [...toolLines, ...commands, ...errors].join('\n');
  if (text.trim().length === 0) return null;

  const threadId = typeof t.thread_id === 'number' ? t.thread_id : null;

  // ref_json = the whole trace object minus the text-derived fields
  // (tool_calls, commands, errors — §3.3/C3).
  const ref: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(t)) {
    if (k === 'tool_calls' || k === 'commands' || k === 'errors') continue;
    ref[k] = v;
  }

  return {
    doc_id: `trace:${runId}`,
    source: 'trace',
    ref_json: JSON.stringify(ref),
    ts: typeof t.ts_start === 'string' ? t.ts_start : null,
    thread_id: threadId,
    role: null,
    title,
    text,
  };
}

async function indexJsonlSource(
  db: Database.Database,
  stmts: UpsertStmts,
  src: { live: string; archiveDir: string },
  shardSuffix: string,
  buildDoc: (parsed: unknown, filePath: string, offset: number) => DocRow | null
): Promise<IndexStats> {
  const stats = zeroStats();
  const files: string[] = [];
  if (existsSync(src.live)) files.push(resolvePath(src.live));
  if (existsSync(src.archiveDir)) {
    let names: string[] = [];
    try {
      names = readdirSync(src.archiveDir);
    } catch {
      names = [];
    }
    for (const name of names) {
      if (name.endsWith(shardSuffix)) files.push(resolvePath(join(src.archiveDir, name)));
    }
  }

  for (const filePath of files) {
    const cursorKey = `jsonl:${filePath}`;
    const cur = getCursorRaw(db, cursorKey) as { offset?: number } | null;
    const fromOffset = typeof cur?.offset === 'number' ? cur.offset : 0;
    // The read happens OUTSIDE every transaction. Doing it inside would re-read
    // the whole tail once per chunk (O(n²)) and would keep the thread blocked
    // for the whole file. Concurrent appends can only make a line be indexed
    // twice, which `upsertDoc` makes idempotent.
    const { lines, newOffset, size } = readNewLinesSync(filePath, fromOffset);

    if (lines.length === 0) {
      timedUnit('jsonl-cursor', db, () =>
        setCursor(db, cursorKey, JSON.stringify({ offset: newOffset, size }))
      );
      await yieldToEventLoop();
      continue;
    }

    // Unit boundary is the EARLIER of JSONL_INDEX_CHUNK_LINES lines or
    // unitTimeBudgetMs() of wall time, checked after each line inside the
    // transaction — see DEFAULT_UNIT_TIME_BUDGET_MS's doc comment. `i` is
    // advanced inside the transaction callback itself so the outer loop
    // resumes exactly where the unit stopped, whether that was the row-count
    // ceiling or an early time-budget break.
    let i = 0;
    while (i < lines.length) {
      const budgetMs = unitTimeBudgetMs();
      const unitStart = Date.now();
      let chunkOffset = fromOffset;
      let processed = 0;

      timedUnit('jsonl-chunk', db, () => {
        while (i < lines.length) {
          const { offset, raw } = lines[i];
          i++;
          processed++;
          if (raw.trim().length !== 0) {
            // ONLY JSON.parse is torn-line-tolerant. buildDoc/upsertDoc must
            // stay OUTSIDE this try: widening the catch to cover them (as a
            // 2026-09-27 refactor briefly did) turns a real upsertDoc failure
            // (SQLITE_BUSY, disk-full, a schema/trigger error) into a line
            // that is silently treated as torn — the offset still advances
            // past it (see the resume-point comment below), so the row is
            // PERMANENTLY skipped with no log line and `indexRecall` reports
            // `ok: true`. Before this fix, such an error propagated out of
            // the transaction (auto-ROLLBACK, per better-sqlite3), rejecting
            // indexRecall's promise so the cursor never committed and the
            // row was retried next pass — confirmed via a poison-trigger
            // repro (see recall-store.test.ts) that a widened catch resolves
            // `ok:true` with the row silently dropped and the cursor fully
            // advanced past it.
            let parsed: unknown;
            let parseOk = true;
            try {
              parsed = JSON.parse(raw);
            } catch {
              parseOk = false; // malformed line — torn-line tolerance, still advances the offset
            }
            if (parseOk) {
              const doc = buildDoc(parsed, filePath, offset);
              if (doc) {
                const kind = upsertDoc(stmts, doc);
                if (kind === 'added') stats.added++;
                else stats.updated++;
              }
            }
          }
          // Exact resume point with no byte arithmetic: the next unread
          // line's own offset, or the reader's `newOffset` once exhausted.
          chunkOffset = i < lines.length ? lines[i].offset : newOffset;

          if (processed >= JSONL_INDEX_CHUNK_LINES) break; // row-count ceiling
          if (Date.now() - unitStart >= budgetMs) break; // time budget — always after >=1 row
        }
        setCursor(db, cursorKey, JSON.stringify({ offset: chunkOffset, size }));
      });
      await yieldToEventLoop();
    }
  }

  return stats;
}

// ---------------------------------------------------------------------------
// Markdown / JSONL-whole-file sources: brain, kb, review
// (§3.3/C3 — mtime+size then sha256 cursor, full re-index of the one file)
// ---------------------------------------------------------------------------

interface MdCursor {
  mtime: number;
  size: number;
  sha256: string;
}

/** Re-indexes one whole file under the mtime+size -> sha256 -> full-reparse
 *  cursor discipline shared by brain/kb/review/profile sources. `buildDocs`
 *  turns file content into the file's current doc set; `docIdPrefix` scopes
 *  the delete-then-reinsert and the vanished-file cleanup. UNBUDGETED (2026-
 *  09-27): the caller wraps this whole call in ONE `db.transaction(...)` with
 *  no per-row time budget and no resumable cursor — see the module doc
 *  comment's "measured 2026-09-27" paragraph for why (real files are all
 *  tens of sections, not hundreds) and re-measure before assuming that still
 *  holds. */
function reindexOneFile(
  db: Database.Database,
  stmts: UpsertStmts,
  cursorKey: string,
  filePath: string,
  docIdPrefix: string,
  buildDocs: (content: string, mtimeIso: string, filePath: string) => DocRow[]
): IndexStats {
  const stats = zeroStats();
  const cur = getCursorRaw(db, cursorKey) as Partial<MdCursor> | null;

  if (!existsSync(filePath)) {
    if (cur) {
      const oldIds = listDocIdsByPrefix(db, docIdPrefix);
      deleteDocIds(stmts, oldIds);
      stats.deleted += oldIds.length;
      deleteCursor(db, cursorKey);
    }
    return stats;
  }

  const st = statSync(filePath);
  const mtime = st.mtimeMs;
  const size = st.size;
  if (cur && cur.mtime === mtime && cur.size === size) {
    // Unchanged — fast path. It still REFRESHES the cursor row (AI-341,
    // BUGWAVE WP8): the pre-fix bare return left updated_at frozen at the
    // file's last change, so on a quiet md-only store MIN(updated_at) aged
    // forever and every query after the TTL re-ran the whole source pass.
    // The cursor payload round-trips unchanged (same sha256); only updated_at
    // moves. Runs inside the caller's one-file transaction.
    setCursor(db, cursorKey, JSON.stringify({ mtime, size, sha256: cur.sha256 }));
    return stats; // unchanged — adds nothing to the index
  }

  const content = readFileSync(filePath, 'utf8');
  const sha256 = createHash('sha256').update(content).digest('hex');
  if (cur && cur.sha256 === sha256) {
    setCursor(db, cursorKey, JSON.stringify({ mtime, size, sha256 }));
    return stats; // content unchanged despite mtime touch
  }

  const oldIds = new Set(listDocIdsByPrefix(db, docIdPrefix));
  deleteDocIds(stmts, oldIds);

  const mtimeIso = new Date(mtime).toISOString();
  const newDocs = buildDocs(content, mtimeIso, filePath);
  const newIds = new Set<string>();
  for (const doc of newDocs) {
    newIds.add(doc.doc_id);
    upsertDoc(stmts, doc); // rows were just cleared, so this always inserts fresh
  }

  for (const id of oldIds) if (!newIds.has(id)) stats.deleted++;
  for (const id of newIds) if (oldIds.has(id)) stats.updated++;
  else stats.added++;

  setCursor(db, cursorKey, JSON.stringify({ mtime, size, sha256 }));
  return stats;
}

function findVanishedFileCursors(
  db: Database.Database,
  dir: string,
  seenKeys: Set<string>
): Array<{ key: string; filePath: string }> {
  const dirResolved = resolvePath(dir);
  const dirWithSep = dirResolved.endsWith(pathSep) ? dirResolved : dirResolved + pathSep;
  const pattern = `md:${escapeLike(dirWithSep)}%`;
  const rows = db
    .prepare(`SELECT source FROM cursors WHERE source LIKE ? ESCAPE '\\'`)
    .all(pattern) as { source: string }[];
  const out: Array<{ key: string; filePath: string }> = [];
  for (const row of rows) {
    if (seenKeys.has(row.source)) continue;
    out.push({ key: row.source, filePath: row.source.slice('md:'.length) });
  }
  return out;
}

// --- brain: one '## ' section per BRAIN.md / INDEX.md file --------------

function extractHashHashSections(content: string): Array<{ heading: string; body: string }> {
  const lines = content.split(/\r\n|\n/);
  const sections: Array<{ heading: string; body: string[] }> = [];
  let current: { heading: string; body: string[] } | null = null;
  for (const line of lines) {
    if (line.startsWith('## ')) {
      if (current) sections.push(current);
      current = { heading: line.slice(3).trim(), body: [] };
    } else if (current) {
      current.body.push(line);
    }
  }
  if (current) sections.push(current);
  return sections.map((s) => ({ heading: s.heading, body: s.body.join('\n').trim() }));
}

function parseThreadIdFromTopicKey(topicKey: string): number | null {
  if (topicKey === 'INDEX') return null;
  const idx = topicKey.lastIndexOf('_');
  if (idx === -1) return null;
  const part = topicKey.slice(idx + 1);
  return /^\d+$/.test(part) ? Number(part) : null;
}

function uniqueSlug(base: string, seen: Map<string, number>): string {
  const n = (seen.get(base) ?? 0) + 1;
  seen.set(base, n);
  return n === 1 ? base : `${base}-${n}`;
}

function sectionsToBrainDocs(
  content: string,
  mtimeIso: string,
  filePath: string,
  topicKey: string
): DocRow[] {
  const threadId = parseThreadIdFromTopicKey(topicKey);
  const seen = new Map<string, number>();
  const docs: DocRow[] = [];
  for (const s of extractHashHashSections(content)) {
    if (s.body.trim().length === 0) continue;
    const slug = uniqueSlug(slugHeading(s.heading), seen);
    docs.push({
      doc_id: `brain:${topicKey}:${slug}`,
      source: 'brain',
      ref_json: JSON.stringify({ file: filePath, heading: s.heading }),
      ts: mtimeIso,
      thread_id: threadId,
      role: null,
      title: s.heading,
      text: s.body,
    });
  }
  return docs;
}

async function indexTopicBrains(db: Database.Database, stmts: UpsertStmts, dir: string): Promise<IndexStats> {
  const total = zeroStats();
  if (!existsSync(dir)) return total;
  let entries: import('node:fs').Dirent[] = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return total;
  }

  const discovered: Array<{ filePath: string; topicKey: string }> = [];
  for (const e of entries) {
    if (e.isFile() && e.name === 'INDEX.md') {
      discovered.push({ filePath: resolvePath(join(dir, e.name)), topicKey: 'INDEX' });
    } else if (e.isDirectory()) {
      // WP-6 C20 (account-isolation §3.8, 2026-11-26): ONLY operator-grammar
      // topic dirs are discovered — `knowledge-spaces.ts`
      // OPERATOR_BRAIN_DIR_RE, the fail-closed twin of topic_brains.py's
      // `_OPERATOR_BRAIN_KEY_RE`. A member lane dir (`0_9.t-200`) or any
      // unknown shape (`0_9.bak`) is never indexed; because it never enters
      // `seen`, the vanished-cursor sweep below also deletes anything a
      // pre-WP-6 build already indexed for it (C13 — the sweep keys on
      // `seen` only, never on file existence).
      if (!OPERATOR_BRAIN_DIR_RE.test(e.name)) continue;
      const brainPath = join(dir, e.name, 'BRAIN.md');
      if (existsSync(brainPath)) {
        discovered.push({ filePath: resolvePath(brainPath), topicKey: e.name });
      }
    }
  }

  const seen = new Set<string>();
  // One file = one transaction = one yield. A topic brain is a handful of
  // sections, so this unit is bounded well under the watchdog threshold.
  for (const { filePath, topicKey } of discovered) {
    const cursorKey = `md:${filePath}`;
    seen.add(cursorKey);
    const prefix = `brain:${topicKey}:`;
    const stats = timedUnit('brain-file', db, () =>
      reindexOneFile(db, stmts, cursorKey, filePath, prefix, (content, mtimeIso, fp) =>
        sectionsToBrainDocs(content, mtimeIso, fp, topicKey)
      )
    );
    addInto(total, stats);
    await yieldToEventLoop();
  }

  for (const { key, filePath } of findVanishedFileCursors(db, dir, seen)) {
    const fileBase = basename(filePath);
    const topicKey = fileBase === 'INDEX.md' ? 'INDEX' : basename(dirname(filePath));
    const prefix = `brain:${topicKey}:`;
    db.transaction(() => {
      const oldIds = listDocIdsByPrefix(db, prefix);
      deleteDocIds(stmts, oldIds);
      total.deleted += oldIds.length;
      deleteCursor(db, key);
    })();
    await yieldToEventLoop();
  }

  return total;
}

// --- kb: one '## ' section per *.md file in a flat directory ------------

function sectionsToKbDocs(content: string, mtimeIso: string, filePath: string, filename: string): DocRow[] {
  const seen = new Map<string, number>();
  const docs: DocRow[] = [];
  for (const s of extractHashHashSections(content)) {
    if (s.body.trim().length === 0) continue;
    const slug = uniqueSlug(slugHeading(s.heading), seen);
    docs.push({
      doc_id: `kb:${filename}:${slug}`,
      source: 'kb',
      ref_json: JSON.stringify({ file: filePath, heading: s.heading }),
      ts: mtimeIso,
      thread_id: null,
      role: null,
      title: s.heading,
      text: s.body,
    });
  }
  return docs;
}

async function indexKbDir(db: Database.Database, stmts: UpsertStmts, dir: string): Promise<IndexStats> {
  const total = zeroStats();
  if (!existsSync(dir)) return total;
  let entries: import('node:fs').Dirent[] = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return total;
  }

  const seen = new Set<string>();
  for (const e of entries) {
    if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue;
    const filePath = resolvePath(join(dir, e.name));
    const cursorKey = `md:${filePath}`;
    seen.add(cursorKey);
    const prefix = `kb:${e.name}:`;
    const stats = timedUnit('kb-file', db, () =>
      reindexOneFile(db, stmts, cursorKey, filePath, prefix, (content, mtimeIso, fp) =>
        sectionsToKbDocs(content, mtimeIso, fp, e.name)
      )
    );
    addInto(total, stats);
    await yieldToEventLoop();
  }

  for (const { key, filePath } of findVanishedFileCursors(db, dir, seen)) {
    const filename = basename(filePath);
    const prefix = `kb:${filename}:`;
    db.transaction(() => {
      const oldIds = listDocIdsByPrefix(db, prefix);
      deleteDocIds(stmts, oldIds);
      total.deleted += oldIds.length;
      deleteCursor(db, key);
    })();
    await yieldToEventLoop();
  }

  return total;
}

// --- review: one doc per review-digest-pending.jsonl entry --------------

function contentToReviewDocs(content: string): DocRow[] {
  const docs: DocRow[] = [];
  for (const raw of content.split(/\r\n|\n/)) {
    if (raw.trim().length === 0) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.id !== 'string') continue;
    const newText = typeof e.new_text === 'string' ? e.new_text : '';
    const existingText = typeof e.existing_text === 'string' ? e.existing_text : '';
    const text = `${newText}\n${existingText}`;
    if (text.trim().length === 0) continue;
    const key = typeof e.key === 'string' ? e.key : 'unknown';
    docs.push({
      doc_id: `review:${e.id}`,
      source: 'review',
      ref_json: JSON.stringify(e),
      ts: typeof e.created_at === 'string' ? e.created_at : null,
      thread_id: null,
      role: null,
      title: `conflict ${key}`,
      text,
    });
  }
  return docs;
}

async function indexReviewDigest(db: Database.Database, stmts: UpsertStmts, path: string): Promise<IndexStats> {
  const filePath = resolvePath(path);
  const cursorKey = `md:${filePath}`;
  // One whole-file source = one transaction = one yield. The digest is a
  // pending-conflicts queue, so it stays small by construction.
  const stats = timedUnit('review-file', db, () =>
    reindexOneFile(db, stmts, cursorKey, filePath, 'review:', (content) => contentToReviewDocs(content))
  );
  await yieldToEventLoop();
  return stats;
}

// --- profile: one doc per interest / preference key / live history row ------
// (WP-8, OD-3: ~/.pa/data/profile.json becomes a `pa recall` source so the
// pointer-based prompts reach operator facts at zero prompt cost. Whole-file
// source like review — the file is ~5 KB, no incremental cursor.)

/** Build profile docs. interests[] → profile:interest:<i>; each top-level
 *  preferences key → profile:preference:<key> (value JSON-serialized — it is
 *  nested, not flat); history[] rows WITHOUT superseded_by →
 *  profile:history:<i> carrying valid_from as ts and the whole entry as ref
 *  (valid_until/key/source ride it). Malformed JSON or a missing field yields
 *  zero docs — the source is optional state, never a failure. */
function contentToProfileDocs(content: string, mtimeIso: string, filePath: string): DocRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const profile = parsed as Record<string, unknown>;
  const docs: DocRow[] = [];

  if (Array.isArray(profile.interests)) {
    profile.interests.forEach((interest, i) => {
      if (typeof interest !== 'string' || interest.trim().length === 0) return;
      docs.push({
        doc_id: `profile:interest:${i}`,
        source: 'profile',
        ref_json: JSON.stringify({ file: filePath, kind: 'interest', index: i }),
        ts: mtimeIso,
        thread_id: null,
        role: null,
        title: 'profile interest',
        text: interest,
      });
    });
  }

  if (profile.preferences && typeof profile.preferences === 'object' && !Array.isArray(profile.preferences)) {
    for (const [key, value] of Object.entries(profile.preferences as Record<string, unknown>)) {
      const valueText = typeof value === 'string' ? value : JSON.stringify(value);
      const text = `${key}: ${valueText}`;
      if (text.trim().length === 0) continue;
      docs.push({
        doc_id: `profile:preference:${key}`,
        source: 'profile',
        ref_json: JSON.stringify({ file: filePath, kind: 'preference', key }),
        ts: mtimeIso,
        thread_id: null,
        role: null,
        title: `preference ${key}`,
        text,
      });
    }
  }

  if (Array.isArray(profile.history)) {
    profile.history.forEach((entry, i) => {
      if (!entry || typeof entry !== 'object') return;
      const e = entry as Record<string, unknown>;
      if (e.superseded_by != null) return; // superseded rows are dead facts — skip
      const update = typeof e.update === 'string' ? e.update : '';
      if (update.trim().length === 0) return;
      docs.push({
        doc_id: `profile:history:${i}`,
        source: 'profile',
        ref_json: JSON.stringify({ file: filePath, kind: 'history', index: i, ...e }),
        ts: typeof e.valid_from === 'string' ? e.valid_from : (typeof e.timestamp === 'string' ? e.timestamp : mtimeIso),
        thread_id: null,
        role: null,
        title: `profile history ${typeof e.key === 'string' ? e.key : i}`,
        text: update,
      });
    });
  }

  return docs;
}

async function indexProfileSource(db: Database.Database, stmts: UpsertStmts, path: string): Promise<IndexStats> {
  const filePath = resolvePath(path);
  const cursorKey = `md:${filePath}`;
  // reindexOneFile's missing-file branch already does the right thing: a
  // vanished profile deletes its indexed docs (or no-ops when never indexed).
  const stats = timedUnit('profile-file', db, () =>
    reindexOneFile(db, stmts, cursorKey, filePath, 'profile:', (content, mtimeIso, fp) =>
      contentToProfileDocs(content, mtimeIso, fp)
    )
  );
  await yieldToEventLoop();
  return stats;
}

// --- decisions: one doc per decision row (AI-164) -------------------------

/** Build one recall doc from a decisions.sqlite row.
 *  The doc text deliberately EXCLUDES outcome/reaction (immutable fields only —
 *  no re-index needed when those mutable columns are filled).
 *  ref_json captures the full first-index snapshot for future consumers.
 *  §3.3/C2, §2.5 */
function buildDecisionDoc(parsed: unknown): DocRow | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const row = parsed as Record<string, unknown>;

  // Defensive parsing: decision_id is required and must be a string
  const decisionId = typeof row.decision_id === 'string' ? row.decision_id : null;
  if (!decisionId) return null;

  const skill = typeof row.skill === 'string' ? row.skill : 'bot';
  const decision = typeof row.decision === 'string' ? row.decision : '';
  const source = typeof row.source === 'string' ? row.source : 'bot';

  // Title: "<skill or source> · <decision.slice(0,60)>" — the slice is masked
  // first so a value on the cut is never left half-readable.
  const title = `${skill} · ${maskedCut(decision, 60)}`;

  // Text: request_excerpt + decision + rationale + all alternatives (newline-joined)
  const requestExcerpt = typeof row.request_excerpt === 'string' ? row.request_excerpt : '';
  const rationale = typeof row.rationale === 'string' ? row.rationale : '';
  // alternatives arrives from the raw SQL SELECT as a JSON TEXT string
  // ('["a","b"]'), not an array — parse it (integrator fix 2026-08-27: the
  // original Array.isArray-only check silently dropped every alternative from
  // the doc text while fixtures only asserted rationale, so gates stayed green).
  let alternatives: string[] = [];
  if (typeof row.alternatives === 'string' && row.alternatives.trim() !== '') {
    try {
      const parsed = JSON.parse(row.alternatives);
      if (Array.isArray(parsed)) alternatives = parsed.filter((x): x is string => typeof x === 'string');
    } catch {
      // malformed JSON column value — keep []
    }
  } else if (Array.isArray(row.alternatives)) {
    alternatives = (row.alternatives as unknown[]).filter((x): x is string => typeof x === 'string');
  }
  const text = [requestExcerpt, decision, rationale, ...alternatives].join('\n').trim();

  // Empty text after trim ⇒ skip this row
  if (text.length === 0) return null;

  const threadId = typeof row.thread_id === 'number' ? row.thread_id : null;

  // ref_json: first-index snapshot of mutable fields (outcome/reaction) —
  // per spec §2.5, these are NULL at first index even if the decisions row
  // already has values (AI-165/AI-168 read live values from decisions.sqlite,
  // not from recall).
  const refJson: Record<string, unknown> = {
    decision_id: decisionId,
    skill,
    source,
    refId: typeof row.refId === 'string' ? row.refId : null,
    session_id: typeof row.session_id === 'string' ? row.session_id : null,
    thread_id: threadId,
    chat_id: typeof row.chat_id === 'number' ? row.chat_id : null,
    message_id: typeof row.message_id === 'number' ? row.message_id : null,
    outcome: null,  // First-index snapshot: always NULL (consumer reads live from decisions.sqlite)
    reaction: null,  // First-index snapshot: always NULL (consumer reads live from decisions.sqlite)
  };

  return {
    doc_id: `decision:${decisionId}`,
    source: 'decisions',
    ref_json: JSON.stringify(refJson),
    ts: typeof row.ts === 'string' ? row.ts : null,
    thread_id: threadId,
    role: null,
    title,
    text,
  };
}

/** Stable-column fingerprint of one decisions row, used by the reset rule
 *  (2026-09-27, decisions-churn fix) to tell a genuinely caught-up cursor from
 *  one whose underlying store was recreated with a coincidentally-matching
 *  rowid. Decisions rows are immutable except outcome/reaction/message fills
 *  (chat_id/message_id get filled in after a reply is sent) — those columns
 *  are deliberately EXCLUDED so a fill never trips a false reset. `ts` is the
 *  creation timestamp and does not change on a fill, so it is safe to include. */
function fingerprintDecisionRow(row: Record<string, unknown>): string {
  const parts = [
    row.decision_id,
    row.source,
    row.skill,
    row.request_excerpt,
    row.context_refs,
    row.decision,
    row.rationale,
    row.alternatives,
    row.thread_id,
    row.ts,
    row.refId,
    row.session_id,
  ];
  return createHash('sha1').update(JSON.stringify(parts)).digest('hex');
}

/** Index the decisions.sqlite source (rowid watermark cursor + content
 *  fingerprint, reset rule). §3.3/C3. Reads are chunked separately from
 *  writes: the SELECT still returns at most 5000 rows per pass (a backlog
 *  drains 5000 per pass, unchanged), but the writes are applied in
 *  DECISIONS_CHUNK_ROWS units, each its own transaction followed by a yield.
 *
 *  Reset detection (2026-09-27, decisions-churn fix): the OLD rule
 *  (`MAX(rowid) <= cursor.rowid`) treats "caught up" and "recreated with the
 *  same or fewer rows" as indistinguishable, so a caught-up store paid a full
 *  delete+reindex sweep EVERY pass (~985 added/~985 deleted per live run).
 *  The cursor now also stores a content fingerprint
 *  (`fingerprintDecisionRow`) of the row AT the watermark rowid. Each pass
 *  re-reads that one row by rowid and compares hashes: match ⇒ genuinely
 *  caught up (or simply advanced — index only `rowid > watermark`, no
 *  sweep); the watermark row is gone or its hash differs ⇒ the store was
 *  recreated — take the full reset path. A cursor written before this change
 *  carries no hash, so it cannot be trusted either way; it takes the reset
 *  path exactly once (indistinguishable from `hash === null`), and the pass
 *  stores a hash going forward so every subsequent pass is stable. */
async function indexDecisionsSource(
  db: Database.Database,
  stmts: UpsertStmts,
  src: { dbPath: string }
): Promise<IndexStats> {
  const dbPath = resolvePath(src.dbPath);

  // Absent file is a skip, not a failure
  if (!existsSync(dbPath)) {
    return zeroStats();
  }

  const stats = zeroStats();
  const cursorKey = `rowid:${dbPath}`;

  try {
    // Open SECOND connection readonly (decisions.sqlite is external, may be locked by bot)
    const decisionsDb = openSqliteDb(dbPath, { readonly: true });
    decisionsDb.pragma('busy_timeout = 3000');

    try {
      const cur = getCursorRaw(db, cursorKey) as { rowid?: number; hash?: string } | null;
      let startRowid = typeof cur?.rowid === 'number' ? cur.rowid : 0;
      const storedHash = typeof cur?.hash === 'string' ? cur.hash : null;

      // Reset rule (2026-09-27, decisions-churn fix — see the fingerprint doc
      // comment above indexDecisionsSource): a cursor is trustworthy only if
      // the row it points at still exists with unchanged (stable-column)
      // content. No cursor yet, or cursor at rowid 0 ⇒ nothing to verify,
      // proceed as a normal from-scratch/incremental read.
      let needsReset = false;
      if (cur && startRowid > 0) {
        if (!storedHash) {
          // Legacy cursor from before fingerprinting: cannot be trusted
          // either way — take the reset path exactly once, then a hash gets
          // stored and every later pass is verified properly.
          needsReset = true;
        } else {
          const watermarkRow = decisionsDb
            .prepare(
              'SELECT decision_id, refId, session_id, thread_id, source, skill, request_excerpt, context_refs, decision, rationale, alternatives, ts FROM decisions WHERE rowid = ?'
            )
            .get(startRowid) as Record<string, unknown> | undefined;
          if (!watermarkRow || fingerprintDecisionRow(watermarkRow) !== storedHash) {
            needsReset = true;
          }
        }
      }

      // watermarkHash tracks the fingerprint of the row currently at
      // `startRowid`/`watermark` — updated as rows are processed below, and
      // written into the cursor alongside the rowid so the NEXT pass can
      // re-verify it.
      let watermarkHash: string | null = needsReset ? null : storedHash;

      if (needsReset) {
        // Delete all existing decision docs (DB was recreated, start fresh).
        // Unit boundary is DECISIONS_CHUNK_ROWS rows OR unitTimeBudgetMs() of
        // wall time, whichever comes first — see DEFAULT_UNIT_TIME_BUDGET_MS's
        // doc comment: a fixed row count alone cannot bound wall time once
        // deleteDoc/deleteFts cost rises under load (measured ~127ms/op live
        // vs ~6.8ms unloaded, 2026-09-27 in-loop freeze).
        const oldDocIds = listDocIdsByPrefix(db, 'decision:');
        let j = 0;
        while (j < oldDocIds.length) {
          const budgetMs = unitTimeBudgetMs();
          const unitStart = Date.now();
          let processed = 0;
          timedUnit('decisions-delete-sweep', db, () => {
            while (j < oldDocIds.length) {
              const docId = oldDocIds[j];
              j++;
              processed++;
              // FTS row FIRST: the rekeyed rowid delete resolves docs.rowid
              // via the docs row, which deleteDoc below removes (AI-364).
              deleteFtsForDoc(stmts, docId);
              stmts.deleteDoc.run(docId);
              if (processed >= DECISIONS_CHUNK_ROWS) break;
              if (Date.now() - unitStart >= budgetMs) break;
            }
          });
          stats.deleted += processed;
          await yieldToEventLoop();
        }
        startRowid = 0;
      }

      // Batch read: 5000 rows per SELECT (unchanged — see doc comment).
      const rows = decisionsDb.prepare(
        'SELECT rowid AS _rowid, decision_id, refId, session_id, thread_id, source, skill, request_excerpt, context_refs, decision, rationale, alternatives, outcome, reaction, chat_id, message_id, ts FROM decisions WHERE rowid > ? ORDER BY rowid LIMIT 5000'
      ).all(startRowid) as Array<{
        _rowid: number;
        [key: string]: unknown;
      }>;

      if (rows.length === 0) {
        // Preserve the original always-advance of the cursor: an empty read
        // still refreshes updated_at, keeping the cursor row's freshness
        // signal honest for a caught-up store.
        // watermarkHash is unchanged (still verified, or null if there was
        // never a row to fingerprint).
        timedUnit('decisions-cursor', db, () =>
          setCursor(db, cursorKey, JSON.stringify({ rowid: startRowid, hash: watermarkHash }))
        );
        await yieldToEventLoop();
      }

      // Unit boundary is DECISIONS_CHUNK_ROWS rows OR unitTimeBudgetMs() of
      // wall time, whichever comes first (same rationale as the delete sweep
      // above) — checked after each row, always inside the SAME transaction
      // that writes the cursor, so a partial unit still commits atomically.
      let k = 0;
      while (k < rows.length) {
        const budgetMs = unitTimeBudgetMs();
        const unitStart = Date.now();
        let watermark = startRowid;
        let watermarkHashLocal = watermarkHash;
        let processed = 0;

        timedUnit('decisions-chunk', db, () => {
          while (k < rows.length) {
            const row = rows[k];
            k++;
            processed++;
            const rowid = typeof row._rowid === 'number' ? row._rowid : 0;
            if (rowid > watermark) watermark = rowid;
            watermarkHashLocal = fingerprintDecisionRow(row);
            const doc = buildDecisionDoc(row);
            if (doc) {
              const existed = upsertDoc(stmts, doc);
              if (existed === 'added') stats.added++;
              else stats.updated++;
            }
            if (processed >= DECISIONS_CHUNK_ROWS) break;
            if (Date.now() - unitStart >= budgetMs) break;
          }
          setCursor(db, cursorKey, JSON.stringify({ rowid: watermark, hash: watermarkHashLocal }));
        });
        startRowid = watermark;
        watermarkHash = watermarkHashLocal;
        await yieldToEventLoop();
      }
    } finally {
      decisionsDb.close();
    }
  } catch (error) {
    // A broken decisions.sqlite must never kill the whole index pass
    logger.warn('recall-store', 'decisions source unreadable', {
      dbPath,
      error: (error as Error).message,
    });
    return zeroStats();
  }

  return stats;
}

// --- inbox: one doc per finished voice-inbox task (2026-12-16) -------------
//
// The voice-inbox app's conversations live in ~/.pa/voice-inbox/ledger.sqlite
// (tasks, conversation_meta, tenants); ~/.pa/conversation-history.jsonl has
// been frozen since 2026-11-15 and is deliberately kept frozen. This source
// reads the ledger READ-ONLY (never writes it) and indexes only finished
// (done/failed) tasks of OPERATOR tenants with a non-empty text.

/** How far the ledger cursor re-reads behind its last row: a row committed
 *  slightly late (same updated_at, smaller task_id, or a transaction that
 *  landed after the pass) is still seen. Upserts make the overlap harmless. */
const INBOX_CURSOR_OVERLAP_MS = 5 * 60 * 1000;

interface InboxTaskRow {
  task_id: string;
  conversation_id: string | null;
  request_text: string | null;
  result_summary: string | null;
  result_short: string | null;
  created_at: string | null;
  updated_at: string | null;
  routed_to: string | null;
  conversation_title: string | null;
}

/** thread id from a "<chatId>_<threadId>" topic key, only for the app's own
 *  "0_<n>" shape (else null, same as a turn with no thread). */
function inboxThreadId(routedTo: string | null): number | null {
  if (typeof routedTo !== 'string' || !/^0_\d+$/.test(routedTo)) return null;
  const n = Number(routedTo.slice(routedTo.lastIndexOf('_') + 1));
  return Number.isFinite(n) ? n : null;
}

/** One ledger task -> one recall doc (doc_id `inbox:<task_id>`). */
function buildInboxDoc(row: InboxTaskRow): DocRow | null {
  const requestText = row.request_text ?? '';
  const summary =
    row.result_summary && row.result_summary.trim() !== '' ? row.result_summary : (row.result_short ?? '');
  const text = maskedCut(`${requestText}\n${summary}`, CONVERSATION_TEXT_CAP);
  if (text.trim().length === 0) return null;
  const title =
    row.conversation_title && row.conversation_title.trim() !== ''
      ? row.conversation_title
      : maskedCut(requestText, 60);
  return {
    doc_id: `inbox:${row.task_id}`,
    source: 'inbox',
    ref_json: JSON.stringify({
      conversation_id: row.conversation_id ?? '',
      task_id: row.task_id,
      routed_to: row.routed_to,
    }),
    ts: row.created_at,
    thread_id: inboxThreadId(row.routed_to),
    role: null,
    title,
    text,
  };
}

/** Index the voice-inbox ledger incrementally: cursor key `inbox` holding
 *  { updated_at, task_id } of the last row processed, rows read from
 *  updated_at >= (cursor updated_at - INBOX_CURSOR_OVERLAP_MS) ordered by
 *  updated_at, task_id. Units are DECISIONS_CHUNK_ROWS rows or
 *  unitTimeBudgetMs(), whichever first, each its own transaction with the
 *  cursor written inside it, yielding between units.
 *
 *  A missing ledger file, a ledger without the expected schema (e.g. no
 *  tenants.role column) or any READ error skips the source with one warn and
 *  never fails the pass (the decisions source's shape). The ledger read is
 *  the only part inside that catch on purpose: a failure WRITING the recall
 *  index (SQLITE_BUSY from a concurrent writer) is real index contention and
 *  must reach the caller's busy-tolerant wrapper, not be swallowed as
 *  "ledger unreadable". */
async function indexInboxSource(
  db: Database.Database,
  stmts: UpsertStmts,
  src: { ledgerPath: string }
): Promise<IndexStats> {
  const stats = zeroStats();
  const ledgerPath = resolvePath(src.ledgerPath);
  const cursorKey = 'inbox';
  const cur = getCursorRaw(db, cursorKey) as { updated_at?: string; task_id?: string } | null;
  const cursorUpdatedAt = typeof cur?.updated_at === 'string' ? cur.updated_at : null;
  const cursorMs = cursorUpdatedAt ? Date.parse(cursorUpdatedAt) : NaN;
  const cutoff = Number.isFinite(cursorMs) ? new Date(cursorMs - INBOX_CURSOR_OVERLAP_MS).toISOString() : null;

  let rows: InboxTaskRow[];
  try {
    // Read-only, fileMustExist: this source can never create or write the
    // ledger (the voice-inbox app is its only writer).
    const ledger = openSqliteDb(ledgerPath, { readonly: true, fileMustExist: true });
    try {
      ledger.pragma('busy_timeout = 3000');
      rows = ledger
        .prepare(
          `SELECT t.task_id, t.conversation_id, t.request_text, t.result_summary, t.result_short,
                  t.created_at, t.updated_at, t.routed_to, cm.title AS conversation_title
             FROM tasks t
             JOIN tenants tn ON tn.tenant_id = t.tenant_id
             LEFT JOIN conversation_meta cm ON cm.conversation_id = t.conversation_id
            WHERE t.state IN ('done', 'failed')
              AND tn.role = 'operator'
              AND (? IS NULL OR t.updated_at >= ?)
            ORDER BY t.updated_at, t.task_id`
        )
        .all(cutoff, cutoff) as InboxTaskRow[];
    } finally {
      ledger.close();
    }
  } catch (error) {
    logger.warn('recall-store', 'inbox source unreadable', {
      ledgerPath,
      error: (error as Error).message,
    });
    return zeroStats();
  }

  let i = 0;
  while (i < rows.length) {
    const budgetMs = unitTimeBudgetMs();
    const unitStart = Date.now();
    let processed = 0;
    let lastUpdatedAt = '';
    let lastTaskId = '';
    timedUnit('inbox-chunk', db, () => {
      while (i < rows.length) {
        const row = rows[i];
        i++;
        processed++;
        const doc = buildInboxDoc(row);
        if (doc) {
          const kind = upsertDoc(stmts, doc);
          if (kind === 'added') stats.added++;
          else stats.updated++;
        }
        if (typeof row.updated_at === 'string' && row.updated_at !== '') {
          lastUpdatedAt = row.updated_at;
          lastTaskId = row.task_id;
        }
        if (processed >= DECISIONS_CHUNK_ROWS) break;
        if (Date.now() - unitStart >= budgetMs) break;
      }
      if (lastUpdatedAt !== '') {
        setCursor(db, cursorKey, JSON.stringify({ updated_at: lastUpdatedAt, task_id: lastTaskId }));
      }
    });
    await yieldToEventLoop();
  }

  return stats;
}

// ---------------------------------------------------------------------------
// Full source pass (shared by indexRecall / rebuildRecall / queryRecall's
// incremental refresh). Each source function owns its OWN bounded-unit
// transactions and yields between them. There is deliberately NO enclosing
// transaction here (§3.3's "one db.transaction(...) per source" became "one per
// UNIT"): a pass-wide or source-wide transaction cannot yield at all, because
// better-sqlite3 runs the callback synchronously to completion — that is the
// exact shape that starved the catchup heartbeat on 2026-09-26/27.
// ---------------------------------------------------------------------------

async function runFullSourcePass(
  db: Database.Database,
  sources: RecallSources
): Promise<Record<string, IndexStats>> {
  const stmts = prepareUpsertStmts(db);
  __recallDiagnostics.sourcePassCount++;
  const result: Record<string, IndexStats> = {};

  if (sources.conversation) {
    const t0 = Date.now();
    const s = await indexJsonlSource(
      db,
      stmts,
      sources.conversation,
      '-conversation-history.jsonl',
      buildConversationDoc
    );
    s.ms = Date.now() - t0;
    result.conversation = s;
    await yieldToEventLoop();
  }
  if (sources.traces) {
    const t0 = Date.now();
    const s = await indexJsonlSource(db, stmts, sources.traces, '-turn-traces.jsonl', buildTraceDoc);
    s.ms = Date.now() - t0;
    result.trace = s;
    await yieldToEventLoop();
  }
  if (sources.topicBrains) {
    const t0 = Date.now();
    const s = await indexTopicBrains(db, stmts, sources.topicBrains.dir);
    s.ms = Date.now() - t0;
    result.brain = s;
    await yieldToEventLoop();
  }
  if (sources.kb) {
    const t0 = Date.now();
    const s = await indexKbDir(db, stmts, sources.kb.dir);
    s.ms = Date.now() - t0;
    result.kb = s;
    await yieldToEventLoop();
  }
  if (sources.reviewDigest) {
    const t0 = Date.now();
    const s = await indexReviewDigest(db, stmts, sources.reviewDigest.path);
    s.ms = Date.now() - t0;
    result.review = s;
    await yieldToEventLoop();
  }
  if (sources.decisions) {
    const t0 = Date.now();
    const s = await indexDecisionsSource(db, stmts, sources.decisions);
    s.ms = Date.now() - t0;
    result.decisions = s;
    await yieldToEventLoop();
  }
  if (sources.inbox) {
    const t0 = Date.now();
    const s = await indexInboxSource(db, stmts, sources.inbox);
    s.ms = Date.now() - t0;
    result.inbox = s;
    await yieldToEventLoop();
  }
  if (sources.profile) {
    const t0 = Date.now();
    const s = await indexProfileSource(db, stmts, sources.profile.path);
    s.ms = Date.now() - t0;
    result.profile = s;
    await yieldToEventLoop();
  }

  // Stamp the marker LAST (AI-341): everything the pass observed is at or
  // before this moment on the same clock the mtime comparison uses, so a
  // later query can trust "no source newer than the marker" as "no source
  // changed since this pass".
  const stampIso = new Date().toISOString();
  db.transaction(() => {
    db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run(
      LAST_FULL_PASS_META_KEY,
      stampIso
    );
  })();
  __recallDiagnostics.lastFullPassAt = stampIso;
  await yieldToEventLoop();

  return result;
}

// --- AI-341 refresh gate (BUGWAVE WP8, 2026-10-10) -------------------------
//
// The old gate keyed on MIN(updated_at) over the cursors table, but the
// unchanged-file fast path in reindexOneFile returned WITHOUT refreshing its
// cursor, so on a store whose md sources had gone quiet, MIN(updated_at) froze
// at the files' last change and EVERY query past the TTL re-ran a full source
// pass (the ~105s class) — a pass that itself stamped nothing and cured
// nothing. The gate now keys on an explicit `last_full_pass_at` meta row
// stamped at the end of every pass, combined with a content-free stat scan so
// freshness is not traded away:
//   needsRefresh = marker missing/garbled
//               OR marker older than the TTL
//               OR any configured source's mtime newer than the marker.
// A false "newer" (a touch without a change) costs one fast-path pass that
// re-stamps the marker and converges; a false "not newer" is impossible for
// real writes, which always move mtime forward on the same clock as the
// marker. Data written mid-pass AFTER its own source ran is detected by the
// next pass or the TTL — the same exposure the offset-cursor discipline has
// always had, now bounded by the TTL instead of being unbounded.

const LAST_FULL_PASS_META_KEY = 'last_full_pass_at';

function getLastFullPassAt(db: Database.Database): number | null {
  const row = db.prepare('SELECT v FROM meta WHERE k = ?').get(LAST_FULL_PASS_META_KEY) as
    | { v: string }
    | undefined;
  if (!row) return null;
  const ms = Date.parse(row.v);
  return Number.isFinite(ms) ? ms : null;
}

function statMtimeNewerThan(p: string, markerMs: number): boolean {
  try {
    return statSync(p).mtimeMs > markerMs;
  } catch (err) {
    // A missing artifact is "not newer" — absent-but-configured sources are
    // normal and must not defeat the quiet-store fast path. Any OTHER stat
    // failure is unknowable, so fail safe toward running a pass.
    return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

function dirEntriesNewerThan(dir: string, markerMs: number, perEntry: (p: string) => boolean): boolean {
  if (statMtimeNewerThan(dir, markerMs)) return true;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
  for (const name of names) {
    if (perEntry(join(dir, name))) return true;
  }
  return false;
}

/** Content-free freshness probe: does ANY configured source look newer than
 *  the last full pass? Mirrors each source's discovery shape (same rules the
 *  pass itself uses to find files) but only stats — never reads content. The
 *  TTL is the backstop if discovery rules ever drift. */
function anySourceNewerThan(sources: RecallSources, markerMs: number): boolean {
  if (sources.conversation) {
    if (statMtimeNewerThan(sources.conversation.live, markerMs)) return true;
    if (
      dirEntriesNewerThan(sources.conversation.archiveDir, markerMs, (p) =>
        p.endsWith('-conversation-history.jsonl') && statMtimeNewerThan(p, markerMs)
      )
    )
      return true;
  }
  if (sources.traces) {
    if (statMtimeNewerThan(sources.traces.live, markerMs)) return true;
    if (
      dirEntriesNewerThan(sources.traces.archiveDir, markerMs, (p) =>
        p.endsWith('-turn-traces.jsonl') && statMtimeNewerThan(p, markerMs)
      )
    )
      return true;
  }
  if (sources.topicBrains) {
    // Same discovery as indexTopicBrains: INDEX.md at the root, or a topic
    // directory holding a BRAIN.md.
    if (
      dirEntriesNewerThan(sources.topicBrains.dir, markerMs, (p) => {
        try {
          const st = statSync(p);
          if (st.isFile()) return p.endsWith('INDEX.md') && st.mtimeMs > markerMs;
          const brain = join(p, 'BRAIN.md');
          if (!existsSync(brain)) return false;
          return statSync(brain).mtimeMs > markerMs;
        } catch (err) {
          return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
        }
      })
    )
      return true;
  }
  if (sources.kb) {
    if (
      dirEntriesNewerThan(sources.kb.dir, markerMs, (p) => {
        try {
          const st = statSync(p);
          return st.isFile() && p.toLowerCase().endsWith('.md') && st.mtimeMs > markerMs;
        } catch (err) {
          return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
        }
      })
    )
      return true;
  }
  if (sources.reviewDigest && statMtimeNewerThan(sources.reviewDigest.path, markerMs)) return true;
  if (sources.decisions && statMtimeNewerThan(sources.decisions.dbPath, markerMs)) return true;
  if (sources.profile && statMtimeNewerThan(sources.profile.path, markerMs)) return true;
  return false;
}

function needsRefresh(
  db: Database.Database,
  sources: RecallSources,
  refreshIfOlderThanMs: number
): boolean {
  const markerMs = getLastFullPassAt(db);
  if (markerMs === null) return true; // never ran a pass on this store
  if (Date.now() - markerMs >= refreshIfOlderThanMs) return true; // TTL, same >= boundary as before
  return anySourceNewerThan(sources, markerMs);
}

// ---------------------------------------------------------------------------
// Query (§3.3/C4 — ported literally from store/fts.py)
// ---------------------------------------------------------------------------

interface RawHitRow {
  doc_id: string;
  source: string;
  ts: string | null;
  thread_id: number | null;
  role: string | null;
  title: string;
  ref_json: string;
  snippet: string;
}

function buildFilters(query: RecallQuery): { clauses: string[]; params: SqlParam[] } {
  const clauses: string[] = [];
  const params: SqlParam[] = [];
  if (query.thread !== undefined) {
    clauses.push('d.thread_id = ?');
    params.push(query.thread);
  }
  if (query.source !== undefined) {
    clauses.push('d.source = ?');
    params.push(query.source);
  }
  if (query.role !== undefined) {
    clauses.push('d.role = ?');
    params.push(query.role);
  }
  if (query.since !== undefined) {
    clauses.push('d.ts >= ?');
    params.push(query.since);
  }
  if (query.until !== undefined) {
    clauses.push("d.ts <= ? || 'T99'");
    params.push(query.until);
  }
  return { clauses, params };
}

function toHit(r: RawHitRow, rescue: boolean): RecallHit {
  let ref: Record<string, unknown> = {};
  try {
    ref = JSON.parse(r.ref_json);
  } catch {
    ref = {};
  }
  return {
    doc_id: r.doc_id,
    source: r.source,
    ts: r.ts,
    thread_id: r.thread_id,
    role: r.role,
    title: r.title,
    snippet: r.snippet,
    ref,
    rescue,
  };
}

const SELECT_COLS = `d.doc_id, d.source, d.ts, d.thread_id, d.role, d.title, d.ref_json,
      snippet(docs_fts, 2, '[', ']', ' … ', 12) AS snippet`;

function runQuery(db: Database.Database, query: RecallQuery, indexed: IndexStats | null): RecallQueryResult {
  const limit = clampLimit(query.limit);
  try {
    const safe = ftsSanitize(query.q);
    if (safe === null) {
      return { ok: true, total: 0, limit, note: null, indexed, hits: [] };
    }

    const { clauses, params } = buildFilters(query);
    const whereExtra = clauses.length ? ' AND ' + clauses.join(' AND ') : '';

    const andSql = `SELECT ${SELECT_COLS} FROM docs_fts f JOIN docs d ON d.doc_id = f.doc_id
      WHERE docs_fts MATCH ?${whereExtra} ORDER BY bm25(docs_fts) LIMIT ?`;
    const andRows = db.prepare(andSql).all(safe, ...params, limit) as RawHitRow[];

    const totalSql = `SELECT COUNT(*) as c FROM docs_fts f JOIN docs d ON d.doc_id = f.doc_id
      WHERE docs_fts MATCH ?${whereExtra}`;
    const total = (db.prepare(totalSql).get(safe, ...params) as { c: number }).c;

    const notInClause = (ids: string[]): string =>
      ids.length ? ` AND d.doc_id NOT IN (${ids.map(() => '?').join(',')})` : '';

    let spellRows: RawHitRow[] = [];
    const spellForm = ftsSpellingForm(query.q);
    if (andRows.length < limit && spellForm !== null) {
      const remaining = limit - andRows.length;
      const excludeIds = andRows.map((r) => r.doc_id);
      const spellSql = `SELECT ${SELECT_COLS} FROM docs_fts f JOIN docs d ON d.doc_id = f.doc_id
        WHERE docs_fts MATCH ?${whereExtra}${notInClause(excludeIds)} ORDER BY bm25(docs_fts) LIMIT ?`;
      spellRows = db.prepare(spellSql).all(spellForm, ...params, ...excludeIds, remaining) as RawHitRow[];
    }

    let orRows: RawHitRow[] = [];
    const orForm = ftsOrForm(query.q);
    const foundCount = andRows.length + spellRows.length;
    if (foundCount < limit && orForm !== null) {
      const remaining = limit - foundCount;
      const excludeIds = [...andRows, ...spellRows].map((r) => r.doc_id);
      const orSql = `SELECT ${SELECT_COLS} FROM docs_fts f JOIN docs d ON d.doc_id = f.doc_id
        WHERE docs_fts MATCH ?${whereExtra}${notInClause(excludeIds)} ORDER BY bm25(docs_fts) LIMIT ?`;
      orRows = db.prepare(orSql).all(orForm, ...params, ...excludeIds, remaining) as RawHitRow[];
    }

    const hits: RecallHit[] = [
      ...andRows.map((r) => toHit(r, false)),
      ...spellRows.map((r) => toHit(r, true)),
      ...orRows.map((r) => toHit(r, true)),
    ];
    const noteParts: string[] = [];
    if (spellRows.length > 0) noteParts.push(`${spellRows.length} spelling-variant matches`);
    if (orRows.length > 0) {
      noteParts.push(`${orRows.length} of ${hits.length} rows are OR-rescue matches (fewer than ${limit} rows matched all terms)`);
    }
    const note = noteParts.length > 0 ? noteParts.join('; ') : null;

    return { ok: true, total, limit, note, indexed, hits };
  } catch (err) {
    logger.warn('recall-store', 'fts query failed', { error: String(err) });
    const message = err instanceof Error ? err.message : String(err);
    return { ok: true, total: 0, limit, note: `search failed (${message}): this is not an empty result`, indexed, hits: [] };
  }
}

// ---------------------------------------------------------------------------
// Member-trace purge (account-isolation W3, WP-6 — SPEC §3.8/X10, 2026-11-26)
// ---------------------------------------------------------------------------

/** Whole-token boundary IDENTICAL to scripts/hooks/tenant-read-guard.py's
 *  `_has_token`: the token matches only when NOT immediately preceded or
 *  followed by `[A-Za-z0-9_-]` — a `.t-<id>/` lane-dir path matches,
 *  `t-<id>0` does not. Regexes are cached per token (the token set is a few
 *  entries; the doc scan is per-doc, so per-(doc, token) compiles would
 *  dominate), bounded so a pathological caller cannot grow the cache. */
const MEMBER_TOKEN_RE_CACHE = new Map<string, RegExp>();

function memberTokenRegex(token: string): RegExp {
  let re = MEMBER_TOKEN_RE_CACHE.get(token);
  if (!re) {
    if (MEMBER_TOKEN_RE_CACHE.size > 512) MEMBER_TOKEN_RE_CACHE.clear();
    re = new RegExp(
      `(?<![A-Za-z0-9_-])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`
    );
    MEMBER_TOKEN_RE_CACHE.set(token, re);
  }
  return re;
}

/** Deletes every `trace:%` doc whose `text` or `ref_json` contains any listed
 *  token as a WHOLE token (the guard's `_has_token` boundary above). The
 *  WP-18 member stamp postdates the historical rows it must remove, so those
 *  rows cannot be told apart by shape — the purge keys on content, and
 *  over-deleting an operator trace is the safe direction (§3.8). The doc
 *  scan runs OUTSIDE every transaction (this file's reads-outside
 *  discipline); the deletes are ONE unit transaction via `timedUnit`, so the
 *  purge is its own unit and a crash mid-delete rolls back cleanly (a run
 *  cut short resumes on the next run — the purge is idempotent). Returns the
 *  deleted count. */
export function purgeMemberTraceDocs(
  db: Database.Database,
  stmts: UpsertStmts,
  memberTokens: string[]
): number {
  const tokens = (memberTokens ?? []).filter((t) => typeof t === 'string' && t.length > 0);
  if (tokens.length === 0) return 0;
  const docIds = listDocIdsByPrefix(db, 'trace:');
  if (docIds.length === 0) return 0;
  const select = db.prepare('SELECT text, ref_json FROM docs WHERE doc_id = ?');
  const victims: string[] = [];
  for (const docId of docIds) {
    const row = select.get(docId) as { text: string | null; ref_json: string | null } | undefined;
    if (!row) continue;
    const hay = `${row.text ?? ''}\n${row.ref_json ?? ''}`;
    if (tokens.some((tok) => memberTokenRegex(tok).test(hay))) victims.push(docId);
  }
  if (victims.length === 0) return 0;
  timedUnit('member-trace-purge', db, () => {
    deleteDocIds(stmts, victims);
  });
  return victims.length;
}

/** The ledger's non-operator tenant ids plus every task id those tenants own
 *  — the §3.8 token set: a member trace rarely names her tenant id, but its
 *  commands name her task ids. Ledger read via the S18 seam ONLY
 *  (`openSqliteDb(voiceInboxLedgerPath(), { readonly, fileMustExist })`).
 *  Returns null when the ledger is unreadable or its `tenants` table has no
 *  `role` column — the caller SKIPS the purge that run (warn logged here).
 *  `role IS NOT 'operator'` (never `!=`) so a NULL role counts as
 *  non-operator: the over-deletion-safe direction. */
export function collectMemberTracePurgeTokens(): string[] | null {
  let ledger: Database.Database;
  try {
    ledger = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
  } catch (err) {
    logger.warn('recall-store', 'member-trace purge: ledger unreadable, skipping purge this run', {
      error: (err as Error).message,
    });
    return null;
  }
  try {
    const tenantRows = ledger
      .prepare(`SELECT tenant_id FROM tenants WHERE role IS NOT 'operator'`)
      .all() as Array<{ tenant_id: unknown }>;
    const tenants = tenantRows
      .map((r) => r.tenant_id)
      .filter((t): t is string => typeof t === 'string' && t.length > 0);
    const tokens = new Set<string>(tenants);
    // Chunks of 400 mirror voice-inbox-ledger.ts ID_CHUNK_SIZE (999-param
    // limit headroom). An empty tenant set skips the task query — `IN ()`
    // is a SQLite syntax error, and there is nothing to collect anyway.
    for (let i = 0; i < tenants.length; i += 400) {
      const chunk = tenants.slice(i, i + 400);
      const rows = ledger
        .prepare(`SELECT task_id FROM tasks WHERE tenant_id IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk) as Array<{ task_id: unknown }>;
      for (const r of rows) {
        if (typeof r.task_id === 'string' && r.task_id.length > 0) tokens.add(r.task_id);
      }
    }
    return [...tokens];
  } catch (err) {
    logger.warn('recall-store', 'member-trace purge: ledger schema unreadable, skipping purge this run', {
      error: (err as Error).message,
    });
    return null;
  } finally {
    try {
      ledger.close();
    } catch {
      // closed on the open-failure skip path only
    }
  }
}

/** The `recall-index` job's purge entry (§3.8): called ONCE per job run, its
 *  OWN unit, never inside the engine's other units' transactions. Opens the
 *  recall store the way the engine does (`openStore` over
 *  `<PA_HOME>/recall.sqlite`), collects the ledger tokens, purges. A skipped
 *  token read (unreadable/role-less ledger) deletes nothing and returns 0 —
 *  the warn is logged by the collector; the run stays ok. */
export function purgeMemberTracesForRecallIndex(): number {
  const tokens = collectMemberTracePurgeTokens();
  if (tokens === null || tokens.length === 0) return 0;
  const db = openStore(join(paHome(), 'recall.sqlite'));
  try {
    return purgeMemberTraceDocs(db, prepareUpsertStmts(db), tokens);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Public API (§3.3/C1 — frozen). Result SHAPE is unchanged; the return type is
// a Promise as of 2026-09-27 so the time-sliced pass can yield between units
// (the sync->async amendment to C1 — see the module header).
// ---------------------------------------------------------------------------

/** Incremental pass over every non-null source. Opens, indexes, closes. */
export async function indexRecall(dbPath: string, sources: RecallSources): Promise<RecallIndexResult> {
  const db = openStore(dbPath);
  try {
    const t0 = Date.now();
    const perSource = await runFullSourcePass(db, sources);
    const indexed = combineStats(Object.values(perSource));
    indexed.ms = Date.now() - t0;
    return { ok: true, indexed, sources: perSource };
  } finally {
    db.close();
  }
}

/** Drops docs/docs_fts/cursors, recreates the schema, then indexes everything.
 *  Trace docs whose lines rotated out of every trace file cannot be re-read,
 *  so they are stashed in a TEMP table before the drop and put back through
 *  upsertDoc (masked, like every index write) afterwards — including when the
 *  source pass throws: a rebuild must never lose rows that cannot be read
 *  again (the 17 Dec rebuild dropped 12,065 trace rows that way). */
export async function rebuildRecall(dbPath: string, sources: RecallSources): Promise<RecallIndexResult> {
  const db = openStore(dbPath);
  try {
    timedUnit('rebuild-keep-traces', db, () => {
      db.exec(`DROP TABLE IF EXISTS trace_keep;
        CREATE TEMP TABLE trace_keep AS SELECT * FROM docs WHERE source = 'trace';`);
    });
    dropDataTables(db);
    createSchema(db);
    const t0 = Date.now();
    const stmts = prepareUpsertStmts(db);
    let passError: unknown = null;
    let perSource: Record<string, IndexStats>;
    try {
      perSource = await runFullSourcePass(db, sources);
    } catch (err) {
      passError = err;
      perSource = {};
    }
    // A row the pass re-read from a file is already in docs; only rows that
    // could not be read again are put back.
    try {
      timedUnit('rebuild-restore-traces', db, () => {
        const kept = db.prepare('SELECT * FROM trace_keep').all() as DocRow[];
        for (const row of kept) {
          if (!stmts.exists.get(row.doc_id)) upsertDoc(stmts, row);
        }
      });
    } catch (restoreErr) {
      logger.warn('recall-store', 'rebuild: restoring kept trace rows failed', {
        error: (restoreErr as Error).message,
      });
    }
    if (passError !== null) throw passError;
    const indexed = combineStats(Object.values(perSource));
    indexed.ms = Date.now() - t0;
    return { ok: true, indexed, sources: perSource };
  } finally {
    db.close();
  }
}

/** Runs one refresh step, turning any failure into a NOTE (plus one warn)
 *  instead of failing the query: a busy/locked index must never read as
 *  "nothing found" (2026-12-16). The SAME wrapper serves queryRecall's full
 *  pass / inbox-only pass and relatedConversations' inbox-only pass. */
async function tolerateRefreshFailure<T>(
  label: string,
  fn: () => Promise<T>
): Promise<{ value: T | null; note: string | null }> {
  try {
    return { value: await fn(), note: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn('recall-store', `${label} skipped; using the existing index`, { error: message });
    return { value: null, note: `index refresh skipped (${message}): newest items may be missing` };
  }
}

/** Query. Runs an incremental pass FIRST when the last full pass is older than
 *  `refreshIfOlderThanMs` or any non-null source is newer than that pass
 *  (AI-341 marker gate); `indexed` reports it. When no full pass is needed,
 *  only the inbox source refreshes (the ledger changes every few seconds and
 *  is deliberately absent from anySourceNewerThan, which would otherwise force
 *  a full pass on every query). A failed refresh is a NOTE, never an empty
 *  result.
 *
 *  `deps.meaningEmbedder` (2026-12-16): when a caller hands an embedder in,
 *  the result also carries the 5 best earlier conversations by meaning. This
 *  function NEVER loads the model itself, so the index job and the
 *  long-running bot cannot load it - only the CLI query path does. */
export async function queryRecall(
  dbPath: string,
  sources: RecallSources,
  query: RecallQuery,
  refreshIfOlderThanMs: number = RECALL_REFRESH_MS,
  deps?: RecallQueryDeps
): Promise<RecallQueryResult> {
  const db = openStore(dbPath);
  try {
    const refresh = await tolerateRefreshFailure('index refresh', async (): Promise<IndexStats | null> => {
      if (needsRefresh(db, sources, refreshIfOlderThanMs)) {
        const t0 = Date.now();
        const perSource = await runFullSourcePass(db, sources);
        const stats = combineStats(Object.values(perSource));
        stats.ms = Date.now() - t0;
        return stats;
      }
      if (sources.inbox) {
        const t0 = Date.now();
        const stats = await indexInboxSource(db, prepareUpsertStmts(db), sources.inbox);
        stats.ms = Date.now() - t0;
        return stats;
      }
      return null;
    });
    const result = runQuery(db, query, refresh.value);
    if (refresh.note) result.note = result.note ? `${refresh.note}; ${result.note}` : refresh.note;

    if (
      deps?.meaningEmbedder &&
      sources.inbox &&
      (query.source === undefined || query.source === 'inbox') &&
      query.thread === undefined &&
      query.role === undefined &&
      query.q.trim() !== ''
    ) {
      try {
        result.conversations = await queryMeaningConversations(
          db,
          resolvePath(sources.inbox.ledgerPath),
          deps.meaningEmbedder,
          query
        );
      } catch (err) {
        logger.warn('recall-store', 'meaning conversations skipped', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return result;
  } finally {
    db.close();
  }
}

/** The CLI query path's meaning neighbours (2026-12-16): the 5 best
 *  conversations by meaning with score >= 0.30. Skill-started conversations
 *  are INCLUDED (only bus mail is excluded), and since/until apply to the
 *  conversation's last_at. Title/recap/last_at read live from the ledger. */
async function queryMeaningConversations(
  db: Database.Database,
  ledgerPath: string,
  embedder: MeaningEmbedder,
  query: RecallQuery
): Promise<MeaningConversation[]> {
  ensureMeaningSchema(db);
  const matches: MeaningMatch[] = await searchByMeaning(db, embedder, query.q, {});
  if (matches.length === 0) return [];

  let ledger: Database.Database;
  try {
    ledger = openSqliteDb(ledgerPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    logger.warn('recall-store', 'meaning: ledger unreadable', { error: (err as Error).message });
    return [];
  }
  try {
    ledger.pragma('busy_timeout = 3000');
    const rootStmt = ledger.prepare('SELECT source, request_text FROM tasks WHERE task_id = ?');
    const metaStmt = ledger.prepare('SELECT title, recap FROM conversation_meta WHERE conversation_id = ?');
    const lastStmt = ledger.prepare('SELECT MAX(created_at) AS t FROM tasks WHERE conversation_id = ?');
    const out: MeaningConversation[] = [];
    for (const m of matches) {
      if (out.length >= 5 || m.score < 0.30) break; // matches are best first
      const root = rootStmt.get(m.conversation_id) as { source: string | null; request_text: string | null } | undefined;
      if (root && (root.request_text ?? '').startsWith('Message bus-')) continue;
      const last = lastStmt.get(m.conversation_id) as { t: string | null } | undefined;
      const lastAt = last?.t ?? null;
      const day = lastAt ? lastAt.slice(0, 10) : null;
      if (query.since !== undefined && (day === null || day < query.since)) continue;
      if (query.until !== undefined && (day === null || day > query.until)) continue;
      const meta = metaStmt.get(m.conversation_id) as { title: string | null; recap: string | null } | undefined;
      out.push({
        conversation_id: m.conversation_id,
        title: meta?.title ?? null,
        recap: meta?.recap ?? null,
        last_at: lastAt,
        score: m.score,
      });
    }
    return out;
  } finally {
    ledger.close();
  }
}

// ---------------------------------------------------------------------------
// Related conversations (`pa recall --related <task_id>`, 2026-12-16)
// ---------------------------------------------------------------------------

/** The stopwords dropped from related-search terms (the plan's fixed list). */
const RELATED_STOPWORDS = new Set(
  `the a an and or of to in on for is are was be it this that you your i me my we our us
   with what how why when do does did can could should would will not no yes have has had
   from at as by if so but they them there here now then any all new next please check go
   get make automatic follow resumes its own once waiting condition met run python worker
   resumed printed instructions conversation earlier turn turns operator
   today also well these those week weeks did does mean say said same something thing things one two`.split(/\s+/)
);

const RELATED_TOKEN_RE = /[\p{L}\p{N}]{3,}/gu;
/** Ledger ids are noise in a topic query: vi-/cr- prefixed ids and the like. */
const RELATED_ID_RE = /^(vi|cr)\d/;

function relatedTokens(text: string): string[] {
  const out: string[] = [];
  for (const tok of (text ?? '').match(RELATED_TOKEN_RE) ?? []) {
    const lower = tok.toLowerCase();
    if (RELATED_STOPWORDS.has(lower)) continue;
    if (RELATED_ID_RE.test(lower)) continue;
    out.push(lower);
  }
  return out;
}

/** Automatic follow-up requests wrap their real label: keep only the label
 *  between "]: " and ". It resumes on its own", then cut the appended
 *  conversation transcript. Exported for recall-meaning.ts (the request
 *  vectors embed the same cleaned text). */
export function cleanRelatedRequest(text: string): string {
  let t = text ?? '';
  if (t.startsWith('Automatic follow-up [')) {
    const open = t.indexOf(']: ');
    if (open !== -1) {
      const rest = t.slice(open + 3);
      const end = rest.indexOf('. It resumes on its own');
      t = end === -1 ? rest : rest.slice(0, end);
    }
  }
  const cut = t.indexOf(' Conversation so far (');
  if (cut !== -1) t = t.slice(0, cut);
  return t;
}

/** Dedupes ordered terms, keeping the first occurrence, capped at `cap`. */
function dedupeTerms(ordered: string[], cap: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const term of ordered) {
    if (seen.has(term)) continue;
    seen.add(term);
    out.push(term);
    if (out.length >= cap) break;
  }
  return out;
}

/** The MESSAGE query's terms: the first 40 tokens of the cleaned request only
 *  (the subject can change mid-conversation, so it never feeds this query). */
function relatedMessageTerms(requestText: string): string[] {
  return dedupeTerms(relatedTokens(cleanRelatedRequest(requestText)).slice(0, 40), 50);
}

/** The SUBJECT query's terms: title tokens, then the first 25 recap tokens,
 *  capped at 50. */
function relatedSubjectTerms(title: string | null, recap: string | null): string[] {
  return dedupeTerms([...relatedTokens(title ?? ''), ...relatedTokens(recap ?? '').slice(0, 25)], 50);
}

export interface RelatedConversation {
  conversation_id: string;
  title: string | null;
  recap: string | null;
  last_at: string | null;
  /** Which query found it: the task's own message, or the conversation subject. */
  matched: 'message' | 'subject';
}

interface RelatedSeed {
  conversationId: string;
  /** The seed task's raw request text (the meaning path embeds it cleaned). */
  requestText: string;
  /** The seed conversation's live subject (the meaning path's SUBJECT text). */
  title: string | null;
  recap: string | null;
  messageTerms: string[];
  subjectTerms: string[];
}

/** A bus-mail task is mail, not a person's request: it never runs the
 *  MESSAGE search (2026-12-16), in the meaning path or the word path. */
function isBusMailSeed(seed: RelatedSeed): boolean {
  return seed.requestText.startsWith('Message bus-');
}

/** Step 1: the task's own row (tenant must be operator), its conversation,
 *  and that conversation's live title/recap -> query terms. Null on any
 *  miss/unreadable ledger/member tenant. */
function readRelatedSeed(ledgerPath: string, taskId: string): RelatedSeed | null {
  let ledger: Database.Database;
  try {
    ledger = openSqliteDb(ledgerPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    logger.warn('recall-store', 'related: ledger unreadable', { error: (err as Error).message });
    return null;
  }
  try {
    ledger.pragma('busy_timeout = 3000');
    const task = ledger
      .prepare(
        `SELECT t.request_text, t.conversation_id, tn.role
           FROM tasks t JOIN tenants tn ON tn.tenant_id = t.tenant_id
          WHERE t.task_id = ?`
      )
      .get(taskId) as { request_text: string | null; conversation_id: string | null; role: string | null } | undefined;
    if (!task || task.role !== 'operator') return null;
    const conversationId =
      typeof task.conversation_id === 'string' && task.conversation_id !== '' ? task.conversation_id : taskId;
    const meta = ledger
      .prepare('SELECT title, recap FROM conversation_meta WHERE conversation_id = ?')
      .get(conversationId) as { title: string | null; recap: string | null } | undefined;
    const requestText = task.request_text ?? '';
    return {
      conversationId,
      requestText,
      title: meta?.title ?? null,
      recap: meta?.recap ?? null,
      messageTerms: relatedMessageTerms(requestText),
      subjectTerms: relatedSubjectTerms(meta?.title ?? null, meta?.recap ?? null),
    };
  } catch (err) {
    logger.warn('recall-store', 'related: ledger read failed', { error: (err as Error).message });
    return null;
  } finally {
    ledger.close();
  }
}

/** One raw word candidate of a related query. */
interface RelatedWordHit {
  id: string;
  /** bm25 as returned: negative, lower is better. */
  score: number;
  title: string | null;
  recap: string | null;
  /** how many of THIS query's terms appear in the live title+recap */
  n: number;
}

/** The raw word side of one related query: OR-query the inbox docs with THIS
 *  query's terms, group by conversation (best bm25), drop the seed's own
 *  conversation / skill-source roots / bus mail, and count the shared
 *  title+recap terms. NO score cut and NO shared-term cut - the word-only path
 *  applies those itself, and the combined search needs every candidate's
 *  ratio (2026-12-16). */
function searchRelatedWordHits(
  db: Database.Database,
  ledger: Database.Database,
  seed: RelatedSeed,
  terms: string[],
  rowLimit: number
): RelatedWordHit[] {
  if (terms.length === 0) return [];
  const ftsQuery = terms.map((t) => `"${t}"`).join(' OR ');

  let rows: Array<{ ref_json: string; score: number }>;
  try {
    rows = db
      .prepare(
        `SELECT d.ref_json AS ref_json, bm25(docs_fts, 0, 6.0, 1.0) AS score
           FROM docs_fts JOIN docs d ON d.doc_id = docs_fts.doc_id
          WHERE docs_fts MATCH ? AND d.source = 'inbox'
          ORDER BY score LIMIT ?`
      )
      .all(ftsQuery, Math.max(1, Math.trunc(rowLimit))) as Array<{ ref_json: string; score: number }>;
  } catch (err) {
    logger.warn('recall-store', 'related: search failed', { error: (err as Error).message });
    return [];
  }

  const bestByConversation = new Map<string, number>();
  for (const row of rows) {
    let ref: Record<string, unknown>;
    try {
      ref = JSON.parse(row.ref_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    const conv = typeof ref.conversation_id === 'string' ? ref.conversation_id : '';
    if (conv === '' || conv === seed.conversationId) continue;
    const prev = bestByConversation.get(conv);
    if (prev === undefined || row.score < prev) bestByConversation.set(conv, row.score);
  }
  if (bestByConversation.size === 0) return [];

  const rootStmt = ledger.prepare('SELECT source, request_text FROM tasks WHERE task_id = ?');
  const metaStmt = ledger.prepare('SELECT title, recap FROM conversation_meta WHERE conversation_id = ?');
  const hits: RelatedWordHit[] = [];
  for (const [conv, score] of bestByConversation) {
    const root = rootStmt.get(conv) as { source: string | null; request_text: string | null } | undefined;
    if (root && root.source === 'skill') continue;
    if (root && (root.request_text ?? '').startsWith('Message bus-')) continue;
    const meta = metaStmt.get(conv) as { title: string | null; recap: string | null } | undefined;
    const title = meta?.title ?? null;
    const recap = meta?.recap ?? null;
    const hay = new Set(relatedTokens(`${title ?? ''} ${recap ?? ''}`));
    hits.push({ id: conv, score, title, recap, n: terms.filter((t) => hay.has(t)).length });
  }
  return hits;
}

/** The word-only path: the raw hits cut to conversations whose live
 *  title+recap share >= 2 of THIS query's terms, then cut at 55% of THIS
 *  query's best kept score (bm25 is negative: compare absolute values). The
 *  message and subject queries run this separately and never compare scores
 *  with each other. */
function searchRelatedQuery(
  db: Database.Database,
  ledger: Database.Database,
  seed: RelatedSeed,
  terms: string[],
  matched: 'message' | 'subject'
): Array<{ id: string; score: number; title: string | null; recap: string | null; matched: 'message' | 'subject' }> {
  const kept = searchRelatedWordHits(db, ledger, seed, terms, 200)
    .filter((h) => h.n >= 2)
    .sort((a, b) => a.score - b.score);
  if (kept.length === 0) return [];

  const bestKeptAbs = Math.max(...kept.map((k) => Math.abs(k.score)));
  const threshold = bestKeptAbs * 0.55;
  return kept
    .filter((k) => Math.abs(k.score) >= threshold)
    .map((k) => ({ id: k.id, score: k.score, title: k.title, recap: k.recap, matched }));
}

/** Steps 4-7 over the two queries: up to 3 from MESSAGE (best first), then up
 *  to 3 from SUBJECT that are not already listed, cut at `limit`; title,
 *  recap and last_at are read live from the ledger for the survivors. */
function queryRelatedConversations(
  db: Database.Database,
  ledgerPath: string,
  seed: RelatedSeed,
  limit: number
): RelatedConversation[] {
  // Bus mail never runs the MESSAGE query (2026-12-16) - the same rule the
  // meaning path applies.
  const messageTerms = isBusMailSeed(seed) ? [] : seed.messageTerms;
  if (messageTerms.length === 0 && seed.subjectTerms.length === 0) return [];

  let ledger: Database.Database;
  try {
    ledger = openSqliteDb(ledgerPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    logger.warn('recall-store', 'related: ledger unreadable', { error: (err as Error).message });
    return [];
  }
  try {
    ledger.pragma('busy_timeout = 3000');
    // A vague message (fewer than 3 distinct terms) lists no MESSAGE result,
    // in either path (2026-12-16).
    const message = messageTerms.length < RELATED_VAGUE_MIN_TERMS
      ? []
      : searchRelatedQuery(db, ledger, seed, messageTerms, 'message').slice(0, 3);
    const listed = new Set(message.map((m) => m.id));
    const subject = searchRelatedQuery(db, ledger, seed, seed.subjectTerms, 'subject')
      .filter((s) => !listed.has(s.id))
      .slice(0, 3);

    const lastStmt = ledger.prepare('SELECT MAX(created_at) AS t FROM tasks WHERE conversation_id = ?');
    const max = Math.max(0, Math.trunc(limit));
    return [...message, ...subject].slice(0, max).map((k) => {
      const last = lastStmt.get(k.id) as { t: string | null } | undefined;
      return { conversation_id: k.id, title: k.title, recap: k.recap, last_at: last?.t ?? null, matched: k.matched };
    });
  } catch (err) {
    logger.warn('recall-store', 'related: ledger read failed', { error: (err as Error).message });
    return [];
  } finally {
    ledger.close();
  }
}

/** Optional dependencies of relatedConversations: `embedder` UNDEFINED means
 *  load it (the CLI --related path), an explicit null means never load (tests,
 *  the bot). `refresh` false skips this call's inbox index refresh and
 *  meaning-vector refresh (the standing --serve-related helper refreshes at
 *  most once a minute); every other caller leaves it out and refreshes. */
export interface RelatedConversationDeps {
  embedder?: MeaningEmbedder | null;
  refresh?: boolean;
}

/** A skill-started or bus-mail conversation is never a related suggestion -
 *  the word path's exclusions, applied to meaning candidates too. The root
 *  task is looked up by task_id = conversation id, exactly as
 *  searchRelatedQuery does. */
function meaningCandidateExcluded(rootStmt: Database.Statement, conversationId: string): boolean {
  const root = rootStmt.get(conversationId) as { source: string | null; request_text: string | null } | undefined;
  if (!root) return false;
  if (root.source === 'skill') return true;
  return (root.request_text ?? '').startsWith('Message bus-');
}

// The combined related search's keep rules, measured 16 Dec 2026 on the
// pre-registered 10-conversation set (08-verify-part2-REPORT.md beside the
// brief): 9 of 10 found, with few unrelated items.
const RELATED_MEANING_STRONG = 0.45;
const RELATED_MEANING_WITH_WORDS = 0.37;
const RELATED_MEANING_WEAK_WITH_WORDS = 0.26;
const RELATED_WORD_RATIO = 0.6;
const RELATED_SHARED_TERMS = 2;
const RELATED_VAGUE_MIN_TERMS = 3;
const RELATED_VAGUE_ONE_MEANING = 0.5;
const RELATED_SUBJECT_MEANING = 0.6;
const RELATED_WORD_ROW_LIMIT = 400;

/** The combined keep rule (2026-12-16): MESSAGE at m >= 0.45, or m >= 0.37
 *  with word support (r >= 0.6), or m >= 0.26 with two shared title+recap
 *  terms and word support; SUBJECT at m >= 0.60 with two shared terms. */
function keepsRelated(m: number, n: number, r: number, matched: 'message' | 'subject'): boolean {
  if (matched === 'subject') return m >= RELATED_SUBJECT_MEANING && n >= RELATED_SHARED_TERMS;
  return (
    m >= RELATED_MEANING_STRONG ||
    (m >= RELATED_MEANING_WITH_WORDS && r >= RELATED_WORD_RATIO) ||
    (m >= RELATED_MEANING_WEAK_WITH_WORDS && n >= RELATED_SHARED_TERMS && r >= RELATED_WORD_RATIO)
  );
}

/** The combined path (2026-12-16): each query runs BOTH searches over the same
 *  candidates (the meaning score m, the shared title+recap term count n, and
 *  the word score r = best bm25 / best bm25 of the candidates with n >= 2, or
 *  of all when none has n >= 2, 0 without a word hit), keeps by the rules
 *  above, and takes up to 3 per query: MESSAGE first, then SUBJECT. A vague
 *  message lists no MESSAGE result below 3 distinct terms and needs m >= 0.50
 *  at exactly 3. Title, recap and last_at come live from the ledger. */
async function queryRelatedByMeaning(
  db: Database.Database,
  ledgerPath: string,
  seed: RelatedSeed,
  embedder: MeaningEmbedder,
  limit: number
): Promise<RelatedConversation[]> {
  let ledger: Database.Database;
  try {
    ledger = openSqliteDb(ledgerPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    logger.warn('recall-store', 'related: ledger unreadable', { error: (err as Error).message });
    return [];
  }
  try {
    ledger.pragma('busy_timeout = 3000');
    const rootStmt = ledger.prepare('SELECT source, request_text FROM tasks WHERE task_id = ?');
    const metaStmt = ledger.prepare('SELECT title, recap FROM conversation_meta WHERE conversation_id = ?');
    const lastStmt = ledger.prepare('SELECT MAX(created_at) AS t FROM tasks WHERE conversation_id = ?');
    const listed = new Set<string>([seed.conversationId]);

    const runQuery = async (
      text: string,
      terms: string[],
      matched: 'message' | 'subject'
    ): Promise<Array<{ id: string; score: number }>> => {
      if (text.trim() === '') return [];
      // Mask the WHOLE text, then cut to 600: a secret on the cut line was
      // half masked (2026-12-16).
      const input = (redactCredentials(text) as string).slice(0, 600);
      const matches = await searchByMeaning(db, embedder, input, { excludeConversation: seed.conversationId });
      if (matches.length === 0) return [];

      const words = searchRelatedWordHits(db, ledger, seed, terms, RELATED_WORD_ROW_LIMIT);
      const wordById = new Map(words.map((w) => [w.id, w]));
      const shared = words.filter((w) => w.n >= RELATED_SHARED_TERMS);
      const top =
        shared.length > 0
          ? Math.max(...shared.map((w) => Math.abs(w.score)))
          : Math.max(0, ...words.map((w) => Math.abs(w.score)));

      const out: Array<{ id: string; score: number }> = [];
      for (const match of matches) {
        // matches are best first; no rule keeps anything under the lowest one
        if (out.length >= 3 || match.score < RELATED_MEANING_WEAK_WITH_WORDS) break;
        if (listed.has(match.conversation_id)) continue;
        if (meaningCandidateExcluded(rootStmt, match.conversation_id)) continue;
        const word = wordById.get(match.conversation_id);
        const meta = metaStmt.get(match.conversation_id) as { title: string | null; recap: string | null } | undefined;
        const hay = new Set(relatedTokens(`${meta?.title ?? ''} ${meta?.recap ?? ''}`));
        const n = terms.filter((t) => hay.has(t)).length;
        const r = word !== undefined && top > 0 ? Math.abs(word.score) / top : 0;
        if (keepsRelated(match.score, n, r, matched)) out.push({ id: match.conversation_id, score: match.score });
      }
      return out;
    };

    const messageTerms = isBusMailSeed(seed) ? [] : seed.messageTerms;
    let message: Array<{ id: string; score: number }> = [];
    if (messageTerms.length >= RELATED_VAGUE_MIN_TERMS) {
      message = await runQuery(cleanRelatedRequest(seed.requestText), messageTerms, 'message');
      if (messageTerms.length === RELATED_VAGUE_MIN_TERMS) {
        message = message.filter((m) => m.score >= RELATED_VAGUE_ONE_MEANING);
      }
    }
    for (const m of message) listed.add(m.id);
    const subject = await runQuery(`${seed.title ?? ''}. ${seed.recap ?? ''}`.trim(), seed.subjectTerms, 'subject');

    const picked = [
      ...message.map((m) => ({ ...m, matched: 'message' as const })),
      ...subject.map((s) => ({ ...s, matched: 'subject' as const })),
    ];
    const max = Math.max(0, Math.trunc(limit));
    return picked.slice(0, max).map((p) => {
      const meta = metaStmt.get(p.id) as { title: string | null; recap: string | null } | undefined;
      const last = lastStmt.get(p.id) as { t: string | null } | undefined;
      return {
        conversation_id: p.id,
        title: meta?.title ?? null,
        recap: meta?.recap ?? null,
        last_at: last?.t ?? null,
        matched: p.matched,
      };
    });
  } finally {
    // No catch here on purpose: an embedder failure must reach
    // relatedConversations and fall back to the word search, never read as
    // "no related conversations".
    ledger.close();
  }
}

/** Conversations related to one task (`pa recall --related <task_id>`): the
 *  task's message and its conversation's subject become TWO independent
 *  queries, each scored on its own; the best of each wins. With an embedder
 *  and stored vectors the queries run by MEANING (2026-12-16); without one,
 *  without vectors, or when anything in the meaning path throws, the present
 *  word search runs instead. Refreshes only the inbox source first,
 *  busy-tolerantly (a locked index still answers from the existing one). A
 *  member task, a missing task, or no usable terms -> []. */
export async function relatedConversations(
  dbPath: string,
  sources: RecallSources,
  taskId: string,
  limit = 6,
  deps?: RelatedConversationDeps
): Promise<RelatedConversation[]> {
  if (!sources.inbox) return [];
  const ledgerPath = resolvePath(sources.inbox.ledgerPath);
  const seed = readRelatedSeed(ledgerPath, taskId);
  if (!seed) return [];

  const db = openStore(dbPath);
  try {
    // refresh:false (the standing --serve-related helper, at most once a
    // minute) skips both writes below; every other caller refreshes.
    const doRefresh = deps?.refresh !== false;
    // The embedder loads in parallel with the inbox refresh (a no-op promise
    // when the caller pinned one, so tests never touch the model).
    const embedderPromise =
      deps !== undefined && 'embedder' in deps ? Promise.resolve(deps.embedder ?? null) : loadMeaningEmbedder();
    const refresh = doRefresh
      ? tolerateRefreshFailure('inbox refresh', () =>
          indexInboxSource(db, prepareUpsertStmts(db), { ledgerPath })
        )
      : null;
    const embedder = await embedderPromise;
    if (refresh) await refresh;

    if (embedder) {
      try {
        ensureMeaningSchema(db);
        const hasVectors = db.prepare('SELECT 1 FROM inbox_vectors LIMIT 1').get() !== undefined;
        if (hasVectors) {
          if (doRefresh) await refreshMeaningVectors(db, ledgerPath, embedder, { maxTexts: 64, budgetMs: 1500 });
          return await queryRelatedByMeaning(db, ledgerPath, seed, embedder, limit);
        }
      } catch (err) {
        logger.warn('recall-store', 'related: meaning search failed; using the word search', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return queryRelatedConversations(db, ledgerPath, seed, limit);
  } finally {
    db.close();
  }
}

/**
 * Build/maintain the meaning vectors outside the query path, for the CLI's
 * `--setup-meaning` and `--reindex` only: opens the store, optionally runs the
 * inbox source refresh first, then refreshes vectors (no limits by default).
 * The maintenance job never calls this - `runRecallEngine('index')` stays
 * vector-free, so the 10-minute job never loads the model.
 */
export async function refreshMeaningIndex(
  embedder: MeaningEmbedder,
  sources: RecallSources,
  opts: { refreshInbox?: boolean; maxTexts?: number; budgetMs?: number } = {}
): Promise<{ embedded: number; remaining: number }> {
  if (!sources.inbox) return { embedded: 0, remaining: 0 };
  const ledgerPath = resolvePath(sources.inbox.ledgerPath);
  const db = openStore(join(paHome(), 'recall.sqlite'));
  try {
    if (opts.refreshInbox) await indexInboxSource(db, prepareUpsertStmts(db), { ledgerPath });
    return await refreshMeaningVectors(db, ledgerPath, embedder, {
      maxTexts: opts.maxTexts ?? Infinity,
      budgetMs: opts.budgetMs ?? Infinity,
    });
  } finally {
    db.close();
  }
}
