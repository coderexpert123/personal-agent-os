import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import type Database from 'better-sqlite3';
import { detectD14 } from '../src/lib/systemic-routing-detector.js';
import { SYSTEMIC_FAMILY, type Finding } from '../src/lib/systemic-types.js';
import { familyLabel } from '../src/lib/self-improver-review-text.js';
import { createFixtureLedger, seedTask, seedEvent, isoAgo, detectorCtx } from './systemic-fixture.js';

const NOW = Date.parse('2026-12-16T12:00:00.000Z');
const H = 3_600_000;
const DAY = 24 * H;

describe('D14 — routing quality', () => {
  let ph: string;
  let db: Database.Database;
  beforeEach(async () => {
    ph = await mkdtemp(join(tmpdir(), 'pa-d14-'));
    db = await createFixtureLedger(ph);
  });
  afterEach(async () => {
    if (db.open) db.close();
    await rm(ph, { recursive: true, force: true });
  });
  const run = async (): Promise<Map<string, Finding>> => {
    const out = await detectD14(detectorCtx(ph, NOW)).finish();
    return new Map(out.findings.map((f) => [f.family, f]));
  };
  const shadow = (rows: Array<Record<string, unknown>>): Promise<void> =>
    appendFile(join(ph, 'model-router-shadow.jsonl'), rows.map((r) => JSON.stringify({ store: 'voice-inbox', ...r })).join('\n') + '\n{torn');
  const root = (i: number, over: Record<string, unknown> = {}): string => {
    const id = `vi-root${String(i).padStart(8, '0')}`;
    const at = isoAgo(NOW, DAY + i * H);
    seedTask(db, { task_id: id, conversation_id: id, state: 'done', created_at: at, updated_at: at, ...over } as Parameters<typeof seedTask>[1]);
    return id;
  };

  it('stays silent with no ledger, no decision log and no watermark', async () => {
    db.close();
    await rm(join(ph, 'voice-inbox'), { recursive: true });
    assert.equal((await run()).size, 0);
  });

  it('reports mid-work picks the operator changed, and not a few among many', async () => {
    db.exec('CREATE TABLE followups (task_id TEXT, tenant_id TEXT, requested TEXT, kind TEXT, decided_by TEXT, state TEXT, created_at TEXT)');
    const add = (n: number, kind: string, by: string, state: string): void => {
      for (let i = 0; i < n; i++) db.prepare('INSERT INTO followups VALUES (?,?,?,?,?,?,?)').run(`vi-${kind}${by}${i}`, 'default', 'auto', kind, by, state, isoAgo(NOW, (i + 1) * H));
    };
    add(6, 'queue', 'brain', 'picked_up');
    add(2, 'redirect', 'operator', 'picked_up');
    add(1, 'redirect', 'brain', 'removed');
    const f = (await run()).get(SYSTEMIC_FAMILY.routingOverridden);
    assert.equal(f?.count, 3);
    assert.equal(f?.stats?.changedPct, 33);
    add(20, 'ask', 'brain', 'answered');
    assert.equal((await run()).has(SYSTEMIC_FAMILY.routingOverridden), false);
  });

  it('reports new conversations left in the default place or moved; a requeue in place is not a move', async () => {
    for (let i = 0; i < 12; i++) root(i, { routing_reason: i < 10 ? 'Sent to Inbox automatically — no existing area fits yet, so it went to the default place.' : 'it belongs to that area.' });
    const f = (await run()).get(SYSTEMIC_FAMILY.routingMisplaced);
    assert.equal(f?.count, 10);
    assert.equal(f?.stats?.defaultPlacePct, 83);

    db.exec('DELETE FROM tasks');
    for (let i = 0; i < 12; i++) {
      const id = root(i, { routing_reason: 'it belongs to that area.' });
      seedEvent(db, { task_id: id, kind: 'task.rerouted', ts: isoAgo(NOW, H), payload: { from: '0_0', to: i < 4 ? '0_7' : '0_0' } });
    }
    assert.equal((await run()).get(SYSTEMIC_FAMILY.routingMisplaced)?.count, 4);
  });

  it('reports easy openers handled as hard; a short follow-up that keeps its level is fine', async () => {
    await shadow([0, 1, 2, 3].flatMap((i) => [
      { at: isoAgo(NOW, (i + 2) * H), conversation: `vi-c${i}`, score: i < 3 ? 1 : 2, effortScore: i < 3 ? 4 : 2 },
      { at: isoAgo(NOW, H), conversation: `vi-c${i}`, score: 1, effortScore: 5 },
    ]));
    const f = (await run()).get(SYSTEMIC_FAMILY.routingOverrated);
    assert.equal(f?.count, 3);
    assert.equal(f?.stats?.easyOpeners, 4);
  });

  it('reports decisions that could not see the chosen assistant\'s remaining allowance', async () => {
    await shadow(Array.from({ length: 10 }, (_, i) => ({ at: isoAgo(NOW, (i + 1) * H), score: 3, chosen: { worker: 'wa' }, headroom: { wa: 'unknown', wb: 0.5 } })));
    assert.equal((await run()).get(SYSTEMIC_FAMILY.routingBlind)?.count, 10);
    await rm(join(ph, 'model-router-shadow.jsonl'));
    await shadow(Array.from({ length: 10 }, (_, i) => ({ at: isoAgo(NOW, (i + 1) * H), score: 3, chosen: { worker: 'wb' }, headroom: { wa: 'unknown', wb: 0.5 } })));
    assert.equal((await run()).has(SYSTEMIC_FAMILY.routingBlind), false);
  });

  it('reports answers corrected more often than in the two weeks before', async () => {
    db.exec('ALTER TABLE tasks ADD COLUMN worker_model TEXT');
    const pair = (tag: string, i: number, agoMs: number, reply: string): void => {
      const id = `vi-${tag}${i}`;
      seedTask(db, { task_id: id, conversation_id: id, state: 'done', created_at: isoAgo(NOW, agoMs + H), updated_at: isoAgo(NOW, agoMs) });
      db.prepare("UPDATE tasks SET worker_model = 'm' WHERE task_id = ?").run(id);
      seedTask(db, { task_id: `${id}f`, conversation_id: id, state: 'running', created_at: isoAgo(NOW, agoMs - 60_000), updated_at: isoAgo(NOW, agoMs - 60_000), request_text: reply });
    };
    for (let i = 0; i < 20; i++) pair('old', i, 10 * DAY + i * H, i < 2 ? 'no, that is wrong' : 'thanks');
    for (let i = 0; i < 20; i++) pair('new', i, DAY + i * H, i < 5 ? 'no, that is wrong' : 'thanks');
    const f = (await run()).get(SYSTEMIC_FAMILY.routingCorrections);
    assert.equal(f?.count, 5);
    assert.deepEqual([f?.stats?.correctedPct, f?.stats?.previousPct], [25, 10]);
  });

  it('counts one complaint once when several answers share the same finishing time', async () => {
    db.exec('ALTER TABLE tasks ADD COLUMN worker_model TEXT');
    const conv = (tag: string, i: number, agoMs: number, reply: string, answers: number): void => {
      const id = `vi-${tag}${i}`;
      for (let n = 0; n < answers; n++) {
        seedTask(db, { task_id: `${id}-${n}`, conversation_id: id, state: 'done', created_at: isoAgo(NOW, agoMs + H - n * 1000), updated_at: isoAgo(NOW, agoMs) });
        db.prepare("UPDATE tasks SET worker_model = 'm' WHERE task_id = ?").run(`${id}-${n}`);
      }
      seedTask(db, { task_id: `${id}f`, conversation_id: id, state: 'running', created_at: isoAgo(NOW, agoMs - 60_000), updated_at: isoAgo(NOW, agoMs - 60_000), request_text: reply });
    };
    for (let i = 0; i < 20; i++) conv('old', i, 10 * DAY + i * H, i < 2 ? 'no, that is wrong' : 'thanks', 1);
    for (let i = 0; i < 20; i++) conv('new', i, DAY + i * H, i < 5 ? 'no, that is wrong' : 'thanks', i < 5 ? 2 : 1);
    const f = (await run()).get(SYSTEMIC_FAMILY.routingCorrections);
    assert.equal(f?.count, 5);
  });

  it('reports a notes run that stopped reading conversations, and is silent once it catches up', async () => {
    root(0);
    const mark = join(ph, 'conversation-history.turn-watermark.json');
    await writeFile(mark, JSON.stringify({ lastTurnTs: isoAgo(NOW, 17 * DAY) }));
    assert.equal((await run()).get(SYSTEMIC_FAMILY.notesUnread)?.stats?.daysBehind, 17);
    await writeFile(mark, JSON.stringify({ lastTurnTs: isoAgo(NOW, 17 * DAY), lastLedgerTs: isoAgo(NOW, 12 * H) }));
    assert.equal((await run()).has(SYSTEMIC_FAMILY.notesUnread), false);
  });

  it('every D14 family has a plain-language label', () => {
    for (const k of ['routingOverridden', 'routingMisplaced', 'routingOverrated', 'routingBlind', 'routingCorrections', 'notesUnread'] as const) {
      assert.doesNotMatch(familyLabel(SYSTEMIC_FAMILY[k]), /sys|routing (over|mis|no)/i);
    }
  });
});
