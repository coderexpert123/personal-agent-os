import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';
import {
  detectD1, detectD2, detectD6, detectD7, detectD10, detectD12, detectD13, isD13Correction,
  D6_RECEIPT_MARKER_RE, D12_QUEUE_WAIT_MAJOR_SECS,
} from '../src/lib/systemic-ledger-detectors.js';
import { createFixtureLedger, seedTask, seedEvent, isoAgo, detectorCtx } from './systemic-fixture.js';
import { writeSystemicState } from '../src/lib/systemic-state.js';
import { repoRootFromModule } from '../src/lib/git-root.js';

const NOW = Date.parse('2026-09-28T12:00:00.000Z');
const H = 3_600_000;

describe('systemic-ledger-detectors (the 2026-09-28 systemic-failure spec, §4/§5.4)', () => {
  let ph: string;

  beforeEach(async () => {
    ph = await mkdtemp(join(tmpdir(), 'pa-systemic-ledger-'));
  });

  afterEach(async () => {
    await rm(ph, { recursive: true, force: true });
  });

  describe('ledger detectors return zero output when the ledger file is missing', () => {
    it('D1, D2, D6, D7, D10, D12, D13 all return empty findings/minor', async () => {
      const ctx = detectorCtx(ph, NOW);
      for (const factory of [detectD1, detectD2, detectD6, detectD7, detectD10, detectD12, detectD13]) {
        const out = await factory(ctx).finish();
        assert.deepEqual(out.findings, []);
        assert.deepEqual(out.minor, []);
      }
    });
  });

  describe('D1 — route never picked up', () => {
    it('flags no-pickup and no-live-worker reroutes in window', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d01', state: 'awaiting_input', created_at: isoAgo(NOW, 4 * H), updated_at: isoAgo(NOW, H) });
      seedTask(db, { task_id: 'vi-000000000d02', state: 'awaiting_input', created_at: isoAgo(NOW, 40 * 60_000), updated_at: isoAgo(NOW, 20 * 60_000) });
      seedEvent(db, {
        task_id: 'vi-000000000d01', kind: 'task.rerouted', ts: isoAgo(NOW, 3 * H),
        payload: { reason: 'No helper picked this up for 12 minutes, so it was placed here automatically' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d01', kind: 'task.rerouted', ts: isoAgo(NOW, 2 * H),
        payload: { reason: 'No helper picked this up for 12 minutes, so it was placed here automatically' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d01', kind: 'task.rerouted', ts: isoAgo(NOW, H),
        payload: { reason: 'No helper picked this up for 12 minutes, so it was placed here automatically' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d02', kind: 'task.rerouted', ts: isoAgo(NOW, 30 * 60_000),
        payload: { reason: 'Re-sent after 10 minutes running with no live helper process for its dispatch' },
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD1(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.family, 'sys-voice-route-unpicked');
      assert.equal(f.majorRule, 'reroute-without-worker');
      assert.equal(f.mode, 'new');
      assert.equal(f.owner, 'voice-inbox-fallback');
      assert.equal(f.count, 4);
      assert.equal(f.stats?.maxLapsPerTask, 3);
      assert.equal(f.stats?.distinctTasks, 2);
      assert.equal(f.evidence[0].ref, 'vi-000000000d01');
      assert.equal(f.evidence[0].excerpt, '3 reroute(s) in window: no-pickup');
    });

    it('ignores out-of-window and manual reroutes', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d03', state: 'done', created_at: isoAgo(NOW, 29 * H), updated_at: isoAgo(NOW, 25 * H) });
      for (const [ms, reason] of [
        [28 * H, 'No helper picked this up for 12 minutes, so it was placed here automatically'],
        [27 * H, 'Re-sent after 10 minutes running with no live helper process for its dispatch'],
        [26 * H, 'Re-sent after 15 minutes waiting for input with no helper process left running for its dispatch'],
        [25 * H, "Re-sent after the previous run's helper processes were killed"],
      ] as const) {
        seedEvent(db, { task_id: 'vi-000000000d03', kind: 'task.rerouted', ts: isoAgo(NOW, ms), payload: { reason } });
      }
      seedEvent(db, {
        task_id: 'vi-000000000d03', kind: 'task.rerouted', ts: isoAgo(NOW, H),
        payload: { reason: 'Fix routing fallback: destination topic entry was missing from the topic registry; entry repaired' },
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD1(ctx).finish();
      assert.equal(out.findings.length, 0);
      assert.equal(out.minor.length, 1);
      assert.equal(out.minor[0].signal, 'reroute-other');
      assert.equal(out.minor[0].count, 1);
    });

    // Phase B (B12 Edit 4, collateral): a phase-B steer/landing marker is
    // written on a ROUTED task seconds after routing, so counting it as
    // "progress" fakes a fast pickup in D1's routedToProgressP50Sec and hides
    // the very never-picked-up signal the detector exists for.
    it('does not count a phase-B steer/landing marker as route progress', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d01', state: 'awaiting_input', created_at: isoAgo(NOW, 4 * H), updated_at: isoAgo(NOW, H) });
      seedTask(db, { task_id: 'vi-000000000d02', state: 'awaiting_input', created_at: isoAgo(NOW, 40 * 60_000), updated_at: isoAgo(NOW, 20 * 60_000) });
      seedEvent(db, {
        task_id: 'vi-000000000d01', kind: 'task.rerouted', ts: isoAgo(NOW, 3 * H),
        payload: { reason: 'No helper picked this up for 12 minutes, so it was placed here automatically' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d01', kind: 'task.rerouted', ts: isoAgo(NOW, 2 * H),
        payload: { reason: 'No helper picked this up for 12 minutes, so it was placed here automatically' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d01', kind: 'task.rerouted', ts: isoAgo(NOW, H),
        payload: { reason: 'No helper picked this up for 12 minutes, so it was placed here automatically' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d02', kind: 'task.rerouted', ts: isoAgo(NOW, 30 * 60_000),
        payload: { reason: 'Re-sent after 10 minutes running with no live helper process for its dispatch' },
      });
      // The routed task whose ONLY "progress" is a phase-B steer marker.
      seedTask(db, { task_id: 'vi-000000000d09', state: 'routed', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, 2 * H - 60_000) });
      seedEvent(db, { task_id: 'vi-000000000d09', kind: 'task.routed', ts: isoAgo(NOW, 2 * H), payload: { worker: 'claude' } });
      seedEvent(db, {
        task_id: 'vi-000000000d09', kind: 'task.progress', ts: isoAgo(NOW, 2 * H - 60_000),
        payload: { steer_outcome: 'queued' },
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD1(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.family, 'sys-voice-route-unpicked');
      assert.equal(f.stats?.routedNoProgress, 1);
      assert.equal(f.stats?.routedToProgressP50Sec, 0);
    });
  });

  describe('D2 — parked', () => {
    it('flags parked reroutes', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d04', state: 'awaiting_input', created_at: isoAgo(NOW, 10 * H), updated_at: isoAgo(NOW, 5 * H) });
      seedTask(db, { task_id: 'vi-000000000d05', state: 'awaiting_input', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, H) });
      seedEvent(db, { task_id: 'vi-000000000d04', kind: 'task.rerouted', ts: isoAgo(NOW, 5 * H), payload: { parked: true, laps: 5 } });
      seedEvent(db, { task_id: 'vi-000000000d05', kind: 'task.rerouted', ts: isoAgo(NOW, H), payload: { parked: true, laps: 3 } });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD2(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.family, 'voice-inbox-reroute-parked');
      assert.equal(f.mode, 'enrich');
      assert.equal(f.majorRule, 'task-parked');
      assert.equal(f.count, 2);
    });

    it('is silent on parks outside the window', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d06', state: 'awaiting_input', created_at: isoAgo(NOW, 32 * H), updated_at: isoAgo(NOW, 30 * H) });
      seedEvent(db, { task_id: 'vi-000000000d06', kind: 'task.rerouted', ts: isoAgo(NOW, 30 * H), payload: { parked: true, laps: 2 } });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD2(ctx).finish();
      assert.equal(out.findings.length, 0);
    });
  });

  describe('D6 — routing-receipt closure', () => {
    it('flags a routing-receipt self-closure', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d07', state: 'done', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, H) });
      seedEvent(db, {
        task_id: 'vi-000000000d07', kind: 'task.routed', ts: isoAgo(NOW, 3 * H),
        payload: { routed_by_dispatch: 'aaaaaaaaaaaa' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d07', kind: 'task.completed', ts: isoAgo(NOW, H),
        payload: { closed_by_dispatch: 'aaaaaaaaaaaa', result_chars: 40 },
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD6(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.family, 'sys-routing-receipt-closed');
      assert.equal(f.majorRule, 'receipt-self-closed');
      assert.equal(f.count, 1);
    });

    it('is silent when a different dispatch closed the task', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d08', state: 'done', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, H), result_summary: 'Paid the card bill and sent the confirmation to Dovena.' });
      seedEvent(db, {
        task_id: 'vi-000000000d08', kind: 'task.routed', ts: isoAgo(NOW, 3 * H),
        payload: { routed_by_dispatch: 'aaaaaaaaaaaa' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d08', kind: 'task.completed', ts: isoAgo(NOW, H),
        payload: { closed_by_dispatch: 'bbbbbbbbbbbb', result_chars: 40 },
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD6(ctx).finish();
      assert.equal(out.findings.length, 0);
    });

    it('flags a receipt-marker summary', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, {
        task_id: 'vi-000000000d09', state: 'done', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, H),
        result_summary: 'Routed and verified. Command output (exit 0): ```json {"ok": true}```',
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD6(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.majorRule, 'receipt-summary');
      assert.equal(f.count, 1);
    });

    it('D6 RECEIPT_MARKER_RE matches its python twins', async () => {
      const repoRoot = await repoRootFromModule(__filename);
      const taskComplete = await readFile(join(repoRoot, 'projects', 'voice-inbox', 'scripts', 'task_complete.py'), 'utf8');
      const checkRoutedWork = await readFile(join(repoRoot, 'projects', 'voice-inbox', 'scripts', 'check_routed_work.py'), 'utf8');
      const literalA = 'Command output|exit 0|\\{\\"ok\\"';
      const literalB = 'Command output|exit 0|\\{"ok"';
      assert.ok(taskComplete.includes(literalA) || taskComplete.includes(literalB), 'task_complete.py must carry the receipt-marker regex');
      assert.ok(checkRoutedWork.includes(literalA) || checkRoutedWork.includes(literalB), 'check_routed_work.py must carry the receipt-marker regex');
      assert.ok(D6_RECEIPT_MARKER_RE.test('Command output'));
      assert.ok(D6_RECEIPT_MARKER_RE.test('exit 0'));
      assert.ok(D6_RECEIPT_MARKER_RE.test('{"ok": true}'));
    });
  });

  describe('D7 — transcription infra terminal', () => {
    it('flags an infra-terminal transcription failure', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d10', state: 'transcribe_failed', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, H) });
      seedEvent(db, {
        task_id: 'vi-000000000d10', kind: 'task.failed', ts: isoAgo(NOW, H),
        payload: { reason: 'transcription infra failure persists — 3 recorded infra attempt(s), age 52 min — giving up (deterministic transcription)', code: 'infra' },
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD7(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.family, 'voice-inbox-transcribe-failed');
      assert.equal(f.majorRule, 'transcribe-infra-terminal');
      assert.equal(f.mode, 'enrich');
      assert.equal(f.count, 1);
    });

    it('is silent on too_short', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d11', state: 'transcribe_failed', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, H) });
      seedEvent(db, {
        task_id: 'vi-000000000d11', kind: 'task.failed', ts: isoAgo(NOW, H),
        payload: { reason: 'audio too short to transcribe', code: 'too_short' },
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD7(ctx).finish();
      assert.equal(out.findings.length, 0);
    });
  });

  describe('D10 — complaints', () => {
    it('flags a repeat complaint in a new thread', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000a01', state: 'done', conversation_id: 'vi-000000000a00', created_at: isoAgo(NOW, 6 * H), updated_at: isoAgo(NOW, 6 * H) });
      seedTask(db, { task_id: 'vi-000000000c01', state: 'done', conversation_id: '', feedback_about: 'vi-000000000a01', created_at: isoAgo(NOW, 5 * H), updated_at: isoAgo(NOW, 5 * H), request_text: 'This was routed wrong.' });
      seedTask(db, { task_id: 'vi-000000000c03', state: 'done', conversation_id: 'vi-000000000c01', feedback_about: 'vi-000000000a01', created_at: isoAgo(NOW, 4 * H), updated_at: isoAgo(NOW, 4 * H), request_text: 'Please do it.' });
      seedTask(db, { task_id: 'vi-000000000c02', state: 'done', conversation_id: '', feedback_about: 'vi-000000000a01', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, 2 * H), request_text: 'Still not fixed.' });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD10(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.family, 'sys-complaint-open');
      assert.equal(f.majorRule, 'complaint-open');
      assert.equal(f.count, 1);
      const cluster = f.complaintClusters?.[0];
      assert.equal(cluster?.threads, 2);
      assert.equal(cluster?.openReason, 'repeat');
      assert.equal(cluster?.complaintIds.length, 3);
    });

    it('does not count follow-ups inside one complaint conversation as threads', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000a02', state: 'done', conversation_id: 'vi-000000000a90', created_at: isoAgo(NOW, 6 * H), updated_at: isoAgo(NOW, 6 * H) });
      seedTask(db, { task_id: 'vi-000000000c10', state: 'done', conversation_id: '', feedback_about: 'vi-000000000a02', created_at: isoAgo(NOW, 5 * H), updated_at: isoAgo(NOW, 5 * H) });
      seedTask(db, { task_id: 'vi-000000000c11', state: 'done', conversation_id: 'vi-000000000c10', feedback_about: 'vi-000000000a02', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, 3 * H) });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD10(ctx).finish();
      assert.equal(out.findings.length, 0);
      assert.equal(out.minor.length, 1);
      assert.equal(out.minor[0].signal, 'complaint-answered');
      assert.equal(out.minor[0].count, 1);
    });

    it('flags a complaint stuck non-terminal for over 2h', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000a03', state: 'done', conversation_id: 'vi-000000000a91', created_at: isoAgo(NOW, 6 * H), updated_at: isoAgo(NOW, 6 * H) });
      seedTask(db, { task_id: 'vi-000000000c20', state: 'running', conversation_id: '', feedback_about: 'vi-000000000a03', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, H) });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD10(ctx).finish();
      assert.equal(out.findings.length, 1);
      assert.equal(out.findings[0].complaintClusters?.[0].openReason, 'stuck');
    });

    it('treats a filed cluster as fixed', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000a01', state: 'done', conversation_id: 'vi-000000000a00', created_at: isoAgo(NOW, 6 * H), updated_at: isoAgo(NOW, 6 * H) });
      seedTask(db, { task_id: 'vi-000000000c01', state: 'done', conversation_id: '', feedback_about: 'vi-000000000a01', created_at: isoAgo(NOW, 5 * H), updated_at: isoAgo(NOW, 5 * H) });
      seedTask(db, { task_id: 'vi-000000000c03', state: 'done', conversation_id: 'vi-000000000c01', feedback_about: 'vi-000000000a01', created_at: isoAgo(NOW, 4 * H), updated_at: isoAgo(NOW, 4 * H) });
      seedTask(db, { task_id: 'vi-000000000c02', state: 'done', conversation_id: '', feedback_about: 'vi-000000000a01', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, 2 * H) });
      db.close();

      await writeSystemicState(ph, {
        version: 1,
        families: {},
        clusters: { 'vi-000000000a00': { firstComplaintAt: isoAgo(NOW, 5 * H), filedAt: isoAgo(NOW, H) } },
      });

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD10(ctx).finish();
      assert.equal(out.findings.length, 0);
    });
  });

  describe('D12 — queue-wait + steer-degrade (audit §4b-5, G-5)', () => {
    it('counts tasks whose routed→progress wait exceeds 900s, incl. a still-silent routed task', async () => {
      const db = await createFixtureLedger(ph);
      // e01: routed 2h ago, first real progress 1h ago → waited 3600s (counted, rerouted).
      seedTask(db, { task_id: 'vi-000000000e01', state: 'running', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, H) });
      seedEvent(db, { task_id: 'vi-000000000e01', kind: 'task.routed', ts: isoAgo(NOW, 2 * H), payload: { worker: 'claude' } });
      seedEvent(db, { task_id: 'vi-000000000e01', kind: 'task.rerouted', ts: isoAgo(NOW, 100 * 60_000), payload: { reason: 'No helper picked this up for 12 minutes, so it was placed here automatically' } });
      seedEvent(db, { task_id: 'vi-000000000e01', kind: 'task.progress', ts: isoAgo(NOW, H), payload: { step: 'Picked it up.' } });
      // e02: routed 2h ago, NO progress yet → wait runs to ctx.untilMs (7200s; counted, not rerouted).
      seedTask(db, { task_id: 'vi-000000000e02', state: 'routed', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, 2 * H) });
      seedEvent(db, { task_id: 'vi-000000000e02', kind: 'task.routed', ts: isoAgo(NOW, 2 * H), payload: { worker: 'agy' } });
      // e03: routed 2h ago, progress 10 min later → waited 600s (NOT counted).
      seedTask(db, { task_id: 'vi-000000000e03', state: 'running', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, 110 * 60_000) });
      seedEvent(db, { task_id: 'vi-000000000e03', kind: 'task.routed', ts: isoAgo(NOW, 2 * H), payload: { worker: 'claude' } });
      seedEvent(db, { task_id: 'vi-000000000e03', kind: 'task.progress', ts: isoAgo(NOW, 110 * 60_000), payload: { step: 'Started fast.' } });
      // e04: routed but the ONLY progress is a steer marker → excluded by the query; still waiting.
      seedTask(db, { task_id: 'vi-000000000e04', state: 'routed', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, 170 * 60_000) });
      seedEvent(db, { task_id: 'vi-000000000e04', kind: 'task.routed', ts: isoAgo(NOW, 3 * H), payload: { worker: 'claude' } });
      seedEvent(db, { task_id: 'vi-000000000e04', kind: 'task.progress', ts: isoAgo(NOW, 170 * 60_000), payload: { steer_outcome: 'queued' } });
      // e05: routed outside the window → nothing counted.
      seedTask(db, { task_id: 'vi-000000000e05', state: 'routed', created_at: isoAgo(NOW, 30 * H), updated_at: isoAgo(NOW, 30 * H) });
      seedEvent(db, { task_id: 'vi-000000000e05', kind: 'task.routed', ts: isoAgo(NOW, 30 * H), payload: { worker: 'claude' } });
      db.close();

      assert.equal(D12_QUEUE_WAIT_MAJOR_SECS, 900);
      const ctx = detectorCtx(ph, NOW);
      const out = await detectD12(ctx).finish();
      assert.equal(out.findings.length, 1, JSON.stringify(out.findings));
      const f = out.findings[0];
      assert.equal(f.detector, 'D12');
      assert.equal(f.family, 'sys-voice-queue-wait');
      assert.equal(f.mode, 'new');
      assert.equal(f.severity, 'warn');
      assert.equal(f.majorRule, 'queue-wait');
      assert.equal(f.owner, 'voice-inbox-fallback');
      assert.equal(f.count, 3); // e01 (3600s), e02 (7200s still-silent), e04 (10800s; steer marker ≠ progress)
      assert.equal(f.firstSeen, isoAgo(NOW, 3 * H));
      assert.equal(f.lastSeen, isoAgo(NOW, 2 * H));
      assert.equal(f.stats?.waitedOver900, 3);
      assert.equal(f.stats?.medianWaitSec, 7200);
      assert.equal(f.stats?.maxWaitSec, 10800);
      assert.equal(f.stats?.reroutedSubset, 1, 'only e01 also has an in-window task.rerouted');
      assert.equal(f.evidence[0].ref, 'vi-000000000e04', 'longest waiter first');
      assert.equal(f.evidence[0].at, isoAgo(NOW, 3 * H));
      assert.equal(f.evidence[0].excerpt, 'waited 10800s (rerouted: no)');
      assert.equal(f.evidence[2].excerpt, 'waited 3600s (rerouted: yes)');
    });

    it('is silent when every routed task picked up inside 900s', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000f01', state: 'running', created_at: isoAgo(NOW, H), updated_at: isoAgo(NOW, 50 * 60_000) });
      seedEvent(db, { task_id: 'vi-000000000f01', kind: 'task.routed', ts: isoAgo(NOW, H), payload: { worker: 'claude' } });
      seedEvent(db, { task_id: 'vi-000000000f01', kind: 'task.progress', ts: isoAgo(NOW, 50 * 60_000), payload: { step: 'fast pickup' } });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD12(ctx).finish();
      assert.deepEqual(out.findings, []);
      assert.deepEqual(out.minor, []);
    });

    it('steer-degrade: counts interrupt picks that resolved queued/queued-instead, never queue-steer or successful interrupts', async () => {
      const db = await createFixtureLedger(ph);
      // The WP-0 fixture schema has no steer_mode column — the detector reads
      // tasks.steer_mode, so add the real column for this case.
      db.exec(`ALTER TABLE tasks ADD COLUMN steer_mode TEXT`);
      const steerTask = (id: string, mode: string) => db.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, request_text, state, created_at, updated_at, conversation_id, steer_mode)
         VALUES (?, 'default', 'text', 'req', 'received', ?, ?, '', ?)`,
      ).run(id, isoAgo(NOW, 2 * H), isoAgo(NOW, 2 * H), mode);
      const marker = (id: string, outcome: string, msAgo: number) => seedEvent(db, {
        task_id: id, kind: 'task.progress', ts: isoAgo(NOW, msAgo), payload: { steer_outcome: outcome },
      });

      steerTask('vi-000000000f10', 'interrupt'); marker('vi-000000000f10', 'queued-instead', 2 * H);
      steerTask('vi-000000000f11', 'interrupt'); marker('vi-000000000f11', 'queued', 90 * 60_000);
      steerTask('vi-000000000f12', 'interrupt'); marker('vi-000000000f12', 'redirected', 80 * 60_000);  // a real interrupt — NOT degraded
      steerTask('vi-000000000f13', 'queue');     marker('vi-000000000f13', 'queued', 70 * 60_000);    // queue pick is the intended outcome — ignored
      steerTask('vi-000000000f14', 'interrupt'); marker('vi-000000000f14', 'started', 60 * 60_000);   // interrupt that started — NOT degraded
      // f15: newest in-window marker decides — a queued-instead later superseded by started is NOT degraded.
      steerTask('vi-000000000f15', 'interrupt');
      marker('vi-000000000f15', 'queued-instead', 55 * 60_000); marker('vi-000000000f15', 'started', 50 * 60_000);
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD12(ctx).finish();
      assert.equal(out.findings.length, 1, JSON.stringify(out.findings));
      const f = out.findings[0];
      assert.equal(f.family, 'sys-steer-degraded');
      assert.equal(f.majorRule, 'steer-degraded');
      assert.equal(f.owner, 'voice-inbox-typed-route');
      assert.equal(f.severity, 'warn');
      assert.equal(f.count, 2);
      assert.equal(f.stats?.queuedInstead, 1);
      assert.equal(f.stats?.queued, 1);
      assert.equal(f.firstSeen, isoAgo(NOW, 2 * H));
      assert.equal(f.lastSeen, isoAgo(NOW, 90 * 60_000));
      const excerpts = f.evidence.map((e: { ref: string; excerpt?: string }) => `${e.ref}|${e.excerpt}`).sort();
      assert.deepEqual(excerpts, [
        'vi-000000000f10|interrupt pick resolved as queued-instead',
        'vi-000000000f11|interrupt pick resolved as queued',
      ]);
    });

    it('a wait ends when the request is cancelled or finished, not when the check runs', async () => {
      const db = await createFixtureLedger(ph);
      const task = (id: string, routedAgo: number, end: 'task.cancelled' | 'task.completed' | 'task.failed', endAgo: number): void => {
        seedTask(db, { task_id: id, state: 'cancelled', created_at: isoAgo(NOW, routedAgo), updated_at: isoAgo(NOW, endAgo) });
        seedEvent(db, { task_id: id, kind: 'task.routed', ts: isoAgo(NOW, routedAgo), payload: { worker: 'claude' } });
        // A steer marker is not a sign of progress, so only the ending stops the clock.
        seedEvent(db, { task_id: id, kind: 'task.progress', ts: isoAgo(NOW, routedAgo - 1_000), payload: { steer_outcome: 'queued-instead' } });
        seedEvent(db, { task_id: id, kind: end, ts: isoAgo(NOW, endAgo) });
      };
      task('vi-000000000e11', 20 * H, 'task.cancelled', 20 * H - 60_000);
      task('vi-000000000e12', 20 * H, 'task.completed', 20 * H - 60_000);
      task('vi-000000000e13', 20 * H, 'task.failed', 20 * H - 60_000);
      task('vi-000000000e14', 3 * H, 'task.cancelled', H);
      db.close();

      const out = await detectD12(detectorCtx(ph, NOW)).finish();
      const wait = out.findings.find((f) => f.family === 'sys-voice-queue-wait');
      assert.deepEqual(wait?.evidence.map((e) => e.ref), ['vi-000000000e14'], JSON.stringify(out.findings));
      assert.equal(wait?.stats?.maxWaitSec, 7200);
    });

    it('steer-degrade skips silently when tasks.steer_mode is absent (WP-0 schema)', async () => {
      const db = await createFixtureLedger(ph);
      // Same rows that would count with the column — without it, nothing fires.
      seedEvent(db, { task_id: 'vi-000000000f20', kind: 'task.progress', ts: isoAgo(NOW, H), payload: { steer_outcome: 'queued-instead' } });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD12(ctx).finish();
      assert.deepEqual(out.findings, []);
    });
  });

  describe('D13 — model corrections (2026-12-14)', () => {
    const MIN = 60_000;
    const HAIKU = 'claude-haiku-4-5';
    const OPUS = 'claude-opus-4-5';

    async function ledger(): Promise<Database.Database> {
      const db = await createFixtureLedger(ph);
      db.exec('ALTER TABLE tasks ADD COLUMN worker_model TEXT');
      return db;
    }
    const setModel = (db: Database.Database, id: string, model: string): void => {
      db.prepare('UPDATE tasks SET worker_model = ? WHERE task_id = ?').run(model, id);
    };
    /** n answered tasks for a model (each in its own conversation), the first `corrected` followed by a
     *  correction 2 min after the answer, the rest by a neutral follow-up. Returns the answer ids. */
    function seedModel(db: Database.Database, tag: string, model: string, n: number, corrected: number, opts?: { gapMin?: number; tenant?: string; followText?: string; sameConv?: boolean; spacingMin?: number }): string[] {
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        const id = `vi-${tag}a${String(i).padStart(2, '0')}`;
        const conv = `conv-${tag}-${i}`;
        const tenant = opts?.tenant ?? 'default';
        const answerAt = NOW - 5 * H - i * (opts?.spacingMin ?? 10) * MIN;
        seedTask(db, { task_id: id, tenant_id: tenant, state: 'done', created_at: isoAgo(answerAt, 3 * MIN), updated_at: new Date(answerAt).toISOString(), conversation_id: conv, request_text: 'do the thing' });
        setModel(db, id, model);
        seedTask(db, {
          task_id: `vi-${tag}f${String(i).padStart(2, '0')}`, tenant_id: tenant, state: 'done',
          created_at: new Date(answerAt + (opts?.gapMin ?? 2) * MIN).toISOString(), updated_at: new Date(answerAt + (opts?.gapMin ?? 2) * MIN + MIN).toISOString(),
          conversation_id: opts?.sameConv === false ? `other-${tag}-${i}` : conv,
          request_text: i < corrected ? (opts?.followText ?? 'No, I meant Billy') : 'thanks, now schedule it',
        });
        ids.push(id);
      }
      return ids;
    }

    it('one correction counts once when several answers share the same finishing time', async () => {
      const db = await ledger();
      const ids = seedModel(db, 'h', HAIKU, 10, 5);
      seedModel(db, 'o', OPUS, 10, 1);
      // A second answer in each conversation, asked earlier, stamped with the same finishing time.
      for (const id of ids) {
        const a = db.prepare('SELECT conversation_id, updated_at, created_at FROM tasks WHERE task_id = ?').get(id) as { conversation_id: string; updated_at: string; created_at: string };
        seedTask(db, { task_id: `${id}t`, state: 'done', created_at: new Date(Date.parse(a.created_at) - MIN).toISOString(), updated_at: a.updated_at, conversation_id: a.conversation_id, request_text: 'and also this' });
        setModel(db, `${id}t`, HAIKU);
      }
      db.close();
      const f = (await detectD13(detectorCtx(ph, NOW)).finish()).findings[0];
      assert.equal(f?.count, 5);
      assert.deepEqual(f?.evidence.map((e) => e.ref).filter((r) => r.endsWith('t')), [], 'the answer asked last owns it');
    });

    it('a. flags the model with a far higher correction rate (Haiku 5/10 vs Opus 1/10)', async () => {
      const db = await ledger();
      const haikuIds = seedModel(db, 'h', HAIKU, 10, 5);
      seedModel(db, 'o', OPUS, 10, 1);
      db.close();
      const out = await detectD13(detectorCtx(ph, NOW)).finish();
      assert.equal(out.findings.length, 1, JSON.stringify(out.findings));
      const f = out.findings[0];
      assert.equal(f.detector, 'D13');
      assert.equal(f.family, 'sys-model-corrections');
      assert.equal(f.majorRule, 'model-corrections');
      assert.equal(f.mode, 'new');
      assert.equal(f.owner, 'model-router');
      assert.equal(f.severity, 'warn');
      assert.equal(f.count, 5);
      assert.equal(f.evidence.length, 5);
      for (const e of f.evidence) {
        assert.equal(e.kind, 'ledger-task');
        assert.ok(haikuIds.includes(e.ref), e.ref);
        assert.ok(e.excerpt?.includes(`${HAIKU} answer, then: No, I meant Billy`), e.excerpt);
      }
      assert.ok(f.evidence[0].excerpt?.includes(`${HAIKU} n=10 c=5 50%`), f.evidence[0].excerpt);
      assert.ok(f.firstSeen <= f.lastSeen);
    });

    it('a2. the first excerpt summary leads with the flagged model even when long-named models were seen first', async () => {
      const db = await ledger();
      seedModel(db, 'd', 'deepseek-v4.1-flash-long-name', 8, 0);
      seedModel(db, 'g', 'glm-5.3-flash[1m]', 10, 1);
      seedModel(db, 'h', HAIKU, 10, 5);
      db.close();
      const out = await detectD13(detectorCtx(ph, NOW)).finish();
      assert.equal(out.findings.length, 1, JSON.stringify(out.findings));
      const first = out.findings[0].evidence[0].excerpt ?? '';
      assert.ok(first.startsWith(`[${HAIKU} n=10 c=5 50%; deepseek-v4.1-flash-long-name n=8 c=0 0%`), first);
    });

    it('b. a follow-up 20 minutes after the answer is not counted', async () => {
      const db = await ledger();
      seedModel(db, 'h', HAIKU, 10, 5, { gapMin: 20 });
      seedModel(db, 'o', OPUS, 10, 1);
      db.close();
      const out = await detectD13(detectorCtx(ph, NOW)).finish();
      assert.deepEqual(out.findings, []);
    });

    it('c. word-boundary cues: "now do it" and "I know" are not corrections; "No, I meant Billy" and "Why did it fail?" are', async () => {
      const db = await ledger();
      // Haiku: 8 answers, followed by the four texts twice → 4 corrections (No..., Why...) vs Opus 0.
      const texts = ['now do it', 'I know', 'No, I meant Billy', 'Why did it fail?', 'now do it', 'I know', 'No, I meant Billy', 'Why did it fail?'];
      for (let i = 0; i < 8; i++) {
        const id = `vi-c0a${i}`;
        const at = NOW - 4 * H - i * 20 * MIN;
        seedTask(db, { task_id: id, state: 'done', created_at: isoAgo(at, MIN), updated_at: new Date(at).toISOString(), conversation_id: `cc-${i}` });
        setModel(db, id, HAIKU);
        seedTask(db, { task_id: `vi-c0f${i}`, state: 'done', created_at: new Date(at + MIN).toISOString(), updated_at: new Date(at + 2 * MIN).toISOString(), conversation_id: `cc-${i}`, request_text: texts[i] });
      }
      seedModel(db, 'o', OPUS, 8, 0);
      db.close();
      const out = await detectD13(detectorCtx(ph, NOW)).finish();
      assert.equal(out.findings.length, 1, JSON.stringify(out.findings));
      assert.equal(out.findings[0].count, 4);
      const texts2 = out.findings[0].evidence.map((e: { excerpt?: string }) => e.excerpt ?? '').join('|');
      assert.ok(!texts2.includes('now do it') && !texts2.includes('I know'), texts2);
    });

    it('d. models under 8 answers are ignored; a single qualifying model gives no finding', async () => {
      const db = await ledger();
      seedModel(db, 'h', HAIKU, 7, 7);   // 100% corrected but only 7 answers → ignored
      seedModel(db, 'o', OPUS, 10, 1);
      db.close();
      assert.deepEqual((await detectD13(detectorCtx(ph, NOW)).finish()).findings, []);

      const ph2 = await mkdtemp(join(tmpdir(), 'pa-systemic-ledger-'));
      try {
        const db2 = await createFixtureLedger(ph2);
        db2.exec('ALTER TABLE tasks ADD COLUMN worker_model TEXT');
        seedModel(db2, 'h', HAIKU, 10, 6);   // the only model with >= 8 answers
        db2.close();
        assert.deepEqual((await detectD13(detectorCtx(ph2, NOW)).finish()).findings, []);
      } finally {
        await rm(ph2, { recursive: true, force: true });
      }
    });

    it('h. the 1.5x threshold: 1.4x the best rate is not flagged, exactly 1.5x is', async () => {
      const build = async (dir: string, haikuC: number, opusC: number): Promise<void> => {
        const d = await createFixtureLedger(dir);
        d.exec('ALTER TABLE tasks ADD COLUMN worker_model TEXT');
        seedModel(d, 'h', HAIKU, 20, haikuC);
        seedModel(d, 'o', OPUS, 20, opusC);
        d.close();
      };
      await build(ph, 7, 5);
      assert.deepEqual((await detectD13(detectorCtx(ph, NOW)).finish()).findings, [], '35% vs 25% = 1.4x');
      const ph2 = await mkdtemp(join(tmpdir(), 'pa-systemic-ledger-h-'));
      try {
        await build(ph2, 6, 4);
        const out = await detectD13(detectorCtx(ph2, NOW)).finish();
        assert.equal(out.findings.length, 1, '30% vs 20% = exactly 1.5x');
        assert.equal(out.findings[0].count, 6);
      } finally {
        await rm(ph2, { recursive: true, force: true });
      }
    });

    it('l. baseline is all other models pooled: a small perfect model does not make two similar busy models flag', async () => {
      const db = await ledger();
      seedModel(db, 'h', HAIKU, 40, 4, { spacingMin: 3 });
      seedModel(db, 'o', OPUS, 40, 4, { spacingMin: 3 });
      seedModel(db, 'd', 'deepseek-v4.1-flash', 10, 0);
      db.close();
      assert.deepEqual((await detectD13(detectorCtx(ph, NOW)).finish()).findings, [], '10% vs 8% pooled others is not 1.5x (old lowest-rate baseline flagged both)');
    });

    it('m. one follow-up is paired only with the latest answer before it', async () => {
      const db = await ledger();
      seedModel(db, 'o', OPUS, 10, 0);
      // Haiku: 10 answers in one conversation, pairs of answers 1 min apart; each pair is followed by ONE
      // correction, so only the second answer of each pair may own it (5 corrections, not 10).
      const t0 = NOW - 5 * H;
      for (let i = 0; i < 5; i++) {
        const base = t0 - i * 30 * MIN;
        for (const k of [0, 1]) {
          const id = `vi-hm${i}${k}`;
          seedTask(db, { task_id: id, tenant_id: 'default', state: 'done', created_at: new Date(base + k * MIN - 2 * MIN).toISOString(), updated_at: new Date(base + k * MIN).toISOString(), conversation_id: 'conv-hm', request_text: 'do the thing' });
          setModel(db, id, HAIKU);
        }
        seedTask(db, { task_id: `vi-hmf${i}`, tenant_id: 'default', state: 'done', created_at: new Date(base + 3 * MIN).toISOString(), updated_at: new Date(base + 4 * MIN).toISOString(), conversation_id: 'conv-hm', request_text: 'No, I meant Billy' });
      }
      db.close();
      const out = await detectD13(detectorCtx(ph, NOW)).finish();
      assert.equal(out.findings.length, 1, JSON.stringify(out.findings));
      assert.equal(out.findings[0].count, 5);
      assert.ok(out.findings[0].evidence.every((e) => /^vi-hm\d1$/.test(e.ref)), JSON.stringify(out.findings[0].evidence.map((e) => e.ref)));
    });

    it('i. only the earliest follow-up counts: a later correction after a neutral follow-up is not paired', async () => {
      const db = await ledger();
      const ids = seedModel(db, 'h', HAIKU, 10, 0);
      ids.forEach((id, i) => {
        const ans = db.prepare('SELECT updated_at FROM tasks WHERE task_id = ?').get(id) as { updated_at: string };
        const at = Date.parse(ans.updated_at) + 5 * MIN;
        seedTask(db, { task_id: `vi-hlate${i}`, tenant_id: 'default', state: 'done', created_at: new Date(at).toISOString(), updated_at: new Date(at + MIN).toISOString(), conversation_id: `conv-h-${i}`, request_text: 'No, that is wrong' });
      });
      seedModel(db, 'o', OPUS, 10, 0);
      db.close();
      assert.deepEqual((await detectD13(detectorCtx(ph, NOW)).finish()).findings, []);
    });

    it('j. a follow-up created at exactly the answer time is not a follow-up (interval is open at the start)', async () => {
      const db = await ledger();
      seedModel(db, 'h', HAIKU, 10, 5, { gapMin: 0 });
      seedModel(db, 'o', OPUS, 10, 1);
      db.close();
      assert.deepEqual((await detectD13(detectorCtx(ph, NOW)).finish()).findings, []);
    });

    it('k. cue matcher: every brief cue matches, near-miss words do not', () => {
      for (const t of ['No', 'no, wait', 'Wait what', 'Why did it fail?', "That's not it", 'thats not it', 'That\u2019s not it',
        "you didn't send it", 'you did not send it', 'Did you check?', 'I said Billy', 'I meant Billy', 'he meant Billy', 'she meant Billy',
        'not what I asked', 'this is wrong', 'still not working', 'try that again', "I didn't understand", 'I did not understand',
        'how are you planning to do it', 'you idiot']) assert.equal(isD13Correction(t), true, t);
      for (const t of ['now do it', 'I know', 'Go ahead', 'Nothing else', 'whylist', 'waiting', 'againstthe grain', 'rewrong', 'thanks', '']) {
        assert.equal(isD13Correction(t), false, t);
      }
    });

    it('e. equal rates give no finding', async () => {
      const db = await ledger();
      seedModel(db, 'h', HAIKU, 10, 4);
      seedModel(db, 'o', OPUS, 10, 4);
      db.close();
      assert.deepEqual((await detectD13(detectorCtx(ph, NOW)).finish()).findings, []);
    });

    it('f. a follow-up in a different conversation is never paired', async () => {
      const db = await ledger();
      seedModel(db, 'h', HAIKU, 10, 5, { sameConv: false, spacingMin: 40 });
      seedModel(db, 'o', OPUS, 10, 1);
      db.close();
      assert.deepEqual((await detectD13(detectorCtx(ph, NOW)).finish()).findings, []);
    });

    it('g. non-operator tenant tasks are ignored when the tenants table has a role column', async () => {
      const db = await ledger();
      db.exec("CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT)");
      db.exec("INSERT INTO tenants VALUES ('default','operator'), ('member1','member')");
      seedModel(db, 'h', HAIKU, 10, 6, { tenant: 'member1' });
      seedModel(db, 'o', OPUS, 10, 1);
      db.close();
      assert.deepEqual((await detectD13(detectorCtx(ph, NOW)).finish()).findings, []);
    });

    it('g2. the same Haiku rows under the operator tenant are flagged (the filter is what silenced g)', async () => {
      const db = await ledger();
      db.exec("CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT)");
      db.exec("INSERT INTO tenants VALUES ('default','operator'), ('member1','member')");
      seedModel(db, 'h', HAIKU, 10, 6);
      seedModel(db, 'o', OPUS, 10, 1);
      db.close();
      const out = await detectD13(detectorCtx(ph, NOW)).finish();
      assert.equal(out.findings.length, 1);
      assert.equal(out.findings[0].count, 6);
    });

    it('returns partial: true when the row budget trips, and nothing when worker_model is absent', async () => {
      const db = await ledger();
      seedModel(db, 'h', HAIKU, 10, 5);
      seedModel(db, 'o', OPUS, 10, 1);
      // collectRows only checks the budget every 256 rows, so pad the window past that.
      for (let i = 0; i < 260; i++) seedTask(db, { task_id: `vi-pad${i}`, state: 'done', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, 2 * H) });
      db.close();
      const out = await detectD13(detectorCtx(ph, NOW, { overBudget: () => true })).finish();
      assert.equal(out.partial, true);

      const ph3 = await mkdtemp(join(tmpdir(), 'pa-systemic-ledger-'));
      try {
        const db3 = await createFixtureLedger(ph3);
        seedTask(db3, { task_id: 'vi-nomodel', state: 'done', created_at: isoAgo(NOW, H), updated_at: isoAgo(NOW, H) });
        db3.close();
        assert.deepEqual(await detectD13(detectorCtx(ph3, NOW)).finish(), { findings: [], minor: [] });
      } finally {
        await rm(ph3, { recursive: true, force: true });
      }
    });
  });
});
