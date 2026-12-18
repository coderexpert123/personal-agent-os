/**
 * recall-meaning.ts - meaning search over the recall index (2026-12-16).
 *
 * The word search (recall-store.ts) misses a conversation when the subject
 * changes or the question is asked in other words. This module adds a small
 * local embedding layer on top of the SAME `recall.sqlite`:
 *
 *   - the model library (@huggingface/transformers, 480 MB) and the quantized
 *     all-MiniLM-L6-v2 ONNX model live OUTSIDE the product, under
 *     `<PA_HOME>/meaning-search/` (`pa recall --setup-meaning` installs them);
 *     pa/package.json is unchanged and nothing here is imported at startup.
 *   - `inbox_vectors` keeps one 384-number vector per operator conversation
 *     subject (`t:<conversation_id>`) and per task request (`b:<task_id>`).
 *     It is created by THIS module with IF NOT EXISTS and is deliberately NOT
 *     part of recall-store's SCHEMA_SQL: RECALL_SCHEMA_VERSION stays 1 and a
 *     `--rebuild` keeps the vectors.
 *   - only operator tenants are stored (the same tenants join as the inbox
 *     source); skill-started conversations and bus mail ARE stored - the
 *     exclusions belong to the query side.
 *
 * Nothing here runs unless a caller loads the embedder and asks: the index
 * job and the long-running bot never reach this module's model path.
 */
import type Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { paHome } from '../paths.js';
import { logger } from './log.js';
import { redactCredentials } from './redact.js';
import { openSqliteDb } from './sqlite-driver.js';
import { cleanRelatedRequest } from './recall-store.js';

export interface MeaningEmbedder {
  /** One normalized 384-number vector per input text. */
  embed(texts: string[]): Promise<Float32Array[]>;
}

const EMBED_DIM = 384;
const MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
const LIBRARY = '@huggingface/transformers';
const LIBRARY_VERSION = '4.3.2';
/** Bounded batch handed to the model: the reference measured 32 comfortably,
 *  16 keeps one batch short on a busy machine. */
const EMBED_BATCH = 16;

/** Test/measurement seam (the __recallDiagnostics precedent): how many times
 *  the loader was called in this process. The meaning wiring test asserts the
 *  index op leaves it at zero. */
export const __meaningDiagnostics = { loadCalls: 0 };

interface FeatureExtractor {
  (texts: string[], opts: { pooling: 'mean'; normalize: boolean }): Promise<{
    data: Float32Array;
    dims: number[];
  }>;
}

interface TransformersModule {
  env: { cacheDir?: string; allowRemoteModels?: boolean };
  pipeline: (task: string, model: string, opts: Record<string, unknown>) => Promise<FeatureExtractor>;
}

/** `<PA_HOME>/meaning-search/` - the optional install, outside the product. */
function meaningSearchDir(): string {
  return join(paHome(), 'meaning-search');
}

function disabledByEnv(): boolean {
  return process.env.PA_RECALL_MEANING === '0';
}

function requireLibrary(dir: string): TransformersModule {
  const req = createRequire(join(dir, 'package.json'));
  return req(LIBRARY) as TransformersModule;
}

function libraryInstalled(dir: string): boolean {
  try {
    createRequire(join(dir, 'package.json')).resolve(LIBRARY);
    return true;
  } catch {
    return false;
  }
}

async function buildEmbedder(dir: string, allowRemoteModels: boolean): Promise<MeaningEmbedder> {
  const lib = requireLibrary(dir);
  lib.env.cacheDir = join(dir, 'models');
  lib.env.allowRemoteModels = allowRemoteModels;
  const extractor = await lib.pipeline('feature-extraction', MODEL_ID, { dtype: 'q8', device: 'cpu' });
  return {
    async embed(texts: string[]): Promise<Float32Array[]> {
      if (texts.length === 0) return [];
      const out = await extractor(texts, { pooling: 'mean', normalize: true });
      const data = out.data;
      const dims = out.dims;
      const dim = dims[dims.length - 1] ?? EMBED_DIM;
      if (dim !== EMBED_DIM || data.length !== texts.length * EMBED_DIM) {
        throw new Error(`embedder returned ${data.length} numbers for ${texts.length} text(s), dim ${dim}`);
      }
      const vectors: Float32Array[] = [];
      for (let i = 0; i < texts.length; i++) {
        vectors.push(data.slice(i * EMBED_DIM, (i + 1) * EMBED_DIM) as Float32Array);
      }
      return vectors;
    },
  };
}

/**
 * Loads the meaning embedder, or null. Null (never a throw) when the model is
 * not installed, disabled by PA_RECALL_MEANING=0, or the library/model fails
 * to load - meaning search is an optional layer over the word search. A
 * missing install is the normal case and logs nothing; a real failure logs at
 * most one info line.
 */
export async function loadMeaningEmbedder(): Promise<MeaningEmbedder | null> {
  __meaningDiagnostics.loadCalls++;
  if (disabledByEnv()) return null;
  const dir = meaningSearchDir();
  if (!existsSync(join(dir, 'package.json')) || !libraryInstalled(dir)) return null;
  try {
    return await buildEmbedder(dir, false);
  } catch (err) {
    logger.info('recall-meaning', 'meaning search unavailable; using the word search', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export type SetupMeaningResult = { ok: true; installed: boolean } | { ok: false; error: string };

/**
 * `pa recall --setup-meaning`: create `<PA_HOME>/meaning-search/` with a
 * minimal private package.json, npm-install the model library when it is
 * missing, then load once with remote models allowed so the ONNX model is
 * downloaded. Returns ok, or the error text.
 */
export async function setupMeaningSearch(): Promise<SetupMeaningResult> {
  const dir = meaningSearchDir();
  try {
    mkdirSync(dir, { recursive: true });
    const pkgPath = join(dir, 'package.json');
    if (!existsSync(pkgPath)) {
      writeFileSync(pkgPath, JSON.stringify({ name: 'pa-meaning-search', private: true, version: '0.0.0' }, null, 2) + '\n');
    }
  } catch (err) {
    return { ok: false, error: `cannot create ${dir}: ${err instanceof Error ? err.message : String(err)}` };
  }

  let installed = false;
  if (!libraryInstalled(dir)) {
    // npm is npm.cmd on Windows: shell true resolves it; the arguments are
    // fixed here, never caller text.
    const npm = spawnSync('npm', ['install', `${LIBRARY}@${LIBRARY_VERSION}`, '--no-audit', '--no-fund'], {
      cwd: dir,
      shell: true,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15 * 60_000,
    });
    if (npm.status !== 0) {
      const detail = `${npm.stderr ?? ''}${npm.stdout ?? ''}`.trim().split(/\r?\n/).slice(-5).join(' | ');
      return { ok: false, error: `npm install failed (${npm.status ?? npm.error?.message ?? 'unknown'}): ${detail}` };
    }
    installed = true;
  }

  try {
    await buildEmbedder(dir, true); // downloads the model once
    return { ok: true, installed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// The vector store (same recall.sqlite, NOT part of SCHEMA_SQL)
// ---------------------------------------------------------------------------

const VECTORS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS inbox_vectors (
  key             TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  kind            TEXT NOT NULL,
  sha             TEXT NOT NULL,
  vec             BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_vectors_conversation ON inbox_vectors(conversation_id);
`;

/** Creates the vectors table if it is missing. Always idempotent, always its
 *  own statement - the table survives a `--rebuild` because it is not in
 *  recall-store's SCHEMA_SQL. */
export function ensureMeaningSchema(db: Database.Database): void {
  db.exec(VECTORS_SCHEMA_SQL);
}

function vectorToBlob(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

function blobToVector(b: Buffer): Float32Array {
  // slice() copies into a fresh ArrayBuffer, so the view is 4-byte aligned
  // whatever byteOffset SQLite handed back.
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

interface MeaningRow {
  key: string;
  conversationId: string;
  kind: 't' | 'b';
  text: string;
  /** Sort key for "newest first": the row's updated_at (ISO). */
  newest: string;
}

interface LedgerMeaningRow {
  task_id: string;
  conversation_id: string | null;
  request_text: string | null;
  created_at: string | null;
  updated_at: string | null;
  title: string | null;
  recap: string | null;
}

/**
 * Every text worth a vector, newest first, from the voice-inbox ledger - the
 * same rows and the same operator-tenant join as the inbox recall source
 * (finished tasks of operator tenants; a conversation is self-rooted when its
 * conversation_id is empty).
 *
 *   t:<conversation_id>  "<title>. <recap>"       (one per conversation)
 *   b:<task_id>          cleaned request, <= 600 chars, only when > 15 chars
 */
function readMeaningRows(ledgerPath: string): MeaningRow[] {
  const ledger = openSqliteDb(ledgerPath, { readonly: true, fileMustExist: true });
  try {
    ledger.pragma('busy_timeout = 3000');
    const rows = ledger
      .prepare(
        `SELECT t.task_id, t.conversation_id, t.request_text, t.created_at, t.updated_at,
                cm.title, cm.recap
           FROM tasks t
           JOIN tenants tn ON tn.tenant_id = t.tenant_id
           LEFT JOIN conversation_meta cm ON cm.conversation_id = t.conversation_id
          WHERE t.state IN ('done', 'failed')
            AND tn.role = 'operator'
          ORDER BY t.updated_at DESC, t.task_id DESC`
      )
      .all() as LedgerMeaningRow[];

    const out: MeaningRow[] = [];
    const seenConversations = new Set<string>();
    for (const row of rows) {
      const conversationId =
        row.conversation_id && row.conversation_id !== '' ? row.conversation_id : row.task_id;
      const newest = row.updated_at ?? row.created_at ?? '';
      if (!seenConversations.has(conversationId)) {
        seenConversations.add(conversationId);
        const subject = `${row.title ?? ''}. ${row.recap ?? ''}`.trim();
        if (subject.length > 1) {
          out.push({ key: `t:${conversationId}`, conversationId, kind: 't', text: subject, newest });
        }
      }
      // Mask the WHOLE cleaned request, then cut to 600: a secret on the cut
      // line was half masked (2026-12-16).
      const cleaned = (redactCredentials(cleanRelatedRequest(row.request_text ?? '')) as string).slice(0, 600);
      if (cleaned.length > 15) {
        out.push({ key: `b:${row.task_id}`, conversationId, kind: 'b', text: cleaned, newest });
      }
    }
    return out;
  } finally {
    ledger.close();
  }
}

function isLocked(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  if (e && typeof e.code === 'string' && e.code.startsWith('SQLITE_BUSY')) return true;
  return e !== null && typeof e.message === 'string' && /database is locked/i.test(e.message);
}

export interface RefreshMeaningOptions {
  maxTexts: number;
  budgetMs: number;
}

/**
 * Brings `inbox_vectors` up to date: texts whose sha256 (of the REDACTED text)
 * is missing or changed are embedded newest first, in batches of at most 16,
 * stopping at maxTexts or budgetMs; each batch is its own short IMMEDIATE
 * transaction. Vectors whose task or conversation no longer exists (or is no
 * longer an operator one) are deleted first. A locked database is tolerated:
 * whatever is already there is used, never an error.
 */
export async function refreshMeaningVectors(
  db: Database.Database,
  ledgerPath: string,
  embedder: MeaningEmbedder,
  opts: RefreshMeaningOptions
): Promise<{ embedded: number; remaining: number }> {
  ensureMeaningSchema(db);

  let rows: MeaningRow[];
  try {
    rows = readMeaningRows(ledgerPath);
  } catch (err) {
    logger.warn('recall-meaning', 'meaning refresh: ledger unreadable', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { embedded: 0, remaining: 0 };
  }

  const desired = rows.map((r) => {
    const text = redactCredentials(r.text) as string;
    return { ...r, text, sha: sha256Hex(text) };
  });

  let existing = new Map<string, string>();
  try {
    for (const row of db.prepare('SELECT key, sha FROM inbox_vectors').all() as Array<{ key: string; sha: string }>) {
      existing.set(row.key, row.sha);
    }
  } catch (err) {
    if (!isLocked(err)) throw err;
    existing = new Map(); // locked read: embed what we can, write what we can
  }

  const desiredKeys = new Set(desired.map((d) => d.key));
  const staleKeys = [...existing.keys()].filter((k) => !desiredKeys.has(k));
  if (staleKeys.length > 0) {
    try {
      const del = db.prepare('DELETE FROM inbox_vectors WHERE key = ?');
      db.transaction(() => {
        for (const key of staleKeys) del.run(key);
      }).immediate();
    } catch (err) {
      if (!isLocked(err)) throw err; // locked: the stale rows wait for the next pass
    }
  }

  const pending = desired.filter((d) => existing.get(d.key) !== d.sha);
  const startedAt = Date.now();
  let embedded = 0;
  const upsert = db.prepare(
    `INSERT INTO inbox_vectors (key, conversation_id, kind, sha, vec)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       conversation_id = excluded.conversation_id,
       kind = excluded.kind,
       sha = excluded.sha,
       vec = excluded.vec`
  );

  while (embedded < pending.length) {
    if (embedded >= opts.maxTexts) break;
    if (Date.now() - startedAt >= opts.budgetMs) break;
    const size = Math.min(EMBED_BATCH, opts.maxTexts - embedded, pending.length - embedded);
    const batch = pending.slice(embedded, embedded + size);
    const vectors = await embedder.embed(batch.map((b) => b.text)); // a failure propagates: callers fall back
    if (vectors.length !== batch.length) throw new Error(`embedder returned ${vectors.length} vector(s) for ${batch.length} text(s)`);
    try {
      db.transaction(() => {
        for (let i = 0; i < batch.length; i++) {
          upsert.run(batch[i].key, batch[i].conversationId, batch[i].kind, batch[i].sha, vectorToBlob(vectors[i]));
        }
      }).immediate();
    } catch (err) {
      if (!isLocked(err)) throw err;
      break; // locked: keep what was written, the rest waits
    }
    embedded += batch.length;
  }

  return { embedded, remaining: pending.length - embedded };
}

export interface MeaningMatch {
  conversation_id: string;
  score: number;
}

/**
 * Cosine search over every stored vector (one query), grouped per
 * conversation: T = the subject vector, R = the best request vector;
 * score = max(T, 0.5*T + 0.5*R), and a conversation with no subject vector
 * scores 0.5*R. Best first.
 */
export async function searchByMeaning(
  db: Database.Database,
  embedder: MeaningEmbedder,
  text: string,
  opts: { excludeConversation?: string } = {}
): Promise<MeaningMatch[]> {
  ensureMeaningSchema(db);
  const input = (text ?? '').slice(0, 600).trim();
  if (input === '') return [];
  const rows = db.prepare('SELECT conversation_id, kind, vec FROM inbox_vectors').all() as Array<{
    conversation_id: string;
    kind: string;
    vec: Buffer;
  }>;
  if (rows.length === 0) return [];

  const [query] = await embedder.embed([input]);
  if (!query) return [];

  const T = new Map<string, number>();
  const R = new Map<string, number>();
  for (const row of rows) {
    if (opts.excludeConversation !== undefined && row.conversation_id === opts.excludeConversation) continue;
    const vec = blobToVector(row.vec);
    if (vec.length !== query.length) continue;
    let dot = 0;
    for (let k = 0; k < vec.length; k++) dot += query[k] * vec[k];
    const target = row.kind === 't' ? T : R;
    const prev = target.get(row.conversation_id);
    if (prev === undefined || dot > prev) target.set(row.conversation_id, dot);
  }

  const ids = new Set<string>([...T.keys(), ...R.keys()]);
  const out: MeaningMatch[] = [];
  for (const id of ids) {
    const t = T.get(id);
    const r = R.get(id);
    const score = t === undefined ? 0.5 * (r ?? 0) : Math.max(t, 0.5 * t + 0.5 * (r ?? 0));
    out.push({ conversation_id: id, score });
  }
  out.sort((a, b) => b.score - a.score || a.conversation_id.localeCompare(b.conversation_id));
  return out;
}
