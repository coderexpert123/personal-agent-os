// Shadow writer (spec 0.1.6). Appends ONE best-effort JSONL line per routed
// turn; NEVER contains turn text (topic key only), never throws, never
// blocks dispatch.

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadConfig } from '../../config.js';
import { paHome } from '../../paths.js';
import type { CapabilityTier, EffortScore } from '../../types.js';
import type { ContextStore } from './context-reader.js';

export interface ShadowRecord {
  at: string;
  topicKey: string;
  store: ContextStore;
  /** The voice-inbox conversation id, when the turn names one: the effort
   *  ratchet's key (effort-ratchet.ts). An id only, never text. */
  conversation?: string;
  textSource: 'ledger-request' | 'turn-text';
  tier?: CapabilityTier;
  score?: EffortScore;
  confidence?: number;
  chosen?: { worker: string; model?: string; effort?: string; outcome?: string };
  /** How `chosen` was picked (run-level.ts): the option, its score, the lowest
   *  score the difficulty allowed, the brain's probability. Absent = the fixed
   *  rules decided. */
  pick?: { option: string; worker: string; by: 'brain' | 'rule'; score?: number; bar?: number; p?: number; offered: number };
  /** The judged verdict on the answer before this message: what gave it, the
   *  probability that it missed, and how hard that turn was. The nightly
   *  model-scores-refresh job adds these up into this person's own results. */
  lastAnswer?: { model: string; effort?: string; missed: number; score?: number };
  /** The person's message showed the last answer missed, so this turn was moved
   *  above the model or level that gave it (run-level.ts). */
  raised?: true;
  /** The model the person asked for in this conversation ("use:<model>") or ruled
   *  out ("not:<model>"), read back by the next turn. */
  wish?: string;
  /** The run working on this turn asked to hand it up (voice-inbox step_up.py). */
  askedUp?: true;
  baseline: { worker: string };
  pinPresent: boolean;
  disagreement: boolean;
  /** Conversation stickiness (intent decision 19): true when the incumbent
   *  worker was kept inside its capability envelope ('sticky-keep'), false on
   *  a fresh resolve and on every fail-open record. `stickBreakReason` names
   *  WHY a recorded incumbent lost the keep: the need exceeded its envelope
   *  ('unsatisfiable'), it was unavailable ('unavailable'), it is a z.ai
   *  worker displaced inside the peak window ('peak-zai-last'), or it was
   *  displaced by an operator model-select pick ('manual-select', 2026-11-13
   *  wave — stamped ONLY on a displaced stick; a pick of the incumbent itself
   *  keeps sticky true with no word), or nothing it could run was good enough
   *  ('needs-stronger', run-level.ts). Present only on routed records where an
   *  incumbent existed. */
  sticky?: boolean;
  stickBreakReason?: 'unsatisfiable' | 'unavailable' | 'peak-zai-last' | 'manual-select' | 'needs-stronger';
  /** Decision 20 (§9.2): the probability-ordered candidate chain as RESOLVED
   *  (availability-filtered at resolve time, sticky keep reorders to
   *  incumbent-first). Bounded by fleet size; ids/probabilities only. */
  chain?: Array<{ worker: string; p?: number }>;
  /** Decisions 22/23 (§9.2): the placement answer. `candidates` = the count
   *  of candidate views offered; `truncated` = the section cap dropped some.
   *  NO candidate CONTENT — ids and counts only. */
  placement?: { choice: string; targets: string[]; candidates?: number; truncated?: boolean };
  /** Decision 24 (§9.2): the steer/wait answer. `inflight` = an in-flight
   *  run view was offered; `decision` present only when answered validly. */
  steerWait?: { inflight: boolean; decision?: 'steer' | 'wait' };
  /** D6 (2026-12-09): how many progress lines rode the ask — never their text. */
  progressLines?: number;
  /** routing-brain-owns-dispatch §0.6 (2026-10-19): the resume/fresh answer.
   *  Present ONLY when the resume ask was supplied AND the resume_mode answer
   *  was valid. `facts` is the mechanical facts block the ask was built from
   *  (enums/ints/booleans — no turn text); `baseline` is today's deterministic
   *  table verdict on those same facts; `disagreement` is true iff a baseline
   *  exists and differs from the answer's choice. */
  resume?: {
    choice: 'resume' | 'fresh';
    health?: number;
    facts: { capture: boolean; cli?: boolean; inflight: boolean | 'unknown'; mismatch: boolean; retries: number };
    baseline?: 'resume' | 'fresh';
    disagreement?: boolean;
  };
  /** Effort stickiness (2026-09-22 SPEC): the score actually projected this
   *  turn — on 'fresh'/'up'/'down' the effective score, on 'held' the
   *  carried-forward level. The next turn's held level reads this back (`?? score` pre-feature lines). */
  effortScore?: EffortScore;
  /** Effort-stickiness move: 'fresh' (no history), 'up', 'held' or 'down'. */
  effortMove?: 'fresh' | 'up' | 'held' | 'down';
  /** Scoring stage (SPEC §2.11): 'live' — the scored order drove the actual chain. */
  scoring?: 'live';
  /** Per-distinct-worker best score, in scored order, ≤ 8 entries. `s` is
   *  rounded to 3 decimals. */
  scores?: Array<{ worker: string; s: number }>;
  /** Per-distinct-table-worker headroom, 2-decimal numbers or 'unknown'. */
  headroom?: Record<string, number | 'unknown'>;
  /** Workers demoted by low headroom (non-empty only). */
  headroomDemoted?: string[];
  reason: string;
}

const MAX_LINE = 2000;

/** Where the router writes: `model_router.shadow_path`, else under PA_HOME. */
export async function shadowLogPath(): Promise<string> {
  const fallback = join(paHome(), 'model-router-shadow.jsonl');
  try { return (await loadConfig()).model_router?.shadow_path ?? fallback; } catch { return fallback; }
}

/**
 * Append ONE line, best-effort, never throws, never blocks dispatch.
 * Line <= 1500 chars (reason truncated to 200). NO TURN TEXT in any field.
 */
export function appendShadowRecord(path: string, rec: ShadowRecord): void {
  try {
    const clean: ShadowRecord = { ...rec, reason: rec.reason.length > 200 ? rec.reason.slice(0, 200) : rec.reason };
    let line = JSON.stringify(clean);
    if (line.length > MAX_LINE) {
      line = JSON.stringify({ ...clean, reason: clean.reason.slice(0, 50) });
    }
    if (line.length > MAX_LINE) return;
    try {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, line + '\n', { encoding: 'utf8' });
    } catch {
      /* best-effort */
    }
  } catch {
    /* never throws */
  }
}
