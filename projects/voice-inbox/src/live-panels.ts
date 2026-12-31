/**
 * Floating notes (operator, 27 Dec 2026: "when the answer is more than two lines, it doesn't get displayed properly. Why don't
 * you put it on the screen in terms of a floating note, which I can then decide to save"). In code a note is a PANEL: "note"
 * already means three other things in live mode. This file is the pure part: what the planner reads and writes about them,
 * when an answer becomes one by itself, and keeping one in the inbox through an injected card writer (live-mode-route.ts).
 * Only an app that says "panels": true gets any of it.
 */
import { onDark, pictureOf, type LivePicture } from './live-visual.js';

export interface LivePanel { title: string; text: string; svg?: string; ratio?: number; bare?: true }
export interface LivePanelOpen { id: string; title: string; state: 'open' | 'small'; saved: boolean }
export interface LivePanelDo { do: 'show' | 'small' | 'save' | 'close'; ids: string[] }

export const PANEL_TITLE = 60;
export const PANEL_TEXT = 4_000;
export const PANELS_MOST = 12;
/** A longer answer than this does not fit the two lines of the caption. */
export const PANEL_LINE = 90;
/** What a later sentence reads of a note. */
export const PANEL_MEMORY = 900;
export const PANEL_ID = /^p\d{1,4}$/;

type Hide = (text: string) => string;

/**
 * A written note also says "Password: x" or "**Wifi password:** x", which spoken words never do, so hideSecrets has no rule for
 * it. A value never begins with "*", and only a bold mark is stepped over, so what is already "****" stays as it is. After a
 * dash only what looks like a secret goes, or "your password - change it" would lose a word.
 */
const NAMED = '(?<![\\p{L}\\p{N}])(?:pass ?(?:word|code|wd)s?|pwd|(?:wi-?fi|network) (?:key|pass)|पासवर्ड)(?:\\s*\\([^()\\n]{0,30}\\))?[*_`]*';
const GAP = '[^\\S\\n]{0,40}';
const LEAD = GAP + '(?:\\*{1,2}(?!\\*))?[_`]{0,4}' + GAP;
/**
 * On a line of its own under the name. Taken when nothing else is on that line, or when it has both a letter and a digit or a
 * sign: a list of steps under "...password:" keeps its numbers and its first word.
 */
const BELOW = GAP + '(?:\\*{1,2}(?!\\*))?' + GAP + '\\n\\s{0,40}[*_`]{0,4}';
const VALUE = '[^\\s,;|*`]+(?:\\*(?!\\*)[^\\s,;|*`]*)*';
const WRITTEN = [
  new RegExp('(' + NAMED + '\\s*[:=]' + LEAD + ')' + VALUE, 'giu'),
  new RegExp('(' + NAMED + '\\s*[:=]' + BELOW + ')' + VALUE + '(?=[*_`]*' + GAP + '(?:\\n|$|\\())', 'giu'),
  new RegExp('(' + NAMED + '\\s*[:=]' + BELOW + ')(?=[^\\s,;|*`]*\\p{L})(?=[^\\s,;|*`]*[\\p{N}@#$!&])' + VALUE, 'giu'),
  new RegExp('(' + NAMED + '[^\\S\\n]+[-–—]' + LEAD + ')(?=[^\\s,;|*`]*[\\p{N}@#$!&])' + VALUE, 'giu'),
];
const sealed = (hide: Hide): Hide => (text) => WRITTEN.reduce((rest, one) => rest.replace(one, '$1****'), hide(text));

/** The words of what a note's picture says, for memory: never sent to the app. */
const pictured = new WeakMap<LivePanel, string>();

function cut(text: string, most: number): string {
  if (text.length <= most) return text;
  const some = [...text.slice(0, most - 1)];
  // Half of a two-unit character would be left at the end.
  if (/[\ud800-\udbff]$/.test(some[some.length - 1] ?? '')) some.pop();
  return some.join('').trimEnd() + '…';
}
const flat = (text: string, most: number): string => cut(text.replace(/\s+/g, ' ').trim(), most);

/** A note's text keeps its lines. */
export function panelText(raw: unknown, hide: Hide): string {
  if (typeof raw !== 'string') return '';
  hide = sealed(hide);
  const lines = raw.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f]/g, ' ').replace(/(?<![ \t])[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return cut(hide(lines), PANEL_TEXT);
}

export const panelTitle = (raw: unknown, hide: Hide): string => (typeof raw === 'string' ? flat(sealed(hide)(raw), PANEL_TITLE) : '');

/** The notes the app says it has, oldest first. */
export function cleanPanels(raw: unknown, hide: Hide): LivePanelOpen[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((one): LivePanelOpen[] => {
    const p = one as { id?: unknown; title?: unknown; state?: unknown; saved?: unknown } | null;
    if (typeof p?.id !== 'string' || !PANEL_ID.test(p.id)) return [];
    return [{ id: p.id, title: panelTitle(p.title, hide), state: p.state === 'small' ? 'small' : 'open', saved: p.saved === true }];
  }).slice(-PANELS_MOST);
}

/** A model's "panel"; undefined when it holds neither words nor a picture that can be drawn. */
export function parsePanel(raw: unknown, hide: Hide): LivePanel | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const given = raw as Record<string, unknown>;
  const text = panelText(given.text, hide);
  const picture: LivePicture | null = pictureOf(given, sealed(hide));
  if (!text && !picture) return undefined;
  const panel: LivePanel = {
    title: panelTitle(given.title, hide) || 'Note', text,
    ...(picture ? { svg: picture.svg, ratio: picture.ratio, ...(given.bare === true && !text ? { bare: true as const } : {}) } : {}),
  };
  if (picture) pictured.set(panel, picture.words);
  return panel;
}

/** The most that one reply does to notes. */
export const PANEL_DOS = 4;

/** In "panel_do", the note carried in the "panel" of the same reply: the app knows its id only once it is shown. */
const NEW = 'new';
const named = (raw: unknown): string[] => {
  const given = raw as { which?: unknown; ids?: unknown } | null | undefined;
  const which = given?.which ?? given?.ids;
  return (Array.isArray(which) ? which : [which]).map((one) => String(one).trim().toLowerCase());
};
/** Whether a "panel_do" speaks of the note of its own reply. */
export const ofNew = (raw: unknown): boolean => (Array.isArray(raw) ? raw : [raw]).some((one) => named(one).includes(NEW));

function oneDo(raw: unknown, open: LivePanelOpen[], made: boolean): LivePanelDo[] {
  const what = (raw as { do?: unknown } | null | undefined)?.do;
  if (what !== 'show' && what !== 'small' && what !== 'save' && what !== 'close') return [];
  const given = named(raw);
  const ids = given.includes('all') ? open.map((p) => p.id)
    : [...new Set(given.map((one) => 'p' + one.replace(/^(?:p|note\s*)?#?/, '')))].filter((id) => open.some((p) => p.id === id));
  // A new note is up anyway and nobody closes what they just asked for.
  if (made && (what === 'save' || what === 'small') && given.includes(NEW)) ids.push(NEW);
  return ids.length ? [{ do: what, ids }] : [];
}

/** A closed note is gone from the app, so one that is also to be saved is saved first. */
function savedFirst(dos: LivePanelDo[]): LivePanelDo[] {
  const out: LivePanelDo[] = [];
  for (const one of dos) {
    const at = one.do === 'save' ? out.findIndex((was) => was.do === 'close' && was.ids.some((id) => one.ids.includes(id))) : -1;
    out.splice(at < 0 ? out.length : at, 0, one);
  }
  return out;
}

/** A model's "panel_do", one action or a list of them, numbers made into ids; a number no note has is dropped. made: the reply has a note of its own. */
export function parsePanelDos(raw: unknown, open: LivePanelOpen[], made = false): LivePanelDo[] {
  return savedFirst((Array.isArray(raw) ? raw : [raw]).flatMap((one) => oneDo(one, open, made))).slice(0, PANEL_DOS);
}

/** What two replies in one do to notes. */
export function joinDos(first: LivePanelDo[] | undefined, next: LivePanelDo[] | undefined): LivePanelDo[] {
  const all: LivePanelDo[] = [];
  for (const one of [...(first ?? []), ...(next ?? [])]) {
    const last = all[all.length - 1];
    if (last?.do === one.do) last.ids = [...new Set([...last.ids, ...one.ids])];
    else all.push({ do: one.do, ids: [...one.ids] });
  }
  return savedFirst(all).slice(0, PANEL_DOS);
}

/**
 * One reply carries one note: when a finished job and the next saved request each made one, the first comes first and the
 * second goes under it, so that neither answer is lost.
 */
export function joinPanels(first: LivePanel, next: LivePanel): LivePanel {
  const drawn = first.svg ? first : next.svg ? next : undefined;
  // Only one picture fits: the other one is given in words.
  const told = first.svg && next.svg ? pictured.get(next) ?? '' : '';
  const joined: LivePanel = {
    title: first.title,
    text: cut([first.text, '**' + next.title + '**', told, next.text].filter((part) => part !== '').join('\n\n'), PANEL_TEXT),
    ...(drawn ? { svg: drawn.svg, ratio: drawn.ratio } : {}),
  };
  const said = [pictured.get(first), pictured.get(next)].filter(Boolean).join(' ');
  if (said) pictured.set(joined, said);
  return joined;
}

/** The line shown when the model gave a note or did something to one and said nothing. */
export function panelShow(panel: LivePanel | undefined, done: LivePanelDo[] | undefined): string {
  if (panel) return 'It is on your screen: ' + panel.title;
  const lines = (done ?? []).map((one) => ({ show: 'Here', small: 'Minimising', save: 'Saving', close: 'Closing' }[one.do] + (one.ids.length > 1 ? ' the notes' : ' the note')));
  return lines.map((line, i) => (i ? line[0].toLowerCase() + line.slice(1) : line)).join(', ');
}

/** Words that say a note is being or has been saved or closed. "Saving tips" and "already saved" are not such words. */
/** What the word is said of: a note, or nothing at all. "I saved you 200 rupees" and "the bank is closed" are of something else. */
const OF = '(?=\\s+(?:it|that|this|them|now|(?:the|your) (?:[\\p{L}]+ ){0,2}(?:note|list)s?)(?![\\p{L}])|\\s*(?:$|[.,!;:]))';
const claim = (ing: string, ed: string, base: string, subjects: string): RegExp => new RegExp('(?<![\\p{L}])(?:(?:' + ing + '|(?:i[\'’]?ve|i have|i) ' + ed + '|i[\'’]?ll ' + base + ')' + OF
  + '|' + ed + ' (?:it|that|this|them)(?![\\p{L}])|(?:' + subjects + ') (?:is|are|has been|have been) (?:now )?' + ed + '(?=\\s*(?:$|[.,!;])))|^' + ed
  + '(?=\\s*(?:$|[.,!;])|\\s+(?:the|your) (?:[\\p{L}]+ ){0,2}(?:note|list)s?(?![\\p{L}]))', 'iu');
// A shop, a road or an account is "closed" too, so "it is closed" says nothing of a note.
const CLAIMS = { save: claim('saving', 'saved', 'save', 'it|note|notes|list'), close: claim('closing', 'closed', 'close', 'note|notes|list') };

/**
 * Whether the words say something was saved or closed that the reply does not do (the phone, 27 Dec 2026: "Here's your Goa
 * packing list, saving it now." and it was only shown). A question and a "not" say no such thing.
 */
const sentences = (say: string): string[] => say.split(/(?<=[.!?।])\s+/);
const claimsIn = (sentence: string, done: LivePanelDo[]): boolean => !/\?\s*$/.test(sentence) && !/(?<![\p{L}])(?:not|never|nothing)(?![\p{L}])|n['’]t(?![\p{L}])/iu.test(sentence)
  && (Object.keys(CLAIMS) as Array<keyof typeof CLAIMS>).some((what) => CLAIMS[what].test(sentence) && !done.some((one) => one.do === what));
export function claimsUndone(say: string, done: LivePanelDo[]): boolean {
  return sentences(say).some((sentence) => claimsIn(sentence, done));
}
/** The words without the sentences that claim it. */
export function unclaimed(say: string, done: LivePanelDo[]): string {
  return sentences(say).filter((sentence) => !claimsIn(sentence, done)).join(' ');
}

/** What a note says, on one line: for the talk, the master and the check of what was done. */
export function panelSays(panel: LivePanel): string {
  return flat('Note on the screen, "' + panel.title + '": ' + [pictured.get(panel) ?? '', panel.text].filter((part) => part !== '').join(' '), PANEL_MEMORY);
}

/** The caption's line in place of an answer that went on a note. */
export function captionLine(answer: string, title: string): string {
  const first = /^[\s\S]*?[.!?।](?=\s|$)/.exec(answer.trim())?.[0].replace(/\s+/g, ' ') ?? '';
  return first !== '' && first.length <= PANEL_LINE ? first : 'It is on your screen: ' + title;
}

/** A title from the request in hand. */
export function titleOf(request: string): string {
  const first = request.split('. The person added: ')[0].replace(/^(?:(?:please|can you|could you|will you|would you|(?:tell|show|give) (?:them|the person))\s+)+/i, '').split(/[.?!\n]/)[0].trim();
  let title = '';
  for (const word of first.split(/\s+/)) {
    if ((title + ' ' + word).length > PANEL_TITLE - 1) break;
    title = title ? title + ' ' + word : word;
  }
  return title ? title[0].toUpperCase() + title.slice(1) : 'Answer';
}

/** "it", "this", "them all", "the cab one": what a note is called when the word "note" is not said. */
const THAT = '(?:(?:all|both|each) of (?:it|them|these|those)|(?:them|those|these) all|it all|(?:this|that|the|these|those|all the)(?: [\\p{L}\\p{N}]+){0,3}? ones?|it|this|that|these|those|them|all|everything)';
/** The object ends what is asked: "close that" is for a note, "close that tab" is for the app. */
const ENDS = '(?=\\s*(?:$|[.,!?;]|(?:please|now|again|too|also|for|and|then|as|down|away|out|off|from the screen|on the screen)(?![\\p{L}])))';
const NOTE_COMMAND = new RegExp('(?<![\\p{L}])(?:'
  + '(?:close|hide|dismiss|save|keep|remove|delete|minimi[sz]e|shrink|collapse|clear|get rid of|throw away|put away|bring up|bring back)\\s+' + THAT + ENDS
  + '|(?:make|keep|put|bring|show|open|expand)(?: me)?\\s+' + THAT + '\\s+(?:small(?:er)?|big(?:ger)?|away|back|up|down|again)(?![\\p{L}])'
  + ')', 'iu');
/** With one of these, a word of a note's title names it. */
const NOTE_VERB = /(?<![\p{L}])(?:close|hide|dismiss|save|keep|remove|delete|minimi[sz]e|shrink|collapse|bring|show|expand|put away|get rid of|small|smaller|back)(?![\p{L}])/iu;
const COMMON = new Set(['the', 'and', 'for', 'with', 'how', 'your', 'from', 'what', 'this', 'that', 'our', 'you', 'are', 'its', 'into', 'about', 'some', 'list', 'best', 'can', 'all', 'one', 'back', 'small', 'close', 'hide', 'save', 'show', 'keep', 'bring']);
const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/**
 * Words that are for a note on the screen, so the planner decides them and no press on the app behind (operator, 27 Dec
 * 2026: "minimize that note and fetch that note to see it again"). With no note listed nothing changes.
 */
export function aboutNotes(heard: string, open: LivePanelOpen[] | undefined): boolean {
  if (!open?.length) return false;
  if (/\bnotes?\b/i.test(heard) || NOTE_COMMAND.test(heard)) return true;
  if (!NOTE_VERB.test(heard)) return false;
  const said = new Set(wordsOf(heard));
  return open.some((one) => wordsOf(one.title).some((word) => word.length > 2 && !COMMON.has(word) && said.has(word)));
}

/** What to show while a note with a picture is being written. */
export const drawingNow = (text: string): boolean => /"panel"\s*:/.test(text) && /"(?:flow|bars|table|svg)"\s*:/.test(text);

/** Begins the planner's block: also how the backup planners know that a long answer may come. */
export const PANEL_MARK = 'Floating notes: ';

/** Said only to an app that can show notes, so it is not in TALK_STABLE, which stays the same for all and cached. */
export function panelLines(open: LivePanelOpen[]): string {
  return [
    PANEL_MARK + 'the screen can show notes. Beside "say" you may add "panel": {"title": "<2 to 5 words>", "text": "<the whole answer>"} for an answer longer than about 90 characters, for a list, comparison, steps or summary, and for anything they ask to have written, prepared or put on the screen or on a note. Then "say" is one short line and the panel holds all of it, complete and well laid out: plain text with line breaks, lines starting "- " or "1. ", and **bold**, nothing else. Never for a question back, and never in place of typing into a notes app they named.',
    'To save the note of this very reply, or to make it small at once, give beside "panel": "panel_do": {"do": "save", "which": ["new"]} ("small" likewise). "Write a list and save it" is the panel and save "new". Never say it is saved unless that is in the reply.',
    'Put a picture in the panel (in place of "text", or with it for what it does not show: never the same twice) whenever it says it better than words, such as steps with choices, how things hang together, comparisons, numbers, a place or a shape, and always when they ask for a chart, a diagram or a drawing. One of: "flow": {"nodes": [{"id": "a", "text": "<short>", "kind": "start|step|choice|end"}], "links": [{"from": "a", "to": "b", "text": "<or empty>"}]} with up to 16 nodes; "bars": {"unit": "", "rows": [{"label": "", "value": 0}]} with up to 10 rows; "table": {"head": [], "rows": [[]]} with up to 5 columns and 12 rows; or, for anything else (a sketch, a way to get somewhere, a labelled part, a timeline, a mind map), your own "svg": "<svg viewBox=...>...</svg>" under 12000 characters, of shapes, paths and text with plain attributes, light, cyan or violet on a dark ground, without style sheet, script, image or link. It is seen about as wide as a phone: make the viewBox 360 wide, and as tall as it needs, never a wide strip (many things in a row go downwards, or round in rings); letters 14 and never under 12; no line runs through letters or a face; no background rectangle and no title of its own, both are there already. "bare": true beside an "svg" alone shows its lines with nothing behind them.',
    'A drawing they ask for goes on the screen this way, at once: this goes before what is said above about drawing. "sketch" and "draw" are only for when they name a drawing app or its page, or want a drawing of what the camera or the picture shows.',
    'Before a panel is filled with facts about the past, about them or about the world, look them up ("said", "lookup", "web"). Nothing in a chart is made up.',
    open.length ? 'Notes on the screen now: ' + open.map((p) => p.id.slice(1) + ' ' + JSON.stringify(p.title) + ' (' + p.state + (p.saved ? ', saved' : '') + ')').join('; ')
      + '. To bring one back, make it small, save it or close it, give "panel_do": {"do": "show|small|save|close", "which": [<numbers>] or "all"}, or a list of up to 4 of these, done in order, when they ask for more than one thing ("bring it back and save it" is two), alone or beside "say". Never say that a note is saved or closed unless that action is in this reply. A new version of one of them: give a new "panel" and close the old one.'
      + ' "it", "this", "that" or "them" with "close", "hide", "save" or "make small" means a note when one is open and the talk was last about it, or when they name it by what it is about; it means the app behind when the request in hand works in that app, when they name something in it (a video, a tab, a photo, a message), or when all the notes are small, the talk was not about a note and they are not bringing one back; on the home screen there is nothing behind to close, so there "close them all" and the like mean the notes. "all" of the notes is every number. Do one of these only for an instruction to you: words that only talk of saving, keeping or closing something, as people do to one another ("we should save that", "keep it, the old one was fine"), get {"ignore": true}.' : '',
  ].filter((line) => line !== '').join('\n');
}

// --- Turning a stored answer into note lines -------------------------------------------------

// A code span, or a link or picture: its words, then an address that may hold one pair of brackets. Each part ends at the next
// bracket, backtick or blank, so no start reads far ahead a second time.
const INLINE = /`([^`]*)`|!?\[([^[\]]*)\]\((?:[^()\s]|\([^()\s]*\))*\)/g;
const inline = (text: string): string => text.replace(INLINE, (_all: string, code: string | undefined, words: string) => code ?? inline(words));

/** The cells of one line of a pipe table; \| is a bar in the words. */
function rowCells(row: string): string[] {
  const cells = row.trim().split(/(?<!\\)\|/);
  if (cells.length > 1 && cells[0] === '') cells.shift();
  if (cells.length > 1 && cells[cells.length - 1] === '') cells.pop();
  return cells.map((one) => one.replaceAll('\\|', '|').trim());
}

/** A cell's words; a ** without a partner would make its neighbours bold, so it goes. */
function cellWords(cell: string): string {
  const words = inline(cell), last = words.lastIndexOf('**');
  return (words.split('**').length - 1) % 2 ? words.slice(0, last) + words.slice(last + 2) : words;
}

/** A line that is no part of a table or a fence. */
function plainLine(body: string): string {
  const heading = /^#{1,6}[ \t]+/.exec(body);
  if (heading) {
    const words = inline(body.slice(heading[0].length)).replaceAll('**', '').trim();
    return words ? '**' + words + '**' : '';
  }
  const bullet = /^[*+][ \t]+/.exec(body);
  return bullet ? '- ' + inline(body.slice(bullet[0].length)) : inline(body);
}

/** A stored markdown answer as the app's note can show it: it draws only "- ", "1. " and **bold**. Linear; never throws. */
export function noteLines(markdown: string): string {
  const lines = markdown.split('\n');
  const out: string[] = [];
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!, body = line.trimStart(), lead = line.slice(0, line.length - body.length);
    if (fence) {
      const end = body.trimEnd();
      if (end.length >= fence.length && end === fence[0]!.repeat(end.length)) fence = '';
      else out.push(line);
      continue;
    }
    const opens = /^(?:(`{3,})[^`]*$|(~{3,}))/.exec(body.trimEnd());
    if (opens) { fence = opens[1] ?? opens[2]!; continue; }
    if (/^(?:---|\* \* \*|- - -|_ _ _)$/.test(body.trimEnd())) continue;
    if (body.startsWith('>')) { out.push(lead + plainLine(body.replace(/^(?:>[ \t]*)+/, ''))); continue; }
    // A table: a line with a bar, directly over a line of dashes with as many cells.
    const under = lines[i + 1];
    if (body.includes('|') && under?.includes('|')) {
      const head = rowCells(body), rule = rowCells(under);
      if (rule.length === head.length && rule.every((one) => /^:?-+:?$/.test(one))) {
        const names = head.map((one) => cellWords(one).replaceAll('**', '')).filter(Boolean);
        if (names.length) out.push(lead + '**' + names.join(' / ') + '**');
        const barred = body.startsWith('|');
        for (i += 2; i < lines.length; i++) {
          const row = lines[i]!.trim();
          if (barred ? !row.startsWith('|') : !row.includes('|')) break;
          const cells = rowCells(row).map(cellWords);
          // An empty cell keeps its place, so that a column is still told from the next one.
          if (cells.some(Boolean)) out.push(lead + '- ' + cells.map((one) => one || '–').join(', '));
        }
        i--;
        continue;
      }
    }
    out.push(lead + plainLine(body));
  }
  return out.join('\n');
}

// --- Keeping ----------------------------------------------------------------------------------

/** Makes one card in the inbox; origin: the card it joins. null when none was made. */
export type LiveCard = (card: { title: string; short: string; body: string; key: string; origin?: string }) => Promise<{ task: string; conversation: string } | null>;

export interface LiveKept { id: string; title: string; text: string; picture?: LivePicture }

/** How long the app waits to hear that a note was kept. */
export const KEEP_WAIT_MS = 20_000;
const KEEPS_FOR_MS = 86_400_000;

interface Keeping {
  at: number;
  heading: string;
  first?: { task: string; conversation: string };
  queue: Promise<unknown>;
  /** Each note's conversation, also while its card is still being made. */
  kept: Map<string, Promise<string | null>>;
}
const keeping = new Map<string, Keeping>();

const when = (at: number): string => new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/**
 * A note's words can come from a web page: a line of theirs that begins ":::" would open a frame of its own in the card and
 * run whatever html followed. One space in front keeps every word and leaves it text.
 */
const unfenced = (text: string): string => text.replace(/^:::/gm, ' :::');

/** The card's text: the title, the picture on a dark ground with its words, then the note as it was. */
export function cardBody(note: LiveKept): string {
  return ['### ' + note.title, ...(note.picture ? [':::raw-html', onDark(note.picture.svg), ':::', unfenced(note.picture.words)] : []), unfenced(note.text)].filter((part) => part !== '').join('\n\n');
}

/**
 * All notes of one live session go to one conversation, one after another, and the same note never twice. Never throws;
 * { ok: false } when there is no answer in time, though the card may still be made, and asking again then finds it.
 */
export async function keepPanel(session: string, note: LiveKept, card: LiveCard, now: number, waitMs = KEEP_WAIT_MS): Promise<{ ok: true; conversation: string } | { ok: false }> {
  for (const [other, one] of keeping) if (now - one.at > KEEPS_FOR_MS) keeping.delete(other);
  let s = keeping.get(session);
  if (!s) keeping.set(session, s = { at: now, heading: 'Live mode notes, ' + when(now), queue: Promise.resolve(), kept: new Map() });
  s.at = now;
  const mine = s;
  let made = mine.kept.get(note.id);
  if (!made) {
    made = mine.queue.then(async () => {
      const one = await card({ title: mine.heading, short: 'A note kept from live mode.', body: cardBody(note), key: 'live-note:' + session + ':' + note.id, ...(mine.first ? { origin: mine.first.task } : {}) });
      if (!one) return null;
      mine.first ??= one;
      return mine.first.conversation;
    }).catch(() => null);
    mine.queue = made;
    mine.kept.set(note.id, made);
    // One that failed may be asked for again.
    void made.then((conversation) => { if (conversation === null) mine.kept.delete(note.id); });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const conversation = await Promise.race([made, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); })]);
  clearTimeout(timer);
  return conversation === null ? { ok: false } : { ok: true, conversation };
}
