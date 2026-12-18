/**
 * Recordings inside an answer (2026-12-17): the operator sends a question card
 * the moment a recording is uploaded; its words are written in afterwards.
 *
 * The client uploads each take to the dictations pipeline and puts one
 * `[[voice:<dictation id>]]` marker per take into the answer value. When every
 * transcript is already there the markers are replaced at once. Otherwise the
 * answer is recorded right away (the card is done for the operator) and the
 * worker's resume is HELD until the words are in the answer file, so a worker
 * never starts on an answer that is still missing them.
 *
 * Durable: one small file per held answer under <answersDir>/voice-pending/,
 * written BEFORE the answer, removed after the resume is queued. A restart picks
 * the files up (resumeHeldVoiceAnswers). A recording is never lost: one that
 * cannot be turned into text, or takes longer than VOICE_WAIT_MS, reaches the
 * worker as a pointer to its audio file.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { queueAnswerResume, type AnswerResumeDeps } from './answer-resume.js';
import { readDictation, type DictationRecord } from './dictation-store.js';
import { getInputRequest, getTask } from './ledger.js';

const VOICE_REF_RE = /\[\[voice:(dic-[0-9a-f]{12})\]\]/g;
/** After this long without a transcript the worker gets the audio instead. */
export const VOICE_WAIT_MS = 10 * 60_000;
const SETTLE_POLL_MS = 1_000;
/** What an answer reads while its words are still being written. */
export const VOICE_PENDING_WORDS = '(voice note, its words are still being written down)';

export interface VoiceAnswerDeps extends AnswerResumeDeps {
  db: Database.Database;
  filesDir: string;
}

export interface HeldVoiceAnswer {
  v: 1;
  tenantId: string;
  taskId: string;
  requestId: string;
  kind: string;
  value: string;
  at: number;
}

export function voiceRefs(value: string): string[] {
  return [...new Set([...value.matchAll(VOICE_REF_RE)].map((m) => m[1]!))];
}

/** Replace every marker. A form's value is JSON, so its strings are filled one by one. */
export function fillVoiceRefs(kind: string, value: string, words: (id: string) => string): string {
  const fill = (s: string): string => s.replace(VOICE_REF_RE, (_m, id: string) => words(id));
  if (kind !== 'form') return fill(value);
  const walk = (v: unknown): unknown =>
    typeof v === 'string' ? fill(v)
      : v !== null && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
        : v;
  return JSON.stringify(walk(JSON.parse(value)));
}

const dictationDir = (filesDir: string, id: string): string => join(filesDir, 'dictation', id);

export function readVoiceRef(filesDir: string, tenantId: string, id: string): DictationRecord | undefined {
  const rec = readDictation(dictationDir(filesDir, id), id);
  return rec && rec.tenant_id === tenantId ? rec : undefined;
}

/** The answer with its words, or undefined while a transcript is still on its way. */
export function settledVoiceValue(
  filesDir: string, tenantId: string, kind: string, value: string, giveUp: boolean
): string | undefined {
  const words = new Map<string, string>();
  for (const id of voiceRefs(value)) {
    const rec = readVoiceRef(filesDir, tenantId, id);
    const text = rec?.state === 'done' ? (rec.text ?? '').trim() : '';
    if (text !== '') words.set(id, text);
    else if (giveUp || !rec || rec.state === 'done' || rec.state === 'failed') {
      const audio = join(dictationDir(filesDir, id), `audio${rec?.audio_ext ?? ''}`);
      words.set(id, `(The operator answered with a recording that could not be turned into text automatically. Transcribe it with transcribe_voice.py before acting on this answer: ${audio})`);
    } else return undefined;
  }
  return fillVoiceRefs(kind, value, (id) => words.get(id) ?? '');
}

const heldDir = (answersDir: string): string => join(answersDir, 'voice-pending');
const heldPath = (answersDir: string, requestId: string): string => join(heldDir(answersDir), `${requestId}.json`);

function writeAtomic(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text, { encoding: 'utf8', mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** Record the hold BEFORE the answer lands, so a crash in between loses nothing. */
export function holdVoiceAnswer(deps: VoiceAnswerDeps, held: Omit<HeldVoiceAnswer, 'v' | 'at'>): void {
  mkdirSync(heldDir(deps.answersDir), { recursive: true });
  writeAtomic(heldPath(deps.answersDir, held.requestId), JSON.stringify({ v: 1, ...held, at: Date.now() }));
}

export function dropVoiceHold(deps: Pick<VoiceAnswerDeps, 'answersDir'>, requestId: string): void {
  rmSync(heldPath(deps.answersDir, requestId), { force: true });
}

/** One pass over one held answer. True when it is finished with. */
export async function settleHeldVoiceAnswer(deps: VoiceAnswerDeps, requestId: string, now = Date.now()): Promise<boolean> {
  let held: HeldVoiceAnswer;
  try {
    held = JSON.parse(readFileSync(heldPath(deps.answersDir, requestId), 'utf8')) as HeldVoiceAnswer;
  } catch {
    return true; // already finished with, or unreadable: nothing to hold
  }
  const request = getInputRequest(deps.db, held.tenantId, held.taskId, held.requestId);
  const task = getTask(deps.db, held.tenantId, held.taskId);
  // Never answered (a crash before the answer landed), or the task is over.
  if (!request || !task || request.status !== 'answered' || !request.answer_pointer
    || ['done', 'failed', 'cancelled'].includes(task.state)) {
    dropVoiceHold(deps, requestId);
    return true;
  }
  const value = settledVoiceValue(deps.filesDir, held.tenantId, held.kind, held.value, now - held.at > VOICE_WAIT_MS);
  if (value === undefined) return false;
  writeAtomic(request.answer_pointer, value);
  await queueAnswerResume(request, task, request.answer_pointer, '', deps);
  dropVoiceHold(deps, requestId);
  return true;
}

const watching = new Set<string>();

/** Watch one held answer until its words are in. One timer per held answer, gone with it. */
export function watchHeldVoiceAnswer(deps: VoiceAnswerDeps, requestId: string, pollMs = SETTLE_POLL_MS): void {
  if (watching.has(requestId)) return;
  watching.add(requestId);
  const next = (): void => {
    const timer = setTimeout(() => {
      settleHeldVoiceAnswer(deps, requestId)
        .catch((e) => {
          console.error(`voice-inbox: held recording answer ${requestId}:`, e instanceof Error ? e.message : e);
          return false;
        })
        .then((done) => {
          if (done) watching.delete(requestId);
          else next();
        });
    }, pollMs);
    timer.unref();
  };
  next();
}

/** Boot: pick up every answer whose words were still on their way. */
export function resumeHeldVoiceAnswers(deps: VoiceAnswerDeps): number {
  let names: string[];
  try {
    names = readdirSync(heldDir(deps.answersDir)).filter((n) => n.endsWith('.json'));
  } catch {
    return 0;
  }
  for (const n of names) watchHeldVoiceAnswer(deps, n.slice(0, -'.json'.length));
  return names.length;
}
