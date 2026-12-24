/**
 * A style note rewrites the answer it was left on (operator, 2026-12-23,
 * vi-98383df6a158: "the style flag should change the same turn"). Saving a note
 * on a finished answer restyles that same answer with a tool-less model call, so
 * it can reword, reorder, cut and reshape what is there and nothing more; a note
 * that needs new work says so instead. The first text is kept in
 * PA_HOME/answer-rewrites/<task>.json until it is put back.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { getTask, replaceAnswerText, type TaskRow } from './ledger.js';

export interface RewritePrompt { stable: string; turn: string }
export type RewriteModel = (prompt: RewritePrompt) => Promise<{ ok: true; text: string; model: string } | { ok: false }>;

export interface RewriteDeps { db: Database.Database; dir: string; model?: RewriteModel; nowFn?: () => number }

interface AnswerText { summary: string; short: string | null; structured: string | null }

export type RewriteState = 'working' | 'done' | 'needs-work' | 'unchanged' | 'failed' | 'restored';

export interface RewriteRecord {
  /** The newest request wins: an older one still running is dropped. */
  run: string;
  at: string;
  note: string;
  state: RewriteState;
  /** The first text, present exactly while the row holds a rewritten one. */
  original?: AnswerText;
  model?: string;
}

export interface RewriteView { state: RewriteState; rewritten: boolean; note: string }

/** A request still 'working' after this was cut off (a server restart). */
const STALE_MS = 5 * 60_000;
const MODEL_BUDGET_MS = 180_000;
const SHORT_MARK = '=== SHORT ===';
const ASKED_MAX = 4000;

const fileOf = (dir: string, taskId: string): string => join(dir, taskId + '.json');

function readRecord(dir: string, taskId: string): RewriteRecord | undefined {
  try {
    return JSON.parse(readFileSync(fileOf(dir, taskId), 'utf8')) as RewriteRecord;
  } catch {
    return undefined;
  }
}

function writeRecord(dir: string, taskId: string, record: RewriteRecord): void {
  mkdirSync(dir, { recursive: true });
  const tmp = fileOf(dir, taskId) + '.tmp';
  writeFileSync(tmp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, fileOf(dir, taskId));
}

/** What a task entry carries for the card; nothing when no rewrite was ever asked for. */
export function rewriteView(dir: string, taskId: string, now = Date.now()): { answer_rewrite?: RewriteView } {
  const r = readRecord(dir, taskId);
  if (!r) return {};
  const state = r.state === 'working' && now - Date.parse(r.at) > STALE_MS ? 'failed' : r.state;
  return { answer_rewrite: { state, rewritten: r.original !== undefined, note: r.note } };
}

export function rewritePrompt(asked: string, answer: string, note: string, wantsShort: boolean, first?: string): RewritePrompt {
  return {
    stable: [
      'You rewrite one answer an assistant already gave, following the reader\'s note on how it should have been.',
      'Use only what the answer already says, or what its first version said when one is given. Never add a fact, number, name, link, result or claim of work done.',
      'Keep what the reader still needs: names, numbers, dates, links, file names, warnings and anything they must do. Keep every line that starts with ::: exactly as it is.',
      'Keep the language of the answer unless the note asks for another.',
      'The screen shows headings, lists, bold, links and tables. Do not use backticks or code blocks unless the answer already does.',
      'If the note asks for something the answer does not hold (research, a check, an action, a different conclusion), reply with exactly NEEDS_WORK.',
      'If the note asks for no change to the text (praise, or only a remark on the model or the speed), reply with exactly UNCHANGED.',
      'Otherwise reply with the rewritten answer alone, in markdown, with no preamble.'
        + (wantsShort ? ` Then add a line ${SHORT_MARK} and, under it, one to three plain sentences that give its gist.` : ''),
    ].join('\n'),
    turn: `What was asked:\n<asked>\n${asked.slice(0, ASKED_MAX)}\n</asked>\n\nThe answer:\n<answer>\n${answer}\n</answer>`
      + (first !== undefined && first !== answer ? `\n\nIts first version, for anything cut since:\n<first>\n${first}\n</first>` : '')
      + `\n\nThe reader's note:\n<note>\n${note}\n</note>`,
  };
}

export function parseRewrite(text: string): { summary: string; short: string | null } | 'needs-work' | 'unchanged' | undefined {
  const bare = text.trim();
  if (/^NEEDS_WORK\b/.test(bare)) return 'needs-work';
  if (/^UNCHANGED\b/.test(bare)) return 'unchanged';
  const [body = '', short] = bare.split(SHORT_MARK);
  const summary = body.replace(/^<answer>\s*/, '').replace(/\s*<\/answer>$/, '').trim();
  if (summary === '') return undefined;
  return { summary, short: short?.trim() || null };
}

/** The middle model of the cheapest tool-less CLI: restyling a long answer must not lose facts. */
const defaultModel: RewriteModel = async (prompt) => {
  try {
    const [quick, resolution, redact] = await Promise.all([
      import('../../../pa/dist/src/lib/model-router/quick-ask.js'),
      import('../../../pa/dist/src/lib/model-router/model-resolution.js'),
      import('../../../pa/dist/src/lib/redact.js'),
    ]);
    // Text holding a key would come back with it masked, and replace the real one.
    if (String(redact.redactSecrets(prompt.turn)) !== prompt.turn) return { ok: false };
    const choice = await quick.resolveCheapestToolLessModel();
    if (!choice) return { ok: false };
    const model = resolution.resolveHopModel(choice.cli, { tier: 'standard', score: 2 }, resolution.loadModelResolutionDeps()).model ?? choice.model;
    const made = await quick.toolLessModelCall({ ...choice, model }, prompt, MODEL_BUDGET_MS);
    if (!made.ok) return { ok: false };
    // The CLI runner sends every @ as (at); put it back in what comes out.
    const text = prompt.turn.includes('(at)') ? made.text : made.text.replace(/\(at\)/g, '@');
    return { ok: true, text, model: made.model };
  } catch {
    return { ok: false };
  }
};

/**
 * Start a rewrite for a saved note. Returns undefined when there is nothing to
 * do (no finished answer, no note, or the same note already dealt with);
 * otherwise a promise that settles when the row is final.
 */
export function startRewrite(deps: RewriteDeps, task: TaskRow, note: string): Promise<void> | undefined {
  const summary = task.result_summary;
  if (note === '' || task.state !== 'done' || !summary) return undefined;
  const now = deps.nowFn ?? Date.now;
  const before = readRecord(deps.dir, task.task_id);
  if (before && before.note === note && rewriteView(deps.dir, task.task_id, now()).answer_rewrite?.state !== 'failed') return undefined;
  const run = randomUUID();
  const record: RewriteRecord = {
    run, at: new Date(now()).toISOString(), note, state: 'working',
    ...(before?.original ? { original: before.original } : {}),
  };
  writeRecord(deps.dir, task.task_id, record);
  replaceAnswerText(deps.db, task.tenant_id, task.task_id, null);

  return (async () => {
    const made = await (deps.model ?? defaultModel)(rewritePrompt(task.request_text, summary, note, !!task.result_short, record.original?.summary))
      .catch(() => ({ ok: false as const }));
    if (readRecord(deps.dir, task.task_id)?.run !== run) return;
    const parsed = made.ok ? parseRewrite(made.text) : undefined;
    const row = getTask(deps.db, task.tenant_id, task.task_id);
    const settle = (state: RewriteState): void => {
      writeRecord(deps.dir, task.task_id, { ...record, state });
      replaceAnswerText(deps.db, task.tenant_id, task.task_id, null);
    };
    if (parsed === 'needs-work' || parsed === 'unchanged') return settle(parsed);
    if (!made.ok || !parsed || !row || row.result_summary !== summary) return settle('failed');
    const original = record.original ?? { summary, short: row.result_short, structured: row.result_structured };
    // The first text is on disk before the row loses it.
    writeRecord(deps.dir, task.task_id, { ...record, state: 'done', original, model: made.model });
    const replaced = replaceAnswerText(deps.db, task.tenant_id, task.task_id, {
      expect: summary,
      summary: parsed.summary,
      short: original.short === null ? null : parsed.short,
      // Structured blocks render over the text, so a rewritten answer is text alone.
      structured: null,
    });
    if (!replaced) settle('failed');
  })().catch(() => {
    // The server closing under a running rewrite: the record goes stale and reads as failed.
  });
}

/** Put the first text back. False when the row holds no rewritten text. */
export function restoreAnswer(deps: RewriteDeps, task: TaskRow): boolean {
  const record = readRecord(deps.dir, task.task_id);
  const original = record?.original;
  if (!record || !original || !task.result_summary) return false;
  const restored = replaceAnswerText(deps.db, task.tenant_id, task.task_id, { expect: task.result_summary, ...original });
  if (!restored) return false;
  const { original: _dropped, ...rest } = record;
  writeRecord(deps.dir, task.task_id, { ...rest, run: randomUUID(), state: 'restored' });
  replaceAnswerText(deps.db, task.tenant_id, task.task_id, null);
  return true;
}
