/**
 * The words on a button that say what a press of it does. Shared by live-mode.ts and live-hands.ts, so it imports nothing.
 * The apps check their own lists on the device, FINAL and for quick hands FINAL_HANDS, in scripts/phone_steps.py and PhoneSteps.java.
 */

/** Characters nobody sees: zero-width ones, soft hyphens, direction marks, fillers, variation selectors. */
const UNSEEN = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0]/g;
/** Cyrillic and Greek letters that look like a Latin one, in pairs. */
const LOOKS = new Map<string, string>(('аa еe оo рp сc уy хx іi јj ѕs ԁd һh ԛq ԝw ӏl АA ВB ЕE КK МM НH ОO РP СC ТT УY ХX ІI ЈJ ЅS '
  + 'οo αa νv ρp υu ιi κk τt χx εe ΑA ΒB ΕE ΖZ ΗH ΙI ΚK ΜM ΝN ΟO ΡP ΤT ΥY ΧX ıi ɑa ɡg').split(' ').map((pair) => [pair[0]!, pair[1]!]));

/** A name as a person reads it: without unseen characters, and a word made of look-alike letters in Latin ones. */
export function plainLabel(name: string): string {
  return name.normalize('NFKC').replace(UNSEEN, '').replace(/\p{L}+/gu, (word) => {
    const letters = [...word];
    if (!letters.some((c) => LOOKS.has(c)) || !letters.every((c) => LOOKS.has(c) || /\p{Script=Latin}/u.test(c))) return word;
    return letters.map((c) => LOOKS.get(c) ?? c).join('');
  }).replace(/\s+/g, ' ').trim();
}

/** A name as a word list reads it besides: "_" parts words, so does a letter beside a digit, and a capital after a small letter. For testing only. */
const apart = (name: string): string => name.replace(/_/g, ' ').replace(/(?<=\p{L})(?=\p{Nd})|(?<=\p{Nd})(?=\p{L})|(?<=\p{Ll})(?=\p{Lu})/gu, ' ');

/** A press of these may send, spend, sell or delete. A name with one of them is never let through by any other word in it. */
const HEAVY = /\b(?:send|post|publish|pay|payment|buy|purchase|order|check ?out|subscribe|book|reserve|transfer|confirm|submit|call|approve|authori[sz]e|delete|erase|remove|uninstall|reset|format|sell|withdraw|donate|bid|execute|transmit|deposit|top ?up|renew|spend|invest|trade)\b|₹/i;
export const heavyLabel = (name: string): boolean => named(HEAVY, coded(name));
/** A post code is a code, not a post. */
const coded = (name: string): string => name.replace(/\bpost(?:al)?[\s_-]*code\b/gi, ' ');

/** A press of these changes nothing outside the phone: emptying a text box. */
export const EMPTIES = /\bclear (?:the |all )?(?:text|search|query|input|field)\b/i;
export const SEARCHES = /\b(?:search|results?|look up|find|filter)\b/i;
/** With full access neither are these: they spend, send and delete nothing. */
export const FREELY = /\b(?:accept|agree|allow|grant|share|install|block|disable|force stop|sign out|log out)\b/i;
/** Always asked, whatever is thought of it: money. */
export const ALWAYS_ASKED = /\b(?:pay|buy|purchase|checkout|transfer)\b|₹/i;
export const ASKED = /\b(?:send|post|publish|pay|buy|purchase|order|checkout|subscribe|book|reserve|transfer|confirm|submit|call|approve|authori[sz]e|delete|erase|remove|uninstall|reset|format)\b|₹/i;
export const SPENDS = /\b(pay|buy|order|book|reserve|transfer|purchase|checkout)\b/i;
/** A field so named takes something that goes to somebody, so Enter in it is not free however it also reads. */
const WRITES = /\b(?:messages?|repl(?:y|ies)|comments?|posts?|tweets?|chats?|e?-?mails?|note to)\b/i;
/** Does the name of a field say that what it takes goes to somebody? "Posts per page" is a count, no post. */
export const writesTo = (name: string): boolean => named(WRITES, coded(name).replace(/\bposts?[\s_-]*per[\s_-]*page\b/gi, ' '));
/** The name of a button that sends what was written. */
export const SENDS = /\b(?:send|submit|post|publish|reply|comment)\b/i;
/** The messengers, where Jev leaves Enter alone and nothing is asked either. */
export const MESSENGERS = /whatsapp|telegram|signal|messag|messenger/i;
/** Every place where Enter may send, as an app, a package, a bundle or a host: CHAT_APPS in phone_steps.py, CHAT and CHAT_SITES in live_mac.py. */
export const CHATS = new RegExp([MESSENGERS.source,
  '\\b(?:slack|slackmacgap|discord|teams2?|mail|gmail|protonmail|outlook|chat|messaging|mms|orca|mlite|dynamite|snapchat|skype|viber|wechat|truecaller|dialer)\\b',
  'instagram|linkedin|securesms|mobilesms|amazon[ .-]?chime|jp\\.naver\\.line|com\\.tencent\\.mm|com\\.google\\.android\\.(?:gm|contacts)$|us\\.zoom',
  '(?:^|[./])(?:x|twitter|messenger)\\.com$',
  '^(?:x|line|zoom|phone|contacts)$'].join('|'), 'i');

/** A word that holds a press back counts as written and as read. */
export const named = (list: RegExp, name: string): boolean => [name, plainLabel(name)].some((form) => list.test(form) || list.test(apart(form)));
/** A word that frees one counts only when the name reads so both ways. */
const reads = (list: RegExp, name: string): boolean => [name, plainLabel(name)].every((form) => list.test(form) && list.test(apart(form)));
/** Enter in a search: free when the field takes nothing that goes to somebody. */
export const freeSearch = (name: string, app: string): boolean => reads(SEARCHES, name) && !heavyLabel(name) && !named(WRITES, name) && !chatPlace(app);

/** Every form of the heavy words, and what else says on a page that something costs or is gone. For lines of a page, never for a name. */
const LINES = new RegExp([
  '\\b(?:(?:post|order|book|confirm|call|uninstall|deposit|renew|invest|publish|discard|bill|payment)(?:s|es|ed|ing)?',
  '(?:purchas|subscrib|unsubscrib|reserv|approv|authori[sz]|delet|eras|remov|donat|execut|trad|charg)(?:e|es|ed|ing)',
  '(?:transfer|submit|transmit|reset|format)(?:s|ed|ing|red|ring|ted|ting)?|cancel(?:s|ed|ing|led|ling)?|bid(?:s|ding)?',
  'sends?|sending|sent|pays?|paying|paid|buys?|buying|bought|sells?|selling|sold|spends?|spending|spent|withdraw(?:s|n|ing)?|withdrew',
  'check(?:s|ed|ing)?[ -]?outs?|top(?:s|ped|ping)?[ -]?ups?|clos(?:e|es|ed|ing) (?:\\w+ )?accounts?',
  'leave|leaves|leaved|leaving|empty|empties|emptied|emptying|for good|permanent(?:ly)?|irreversibl[ey]',
  '(?:can ?not|can[\'’]t) be undone)\\b|₹'].join('|'), 'i');
export const heavyLine = (text: string): boolean => named(LINES, text);
/** A line too long to show whole, cut to the part around its word. */
export const linePart = (line: string, most: number): string => {
  if (line.length <= most) return line;
  const plain = apart(plainLabel(line));
  return plain.slice(Math.max(0, plain.search(LINES) - most / 2)).slice(0, most);
};

/** With full access these spend, send and delete nothing either. Quick hands lets no other word free a press. */
const QUICKLY = /\b(?:install|block|disable|force stop|sign out|log out)\b/i;
export const quickWord = (name: string, full: boolean): boolean => !heavyLabel(name) && (reads(EMPTIES, name) || (full && reads(QUICKLY, name)));

const MONEY = /\b(?:pay|buy|purchase|check ?out|transfer|sell|donate|deposit|withdraw|bid|invest|spend|payment|top ?up)\b/gi;
/** Behind a heavy word, these say the name is about it and does not do it: "Payment history", "Order: newest first". */
const ABOUT = /^[\s:;,([{\u2012-\u2015-]*(?:(?:methods?|history|details|reports?|status|settings|numbers?|date|list|log)\b|(?:newest|oldest|latest|recent|highest|lowest|cheapest|ascending|descending|low to high|high to low|a ?(?:to|-) ?z|z ?(?:to|-) ?a)\b)/i;
/** "Order by date" is about orders too. Not so for money: "Pay by card" pays. */
const BY = /^[\s:;,([{\u2012-\u2015-]*by\b/i;
/** What stands behind a heavy word and takes it back: brackets, or what follows a dash, a colon or a comma. */
const TAKEN_BACK = /[([{]|\s-\s|[\u2012-\u2015]|[:,;]\s/;
/** Is one of these words in any form of the name, with something behind it that `holds` and does not say the name is only about it? */
const stands = (list: RegExp, name: string, holds: (behind: string) => boolean): boolean => [name, plainLabel(name)]
  .flatMap((form) => [form, apart(form)])
  .some((form) => [...form.matchAll(list)].some((found) => {
    const behind = form.slice(found.index + found[0].length);
    return !ABOUT.test(behind) && (list === MONEY || !BY.test(behind)) && holds(behind);
  }));
/** The name of something that moves money. */
export const moneyName = (name: string): boolean => stands(MONEY, name, () => true);
/** Names quick hands asks about whatever a judge says: money, and a heavy word the name goes on to soften, as "Post (draft only)". */
export const askedAnyway = (name: string): boolean => moneyName(name)
  || stands(new RegExp(HEAVY.source, 'gi'), coded(name), (behind) => TAKEN_BACK.test(behind));
/** An app or a site where Enter may send and a single key may send or delete. Read without parting words: "ChatGPT" is none. */
export const chatPlace = (app: string): boolean => CHATS.test(app) || CHATS.test(plainLabel(app));
