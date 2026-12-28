/**
 * D14 — routing quality (2026-12-16). The other detectors see routing BREAK; this
 * one sees it choose badly: the operator changing its pick, conversations moved or
 * left in the default place, easy messages handled as hard ones, decisions made
 * blind to the remaining allowance, answers corrected more often than before, and
 * the nightly notes run not reading conversations.
 *
 * A day holds too few decisions to judge, so every rate covers the seven days up to
 * `untilMs`; the two weeks before that are the comparison. Detector-only: it never
 * changes a routing setting. Reads the ledger, the routing decision log and the
 * notes watermark, all read-only.
 */
import type Database from 'better-sqlite3';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { openSqliteDb } from './sqlite-driver.js';
import { isD13Correction, latestAnswerBefore } from './systemic-ledger-detectors.js';
import {
  MAJOR_RULE,
  SYSTEMIC_FAMILY,
  type DetectorFactory,
  type DetectorOutput,
  type Evidence,
  type Finding,
  type SubsystemOwner,
  type SystemicFamilyKey,
} from './systemic-types.js';

const DAY = 86_400_000;
const WINDOW_MS = 7 * DAY;
const BASELINE_MS = 14 * DAY;
const FOLLOWUP_MS = 15 * 60_000;
/** Minimum bad cases and minimum share before a rate is worth a line in the report. */
export const D14_LIMITS = {
  overridden: { min: 3, share: 0.2 },
  moved: { min: 3, share: 0.15 },
  defaultPlace: { min: 10, share: 0.6 },
  overrated: { min: 3, share: 0.25 },
  blind: { min: 10, share: 0.8 },
  corrections: { min: 5, growth: 1.5 },
  notesLagMs: 2 * DAY,
} as const;
const DEFAULT_PLACE_RE = /no existing area fits|not clear where it belongs|no routing judgment/i;

interface Hit { ref: string; at: string; excerpt?: string; kind?: Evidence['kind'] }

function finding(
  family: SystemicFamilyKey, majorRule: string, owner: SubsystemOwner, hits: Hit[], stats: Record<string, number>,
): Finding {
  const at = hits.map((h) => h.at).sort();
  return {
    detector: 'D14', family, majorRule, owner, mode: 'new', severity: 'warn',
    count: hits.length, firstSeen: at[0], lastSeen: at[at.length - 1],
    evidence: hits.slice(-10).map((h) => ({ kind: h.kind ?? 'ledger-task', ref: h.ref, at: h.at, ...(h.excerpt ? { excerpt: h.excerpt.slice(0, 200) } : {}) })),
    stats,
  };
}

const pct = (n: number, of: number): number => (of === 0 ? 0 : Math.round((n / of) * 100));

function columns(db: Database.Database, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
}

interface TaskRow { task_id: string; conv: string; source: string; state: string; created_at: string; updated_at: string; request_text: string | null; routing_reason: string | null; worker_model: string | null }

function ledgerFindings(db: Database.Database, untilMs: number): { findings: Finding[]; newestTurn?: string } {
  const out: Finding[] = [];
  const since = new Date(untilMs - WINDOW_MS).toISOString();
  const base = new Date(untilMs - WINDOW_MS - BASELINE_MS).toISOString();
  const until = new Date(untilMs).toISOString();
  const cols = columns(db, 'tasks');
  const col = (n: string): string => (cols.has(n) ? n : `NULL AS ${n}`);
  const tenant = columns(db, 'tenants').has('role') ? " AND tenant_id IN (SELECT tenant_id FROM tenants WHERE role = 'operator')" : '';
  const tasks = db.prepare(
    `SELECT task_id, conversation_id AS conv, source, state, created_at, updated_at, request_text, ${col('routing_reason')}, ${col('worker_model')}
       FROM tasks WHERE source IN ('voice','text') AND created_at >= ? AND created_at <= ?${tenant} ORDER BY created_at`,
  ).all(base, until) as TaskRow[];

  // 1. The operator changed or removed the pick routing made for a mid-work message.
  if (columns(db, 'followups').size > 0) {
    const rows = db.prepare(
      `SELECT task_id, kind, decided_by, state, created_at FROM followups
         WHERE requested = 'auto' AND kind IS NOT NULL AND created_at >= ? AND created_at <= ?${tenant} ORDER BY created_at`,
    ).all(base, until) as Array<{ task_id: string; kind: string; decided_by: string | null; state: string; created_at: string }>;
    const changed = (r: { decided_by: string | null; state: string }): boolean => r.decided_by === 'operator' || r.state === 'removed';
    const now = rows.filter((r) => r.created_at >= since);
    const before = rows.filter((r) => r.created_at < since);
    const bad = now.filter(changed);
    if (bad.length >= D14_LIMITS.overridden.min && bad.length / now.length >= D14_LIMITS.overridden.share) {
      out.push(finding(SYSTEMIC_FAMILY.routingOverridden, MAJOR_RULE.routingOverridden, 'model-router',
        bad.map((r) => ({ ref: r.task_id, at: r.created_at, excerpt: r.state === 'removed' ? `its ${r.kind} pick was removed` : `ended as ${r.kind} after the operator stepped in` })),
        { decisions: now.length, changedPct: pct(bad.length, now.length), previousPct: pct(before.filter(changed).length, before.length) }));
    }
  }

  // 2. New conversations moved to another place, or mostly left in the default one.
  const roots = tasks.filter((t) => t.conv === t.task_id && t.created_at >= since);
  const rootIds = new Set(roots.map((t) => t.task_id));
  const moved = new Map<string, Hit>();
  for (const e of db.prepare("SELECT task_id, ts, payload_json FROM events WHERE kind = 'task.rerouted' AND ts >= ? AND ts <= ?").all(since, until) as Array<{ task_id: string; ts: string; payload_json: string }>) {
    if (!rootIds.has(e.task_id)) continue;
    let p: { from?: unknown; to?: unknown } = {};
    try { p = JSON.parse(e.payload_json) as typeof p; } catch { continue; }
    if (typeof p.from === 'string' && typeof p.to === 'string' && p.from !== '' && p.from !== p.to) moved.set(e.task_id, { ref: e.task_id, at: e.ts, excerpt: 'moved to another place after routing' });
  }
  const unplaced = roots.filter((t) => DEFAULT_PLACE_RE.test(t.routing_reason ?? '')).map((t): Hit => ({ ref: t.task_id, at: t.created_at, excerpt: 'left in the default place' }));
  const overMoved = moved.size >= D14_LIMITS.moved.min && moved.size / roots.length >= D14_LIMITS.moved.share;
  const overDefault = unplaced.length >= D14_LIMITS.defaultPlace.min && unplaced.length / roots.length >= D14_LIMITS.defaultPlace.share;
  if (overMoved || overDefault) {
    const hits = new Map<string, Hit>();
    for (const h of [...(overDefault ? unplaced : []), ...(overMoved ? moved.values() : [])]) hits.set(h.ref, h);
    out.push(finding(SYSTEMIC_FAMILY.routingMisplaced, MAJOR_RULE.routingMisplaced, 'model-router', [...hits.values()],
      { newConversations: roots.length, movedPct: pct(moved.size, roots.length), defaultPlacePct: pct(unplaced.length, roots.length) }));
  }

  // 3. Answers whose next message corrects them, against the two weeks before.
  const byConv = new Map<string, TaskRow[]>();
  for (const t of tasks) byConv.set(t.conv, [...(byConv.get(t.conv) ?? []), t]);
  const rate = { now: { n: 0, c: 0 }, before: { n: 0, c: 0 } };
  const corrected: Hit[] = [];
  for (const rows of byConv.values()) {
    const answers = rows.filter((r) => r.state === 'done');
    for (const a of rows) {
      const done = Date.parse(a.updated_at);
      if (a.state !== 'done' || !a.worker_model || !Number.isFinite(done)) continue;
      const bucket = a.updated_at >= since ? rate.now : rate.before;
      bucket.n += 1;
      const next = rows.find((f) => Date.parse(f.created_at) > done);
      if (!next || Date.parse(next.created_at) > done + FOLLOWUP_MS || !isD13Correction(next.request_text ?? '')) continue;
      // Only the latest answer before the message owns the correction.
      if (latestAnswerBefore(answers, Date.parse(next.created_at)) !== a) continue;
      bucket.c += 1;
      if (bucket === rate.now) corrected.push({ ref: a.task_id, at: next.created_at, excerpt: `then: ${(next.request_text ?? '').slice(0, 140)}` });
    }
  }
  const { now, before } = rate;
  if (now.c >= D14_LIMITS.corrections.min && before.n >= 20 && now.c * before.n >= D14_LIMITS.corrections.growth * before.c * now.n) {
    corrected.sort((a, b) => (a.at < b.at ? -1 : 1));
    out.push(finding(SYSTEMIC_FAMILY.routingCorrections, MAJOR_RULE.routingCorrections, 'model-router', corrected,
      { answers: now.n, correctedPct: pct(now.c, now.n), previousPct: pct(before.c, before.n) }));
  }
  const newest = tasks[tasks.length - 1]?.created_at;
  return { findings: out, ...(newest !== undefined ? { newestTurn: newest } : {}) };
}

interface ShadowLine { at?: string; store?: string; conversation?: string; score?: number; effortScore?: number; headroom?: Record<string, unknown>; chosen?: { worker?: string } }

function decisionLogFindings(path: string, untilMs: number): Finding[] {
  if (!existsSync(path)) return [];
  const since = new Date(untilMs - WINDOW_MS).toISOString();
  const dayAgo = new Date(untilMs - DAY).toISOString();
  const until = new Date(untilMs).toISOString();
  const seen = new Set<string>();
  const easy: Hit[] = [];
  const raised: Hit[] = [];
  const decided: Hit[] = [];
  const blind: Hit[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    let r: ShadowLine;
    try { r = JSON.parse(line) as ShadowLine; } catch { continue; }
    if (!r || typeof r.at !== 'string' || r.store !== 'voice-inbox' || r.at > until || typeof r.score !== 'number') continue;
    // A conversation's FIRST message carries no held level, so an easy opener
    // handled as hard is a fault; a short follow-up keeping the level is not.
    const opener = typeof r.conversation === 'string' && !seen.has(r.conversation);
    if (typeof r.conversation === 'string') seen.add(r.conversation);
    if (r.at >= since && opener && r.score <= 2) {
      const hit: Hit = { ref: r.at, at: r.at, kind: 'shadow-line', excerpt: `rated ${r.score}, handled at ${r.effortScore ?? r.score}` };
      easy.push(hit);
      if ((r.effortScore ?? r.score) >= 3) raised.push(hit);
    }
    const worker = r.chosen?.worker;
    if (r.at >= dayAgo && typeof worker === 'string' && r.headroom && worker in r.headroom) {
      const hit: Hit = { ref: r.at, at: r.at, kind: 'shadow-line', excerpt: `${worker}: remaining allowance unknown` };
      decided.push(hit);
      if (typeof r.headroom[worker] !== 'number') blind.push(hit);
    }
  }
  const out: Finding[] = [];
  if (raised.length >= D14_LIMITS.overrated.min && raised.length / easy.length >= D14_LIMITS.overrated.share) {
    out.push(finding(SYSTEMIC_FAMILY.routingOverrated, MAJOR_RULE.routingOverrated, 'model-router', raised, { easyOpeners: easy.length, raisedPct: pct(raised.length, easy.length) }));
  }
  if (blind.length >= D14_LIMITS.blind.min && blind.length / decided.length >= D14_LIMITS.blind.share) {
    out.push(finding(SYSTEMIC_FAMILY.routingBlind, MAJOR_RULE.routingBlind, 'rate-limits', blind, { decisions: decided.length, blindPct: pct(blind.length, decided.length) }));
  }
  return out;
}

/** The nightly notes run reads new conversations and then moves its watermark
 *  (consolidation_turn_select.py). No watermark file = the run is not installed. */
function notesFinding(paHome: string, newestTurn: string | undefined, untilMs: number): Finding[] {
  if (newestTurn === undefined) return [];
  let mark: { lastTurnTs?: string; lastLedgerTs?: string };
  try { mark = JSON.parse(readFileSync(join(paHome, 'conversation-history.turn-watermark.json'), 'utf8')) as typeof mark; } catch { return []; }
  const read = mark.lastLedgerTs ?? mark.lastTurnTs;
  const readMs = Date.parse(read ?? '');
  if (!Number.isFinite(readMs) || Date.parse(newestTurn) <= readMs || untilMs - readMs < D14_LIMITS.notesLagMs) return [];
  return [finding(SYSTEMIC_FAMILY.notesUnread, MAJOR_RULE.notesUnread, 'voice-inbox-ledger',
    [{ ref: 'conversation-history.turn-watermark.json', at: newestTurn, kind: 'file', excerpt: `newest message ${newestTurn}, last one read ${read}` }],
    { daysBehind: Math.floor((untilMs - readMs) / DAY) })];
}

export const detectD14: DetectorFactory = (ctx) => ({
  id: 'D14',
  finish: async (): Promise<DetectorOutput> => {
    const findings = decisionLogFindings(ctx.shadowPath, ctx.untilMs);
    const ledger = join(ctx.paHome, 'voice-inbox', 'ledger.sqlite');
    if (existsSync(ledger)) {
      const db = openSqliteDb(ledger, { readonly: true, fileMustExist: true });
      try {
        db.pragma('busy_timeout = 3000');
        const l = ledgerFindings(db, ctx.untilMs);
        findings.push(...l.findings, ...notesFinding(ctx.paHome, l.newestTurn, ctx.untilMs));
      } finally {
        db.close();
      }
    }
    return { findings, minor: [] };
  },
});
