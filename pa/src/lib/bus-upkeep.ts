/**
 * Upkeep notices of a family install, carried to the operator over the bus
 * peer link (class `upkeep`).
 *
 * The card writer stores a notice as `<PA_HOME>/bus/upkeep/<id>.json`;
 * `flushUpkeep` (run by the ingest job) sends it, follows its receipts and
 * moves it to `done/`. This module alone builds and reads the wire body. The
 * folder is the switch: without it nothing here does anything.
 */
import { lstat, mkdir, readFile, readdir, rename, stat, unlink, utimes, writeFile } from 'fs/promises';
import { join } from 'path';
import { foldLedger, readLedger, type BusLedgerRecord } from './bus-acks.js';
import { BUS_DOOR_ADDRESS } from './bus-pairs.js';
import { busStateDir, type BusMachineEntry } from './bus-machines.js';
import { BUS_SYSTEM_ADDRESS } from './bus-queue.js';
import type { BusIngestDeps, sendCrossMachine } from './bus-ingest.js';
import { log } from './log.js';

const MODULE = 'bus-upkeep';

export const BUS_UPKEEP_MAX_BODY_CHARS = 1200;
/** Notices the operator's side accepts from one peer in 24 h. */
export const BUS_UPKEEP_PER_DAY = 10;

const TITLE_MAX = 120;
const RESEND_MS = 30 * 60_000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 3_600_000;
const DONE_TTL_MS = 7 * 86_400_000;
export const WITHHELD_TITLE = 'An upkeep notice (text withheld)';
const WITHHELD_TEXT = '(text withheld: it held a secret)';
const FILE_RE = /^(bus-[0-9a-f]{12})\.json$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

export function buildUpkeepBody(notice: { title: string; text: string; ts: string }): string {
  const title = oneLine(notice.title).slice(0, TITLE_MAX) || 'An upkeep notice';
  const seen = `Seen ${oneLine(notice.ts).slice(0, 40)}`;
  const text = notice.text.trim().slice(0, BUS_UPKEEP_MAX_BODY_CHARS - title.length - seen.length - 4);
  return [title, text, seen].filter(Boolean).join('\n\n');
}

/** The receiver's own cleaning of a sender's words. Characters go first, so
 *  removing one cannot put an id or a link together afterwards. */
function cleaned(value: string): string {
  return value
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f`<>[\]]/g, '')
    // Invisible marks that split an id or turn the reading direction around.
    .replace(/[\u00ad\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)\S+/gi, '(link removed)')
    .replace(/vi-[0-9a-f]{12}/gi, '(task)')
    .replace(/^[ \t]*(?::::[ \t]*)+/gm, '')
    .trim();
}

function localTime(ms: number): string | undefined {
  if (!Number.isFinite(ms)) return undefined;
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** The operator's card for one notice. `profile` comes from the operator's own
 *  machine list; `ts` (the send time) stands in for an unreadable Seen line. */
export function upkeepCard(profile: string, id: string, body: string, ts: string): { subject: string; body: string; notify?: boolean } {
  const parts = body.split(/\n\s*\n/);
  const title = cleaned(oneLine(parts.shift() ?? '')).slice(0, TITLE_MAX) || 'An upkeep notice';
  const seen = /^Seen (.*)$/.exec(parts[parts.length - 1] ?? '');
  if (seen) parts.pop();
  const text = cleaned(parts.join('\n\n'));
  const at = localTime(Date.parse(seen?.[1] ?? '')) ?? localTime(Date.parse(ts)) ?? 'an unknown time';
  const who = profile.charAt(0).toUpperCase() + profile.slice(1);
  // A change request is the one notice the person knows about, and the operator is notified of it.
  const request = title.startsWith('Change request: ');
  return {
    subject: `${who}'s assistant: ${title}`,
    ...(request ? { notify: true } : {}),
    body: [
      request
        ? `${who} asked their assistant for something that needs a change to the app, and was told it was passed to you. Nothing was built or changed. Reply here to have it built.`
        : `This is upkeep of ${who}'s assistant. ${who} was not shown it and nothing was started.`,
      text,
      `Seen at ${at}. The full text is on that account in ~/.pa/bus/upkeep/done/${id}.json.`,
      `(Ref ${id})`,
    ].filter(Boolean).join('\n\n'),
  };
}

type Notice = Record<string, unknown> & { title: string };

/** Atomic, mode 0600, with the given file time (the age `done/` is pruned by). */
async function writeNotice(path: string, dir: string, doc: Notice, nowMs: number): Promise<void> {
  const tmp = join(dir, `.flush-${process.pid}.tmp`);
  await writeFile(tmp, JSON.stringify(doc), { mode: 0o600 });
  await utimes(tmp, new Date(nowMs), new Date(nowMs));
  await rename(tmp, path);
}

export interface FlushUpkeepArgs {
  self: BusMachineEntry | undefined;
  peers: readonly BusMachineEntry[];
  nowMs: number;
  deps?: BusIngestDeps;
  send: typeof sendCrossMachine;
}

/** Send what waits in the folder and file what has its final receipt. Returns
 *  the number of notices sent, or undefined when the folder is absent. */
export async function flushUpkeep(args: FlushUpkeepArgs): Promise<number | undefined> {
  const dir = join(busStateDir(), 'upkeep');
  try {
    if (!(await stat(dir)).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const done = join(dir, 'done');
  const records = foldLedger(await readLedger());
  let sent = 0;
  for (const name of (await readdir(dir)).sort()) {
    const id = FILE_RE.exec(name)?.[1];
    if (!id) continue;
    try {
      if (await flushOne(join(dir, name), id, records.get(`out:${id}`), dir, done, args)) sent++;
    } catch (err) {
      log('error', MODULE, `upkeep ${id}: could not be processed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const name of await readdir(done).catch(() => [] as string[])) {
    const path = join(done, name);
    const st = await lstat(path).catch(() => undefined);
    if (st && !st.isDirectory() && args.nowMs - st.mtimeMs > DONE_TTL_MS) await unlink(path).catch(() => {});
  }
  return sent;
}

/** One stored notice. True when it was sent in this pass. */
async function flushOne(
  path: string,
  id: string,
  rec: BusLedgerRecord | undefined,
  dir: string,
  done: string,
  { self, peers, nowMs, deps, send }: FlushUpkeepArgs,
): Promise<boolean> {
  if (!(await lstat(path)).isFile()) return false;
  const finish = async (): Promise<void> => {
    await mkdir(done, { recursive: true, mode: 0o700 });
    await rename(path, join(done, `${id}.json`));
  };

  let doc: Notice;
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown> | null;
    if (!parsed || parsed.v !== 1 || typeof parsed.title !== 'string') throw new Error('not a stored notice');
    doc = parsed as Notice;
  } catch {
    log('error', MODULE, `upkeep ${id}: the stored file cannot be read; moved to done`);
    await utimes(path, new Date(nowMs), new Date(nowMs));
    await finish();
    return false;
  }

  if (rec?.state === 'accepted') return false;
  if (rec?.state === 'consumed' || rec?.state === 'refused' || rec?.state === 'expired') {
    const outcome = rec.state === 'consumed' ? 'delivered' : rec.reason ? `${rec.state}: ${rec.reason}` : rec.state;
    if (outcome !== 'delivered') log('error', MODULE, `upkeep ${id}: the operator's side did not show it (${outcome})`);
    await writeNotice(path, dir, { ...doc, outcome }, nowMs);
    await finish();
    return false;
  }
  // Never wait longer than the longest step: a clock that was ahead for a moment
  // would otherwise hold the notice back until that date.
  const waitMs = typeof doc.nextAt === 'string' ? Date.parse(doc.nextAt) - nowMs : 0;
  if (waitMs > 0 && waitMs <= BACKOFF_CAP_MS) return false;
  if (rec?.state === 'spooled') log('error', MODULE, `upkeep ${id}: no receipt yet, sending it again`);

  const destinations = peers.filter((p) => !p.self && p.upkeep === 'send');
  let failure: string | undefined;
  if (!self?.profile) failure = 'no-self';
  else if (destinations.length !== 1) failure = 'no single upkeep destination';
  else {
    const attempt = (title: string, text: string) =>
      send(
        {
          to: `${destinations[0].name}/${BUS_DOOR_ADDRESS}`,
          from: BUS_SYSTEM_ADDRESS,
          class: 'upkeep',
          id,
          body: buildUpkeepBody({ title, text, ts: typeof doc.ts === 'string' ? doc.ts : '' }),
        },
        { ...deps, senderProfileFn: () => self.profile },
        { wait: false },
      );
    let result = await attempt(doc.title, typeof doc.text === 'string' ? doc.text : '');
    if (!result.ok && (result.code === 'secret-pattern' || result.code === 'oversize')) {
      if (result.code === 'secret-pattern') {
        // Nothing of an alert that holds a secret stays on disk either.
        doc = { ...doc, title: WITHHELD_TITLE, text: '', full: { title: WITHHELD_TITLE, text: WITHHELD_TEXT } };
      }
      result = await attempt(WITHHELD_TITLE, '');
    }
    if (!result.ok) failure = result.code ?? 'send failed';
  }

  const attempts = failure === undefined ? 0 : (typeof doc.attempts === 'number' ? doc.attempts : 0) + 1;
  const wait = failure === undefined ? RESEND_MS : Math.min(BACKOFF_BASE_MS * 2 ** (attempts - 1), BACKOFF_CAP_MS);
  if (failure !== undefined) log('error', MODULE, `upkeep ${id}: not sent (${failure})`);
  await writeNotice(path, dir, { ...doc, attempts, nextAt: new Date(nowMs + wait).toISOString() }, nowMs);
  return failure === undefined;
}
