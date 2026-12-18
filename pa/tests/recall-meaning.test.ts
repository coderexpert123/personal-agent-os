/**
 * recall-meaning.test.ts - meaning search over the recall index.
 *
 * The word search finds 1 of 4 conversations when the subject changes and 6 of
 * 10 questions asked in other words (operator measurement, 16 Dec 2026). These
 * tests pin the meaning layer end to end over a REAL temp voice-inbox ledger
 * and a REAL temp recall.sqlite, with a FAKE deterministic embedder (words map
 * to fixed concept axes, 384 long, normalized):
 *   1. a message sharing no word but the same concept finds the conversation
 *      as a 'message' match; with embedder null it is not found at all;
 *   2. a subject-only match is 'subject', and nothing comes back under the
 *      cut-offs;
 *   3. a member tenant's task is never stored or returned, and a secret-shaped
 *      string never reaches embed() (the fake records every text it receives);
 *   4. a changed recap is embedded again, an unchanged one is not, maxTexts is
 *      respected with newest first, and a deleted task's vector goes away;
 *   5. an embedder that throws falls back to the word search result;
 *   6. a "Message bus-" seed produces no 'message' match in either path;
 *   7. runRecallEngine('index') never calls the loader, and the query result
 *      carries `conversations` only when an embedder is handed in;
 *   8. one real-model test, skipped when <real home>/.pa/meaning-search is
 *      missing.
 *
 * Red-first: written before recall-meaning.ts existed; the recorded failure
 * was tsc "Cannot find module '../src/lib/recall-meaning.js'".
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { resetRedactCache } from '../src/lib/redact.js';
import { queryRecall, relatedConversations, refreshMeaningIndex, type RecallSources } from '../src/lib/recall-store.js';
import {
  loadMeaningEmbedder,
  refreshMeaningVectors,
  __meaningDiagnostics,
  type MeaningEmbedder,
} from '../src/lib/recall-meaning.js';
import { runRecallEngine } from '../src/commands/recall.js';

let dir: string;
let savedMeaningEnv: string | undefined;

beforeEach(async () => {
  dir = await createTempPaHome();
  savedMeaningEnv = process.env.PA_RECALL_MEANING;
  delete process.env.PA_RECALL_MEANING;
  resetRedactCache();
});

afterEach(async () => {
  if (savedMeaningEnv === undefined) delete process.env.PA_RECALL_MEANING;
  else process.env.PA_RECALL_MEANING = savedMeaningEnv;
  resetRedactCache();
  await cleanup(dir);
});

// --- fixtures ---------------------------------------------------------------

const OP = 't-op';
const MEMBER = 't-mem';

function ledgerPath(): string {
  return join(dir, 'voice-inbox', 'ledger.sqlite');
}

function dbPath(): string {
  return join(dir, 'recall.sqlite');
}

function emptySources(): RecallSources {
  return { conversation: null, traces: null, topicBrains: null, kb: null, reviewDigest: null, decisions: null, profile: null };
}

function inboxSources(): RecallSources {
  return { ...emptySources(), inbox: { ledgerPath: ledgerPath() } };
}

interface TaskSeed {
  id: string;
  tenant?: string;
  conversation: string;
  state?: string;
  source?: string;
  request: string;
  summary?: string | null;
  created?: string;
  updated?: string;
}

interface MetaSeed {
  conversation: string;
  tenant?: string;
  title?: string | null;
  recap?: string | null;
}

const T0 = '2026-12-15T09:00:00.000Z';

function createLedgerSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT);
    CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'text',
      request_text TEXT NOT NULL,
      state TEXT NOT NULL,
      routed_to TEXT,
      result_summary TEXT,
      result_short TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      conversation_id TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE conversation_meta (
      conversation_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      title TEXT,
      recap TEXT,
      updated_at TEXT NOT NULL
    );
  `);
}

function insertTask(db: Database.Database, t: TaskSeed): void {
  db.prepare(
    `INSERT INTO tasks (task_id, tenant_id, source, request_text, state, routed_to,
       result_summary, result_short, created_at, updated_at, conversation_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    t.id,
    t.tenant ?? OP,
    t.source ?? 'text',
    t.request,
    t.state ?? 'done',
    null,
    t.summary ?? null,
    null,
    t.created ?? '2026-12-15T08:00:00.000Z',
    t.updated ?? T0,
    t.conversation
  );
}

function insertMeta(db: Database.Database, m: MetaSeed): void {
  db.prepare(
    `INSERT INTO conversation_meta (conversation_id, tenant_id, title, recap, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(m.conversation, m.tenant ?? OP, m.title ?? null, m.recap ?? null, T0);
}

function seed(tasks: TaskSeed[], metas: MetaSeed[]): void {
  mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
  const db = new Database(ledgerPath());
  try {
    createLedgerSchema(db);
    const tenants = db.prepare('INSERT OR IGNORE INTO tenants (tenant_id, role) VALUES (?, ?)');
    tenants.run(OP, 'operator');
    tenants.run(MEMBER, 'member');
    for (const m of metas) insertMeta(db, m);
    for (const t of tasks) insertTask(db, t);
  } finally {
    db.close();
  }
}

function updateMeta(conversation: string, recap: string): void {
  const db = new Database(ledgerPath());
  try {
    db.prepare('UPDATE conversation_meta SET recap = ? WHERE conversation_id = ?').run(recap, conversation);
  } finally {
    db.close();
  }
}

// --- the fake embedder ------------------------------------------------------

/** Words that mean the same thing share an axis: laptop/computer/pc are 0. */
const CONCEPT_AXIS: Record<string, number> = {
  laptop: 0, computer: 0, pc: 0,
  australia: 1, visa: 1, pr: 1, points: 1, test: 1,
  workout: 2, leg: 2, exercise: 2, gym: 2,
  garden: 3, plant: 3,
  invoice: 4, bank: 4,
  mail: 5, delivered: 5,
};

/** Marker words mapped to prepared unit vectors: the first marker found in a
 *  text wins, so a test can give a text an exact cosine score against another
 *  prepared vector (the dot product of unit vectors). */
type MarkerVectors = Record<string, Float32Array>;

/** A unit vector whose dot product with the base axis (e0) is `score`. */
function scoredVector(score: number): Float32Array {
  const v = new Float32Array(384);
  v[0] = score;
  v[1] = Math.sqrt(1 - score * score);
  return v;
}

function fakeVector(text: string, markers?: MarkerVectors): Float32Array {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (markers) {
    for (const tok of tokens) {
      const prepared = markers[tok];
      if (prepared) return prepared;
    }
  }
  const v = new Float32Array(384);
  for (const tok of tokens) {
    const axis = CONCEPT_AXIS[tok];
    if (axis !== undefined) v[axis] += 1;
  }
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm);
  if (norm === 0) v[383] = 1;
  else for (let i = 0; i < 384; i++) v[i] /= norm;
  return v;
}

/** Records every text handed to embed() into `seen`. */
function fakeEmbedder(seen?: string[], markers?: MarkerVectors): MeaningEmbedder {
  return {
    async embed(texts: string[]): Promise<Float32Array[]> {
      for (const t of texts) seen?.push(t);
      return texts.map((t) => fakeVector(t, markers));
    },
  };
}

const throwingEmbedder: MeaningEmbedder = {
  async embed(): Promise<Float32Array[]> {
    throw new Error('fake embedder failure');
  },
};

/** Builds the vectors the way the CLI's setup/reindex path does. */
async function buildVectors(embedder: MeaningEmbedder = fakeEmbedder()): Promise<void> {
  await refreshMeaningIndex(embedder, inboxSources());
}

// --- 1. a message match by meaning, and the proof it can fail ---------------

describe('meaning search: message', () => {
  it('finds a conversation sharing no word but the same concept; without an embedder it is not found', async () => {
    seed(
      [
        // 4 distinct terms: a vague message (fewer than 3) lists no message match.
        { id: 'vi-000000000001', conversation: 'vi-000000000001', request: 'my computer will not connect to the wifi printer' },
        { id: 'vi-000000000002', conversation: 'vi-000000000002', request: 'the hinge was loose', summary: 'tightened the hinge' },
      ],
      [{ conversation: 'vi-000000000002', title: 'Laptop repair', recap: 'fixed the hinge' }]
    );
    await buildVectors();

    const byMeaning = await relatedConversations(dbPath(), inboxSources(), 'vi-000000000001', 6, { embedder: fakeEmbedder() });
    assert.equal(byMeaning[0]?.conversation_id, 'vi-000000000002', `the laptop conversation must come first, got ${JSON.stringify(byMeaning)}`);
    assert.equal(byMeaning[0]?.matched, 'message', 'the seed message is what matched');

    const byWords = await relatedConversations(dbPath(), inboxSources(), 'vi-000000000001', 6, { embedder: null });
    assert.ok(
      !byWords.some((c) => c.conversation_id === 'vi-000000000002'),
      `the word search shares no word with it and must not find it, got ${JSON.stringify(byWords)}`
    );
  });
});

// --- 2. the subject match and the cut-offs -----------------------------------

describe('meaning search: subject and cut-offs', () => {
  it('returns a subject match as matched subject', async () => {
    seed(
      [
        { id: 'vi-000000000011', conversation: 'vi-000000000011', request: 'please reshuffle my leg day' },
        { id: 'vi-000000000012', conversation: 'vi-000000000012', request: 'nothing here', summary: 'nothing' },
      ],
      [
        { conversation: 'vi-000000000011', title: 'Australia PR points', recap: 'visa chances' },
        { conversation: 'vi-000000000012', title: 'Visa application', recap: 'points test for Australia' },
      ]
    );
    await buildVectors();

    const out = await relatedConversations(dbPath(), inboxSources(), 'vi-000000000011', 6, { embedder: fakeEmbedder() });
    const subject = out.find((c) => c.conversation_id === 'vi-000000000012');
    assert.ok(subject, `the same-subject conversation must be listed, got ${JSON.stringify(out)}`);
    assert.equal(subject.matched, 'subject', 'it comes from the subject query, not the message');
  });

  it('returns nothing when every score is under the cut-offs', async () => {
    seed(
      [
        { id: 'vi-000000000021', conversation: 'vi-000000000021', request: 'please continue' },
        { id: 'vi-000000000022', conversation: 'vi-000000000022', request: 'nothing here', summary: 'nothing' },
      ],
      [
        { conversation: 'vi-000000000021', title: 'Australia notes', recap: null },
        // Shares one of four axes with the subject: 0.5, under the 0.52 cut-off.
        { conversation: 'vi-000000000022', title: 'Australia garden workout invoice', recap: 'mixed' },
      ]
    );
    await buildVectors();

    const out = await relatedConversations(dbPath(), inboxSources(), 'vi-000000000021', 6, { embedder: fakeEmbedder() });
    assert.deepEqual(out, [], `nothing may pass the cut-offs, got ${JSON.stringify(out)}`);
  });
});

// --- 3. member exclusion and secret redaction --------------------------------

describe('meaning search: member tenant and secrets', () => {
  it('never stores or returns a member task, and never hands a secret to embed()', async () => {
    const seen: string[] = [];
    const secret = ['sk', 'abcdefghijklmnopqrstuvwx'].join('-');
    seed(
      [
        { id: 'vi-000000000031', conversation: 'vi-000000000031', request: `my computer token is ${secret}` },
        { id: 'vi-000000000032', tenant: MEMBER, conversation: 'vi-000000000032', request: 'computer help for the family' },
      ],
      [
        { conversation: 'vi-000000000031', title: 'Computer notes', recap: null },
        { conversation: 'vi-000000000032', tenant: MEMBER, title: 'Computer help', recap: null },
      ]
    );

    const db = new Database(dbPath());
    try {
      await refreshMeaningVectors(db, ledgerPath(), fakeEmbedder(seen), { maxTexts: 100, budgetMs: 60_000 });
      const keys = (db.prepare('SELECT key FROM inbox_vectors').all() as Array<{ key: string }>).map((r) => r.key);
      assert.ok(!keys.includes('b:vi-000000000032'), `a member task must never be stored, got ${JSON.stringify(keys)}`);
      assert.ok(!keys.includes('t:vi-000000000032'), 'a member conversation must never be stored');
      assert.ok(keys.includes('b:vi-000000000031'), 'the operator task is stored');
    } finally {
      db.close();
    }

    assert.ok(seen.length > 0, 'the fake embedder must have been called');
    assert.ok(seen.every((t) => !t.includes(secret)), `the raw secret reached embed(): ${JSON.stringify(seen)}`);
    assert.ok(seen.some((t) => t.includes('<redacted:token>')), 'the secret was redacted before embedding');

    const out = await relatedConversations(dbPath(), inboxSources(), 'vi-000000000031', 6, { embedder: fakeEmbedder() });
    assert.ok(!out.some((c) => c.conversation_id === 'vi-000000000032'), 'a member conversation is never returned');
  });
});

// --- 4. incremental refresh -------------------------------------------------

describe('meaning vectors: incremental refresh', () => {
  it('re-embeds only changed texts, honours maxTexts with newest first, and drops deleted tasks', async () => {
    seed(
      [
        { id: 'vi-000000000041', conversation: 'vi-000000000041', request: 'older task request text', created: '2026-12-14T08:00:00.000Z', updated: '2026-12-14T08:00:00.000Z' },
        { id: 'vi-000000000042', conversation: 'vi-000000000042', request: 'newer task request text', created: '2026-12-15T08:00:00.000Z', updated: '2026-12-15T08:00:00.000Z' },
      ],
      [
        { conversation: 'vi-000000000041', title: 'Older chat', recap: 'first recap' },
        { conversation: 'vi-000000000042', title: 'Newer chat', recap: 'second recap' },
      ]
    );

    const db = new Database(dbPath());
    try {
      const first = await refreshMeaningVectors(db, ledgerPath(), fakeEmbedder(), { maxTexts: 100, budgetMs: 60_000 });
      assert.equal(first.remaining, 0);
      assert.ok(first.embedded >= 4, `every text is embedded once, got ${first.embedded}`);

      const again = await refreshMeaningVectors(db, ledgerPath(), fakeEmbedder(), { maxTexts: 100, budgetMs: 60_000 });
      assert.equal(again.embedded, 0, 'an unchanged text is not embedded again');

      updateMeta('vi-000000000041', 'a changed recap');
      const changed = await refreshMeaningVectors(db, ledgerPath(), fakeEmbedder(), { maxTexts: 100, budgetMs: 60_000 });
      assert.equal(changed.embedded, 1, 'only the changed recap is embedded again');

      const ledger = new Database(ledgerPath());
      try {
        insertTask(ledger, { id: 'vi-000000000043', conversation: 'vi-000000000043', request: 'short one', created: '2026-12-16T08:00:00.000Z', updated: '2026-12-16T08:00:00.000Z' });
        insertMeta(ledger, { conversation: 'vi-000000000043', title: 'Third chat', recap: null });
        insertTask(ledger, { id: 'vi-000000000044', conversation: 'vi-000000000044', request: 'tiny', created: '2026-12-16T09:00:00.000Z', updated: '2026-12-16T09:00:00.000Z' });
        insertMeta(ledger, { conversation: 'vi-000000000044', title: 'Newest chat', recap: null });
      } finally {
        ledger.close();
      }

      const bounded = await refreshMeaningVectors(db, ledgerPath(), fakeEmbedder(), { maxTexts: 1, budgetMs: 60_000 });
      assert.equal(bounded.embedded, 1, 'maxTexts caps the batch');
      assert.equal(bounded.remaining, 1, 'the other new text stays pending');
      assert.ok(db.prepare("SELECT 1 FROM inbox_vectors WHERE key = 't:vi-000000000044'").get(), 'the newest text is embedded first');
      assert.equal(db.prepare("SELECT 1 FROM inbox_vectors WHERE key = 't:vi-000000000043'").get(), undefined);

      const del = new Database(ledgerPath());
      try {
        del.prepare("DELETE FROM tasks WHERE task_id = 'vi-000000000042'").run();
      } finally {
        del.close();
      }
      await refreshMeaningVectors(db, ledgerPath(), fakeEmbedder(), { maxTexts: 100, budgetMs: 60_000 });
      assert.equal(db.prepare("SELECT 1 FROM inbox_vectors WHERE key = 'b:vi-000000000042'").get(), undefined, 'a deleted task vector goes away');
      assert.equal(db.prepare("SELECT 1 FROM inbox_vectors WHERE key = 't:vi-000000000042'").get(), undefined, 'its conversation vector goes too');
    } finally {
      db.close();
    }
  });
});

// --- 5. an embedder failure falls back to the word search --------------------

describe('meaning search: failure fallback', () => {
  it('an embedder that throws falls back to the word search result', async () => {
    seed(
      [
        { id: 'vi-000000000051', conversation: 'vi-000000000051', request: 'Australia points test question' },
        { id: 'vi-000000000052', conversation: 'vi-000000000052', request: 'Australia points test follow-up' },
      ],
      [
        { conversation: 'vi-000000000051', title: 'Australia points test overview', recap: 'notes' },
        { conversation: 'vi-000000000052', title: 'Australia points test second', recap: 'notes' },
      ]
    );
    await buildVectors();

    // A row the vectors have not seen yet: the throwing embedder now fails
    // inside refreshMeaningVectors, the documented fallback path.
    const ledger = new Database(ledgerPath());
    try {
      insertTask(ledger, { id: 'vi-000000000053', conversation: 'vi-000000000053', request: 'garden notes for the weekend', created: '2026-12-16T10:00:00.000Z', updated: '2026-12-16T10:00:00.000Z' });
      insertMeta(ledger, { conversation: 'vi-000000000053', title: 'Garden notes', recap: null });
    } finally {
      ledger.close();
    }

    const byWords = await relatedConversations(dbPath(), inboxSources(), 'vi-000000000051', 6, { embedder: null });
    assert.ok(byWords.length > 0, 'the word search finds the twin first');

    const fellBack = await relatedConversations(dbPath(), inboxSources(), 'vi-000000000051', 6, { embedder: throwingEmbedder });
    assert.deepEqual(
      fellBack.map((c) => c.conversation_id),
      byWords.map((c) => c.conversation_id),
      'a throwing meaning path returns exactly the word search result'
    );
  });
});

// --- 6. bus-mail seeds never run the message search --------------------------

describe('meaning search: bus-mail seed', () => {
  it('produces no message match in either path, while a plain twin seed does', async () => {
    seed(
      [
        { id: 'vi-000000000061', conversation: 'vi-000000000061', request: 'Message bus- delivered mail points test' },
        { id: 'vi-000000000062', conversation: 'vi-000000000062', request: 'delivered mail points test follow-up', summary: 'points test mail' },
        { id: 'vi-000000000063', conversation: 'vi-000000000063', request: 'delivered mail points test' },
      ],
      [
        { conversation: 'vi-000000000061', title: null, recap: null },
        { conversation: 'vi-000000000062', title: 'Mail brief on the points test', recap: 'delivered mail' },
        { conversation: 'vi-000000000063', title: null, recap: null },
      ]
    );
    await buildVectors();

    for (const embedder of [fakeEmbedder(), null]) {
      const bus = await relatedConversations(dbPath(), inboxSources(), 'vi-000000000061', 6, { embedder });
      assert.ok(
        bus.every((c) => c.matched !== 'message'),
        `a bus-mail seed must produce no message match (embedder=${embedder ? 'fake' : 'null'}), got ${JSON.stringify(bus)}`
      );
      // The control: the same words without the prefix DO produce a message match.
      const plain = await relatedConversations(dbPath(), inboxSources(), 'vi-000000000063', 6, { embedder });
      assert.ok(
        plain.some((c) => c.conversation_id === 'vi-000000000062' && c.matched === 'message'),
        `the control seed must produce a message match (embedder=${embedder ? 'fake' : 'null'}), got ${JSON.stringify(plain)}`
      );
    }
  });
});

// --- 7. the loader is never reached by the index job; query carries it ------

describe('meaning wiring', () => {
  it('runRecallEngine(index) never calls the loader, and the query result carries conversations only with an embedder', async () => {
    seed(
      [{ id: 'vi-000000000071', conversation: 'vi-000000000071', request: 'computer notes' }],
      [{ conversation: 'vi-000000000071', title: 'Laptop repair', recap: 'fixed the hinge' }]
    );

    __meaningDiagnostics.loadCalls = 0;
    const indexed = await runRecallEngine('index');
    assert.equal(indexed.ok, true);
    assert.equal(__meaningDiagnostics.loadCalls, 0, 'the index op must never load the embedder');

    const fake = fakeEmbedder();
    await buildVectors(fake);

    const withEmbedder = await queryRecall(dbPath(), inboxSources(), { q: 'computer' }, 600_000, { meaningEmbedder: fake });
    assert.ok(Array.isArray(withEmbedder.conversations), 'the query result carries conversations when an embedder is handed in');
    assert.equal(withEmbedder.conversations?.[0]?.conversation_id, 'vi-000000000071');
    assert.equal(typeof withEmbedder.conversations?.[0]?.title, 'string');

    const withoutEmbedder = await queryRecall(dbPath(), inboxSources(), { q: 'computer' }, 600_000);
    assert.ok(!('conversations' in withoutEmbedder), 'no embedder, no conversations key');
  });
});

// --- 9. the combined word and meaning rules ---------------------------------

/** The base axis e0: a text containing `zqbase` is the query side of every
 *  exact score below, and each `zqNNN` marker is a unit vector at cosine 0.NNN
 *  from it. */
const MARKERS: MarkerVectors = {
  zqbase: scoredVector(1),
  zq010: scoredVector(0.1),
  zq030: scoredVector(0.3),
  zq042: scoredVector(0.42),
  zq047: scoredVector(0.47),
  zq055: scoredVector(0.55),
  zq065: scoredVector(0.65),
};

describe('meaning search: combined with the word search', () => {
  it('keeps a word-backed conversation at m 0.30 as message, and drops the same words at m 0.10', async () => {
    seed(
      [
        { id: 'vi-000000000101', conversation: 'vi-000000000101', request: 'zqbase workout garden alpha beta' },
        { id: 'vi-000000000102', conversation: 'vi-000000000102', request: 'neutral filler words' },
        { id: 'vi-000000000103', conversation: 'vi-000000000103', request: 'neutral filler words' },
      ],
      [
        { conversation: 'vi-000000000102', title: 'zq030 workout garden', recap: null },
        { conversation: 'vi-000000000103', title: 'zq010 workout garden', recap: null },
      ]
    );
    await buildVectors(fakeEmbedder(undefined, MARKERS));

    const out = await relatedConversations(dbPath(), inboxSources(), 'vi-000000000101', 6, {
      embedder: fakeEmbedder(undefined, MARKERS),
    });
    const ids = out.map((c) => c.conversation_id);
    assert.ok(ids.includes('vi-000000000102'), `m 0.30 with two shared words and a word hit must be listed, got ${JSON.stringify(out)}`);
    assert.equal(out.find((c) => c.conversation_id === 'vi-000000000102')?.matched, 'message');
    assert.ok(!ids.includes('vi-000000000103'), `m 0.10 must be dropped, got ${JSON.stringify(out)}`);
  });

  it('does not list a 0.42 meaning-only conversation, but lists a 0.47 one', async () => {
    seed(
      [
        { id: 'vi-000000000111', conversation: 'vi-000000000111', request: 'zqbase apple banana cherry delta' },
        { id: 'vi-000000000112', conversation: 'vi-000000000112', request: 'zzz yyy' },
        { id: 'vi-000000000113', conversation: 'vi-000000000113', request: 'zzz yyy' },
      ],
      [
        { conversation: 'vi-000000000112', title: 'zq042 kiwi lime', recap: null },
        { conversation: 'vi-000000000113', title: 'zq047 kiwi lime', recap: null },
      ]
    );
    await buildVectors(fakeEmbedder(undefined, MARKERS));

    const out = await relatedConversations(dbPath(), inboxSources(), 'vi-000000000111', 6, {
      embedder: fakeEmbedder(undefined, MARKERS),
    });
    assert.ok(!out.some((c) => c.conversation_id === 'vi-000000000112'), `m 0.42 without word support must not be listed, got ${JSON.stringify(out)}`);
    assert.ok(
      out.some((c) => c.conversation_id === 'vi-000000000113' && c.matched === 'message'),
      `m 0.47 must be listed as message, got ${JSON.stringify(out)}`
    );
  });

  it('lists no message match for a vague message, in the meaning path and the word path', async () => {
    seed(
      [
        { id: 'vi-000000000121', conversation: 'vi-000000000121', request: 'Yes' },
        { id: 'vi-000000000125', conversation: 'vi-000000000125', request: 'Where are we on this?' },
        { id: 'vi-000000000122', conversation: 'vi-000000000122', request: 'where is the garden hose stored', summary: 'hose notes' },
        { id: 'vi-000000000123', conversation: 'vi-000000000123', request: 'ok' },
      ],
      [
        { conversation: 'vi-000000000122', title: 'where to find the hose', recap: 'garden hose' },
        { conversation: 'vi-000000000123', title: 'nothing special', recap: null },
      ]
    );
    await buildVectors(fakeEmbedder(undefined, MARKERS));

    for (const embedder of [fakeEmbedder(undefined, MARKERS), null]) {
      for (const taskId of ['vi-000000000121', 'vi-000000000125']) {
        const out = await relatedConversations(dbPath(), inboxSources(), taskId, 6, { embedder });
        assert.ok(
          out.every((c) => c.matched !== 'message'),
          `a vague message must list no message match (task ${taskId}, embedder ${embedder ? 'fake' : 'null'}), got ${JSON.stringify(out)}`
        );
      }
    }
  });

  it('keeps a subject only at m 0.60 or more with two shared words: 0.55 is not listed, 0.65 is', async () => {
    seed(
      [
        { id: 'vi-000000000131', conversation: 'vi-000000000131', request: 'Yes' },
        { id: 'vi-000000000132', conversation: 'vi-000000000132', request: 'neutral filler words' },
        { id: 'vi-000000000133', conversation: 'vi-000000000133', request: 'neutral filler words' },
      ],
      [
        { conversation: 'vi-000000000131', title: 'zqbase australia points', recap: null },
        { conversation: 'vi-000000000132', title: 'zq055 australia points', recap: null },
        { conversation: 'vi-000000000133', title: 'zq065 australia points', recap: null },
      ]
    );
    await buildVectors(fakeEmbedder(undefined, MARKERS));

    const out = await relatedConversations(dbPath(), inboxSources(), 'vi-000000000131', 6, {
      embedder: fakeEmbedder(undefined, MARKERS),
    });
    assert.ok(!out.some((c) => c.conversation_id === 'vi-000000000132'), `subject m 0.55 must not be listed, got ${JSON.stringify(out)}`);
    assert.ok(
      out.some((c) => c.conversation_id === 'vi-000000000133' && c.matched === 'subject'),
      `subject m 0.65 with two shared words must be listed, got ${JSON.stringify(out)}`
    );
  });

  it('masks a secret that crosses character 600 before it reaches embed()', async () => {
    const secret = ['sk', 'abcdefghijklmnopqrstuvwx'].join('-');
    // Ends with a space so the secret starts a token (the sk- shape needs a word boundary).
    const prefix = 'alpha beta gamma delta '.repeat(28).slice(0, 579) + ' ';
    seed(
      [
        { id: 'vi-000000000141', conversation: 'vi-000000000141', request: 'short original request' },
        { id: 'vi-000000000142', conversation: 'vi-000000000142', request: 'neutral filler words' },
      ],
      [{ conversation: 'vi-000000000142', title: 'zqbase garden notes', recap: null }]
    );
    await buildVectors(fakeEmbedder(undefined, MARKERS));

    const ledger = new Database(ledgerPath());
    try {
      ledger.prepare('UPDATE tasks SET request_text = ? WHERE task_id = ?').run(`${prefix}${secret} tail of the request`, 'vi-000000000141');
    } finally {
      ledger.close();
    }

    const seen: string[] = [];
    await relatedConversations(dbPath(), inboxSources(), 'vi-000000000141', 6, { embedder: fakeEmbedder(seen, MARKERS) });
    assert.ok(seen.length > 0, 'the embedder must have been called');
    for (const text of seen) {
      assert.ok(!text.includes(secret.slice(0, 12)), `a raw secret fragment reached embed(): ${JSON.stringify(text.slice(560, 620))}`);
    }
    assert.ok(seen.some((t) => t.includes('<redacted:token>')), `the secret was masked before embedding, got ${JSON.stringify(seen)}`);
  });
});

// --- 8. the real model ------------------------------------------------------

describe('real model', () => {
  it('embeds 384 normalized numbers (skipped when the real install is missing)', async (t) => {
    const realDir = join(homedir(), '.pa', 'meaning-search');
    if (!existsSync(join(realDir, 'package.json'))) {
      t.skip(`no real install at ${realDir}`);
      return;
    }
    const savedHome = process.env.PA_HOME;
    delete process.env.PA_HOME;
    try {
      const embedder = await loadMeaningEmbedder();
      assert.ok(embedder, 'the real embedder must load from the real home');
      const [vec] = await embedder!.embed(['Australia points test']);
      assert.equal(vec.length, 384);
      let norm = 0;
      for (const x of vec) norm += x * x;
      assert.ok(Math.abs(Math.sqrt(norm) - 1) < 0.01, `the vector must be normalized, got norm ${Math.sqrt(norm)}`);
    } finally {
      if (savedHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = savedHome;
    }
  });
});
