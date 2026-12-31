/**
 * Live messages (2026-12-31): an operator message reaches a running worker
 * between two of its steps, so nothing is stopped.
 *
 * A run that takes live messages has a mailbox next to its other durable-run
 * files (<PA_HOME>/worker-runs/<dispatchId>.*):
 *   .stdin   the worker's input; a small tail process feeds it line by line
 *   .inbox   one line per message sent; its existence means "takes messages"
 *   .read    one line per message the worker took in
 *   .acted   one line per message it worked on after that (fetching helpers)
 *   .closed  no message is accepted any more
 *   .feeder  the pid of the tail process
 * agy and OpenCode take no messages on their input, so they have no .stdin,
 * .feeder: pa's wrapper around them opens the mailbox (openPull) and fetches the
 * messages itself (pullMessages, notePulled, closePull).
 * Sending and closing take one lock, so a message is either accepted while the
 * input is still open, or refused. Refused and unread messages stay where they
 * wait today (the lane record) and are delivered as they are today.
 */
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { paHome } from '../paths.js';

export interface LiveReceipt {
  /** The message's own id (the follow-up's voice task id). */
  id: string;
  uuid: string;
  /** read = the worker took the message in; acted = it worked on after that. */
  stage: 'read' | 'acted';
  at: string;
}

/** closed = the run is finishing (the message is its next turn);
 *  unsupported = this run never takes live messages. */
export type LiveSendResult =
  | { status: 'sent'; uuid: string; at: string }
  | { status: 'closed' }
  | { status: 'unsupported' };

export interface LiveReceiver {
  /** Feed every parsed stream-json event of the run, in order. */
  observe(event: unknown): void;
  /** The run's answer for a result text: keeps an earlier result's [PA_META] line. */
  finalText(text: string): string;
}

interface InboxEntry { id: string; uuid: string; text: string; at: string }

const PRIVATE = { mode: 0o600 };
const PULL_POLL_MS = 1_000;
const LOCK_STALE_MS = 5_000;
const LOCK_WAIT_MS = 6_000;
const DISPATCH_ID_RE = /^[A-Za-z0-9._-]+$/;
const META_MARK = '[PA_META]:';

const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

function baseOf(dispatchId: string): string | undefined {
  return DISPATCH_ID_RE.test(dispatchId) ? join(paHome(), 'worker-runs', dispatchId) : undefined;
}

function withInboxLock<T>(base: string, fn: () => T): T {
  const lock = `${base}.inbox.lock`;
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        // Its holder died: a live one keeps it for microseconds.
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { rmdirSync(lock); continue; }
      } catch { /* gone, or it cannot be removed: until the time is up */ }
      if (Date.now() > until) throw new Error('the mailbox lock is held');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    return fn();
  } finally {
    try { rmdirSync(lock); } catch { /* taken over */ }
  }
}

function readLines<T>(path: string): T[] {
  let raw: string;
  try { raw = readFileSync(path, 'utf8'); } catch { return []; }
  const out: T[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    try { out.push(JSON.parse(line) as T); } catch { /* a line cut by a crash */ }
  }
  return out;
}

const entries = (base: string): InboxEntry[] => readLines<InboxEntry>(`${base}.inbox`);
const notes = (base: string, stage: LiveReceipt['stage']): Array<{ id: string; at: string }> => readLines(`${base}.${stage}`);
const readAt = (base: string, id: string): string | undefined => notes(base, 'read').find((r) => r.id === id)?.at;
const isClosed = (base: string): boolean => existsSync(`${base}.closed`) || existsSync(`${base}.exit`);

/** One user message as the CLI reads it on its stream-json input. */
export function liveUserLine(uuid: string, text: string): string {
  return `${JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: text } })}\n`;
}

/** Give a run a mailbox; called before the worker is started. */
export function openLiveInbox(base: string): void {
  writeFileSync(`${base}.inbox`, '', PRIVATE);
}

/** The shell lines that run the worker with its input fed from <base>.stdin.
 *  They leave the worker's own exit code in $pa_code. */
export function feederScript(base: string, commandLine: string): string {
  const feederQ = shQuote(`${base}.feeder`);
  return `{ tail -n +1 -f ${shQuote(`${base}.stdin`)} 2>/dev/null & printf %s "$!" > ${feederQ}; } | ${commandLine}\npa_code=$?\nkill "$(cat ${feederQ})" 2>/dev/null`;
}

/** Whether the run takes a message right now. */
export function liveSupported(dispatchId: string): boolean {
  const base = baseOf(dispatchId);
  return base !== undefined && existsSync(`${base}.inbox`) && !isClosed(base);
}

/** Hand one message to a running worker. Never throws; a repeat of the same id
 *  writes nothing and reports the first send. */
export function sendLiveMessage(dispatchId: string, msg: { id: string; text: string }): LiveSendResult {
  const base = baseOf(dispatchId);
  if (base === undefined || !existsSync(`${base}.inbox`)) return { status: 'unsupported' };
  try {
    return withInboxLock(base, (): LiveSendResult => {
      if (!existsSync(`${base}.inbox`)) return { status: 'unsupported' };
      if (isClosed(base)) return { status: 'closed' };
      let entry = entries(base).find((e) => e.id === msg.id);
      if (entry === undefined) {
        entry = { id: msg.id, uuid: randomUUID(), text: msg.text, at: new Date().toISOString() };
        appendFileSync(`${base}.inbox`, `${JSON.stringify(entry)}\n`, PRIVATE);
      }
      // Recorded first, handed over second: a crash in between leaves a message
      // that was never read, which today's path delivers.
      if (existsSync(`${base}.stdin`) && !readFileSync(`${base}.stdin`, 'utf8').includes(entry.uuid)) {
        appendFileSync(`${base}.stdin`, liveUserLine(entry.uuid, entry.text), PRIVATE);
      }
      return { status: 'sent', uuid: entry.uuid, at: entry.at };
    });
  } catch {
    return { status: 'unsupported' };
  }
}

function stopFeeder(base: string): void {
  let pid = 0;
  try { pid = Number.parseInt(readFileSync(`${base}.feeder`, 'utf8'), 10); } catch { return; }
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    // The number may belong to another process by now.
    const cmd = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 });
    if (cmd.includes(`${base}.stdin`)) process.kill(pid);
  } catch { /* already gone */ }
}

/** Close the run's input once every message it was sent has been read (or
 *  whatever is unread, with force). true = the input is closed now. */
export function closeIfDrained(base: string, force = false): boolean {
  try {
    return withInboxLock(base, () => {
      if (!existsSync(`${base}.inbox`)) return true;
      if (!isClosed(base)) {
        if (!force && entries(base).some((e) => readAt(base, e.id) === undefined)) return false;
        writeFileSync(`${base}.closed`, new Date().toISOString(), PRIVATE);
      }
      stopFeeder(base);
      return true;
    });
  } catch {
    return false;
  }
}

// ---- for a helper that fetches its messages itself (agy, OpenCode) ----

/** Open the mailbox of the run this process works for. false = pa offered none
 *  (PA_WORKER_LIVE), or this process was started from inside that run. */
export function openPull(dispatchId: string | undefined, offered: string | undefined): boolean {
  const base = baseOf(dispatchId ?? '');
  if (offered !== '1' || base === undefined || !existsSync(`${base}.prompt`) || existsSync(`${base}.inbox`)) return false;
  openLiveInbox(base);
  return true;
}

/** The messages the helper has not taken in yet, oldest first. */
export function pullMessages(dispatchId: string): Array<{ id: string; text: string }> {
  const base = baseOf(dispatchId);
  if (base === undefined) return [];
  const read = new Set(notes(base, 'read').map((r) => r.id));
  return entries(base).filter((e) => !read.has(e.id)).map(({ id, text }) => ({ id, text }));
}

/** Note that the helper took these messages in, or worked on after them. */
export function notePulled(dispatchId: string, ids: readonly string[], stage: LiveReceipt['stage']): void {
  const base = baseOf(dispatchId);
  if (base === undefined || ids.length === 0) return;
  withInboxLock(base, () => {
    if (!existsSync(`${base}.inbox`)) return;
    const done = new Set(notes(base, stage).map((r) => r.id));
    const at = new Date().toISOString();
    const lines = ids.filter((id) => !done.has(id)).map((id) => `${JSON.stringify({ id, at })}\n`).join('');
    if (lines !== '') appendFileSync(`${base}.${stage}`, lines, PRIVATE);
  });
}

/** The messages it read but has not worked on yet become worked on. */
export function noteAllActed(dispatchId: string): void {
  const base = baseOf(dispatchId);
  if (base === undefined) return;
  const done = new Set(notes(base, 'acted').map((r) => r.id));
  notePulled(dispatchId, notes(base, 'read').map((r) => r.id).filter((id) => !done.has(id)), 'acted');
}

/** The attempt that read these messages failed: the next one gets them again. */
export function pullAgain(dispatchId: string): void {
  const base = baseOf(dispatchId);
  if (base === undefined) return;
  withInboxLock(base, () => {
    for (const x of ['.read', '.acted']) { try { unlinkSync(base + x); } catch { /* absent */ } }
  });
}

/** Take no more messages. false = one is unread, so the helper has to go on. */
export function closePull(dispatchId: string, force = false): boolean {
  const base = baseOf(dispatchId);
  return base === undefined || closeIfDrained(base, force);
}

/** pa's side of such a run. The notes are the helper's own, so they are only
 *  read here, by whichever host follows the run. */
function createPullReceiver(base: string, onReceipt: (r: LiveReceipt) => void): LiveReceiver {
  const told = new Set<string>();
  const tell = (): void => {
    for (const stage of ['read', 'acted'] as const) {
      for (const { id, at } of notes(base, stage)) {
        if (told.has(`${stage} ${id}`)) continue;
        told.add(`${stage} ${id}`);
        onReceipt({ id, uuid: entries(base).find((e) => e.id === id)?.uuid ?? '', stage, at });
      }
    }
  };
  const timer = setInterval(() => {
    tell();
    if (!existsSync(`${base}.prompt`)) clearInterval(timer); // the run's files are gone
  }, PULL_POLL_MS);
  timer.unref();
  return {
    observe: () => {},
    finalText(text) {
      clearInterval(timer);
      tell();
      return told.size === 0 ? text : metaLast(text);
    },
  };
}

/** Two answers in one text: the [PA_META] line pa reads is the last line. */
function metaLast(text: string): string {
  const lines = text.trimEnd().split('\n');
  const at = lines.map((l) => l.startsWith(META_MARK)).lastIndexOf(true);
  if (at < 0 || at === lines.length - 1) return text;
  return [...lines.filter((l) => !l.startsWith(META_MARK)), lines[at]].join('\n');
}

/** Follows a run's stream: which messages it read and worked on, and when its
 *  input can close. undefined for a run without a mailbox. pull = the helper
 *  fetches its messages itself; it opens the mailbox after it was started. */
export function createLiveReceiver(
  run: { promptPath: string },
  onReceipt?: (r: LiveReceipt) => void,
  pull = false,
): LiveReceiver | undefined {
  const base = run.promptPath.replace(/\.prompt$/, '');
  if (pull) return onReceipt && createPullReceiver(base, onReceipt);
  if (!existsSync(`${base}.inbox`)) return undefined;
  const seen = new Set<string>();
  let waiting: InboxEntry[] = [];
  let closing: NodeJS.Timeout | undefined;
  let begun = false;
  let meta = '';
  return {
    observe(raw) {
      if (raw === null || typeof raw !== 'object') return;
      const event = raw as { type?: string; subtype?: string; is_error?: boolean; isReplay?: boolean; num_turns?: number; uuid?: string; parent_tool_use_id?: string | null };
      if (event.type === 'assistant' || event.type === 'user') {
        // The turn went on after its result: not the end yet.
        clearTimeout(closing);
        closing = undefined;
        begun = begun || event.type === 'assistant' || event.isReplay === true;
      }
      if (event.type === 'user' && event.isReplay === true && typeof event.uuid === 'string' && !seen.has(event.uuid)) {
        const entry = entries(base).find((e) => e.uuid === event.uuid);
        if (entry === undefined) return; // the prompt
        seen.add(entry.uuid);
        let at = readAt(base, entry.id);
        if (at === undefined) {
          at = new Date().toISOString();
          try { appendFileSync(`${base}.read`, `${JSON.stringify({ id: entry.id, at })}\n`, PRIVATE); } catch { /* the callback still records it */ }
        }
        waiting.push(entry);
        onReceipt?.({ id: entry.id, uuid: entry.uuid, stage: 'read', at });
      } else if (event.type === 'assistant' && !event.parent_tool_use_id && waiting.length > 0) {
        const at = new Date().toISOString();
        for (const e of waiting) onReceipt?.({ id: e.id, uuid: e.uuid, stage: 'acted', at });
        waiting = [];
      } else if (event.type === 'result') {
        // After an error result the CLI can wait for more input forever.
        const force = event.is_error === true || event.subtype !== 'success';
        // A resumed session first reports the background task that died with the
        // run before: an empty result, and the prompt is still to come.
        if (!force && !begun && event.num_turns === 0) return;
        clearTimeout(closing);
        // Later, so a run read from its start after a restart is not closed at
        // the first of two results that are both already in the file.
        closing = setTimeout(() => { closeIfDrained(base, force); }, 0);
      }
    },
    finalText(text) {
      const at = `\n${text}`.lastIndexOf(`\n${META_MARK}`);
      if (at >= 0) {
        meta = text.slice(at);
        return text;
      }
      return meta === '' ? text : `${text.trimEnd()}\n${meta}`;
    },
  };
}

/** Remove a finished run's mailbox; its feeder goes first. */
export function removeLiveFiles(base: string): void {
  if (existsSync(`${base}.feeder`)) stopFeeder(base);
  for (const x of ['.inbox', '.read', '.acted', '.closed', '.feeder']) {
    try { unlinkSync(base + x); } catch { /* absent */ }
  }
  try { rmdirSync(`${base}.inbox.lock`); } catch { /* absent */ }
}
