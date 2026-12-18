/**
 * recall-inbox.test.ts - the voice-inbox ledger as a `pa recall` source.
 *
 * The ledger (~/.pa/voice-inbox/ledger.sqlite) holds every app conversation;
 * before this wave none of it was indexed, so a month of work was not
 * searchable. These tests pin the new `inbox` source end to end over a REAL
 * ledger file in a temp PA_HOME:
 *   1. an operator task is searchable, a member tenant's task never is;
 *   2. relatedConversations(follow-up) finds the earlier conversation on the
 *      same matter, and never the follow-up's own conversation, the member's,
 *      the skill-source mail brief, or an unrelated one;
 *   3. a task finished after the first pass is found by the next query
 *      WITHOUT a full source pass (the ledger is deliberately not part of the
 *      anySourceNewerThan probe);
 *   4. a second connection holding a write lock degrades to the existing
 *      index with an "index refresh skipped" note, never an empty result;
 *   5. relatedConversations of a member task returns [].
 *
 * Red-first (S1): this file was written BEFORE the source change and run red
 * (5 tests, 5 failures: "A must be returned, got []" and "relatedConversations
 * must be exported"). Until the producing edit compiled, `relatedConversations`
 * was reached through a NON-LITERAL dynamic import and the source config was
 * built behind a type assertion; both are tightened to the static form above
 * now that the edit has landed.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { resetRedactCache } from '../src/lib/redact.js';
import {
  queryRecall,
  relatedConversations,
  __recallDiagnostics,
  type RecallSources,
  type RelatedConversationDeps,
} from '../src/lib/recall-store.js';

let dir: string;

beforeEach(async () => {
  dir = await createTempPaHome();
  resetRedactCache();
});

afterEach(async () => {
  resetRedactCache();
  await cleanup(dir);
});

// --- fixtures ---------------------------------------------------------------

const OP = 't-op';
const MEMBER = 't-mem';

/** Ids the scenarios share. */
const IDS = {
  aConv: 'vi-aaaa00000001',
  bConv: 'vi-bbbb00000002',
  bFollow: 'vi-bbbb00000009',
  bLater: 'vi-bbbb00000010',
  bVague: 'vi-bbbb00000011',
  workoutConv: 'vi-aaaa00000012',
  memberConv: 'vi-cccc00000003',
  mailConv: 'vi-dddd00000004',
  mailTask: 'vi-dddd00000005',
  unrelated: Array.from({ length: 8 }, (_, i) => `vi-eeee0000001${i}`),
};

function ledgerPath(): string {
  return join(dir, 'voice-inbox', 'ledger.sqlite');
}

function emptySources(): RecallSources {
  return { conversation: null, traces: null, topicBrains: null, kb: null, reviewDigest: null, decisions: null, profile: null };
}

/** The inbox source config the CLI builds from voiceInboxLedgerPath(). */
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
  short?: string | null;
  created?: string;
  updated?: string;
  routedTo?: string | null;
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
    t.routedTo ?? null,
    t.summary ?? null,
    t.short ?? null,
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

/**
 * The plan's scenario fixture: A "Australia points test overhaul" (done
 * 15 Dec), B "Australia PR chances: Asha and you" with a follow-up
 * "Automatic follow-up [cr-...]: Australia PR weekly news watch. It resumes on
 * its own once..." and a recap mentioning a possible new points test, 8
 * unrelated conversations, a member tenant's conversation titled like A, and
 * a skill-source mail brief that mentions the points test.
 */
function seedScenario(): void {
  mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
  const db = new Database(ledgerPath());
  try {
    createLedgerSchema(db);
    const tenants = db.prepare('INSERT INTO tenants (tenant_id, role) VALUES (?, ?)');
    tenants.run(OP, 'operator');
    tenants.run(MEMBER, 'member');

    // A - the earlier conversation the follow-up must find.
    insertMeta(db, {
      conversation: IDS.aConv,
      title: 'Australia points test overhaul',
      recap: 'Went through the points test overhaul and the age points change',
    });
    insertTask(db, {
      id: IDS.aConv,
      conversation: IDS.aConv,
      request: 'Australia points test overhaul: compare the new points test rules against the current overhaul proposal',
      summary: 'The points test overhaul raises the English requirement and lowers age points',
      routedTo: '0_4',
      created: '2026-12-15T08:10:00.000Z',
    });

    // B - the conversation whose follow-up is the --related seed.
    insertMeta(db, {
      conversation: IDS.bConv,
      title: 'Australia PR chances: Asha and you',
      recap: 'A possible new points test could change her PR chances',
    });
    insertTask(db, {
      id: IDS.bConv,
      conversation: IDS.bConv,
      request: 'Australia PR chances for Asha',
      summary: 'Looked at her PR chances under the current rules',
    });
    insertTask(db, {
      id: IDS.bFollow,
      conversation: IDS.bConv,
      request:
        'Automatic follow-up [cr-00000000]: Australia PR weekly news watch. It resumes on its own once the weekly update lands. Conversation so far (3 turns): we talked about the points test and the PR chances',
      summary: 'Scheduled the weekly PR news watch',
    });
    // The subject changes inside B's conversation: a later task is about
    // workouts, not Australia PR. Its related search must lead with the
    // workout conversation (message) and still list A (subject).
    insertTask(db, {
      id: IDS.bLater,
      conversation: IDS.bConv,
      request: 'shuffle this weeks workouts, I missed leg day',
      summary: 'Reshuffled the week around the missed leg day',
    });
    // A later task with no topic words at all.
    insertTask(db, {
      id: IDS.bVague,
      conversation: IDS.bConv,
      request: 'did you check that as well today?',
      summary: 'Checked the weekly update',
    });

    // A done conversation on the later task's own topic.
    insertMeta(db, {
      conversation: IDS.workoutConv,
      title: 'Update Weekly Workout Schedule',
      recap: 'leg day workouts moved',
    });
    insertTask(db, {
      id: IDS.workoutConv,
      conversation: IDS.workoutConv,
      request: 'Update Weekly Workout Schedule: shuffle this week and move leg day workouts',
      summary: 'Moved leg day and reshuffled the workouts',
      created: '2026-12-14T08:00:00.000Z',
    });

    // The member tenant's conversation, titled exactly like A.
    insertMeta(db, {
      conversation: IDS.memberConv,
      tenant: MEMBER,
      title: 'Australia points test overhaul',
      recap: 'A family account recap about the points test',
    });
    insertTask(db, {
      id: IDS.memberConv,
      tenant: MEMBER,
      conversation: IDS.memberConv,
      request: 'Australia points test overhaul for the family account membersecretxyz',
      summary: 'member points test overhaul summary membersecretxyz',
    });

    // The skill-source mail brief: indexed, but never a related suggestion.
    insertMeta(db, { conversation: IDS.mailConv, title: 'Daily mail brief', recap: 'Mail summary' });
    insertTask(db, {
      id: IDS.mailConv,
      conversation: IDS.mailConv,
      source: 'skill',
      request: 'Daily mail brief',
      summary: 'A points test change was announced today',
    });
    insertTask(db, {
      id: IDS.mailTask,
      conversation: IDS.mailConv,
      source: 'skill',
      request: 'Message bus- delivered mail',
      summary: 'Another points test mention in a bus message',
    });

    // 8 unrelated conversations.
    const unrelatedText = [
      'garden drip line pressure and mulch depth',
      'quarterly invoice totals reconciled against the bank feed',
      'bike repair parts list for the rear brake',
      'birthday dinner booking at the corner place',
      'tax filing documents collected in one folder',
      'kitchen shelf order from the carpenter',
      'holiday packing list for the family trip',
      'printer cartridge reorder for the office',
    ];
    IDS.unrelated.forEach((id, i) => {
      insertMeta(db, { conversation: id, title: `Unrelated note ${i + 1}`, recap: `Nothing to do with the subject ${i + 1}` });
      insertTask(db, { id, conversation: id, request: unrelatedText[i], summary: `Handled: ${unrelatedText[i]}` });
    });
  } finally {
    db.close();
  }
}

function insertTaskAfterFixture(t: TaskSeed): void {
  const db = new Database(ledgerPath());
  try {
    insertTask(db, t);
  } finally {
    db.close();
  }
}

/** Opens the seeded ledger for one extra fixture write. */
function withLedger(fn: (db: Database.Database) => void): void {
  const db = new Database(ledgerPath());
  try {
    fn(db);
  } finally {
    db.close();
  }
}

function docsRows(dbPath: string): Array<{ doc_id: string; source: string; title: string; text: string; ref_json: string }> {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare('SELECT doc_id, source, title, text, ref_json FROM docs').all() as Array<{
      doc_id: string;
      source: string;
      title: string;
      text: string;
      ref_json: string;
    }>;
  } finally {
    db.close();
  }
}

type RelatedItem = {
  conversation_id: string;
  title: string | null;
  recap: string | null;
  last_at: string | null;
  matched?: 'message' | 'subject';
};

async function related(dbPath: string, sources: RecallSources, taskId: string, limit?: number): Promise<RelatedItem[]> {
  return relatedConversations(dbPath, sources, taskId, limit);
}

// --- 1. searchable inbox docs, member tenant excluded ------------------------

describe('inbox source: search', () => {
  it('recall "points test overhaul" returns A with its conversation_id in ref, never the member doc', async () => {
    seedScenario();
    const dbPath = join(dir, 'recall.sqlite');
    const sources = inboxSources();

    const res = await queryRecall(dbPath, sources, { q: 'points test overhaul' });

    assert.equal(res.ok, true);
    const convIds = res.hits.map((h) => String(h.ref.conversation_id ?? ''));
    assert.ok(convIds.includes(IDS.aConv), `A must be returned, got ${JSON.stringify(convIds)}`);
    assert.ok(!convIds.includes(IDS.memberConv), `the member conversation must never be returned, got ${JSON.stringify(convIds)}`);

    const rows = docsRows(dbPath);
    assert.ok(!rows.some((r) => r.doc_id === `inbox:${IDS.memberConv}`), 'the member task must never be indexed');
    assert.ok(!rows.some((r) => r.text.includes('membersecretxyz')), 'the member text must be absent from the docs table');
    // Every indexed inbox doc belongs to the operator tenant.
    for (const r of rows.filter((x) => x.source === 'inbox')) {
      assert.ok(!r.doc_id.startsWith(`inbox:${IDS.memberConv}`));
    }
  });
});

// --- 2. related conversations ----------------------------------------------

describe('relatedConversations', () => {
  it('finds A for B\'s follow-up; never B itself, the member\'s, the mail brief or an unrelated one', async () => {
    seedScenario();
    const dbPath = join(dir, 'recall.sqlite');
    const sources = inboxSources();

    const out = await related(dbPath, sources, IDS.bFollow);
    const ids = out.map((c) => c.conversation_id);

    assert.ok(ids.includes(IDS.aConv), `A must be found for the follow-up, got ${JSON.stringify(ids)}`);
    for (const banned of [IDS.bConv, IDS.memberConv, IDS.mailConv, ...IDS.unrelated]) {
      assert.ok(!ids.includes(banned), `conversation ${banned} must not be suggested, got ${JSON.stringify(ids)}`);
    }
    const a = out.find((c) => c.conversation_id === IDS.aConv);
    assert.equal(a?.title, 'Australia points test overhaul', 'the live title comes from the ledger');
    assert.ok(a?.last_at, 'last_at is the conversation\'s newest task time');
  });
});

// --- 2b. the message and the subject are searched separately ----------------

describe('relatedConversations: message and subject searches', () => {
  it('a subject that changed mid-conversation still finds the message topic first and the original subject after it', async () => {
    seedScenario();
    const dbPath = join(dir, 'recall.sqlite');
    const sources = inboxSources();

    const out = await related(dbPath, sources, IDS.bLater);

    assert.equal(out[0]?.conversation_id, IDS.workoutConv, `the message match must come first, got ${JSON.stringify(out)}`);
    assert.equal(out[0]?.matched, 'message', 'the first item comes from the message query');
    const a = out.find((c) => c.conversation_id === IDS.aConv);
    assert.ok(a, `the original subject must still be listed, got ${JSON.stringify(out)}`);
    assert.equal(a?.matched, 'subject', 'A comes from the subject query');
  });

  it('a vague later task returns the subject match and never the workout conversation', async () => {
    seedScenario();
    const dbPath = join(dir, 'recall.sqlite');
    const sources = inboxSources();

    const out = await related(dbPath, sources, IDS.bVague);
    const ids = out.map((c) => c.conversation_id);

    assert.ok(ids.includes(IDS.aConv), `the Australia conversation must still be found, got ${JSON.stringify(ids)}`);
    assert.ok(!ids.includes(IDS.workoutConv), `the workout conversation must not be suggested, got ${JSON.stringify(ids)}`);
    assert.ok(out.every((c) => c.matched === 'subject'), `every item comes from the subject query, got ${JSON.stringify(out)}`);
  });
});

// --- 3. incremental inbox refresh without a full pass -----------------------

describe('inbox source: incremental refresh', () => {
  it('finds a task finished after the first pass on the next query, with no full source pass', async () => {
    seedScenario();
    const dbPath = join(dir, 'recall.sqlite');
    const sources = inboxSources();

    await queryRecall(dbPath, sources, { q: 'points test overhaul' }); // first full pass
    __recallDiagnostics.reset();

    insertTaskAfterFixture({
      id: 'vi-ffff00000020',
      conversation: 'vi-ffff00000020',
      request: 'koalafencing trip planning notes for the weekend',
      summary: 'Saved the koalafencing notes',
      created: '2026-12-16T01:00:00.000Z',
      updated: '2026-12-16T01:00:00.000Z',
    });

    const res = await queryRecall(dbPath, sources, { q: 'koalafencing' });

    assert.equal(__recallDiagnostics.sourcePassCount, 0, 'a ledger-only change must not trigger a full source pass');
    assert.equal(res.hits.length, 1, `the new task must be found by the next query, got ${JSON.stringify(res.hits.map((h) => h.doc_id))}`);
    assert.equal(res.indexed?.added, 1, 'only the new inbox row is added by the inbox-only refresh');
  });
});

// --- 4. a busy index is not an empty result ---------------------------------

describe('busy index', () => {
  it('a second connection holding a write lock still returns A, with an "index refresh skipped" note', async () => {
    seedScenario();
    const dbPath = join(dir, 'recall.sqlite');
    const sources = inboxSources();

    const first = await queryRecall(dbPath, sources, { q: 'points test overhaul' });
    assert.ok(first.hits.length > 0, 'A must be indexed before the lock is taken');

    const locker = new Database(dbPath);
    const saved = process.env.PA_RECALL_BUSY_TIMEOUT_MS;
    locker.exec('BEGIN IMMEDIATE');
    process.env.PA_RECALL_BUSY_TIMEOUT_MS = '50';
    try {
      const res = await queryRecall(dbPath, sources, { q: 'points test overhaul' });
      assert.ok(res.hits.length > 0, 'the query still runs on the existing index');
      assert.ok(
        (res.note ?? '').startsWith('index refresh skipped'),
        `the note must say the refresh was skipped, got ${JSON.stringify(res.note)}`
      );
    } finally {
      if (saved === undefined) delete process.env.PA_RECALL_BUSY_TIMEOUT_MS;
      else process.env.PA_RECALL_BUSY_TIMEOUT_MS = saved;
      locker.exec('ROLLBACK');
      locker.close();
    }
  });
});

// --- 5. member tasks have no related conversations ---------------------------

describe('relatedConversations: member task', () => {
  it('returns [] for a member tenant task', async () => {
    seedScenario();
    const dbPath = join(dir, 'recall.sqlite');
    const out = await related(dbPath, inboxSources(), IDS.memberConv);
    assert.deepEqual(out, []);
  });
});

// --- 5b. refresh:false skips the index write ---------------------------------

describe('relatedConversations: refresh option', () => {
  it('refresh:false does no index write; leaving it out refreshes the inbox source', async () => {
    seedScenario();
    const dbPath = join(dir, 'recall.sqlite');
    const sources = inboxSources();

    await related(dbPath, sources, IDS.bFollow); // first pass indexes the ledger
    insertTaskAfterFixture({
      id: 'vi-ffff00000030',
      conversation: 'vi-ffff00000030',
      request: 'zebrafence trip planning notes',
      summary: 'Saved the zebrafence notes',
      created: '2026-12-16T02:00:00.000Z',
      updated: '2026-12-16T02:00:00.000Z',
    });
    const before = docsRows(dbPath).length;

    const noRefresh: RelatedConversationDeps & { refresh: boolean } = { embedder: null, refresh: false };
    await relatedConversations(dbPath, sources, IDS.bFollow, 6, noRefresh);
    assert.equal(docsRows(dbPath).length, before, 'refresh:false must not write the inbox index');

    await relatedConversations(dbPath, sources, IDS.bFollow, 6, { embedder: null });
    assert.ok(
      docsRows(dbPath).some((r) => r.doc_id === 'inbox:vi-ffff00000030'),
      'the default refreshes the inbox source'
    );
  });
});

// --- 6. masking in the index and the output (2026-12-16) ---------------------

describe('inbox source: masking', () => {
  it('a conversation titled with an ordinary setting value is found by it and keeps it', async () => {
    writeFileSync(join(dir, 'secrets.env'), 'SAMPLE_PROJECT_NAME=garden-planner\n');
    seedScenario();
    withLedger((db) => {
      insertMeta(db, { conversation: 'vi-999900000001', title: 'garden-planner setup notes' });
      insertTask(db, {
        id: 'vi-999900000001',
        conversation: 'vi-999900000001',
        request: 'garden-planner setup notes for the new plot',
        summary: 'Set up garden-planner',
      });
    });
    resetRedactCache();

    const dbPath = join(dir, 'recall.sqlite');
    const res = await queryRecall(dbPath, inboxSources(), { q: 'garden-planner' });
    const hit = res.hits.find((h) => h.doc_id === 'inbox:vi-999900000001');
    assert.ok(hit, `the conversation must be found by the ordinary value, got ${JSON.stringify(res.hits.map((h) => h.title))}`);
    assert.ok(hit.title.includes('garden-planner'), `the title keeps the ordinary value, got ${hit.title}`);
    assert.ok(!hit.title.includes('<redacted:'), hit.title);
    assert.ok(
      docsRows(dbPath).some((r) => r.doc_id === 'inbox:vi-999900000001' && r.text.includes('garden-planner')),
      'the index stores the real word, not the placeholder'
    );
  });

  it('a query on "password" returns no readable value in any snippet', async () => {
    seedScenario();
    withLedger((db) => {
      insertMeta(db, { conversation: 'vi-999900000002', title: 'router setup' });
      insertTask(db, {
        id: 'vi-999900000002',
        conversation: 'vi-999900000002',
        request: 'connect with [password] Zq7fake9Kd2x to the router',
        summary: 'Router connected',
      });
    });

    const res = await queryRecall(join(dir, 'recall.sqlite'), inboxSources(), { q: 'password' });
    assert.ok(res.hits.length > 0, 'the conversation must be found');
    for (const h of res.hits) {
      assert.ok(!h.snippet.includes('Zq7fake9Kd2x'), `a readable password value leaked: ${h.snippet}`);
      assert.ok(!h.title.includes('Zq7fake9Kd2x'), h.title);
    }
  });

  it('a password value across the 60-char title cut is masked whole, and stored ref_json stays valid JSON', async () => {
    seedScenario();
    const V = 'Zq7fake9Kd2x';
    // The value straddles the 60-char title cut: it starts at offset 56 and
    // ends at 68, so a raw slice(0, 60) keeps 'Zq7f' — a 4-char piece too short
    // to be masked on its own, yet a part of V longer than 3 characters.
    const request = `update the office wifi router admin password settings a ${V} and the guest network too`;
    assert.equal(request.indexOf(V), 56, 'fixture must place the value so a 4-char piece survives the cut');
    withLedger((db) => {
      // No conversation_meta row: the title falls back to request.slice(0, 60).
      insertTask(db, {
        id: 'vi-999900000003',
        conversation: 'vi-999900000003',
        request,
        summary: 'Done',
      });
    });

    const dbPath = join(dir, 'recall.sqlite');
    await queryRecall(dbPath, inboxSources(), { q: 'wifi router admin' });
    const row = docsRows(dbPath).find((r) => r.doc_id === 'inbox:vi-999900000003');
    assert.ok(row, 'the task must be indexed');

    // No part of V longer than 3 characters may survive in the title.
    for (let i = 0; i + 4 <= V.length; i++) {
      assert.ok(!row.title.includes(V.slice(i, i + 4)), `title leaks '${V.slice(i, i + 4)}': ${row.title}`);
    }
    // And a stored ref_json still parses — masking must not tear the JSON.
    const ref = JSON.parse(row.ref_json) as Record<string, unknown>;
    assert.equal(ref.task_id, 'vi-999900000003');

    // The same guarantee for a whole-entry ref_json (the review source).
    const reviewPath = join(dir, 'review-digest-pending.jsonl');
    writeFileSync(
      reviewPath,
      JSON.stringify({
        id: 'rv-1',
        key: 'wifi',
        new_text: `the router password is ${V} now`,
        existing_text: 'older fact',
        created_at: '2026-12-15T08:00:00.000Z',
      }) + '\n'
    );
    const sources = { ...inboxSources(), reviewDigest: { path: reviewPath } };
    await queryRecall(dbPath, sources, { q: 'router password' }, 0); // stale threshold forces the pass
    const rrow = docsRows(dbPath).find((r) => r.doc_id === 'review:rv-1');
    assert.ok(rrow, 'the review entry must be indexed');
    const rref = JSON.parse(rrow.ref_json) as Record<string, unknown>;
    assert.equal(rref.id, 'rv-1');
    assert.ok(!rrow.ref_json.includes(V), `the value must be masked inside ref_json: ${rrow.ref_json}`);
  });

  it('a password word in the conversation title covers a value in the stored text', async () => {
    const V = 'Zq7fake9Kd2x';
    seedScenario();
    withLedger((db) => {
      insertMeta(db, { conversation: 'vi-999900000004', title: 'Router password admin settings' });
      insertTask(db, {
        id: 'vi-999900000004',
        conversation: 'vi-999900000004',
        request: 'set up the office wifi router',
        summary: V, // the summary holds only the value — no password word
      });
    });

    const dbPath = join(dir, 'recall.sqlite');
    await queryRecall(dbPath, inboxSources(), { q: 'office wifi router' });
    const row = docsRows(dbPath).find((r) => r.doc_id === 'inbox:vi-999900000004');
    assert.ok(row, 'the task must be indexed');
    assert.ok(!row.title.includes(V), `title leaks the value: ${row.title}`);
    assert.ok(!row.text.includes(V), `text leaks the value: ${row.text}`);
    assert.ok(row.text.includes('<redacted:password>'), `the value must be masked, not dropped: ${row.text}`);
    assert.ok(!row.ref_json.includes(V), `ref_json leaks the value: ${row.ref_json}`);
  });

  it('a kb note with a quoted value far from the password word is stored masked', async () => {
    const V = 'FAKE4821';
    const note =
      'Garden club archive password (shared folder, checked 3 Mar 2020 with the spring list): ' +
      `ask the treasurer for the printed sheet, then use the word on the back page - \`${V}\`; NOT the gate number`;
    const kbDir = join(dir, 'kb');
    mkdirSync(kbDir, { recursive: true });
    writeFileSync(join(kbDir, 'Banking.md'), `## ${note}\n\n${note}\n`);

    const dbPath = join(dir, 'recall.sqlite');
    const sources = { ...emptySources(), kb: { dir: kbDir } };
    const res = await queryRecall(dbPath, sources, { q: 'treasurer' });
    assert.equal(res.ok, true);
    const rows = docsRows(dbPath).filter((r) => r.doc_id.startsWith('kb:Banking.md:'));
    assert.equal(rows.length, 1, `one kb doc, got ${JSON.stringify(rows.map((r) => r.doc_id))}`);
    const row = rows[0];
    assert.ok(!row.title.includes(V), `title leaks the value: ${row.title}`);
    assert.ok(!row.text.includes(V), `text leaks the value: ${row.text}`);
    assert.ok(!row.ref_json.includes(V), `ref_json leaks the value: ${row.ref_json}`);
    assert.ok(row.title.includes('<redacted:password>'), `the value must be masked, not dropped: ${row.title}`);
  });
});
