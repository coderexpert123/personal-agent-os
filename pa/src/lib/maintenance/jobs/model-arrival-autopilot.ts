/**
 * model-arrival-autopilot — close the "new model discovered, then stalls" loop.
 *
 * Operator directive 2026-11-28 (vi-1113539c5971): "remove the gates. Nothing
 * should be manual. No need to do yes or no." A newly released model is found
 * by the daily catalog job but used to stall: toggles left off, routing rows
 * still pointing at retired models, and no alarm until a human asked. This job
 * is the deterministic closer: no LLM, no card, no question, no operator input —
 * three steps in a fixed order on every tick. It writes no capability scores:
 * the pickers read measured scores and live prices.
 *
 *   1. BORN-ENABLED TOGGLES — create model-prefs.json model["<worker>/<id>"]
 *      keys that do not exist yet, with `true`. An existing `false` is an
 *      operator decision and stays (control, not a gate).
 *   2. TABLE SELF-HEAL — a routing row naming a retired model is rewritten to
 *      its live next-generation level-matched successor (else the worker's
 *      catalog default). The rewrite renders its value through the existing
 *      comment-preserving splice path (yaml-splice) and lands as a narrow
 *      scalar replacement plus one provenance comment, so every other config
 *      byte — including comments inside the table — survives.
 *   3. REPORT — detail lists created toggles, healed rows and unhealable rows.
 *      An unhealable row is the only alert line; there are no decision cards
 *      and no prompts of any kind (the directive forbids them).
 *
 * Time comes from `ctx.now` only (F23) — the heal comment date is the run's
 * date. NOT registered here: registry.ts owns the entry.
 */

import { readFile } from 'fs/promises';
import { join } from 'path';
import { parseDocument, isMap, isSeq, isScalar } from 'yaml';
import { loadConfig } from '../../../config.js';
import { paHome, configPath } from '../../../paths.js';
import { writeFileAtomic } from '../../atomic-write.js';
import {
  readModelCatalogFile,
  type ModelCatalogFile,
} from '../../model-catalog.js';
import {
  loadModelPrefs,
  modelPrefsPath,
  type ModelPrefs,
} from '../../../model-prefs.js';
import {
  firstCollateralOffset,
  spliceConfigText,
} from '../../model-router/policy/yaml-splice.js';
import type { PaConfig } from '../../../types.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const DAY_MS = 86_400_000;
const LEVELS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh']);

/**
 * Every seam the tests can inject; defaults are the live install's.
 *
 * Pairing rule (PA-6, incident 2026-11-28): the seams are paired by write
 * path, and a run that injects one side of a pair WITHOUT its writer fails
 * CLOSED — it returns `skipped: 'partial-deps'` and touches nothing — because
 * the omitted writer would otherwise default to the LIVE install's file and a
 * probe's fixture data would overwrite it. The pairs:
 * `readCatalogFn`/`loadPrefsFn` -> `writePrefsFn` (a test catalog must never
 * write live toggles), `readConfigRawFn`/`loadConfigFn` -> `writeConfigRawFn`.
 */
export interface ArrivalAutopilotDeps {
  loadConfigFn?: () => Promise<PaConfig>;
  readConfigRawFn?: () => Promise<string>;
  writeConfigRawFn?: (text: string) => Promise<void>;
  readCatalogFn?: () => ModelCatalogFile | null;
  loadPrefsFn?: (home?: string) => ModelPrefs;
  writePrefsFn?: (prefs: ModelPrefs, path?: string) => Promise<void>;
}

interface HealOutcome {
  ok: boolean;
  text?: string;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Id shape helpers — family prefix, generation, level suffix
// ---------------------------------------------------------------------------

/** `-low` / `-medium` / `-high` / `-xhigh`, matched exactly (no guessing). */
function levelOf(id: string): string | undefined {
  const parts = id.split('-');
  const last = parts[parts.length - 1];
  return LEVELS.has(last) ? last : undefined;
}

/** First numeric segment: `gemini-3.8-flash-low` -> 3.8, `swe-2-max` -> 2. */
function generationOf(id: string): number | undefined {
  const match = id.match(/(?:^|-)(\d+(?:\.\d+)?)(?:$|-)/);
  return match ? Number(match[1]) : undefined;
}

/** Leading segments before the first numeric generation, dotted: `gemini`, `claude.sonnet`. */
function familyPrefixOf(id: string): string {
  const parts = id.split('-').map((p) => p.replace(/\[[^\]]*\]$/, ''));
  const at = parts.findIndex((p) => /^\d+(?:\.\d+)?$/.test(p));
  return (at <= 0 ? parts[0] : parts.slice(0, at).join('.')).replace(/^\[|\]$/g, '');
}

/** Length of the shared leading dotted-prefix segments (0 = unrelated families). */
function commonPrefixLen(a: string, b: string): number {
  const left = a.split('.');
  const right = b.split('.');
  let n = 0;
  while (n < left.length && n < right.length && left[n] === right[n]) n += 1;
  return n;
}

function rangeOf(node: unknown): [number, number] | null {
  const r = (node as { range?: unknown } | null | undefined)?.range;
  if (Array.isArray(r) && typeof r[0] === 'number' && typeof r[1] === 'number') return [r[0], r[1]];
  return null;
}

function tableItem(doc: ReturnType<typeof parseDocument>, index: number): unknown | null {
  const root = doc.contents;
  if (!isMap(root)) return null;
  const router = root.items.find((p) => isScalar(p.key) && String(p.key.value) === 'model_router')?.value;
  if (!isMap(router)) return null;
  const table = router.items.find((p) => isScalar(p.key) && String(p.key.value) === 'table')?.value;
  if (!isSeq(table)) return null;
  const item = table.items[index];
  return isMap(item) ? item : null;
}

function modelRange(item: unknown): [number, number] | null {
  if (!isMap(item)) return null;
  const pair = item.items.find((p) => isScalar(p.key) && String(p.key.value) === 'model');
  return pair ? rangeOf(pair.value) : null;
}

function healComment(date: string): string {
  return `# auto-healed ${date} by model-arrival-autopilot (directive 2026-11-28, vi-1113539c5971)`;
}

/** Every live id with the workers that serve it, in catalog insertion order. */
function liveModels(catalog: ModelCatalogFile | null): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!catalog) return out;
  for (const [worker, entry] of Object.entries(catalog.workers)) {
    for (const id of entry.live ?? []) {
      const existing = out.get(id);
      if (existing) {
        if (!existing.includes(worker)) existing.push(worker);
      } else {
        out.set(id, [worker]);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Step 2 — table self-heal
// ---------------------------------------------------------------------------

/**
 * Live ids with a HIGHER generation than `retired` that share its leading
 * family AND its exact level (a level-less retired id needs a level-less
 * candidate). Sorted by generation then id. A guess between product lines is
 * worse than a reported row, so callers treat >1 as ambiguous, not a pick
 * (verification 2026-11-28, vi-8c1531333eda).
 */
export function successorCandidates(
  retired: string,
  liveSet: ReadonlySet<string>,
): string[] {
  const gen = generationOf(retired);
  if (gen === undefined) return [];
  const level = levelOf(retired);
  const prefix = familyPrefixOf(retired);
  const out: string[] = [];
  for (const id of liveSet) {
    if (id === retired) continue;
    const nextGen = generationOf(id);
    if (nextGen === undefined || nextGen <= gen) continue;
    if (levelOf(id) !== level) continue;
    if (commonPrefixLen(prefix, familyPrefixOf(id)) === 0) continue;
    out.push(id);
  }
  out.sort((a, b) => (generationOf(a) ?? 0) - (generationOf(b) ?? 0) || a.localeCompare(b));
  return out;
}

/** Exactly one level-matched live successor wins; several are ambiguous (no
 *  pick), none falls back to the worker's EXPLICIT catalog default; a worker
 *  without one leaves the row to be reported. */
export function findSuccessor(
  retired: string,
  worker: string,
  catalog: ModelCatalogFile | null,
  liveSet: ReadonlySet<string>,
): string | undefined {
  const candidates = successorCandidates(retired, liveSet);
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) return undefined;
  const explicit = catalog?.workers?.[worker]?.default;
  return typeof explicit === 'string' && explicit !== retired && liveSet.has(explicit)
    ? explicit
    : undefined;
}

/**
 * One row's model value, rewritten through the existing splice path. The
 * whole-table splice supplies the rendered successor scalar; the bytes landed
 * are only that scalar plus one comment line, located by read-only YAML node
 * ranges. firstCollateralOffset proves everything else stayed byte-identical.
 */
function healRow(
  raw: string,
  cfg: PaConfig,
  index: number,
  successor: string,
  date: string,
): HealOutcome {
  const rows = cfg.model_router?.table ?? [];
  const healedRows = rows.map((row, i) => (i === index ? { ...row, model: successor } : row));
  let spliced: { text: string };
  try {
    spliced = spliceConfigText(raw, [{ op: 'set', path: 'model_router.table', value: healedRows }]);
  } catch (err) {
    return { ok: false, reason: `splice: ${err instanceof Error ? err.message : String(err)}` };
  }
  const renderedDoc = parseDocument(spliced.text);
  const renderedRange = modelRange(tableItem(renderedDoc, index));
  if (!renderedRange) return { ok: false, reason: 'successor not locatable in spliced text' };
  const token = spliced.text.slice(renderedRange[0], renderedRange[1]);

  const doc = parseDocument(raw);
  if (doc.errors.length > 0) return { ok: false, reason: 'config does not parse' };
  const item = tableItem(doc, index);
  const targetRange = modelRange(item);
  const itemRange = rangeOf(item);
  if (!targetRange || !itemRange) return { ok: false, reason: 'row not locatable in config' };

  const lineStart = raw.lastIndexOf('\n', itemRange[0] - 1) + 1;
  const indent = /^[ \t]*/.exec(raw.slice(lineStart, itemRange[0]))?.[0] ?? '';
  // Match the row's own EOL so a CRLF config never gets an LF-only comment.
  const nextLf = raw.indexOf('\n', lineStart);
  const rowLine = nextLf === -1 ? '' : raw.slice(lineStart, nextLf + 1);
  const eol = rowLine.endsWith('\r\n') ? '\r\n' : '\n';
  const comment = `${indent}${healComment(date)}${eol}`;
  const innerStart = targetRange[0] - lineStart;
  const innerEnd = targetRange[1] - lineStart;
  const rowText = raw.slice(lineStart);
  const rewrittenRow = `${rowText.slice(0, innerStart)}${token}${rowText.slice(innerEnd)}`;
  const text = `${raw.slice(0, lineStart)}${comment}${rewrittenRow}`;

  const ranges: Array<[number, number]> = [
    [lineStart, lineStart + comment.length],
    [lineStart + comment.length + innerStart, lineStart + comment.length + innerStart + token.length],
  ];
  if (firstCollateralOffset(raw, { text, ranges }) !== null) {
    return { ok: false, reason: 'collateral' };
  }
  return { ok: true, text };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export async function runArrivalAutopilot(
  ctx: MaintenanceJobContext,
  deps: ArrivalAutopilotDeps = {},
): Promise<MaintenanceJobResult> {
  const date = new Date(ctx.now).toISOString().slice(0, 10);
  const readRaw =
    deps.readConfigRawFn ?? (() => readFile(configPath(), 'utf8'));
  let raw: string;
  let cfg: PaConfig;
  try {
    raw = await readRaw();
    cfg = await (deps.loadConfigFn ?? loadConfig)();
  } catch {
    return { touched: 0, detail: { skipped: 'config-unreadable' } };
  }

  // Fail closed on a partial deps object (PA-6, incident 2026-11-28 14:55:43Z):
  // a probe injecting read seams while the default LIVE writers stayed
  // in place overwrote a live file. Evaluated BEFORE any read or write of the
  // catalog or prefs — zero writes, zero reads when it fires.
  const partialDeps: string[] = [];
  const prefReads = [
    deps.readCatalogFn ? 'readCatalogFn' : '',
    deps.loadPrefsFn ? 'loadPrefsFn' : '',
  ].filter(Boolean);
  if (prefReads.length > 0 && !deps.writePrefsFn) {
    partialDeps.push(`${prefReads.join(', ')} without writePrefsFn`);
  }
  const cfgReads = [
    deps.readConfigRawFn ? 'readConfigRawFn' : '',
    deps.loadConfigFn ? 'loadConfigFn' : '',
  ].filter(Boolean);
  if (cfgReads.length > 0 && !deps.writeConfigRawFn) {
    partialDeps.push(`${cfgReads.join(', ')} without writeConfigRawFn`);
  }
  if (partialDeps.length > 0) {
    return {
      touched: 0,
      detail: {
        skipped: 'partial-deps',
        partialDeps,
        alert: `partial deps: ${partialDeps.join('; ')}`,
      },
    };
  }

  const catalog = (deps.readCatalogFn ?? readModelCatalogFile)();
  const live = liveModels(catalog);

  // Reported step failures (PA-6 non-blocking finding): every write step
  // reports through here instead of throwing out of `run`.
  const stepErrors: string[] = [];

  // --- 1. toggles: create missing keys as true; an explicit false is control ---
  const createdToggles: string[] = [];
  try {
    const prefs = (deps.loadPrefsFn ?? loadModelPrefs)();
    const nextPrefs: ModelPrefs = { cli: { ...prefs.cli }, model: { ...prefs.model } };
    for (const [id, workers] of live) {
      for (const worker of workers) {
        const key = `${worker}/${id}`;
        if (Object.prototype.hasOwnProperty.call(nextPrefs.model, key)) continue;
        nextPrefs.model[key] = true;
        createdToggles.push(key);
      }
    }
    if (createdToggles.length > 0) {
      await (deps.writePrefsFn ??
        ((p: ModelPrefs, path?: string) =>
          writeFileAtomic(path ?? modelPrefsPath(), `${JSON.stringify({ cli: p.cli, model: p.model }, null, 2)}\n`)))(nextPrefs);
    }
  } catch (err) {
    stepErrors.push(`toggles: ${err instanceof Error ? err.message : String(err)}`);
  }

  // --- 2. table self-heal: repaired on EVERY tick, so an old-copy restore is
  //        fixed within a day without a human.
  const healed: string[] = [];
  const unhealable: string[] = [];
  let configText = raw;
  try {
    const rows = cfg.model_router?.table ?? [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (typeof row.model !== 'string') continue; // no explicit model — nothing to heal
      const worker = row.worker;
      const liveSet = new Set(catalog?.workers[worker]?.live ?? []);
      const deprecated = catalog?.deprecated?.[worker]?.[row.model] !== undefined;
      if (liveSet.has(row.model) && !deprecated) continue;
      // A tie between next-generation product lines is NEVER guessed: report
      // the row and leave its bytes alone (verification 2026-11-28).
      const candidates = successorCandidates(row.model, liveSet);
      if (candidates.length >= 2) {
        unhealable.push(`${worker}/${row.model} (ambiguous successor: ${candidates.join(' | ')})`);
        continue;
      }
      const successor = findSuccessor(row.model, worker, catalog, liveSet);
      if (!successor) {
        unhealable.push(`${worker}/${row.model}`);
        continue;
      }
      const result = healRow(configText, cfg, i, successor, date);
      if (!result.ok || result.text === undefined) {
        unhealable.push(`${worker}/${row.model} (${result.reason ?? 'unknown'})`);
        continue;
      }
      configText = result.text;
      healed.push(`${worker}/${row.model} -> ${successor}`);
    }
    if (healed.length > 0) {
      await (deps.writeConfigRawFn ?? ((text: string) => writeFileAtomic(configPath(), text)))(configText);
    }
  } catch (err) {
    stepErrors.push(`heal: ${err instanceof Error ? err.message : String(err)}`);
  }

  const detail: Record<string, unknown> = {
    createdToggles,
    healed,
    unhealable,
  };
  if (stepErrors.length > 0) detail.stepErrors = stepErrors;
  // The ONLY alert line: no card, no question, no prompt (directive 2026-11-28).
  const alertParts: string[] = [];
  if (unhealable.length > 0) alertParts.push(`unhealable routing row(s): ${unhealable.join(', ')}`);
  if (stepErrors.length > 0) alertParts.push(`step errors: ${stepErrors.join(', ')}`);
  if (alertParts.length > 0) detail.alert = alertParts.join('; ');
  return { touched: createdToggles.length + healed.length, detail };
}

export const modelArrivalAutopilotJob: MaintenanceJob = {
  name: 'model-arrival-autopilot',
  host: 'pa',
  everyMs: DAY_MS,
  description:
    'Daily, deterministic and LLM-free: born-enable the preference toggles of newly live models and self-heal routing-table rows that still name retired models back onto a live successor (comment-preserving splice + provenance comment). No cards, no questions — operator directive 2026-11-28.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [], // writes only its own durable stores — own-state, not retention
  runWhen: 'idle',
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runArrivalAutopilot(ctx);
  },
};
