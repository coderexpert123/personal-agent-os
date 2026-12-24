// What this person said about the model and thinking level of earlier turns
// (operator, 2026-12-23, vi-839cd72465a9: "flag that you've chosen a model
// effort combination that is too big or too less"). Voice-inbox writes one line
// per flag to PA_HOME/answer-flags.jsonl (projects/voice-inbox/src/answer-flags.ts);
// the newest line of a task is the one that counts, and one without `fit` takes
// an earlier flag back. The file holds the person's own words: it stays in
// PA_HOME and is the set a trained picker would learn from.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { paHome } from '../../paths.js';

export type Fit = 'heavy' | 'right' | 'light';
export interface AnswerFlag {
  at: string;
  task: string;
  conversation: string;
  /** When the flagged message was sent. */
  asked_at?: string;
  asked: string;
  model?: string;
  effort?: string;
  fit?: Fit;
  note?: string;
}

/** Earlier flags shown to the brain, and how much of each message. */
const SHOWN = 8;
const ASKED_CHARS = 240;

export const answerFlagsPath = (home?: string): string => join(home ?? paHome(), 'answer-flags.jsonl');

/** The flags that stand and say something about the setting, newest first.
 *  No file or a torn line = fewer flags, never a throw. */
export function readAnswerFlags(path: string = answerFlagsPath()): AnswerFlag[] {
  const last = new Map<string, AnswerFlag>();
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      try {
        const f = JSON.parse(line) as AnswerFlag;
        if (typeof f.task === 'string' && typeof f.at === 'string' && typeof f.asked === 'string') { last.delete(f.task); last.set(f.task, f); }
      } catch { /* torn line */ }
    }
  } catch { /* nobody flagged anything yet */ }
  return [...last.values()].filter((f) => f.model !== undefined && (f.fit === 'heavy' || f.fit === 'right' || f.fit === 'light')).reverse();
}

const words = (s: string): Set<string> => new Set(s.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []);

const SAID: Readonly<Record<Fit, string>> = {
  heavy: 'too heavy, something lighter would have done',
  right: 'about right',
  light: 'too light, it needed something stronger',
};

/** The flags most like this message (shared words, then the newest), as the
 *  brain reads them. */
export function flagExamples(text: string, flags: readonly AnswerFlag[]): Array<{ asked: string; ran: string; said: string }> {
  const want = words(text);
  return flags
    .map((f, i) => ({ f, i, like: [...words(f.asked)].filter((w) => want.has(w)).length }))
    .sort((a, b) => b.like - a.like || a.i - b.i)
    .slice(0, SHOWN)
    .map(({ f }) => ({
      asked: f.asked.replace(/\s+/g, ' ').slice(0, ASKED_CHARS),
      ran: `${f.model}${f.effort ? ` at ${f.effort}` : ''}`,
      said: `${SAID[f.fit!]}${f.note ? `: ${f.note.replace(/\s+/g, ' ').slice(0, 160)}` : ''}`,
    }));
}
