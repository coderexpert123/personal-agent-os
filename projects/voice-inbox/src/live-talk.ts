/**
 * What was said through the day while live mode was on, as text (operator, 24 Dec 2026: "you can scan for context across whatever
 * I've spoken throughout the day"): one file a day, on this computer only. Its lines reach a model only when it asks for them.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export const LIVE_TALK_DAYS = 30;
/** What one look-up gives a model at most. */
export const LIVE_FOUND_CHARS = 3_000;
/** Lines around one with the words in it: what "it" was is mostly said just before. */
const AROUND = 2;

export interface TalkLine { at: number; who: 'Person' | 'Overheard' | 'Phone'; text: string }
/** words: '' for all of the time; day and until: yyyy-mm-dd, today without them; from and to: HH:MM. */
export interface TalkAsk { words: string; day?: string; until?: string; from?: string; to?: string }

const two = (n: number): string => String(n).padStart(2, '0');
/** The date on this computer's own clock. */
export function localDay(at: number): string {
  const d = new Date(at);
  return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate());
}
const clock = (at: number): string => two(new Date(at).getHours()) + ':' + two(new Date(at).getMinutes());

/** Adds lines to their day, and lets go of days older than LIVE_TALK_DAYS. */
export function keepTalk(dir: string, lines: TalkLine[], now = Date.now()): void {
  const root = join(dir, 'talk');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const { at, who, text } of lines) {
    appendFileSync(join(root, localDay(at) + '.jsonl'), JSON.stringify({ at: new Date(at).toISOString(), who, text }) + '\n', { mode: 0o600 });
  }
  const today = new Date(now);
  const oldest = localDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() - LIVE_TALK_DAYS).getTime());
  for (const old of readdirSync(root)) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(old) && old.slice(0, 10) < oldest) rmSync(join(root, old), { force: true });
}

const SMALL = new Set('a about all and any are at be did do for from had has have he her him his how i in is it its just me my of on or our said say she so tell that the their them then they this to today was we were what when which who with you your'.split(' '));
const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/** The lines asked for, oldest first; '' when there are none. A plain text search, with no model. */
export function findTalk(dir: string, ask: TalkAsk, now = Date.now()): string {
  const root = join(dir, 'talk');
  if (!existsSync(root)) return '';
  const today = localDay(now);
  const day = ask.day ?? today;
  const until = ask.until !== undefined && ask.until > day ? ask.until : day;
  const lines: TalkLine[] = [];
  for (const name of readdirSync(root).sort()) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) || name.slice(0, 10) < day || name.slice(0, 10) > until) continue;
    for (const row of readFileSync(join(root, name), 'utf8').split('\n')) {
      try {
        const line = JSON.parse(row) as { at: string; who: TalkLine['who']; text: string };
        const at = Date.parse(line.at);
        if (typeof line.text === 'string' && clock(at) >= (ask.from ?? '00:00') && clock(at) <= (ask.to ?? '23:59')) lines.push({ at, who: line.who, text: line.text });
      } catch { /* the empty end, or a line cut short */ }
    }
  }
  const wanted = [...new Set(wordsOf(ask.words))].filter((word) => word.length > 1 && !SMALL.has(word));
  const scores = lines.map((line) => {
    const has = wordsOf(line.text);
    // "meetings" finds "meeting" and the other way round.
    return wanted.filter((word) => has.some((one) => one === word || (Math.min(one.length, word.length) >= 4 && (one.startsWith(word) || word.startsWith(one))))).length;
  });
  // The best lines first, then the newest; without words the newest.
  const order = lines.map((_, i) => i).filter((i) => wanted.length === 0 || scores[i] > 0).sort((a, b) => scores[b] - scores[a] || b - a);
  const shown = (i: number): string => (localDay(lines[i].at) === today ? '' : localDay(lines[i].at) + ' ') + clock(lines[i].at) + ' ' + lines[i].who + ': ' + lines[i].text.slice(0, 1_000);
  const taken = new Set<number>();
  let left = LIVE_FOUND_CHARS;
  const take = (i: number): boolean => {
    if (i < 0 || i >= lines.length || taken.has(i)) return true;
    const size = shown(i).length + 1;
    if (size > left) return false;
    left -= size;
    taken.add(i);
    return true;
  };
  for (const i of order) {
    if (!take(i)) break;
    if (wanted.length > 0) for (let by = 1; by <= AROUND; by++) { take(i - by); take(i + by); }
  }
  return [...taken].sort((a, b) => a - b).map(shown).join('\n');
}
