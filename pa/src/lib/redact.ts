/**
 * Secret redaction for logs and outputs.
 *
 * - Loads literal secret VALUES from secrets.env once per process (lazily, cached)
 * - Only values >= 8 chars are considered, sorted longest-first to prevent substring overlaps
 * - Replaces literal occurrences with <redacted:NAME>
 * - Generic shape patterns for common token forms NOT in secrets.env
 * - Zero false positives on ordinary prose is the bar — when unsure, do not match
 */

import { existsSync, readdirSync } from 'fs';
import { paHome } from '../paths.js';
import { readFileSync } from 'fs';
import { join } from 'path';

interface SecretPattern {
  name: string;
  value: string;
  pattern: RegExp;
  // Masked in logs either way; ordinary=true only means "not a credential",
  // so it must not block a cross-profile message. Unknown shapes are false.
  ordinary: boolean;
}

const CREDENTIAL_NAME_PARTS = new Set([
  'SECRET', 'SECRETS', 'TOKEN', 'TOKENS', 'PASSWORD', 'PASSWORDS', 'PASSWD',
  'PASSPHRASE', 'PASS', 'PWD', 'PIN', 'OTP', 'KEY', 'KEYS',
  'APIKEY', 'CREDENTIAL', 'CREDENTIALS', 'COOKIE', 'COOKIES', 'SESSION',
  'PRIVATE', 'SEED',
]);

const ORDINARY_SETTING_SUFFIXES = [
  '_DIR', '_DIR_HINT', '_PATH', '_CMD', '_ROOT', '_BASE', '_SCRIPT', '_HOST',
  '_NAME', '_NAMES', '_SUBJECT', '_SENDER', '_SENDERS', '_PROVIDER',
  '_PROVIDERS', '_OWNER',
];
const ORDINARY_PATH_RE = /^(?:[A-Za-z]:[\\/]|[~/])[^?#=@]*$/;
const ORDINARY_WORDS_RE = /^[\p{L}][\p{L} .,&'()_-]*$/u;

/** Credential words matched ANYWHERE in a name (not only as an underscore
 *  part): `DBPASSWORD_NAME`, `MASTERPASSWD_PATH`, `NTFY_TOPIC_NAME`. */
const CREDENTIAL_NAME_WORDS = ['PASSWORD', 'PASSWD', 'SECRET', 'TOKEN', 'APIKEY', 'WEBHOOK', 'TOPIC'];

/** A path segment this long that mixes letters with digits is an id or token,
 *  not a directory name (`T0FAKE000`, `Zx9qLm3nPv8rTs2uWy5aBc7d`). */
const ID_SEGMENT_MIN_CHARS = 16;

/** Shapes that mark a value as a credential even when its name reads as an
 *  ordinary setting: command arguments, quoted headers, embedded URLs, ids. */
function looksLikeCredentialValue(value: string): boolean {
  if (value.startsWith('//')) return true; // protocol-relative URL
  if (/['"]/.test(value)) return true; // quoted argument or header
  if (/ -/.test(value)) return true; // command-line arguments
  if (value.replace(/^[A-Za-z]:/, '').includes(':')) return true; // port, token or URL after an optional drive letter
  if (value.split(/[\\/]/).some((seg) => seg.length >= ID_SEGMENT_MIN_CHARS && /[A-Za-z]/.test(seg) && /\d/.test(seg))) {
    return true;
  }
  return false;
}

/** Ordinary setting = recognised shape only; unknown means credential (fail
 *  closed). E-mails, numbers, ids and web addresses therefore stay blocked. */
function isOrdinarySetting(name: string, value: string): boolean {
  const upper = name.toUpperCase();
  if (upper.split('_').some((part) => CREDENTIAL_NAME_PARTS.has(part))) return false;
  if (CREDENTIAL_NAME_WORDS.some((word) => upper.includes(word))) return false;
  if (!ORDINARY_SETTING_SUFFIXES.some((suffix) => upper.endsWith(suffix))) return false;
  if (looksLikeCredentialValue(value)) return false;
  return ORDINARY_PATH_RE.test(value) || ORDINARY_WORDS_RE.test(value);
}

/** Per-file JSON keys whose values are ordinary settings, not credentials.
 *  They are never loaded, so never masked. Every other file and key stays a
 *  credential. */
const ORDINARY_JSON_KEYS: Record<string, ReadonlySet<string>> = {
  'relogin-runs': new Set([
    'provider', 'source', 'status', 'started_at', 'ended_at', 'link_rotated_at',
    'last_auto_spawn_at', 'requested_by', 'request_id',
  ]),
  'google-token': new Set(['token_uri', 'universe_domain', 'scopes', 'expiry']),
};

let cachedSecrets: SecretPattern[] | null = null;

/**
 * Generic shape patterns for common token forms NOT in secrets.env.
 * These are conservative patterns that match typical token structures.
 */
const GENERIC_PATTERNS: Array<{name: string, regex: RegExp}> = [
  {
    name: 'token',
    // Stripe-like tokens: sk- followed by 16+ alphanumeric/underscore/hyphen
    regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g
  },
  {
    name: 'token',
    // Slack tokens: xoxb, xoxa, xoxp, xoxs, xoxr followed by token chars
    regex: /\bxox[baprs]-[A-Za-z0-9_-]{10,}\b/g
  },
  {
    name: 'token',
    // Google tokens: AIza followed by 20+ alphanumeric/underscore/hyphen
    regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g
  },
  {
    name: 'token',
    // GitHub tokens: ghp, gho, ghu, ghs, ghr followed by 20+ alphanumeric
    regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g
  },
  {
    name: 'token',
    // Bearer tokens: "Bearer " followed by 20+ alphanumeric/dot/underscore/hyphen
    regex: /\bBearer [A-Za-z0-9._-]{20,}\b/g
  },
  {
    name: 'token',
    // Tavily keys: "tvly-", an optional environment word such as "dev-", then 32 letters and digits
    regex: /\btvly-(?:[a-z]+-)?[A-Za-z0-9]{20,}\b/g
  },
];

/** Password words. "pwd" is left out on purpose: it is a shell folder variable. */
const PASSWORD_WORD_RE = /pass(?:word|wd|code|phrase)s?/gi;
/** How far after a password word a value is looked for. */
const PASSWORD_WINDOW = 400;
/** ... and how many words after it. Counting words keeps a second pass equal
 *  to the first: a placeholder counts as one word, like the value it hides. */
const PASSWORD_WORDS = 14;
/** Words further than PASSWORD_WORDS but no further than this are taken only
 *  when written as a quoted value (same quote character on both sides). */
const PASSWORD_QUOTED_WORDS = 40;
/** Longest value masked whole when it starts inside the window. */
const PASSWORD_VALUE_MAX = 400;
/** Words that contain letters and digits but are never a password: our own
 *  record ids, dates, times, versions, file names, paths and placeholders. */
const NOT_A_PASSWORD_RE = new RegExp(
  '^(?:(?:vi|cr|ses|conv|task)[-_][0-9a-z]+|\\d{4}-\\d{2}-\\d{2}.*|\\d{1,2}(?:[:.]\\d{2})?(?:am|pm)|v?\\d+(?:\\.\\d+)+' +
    '|(?:[A-Za-z]:|[~.]{0,2}/|\\$).*|redacted:.*|.*\\.(?:md|ts|js|cjs|mjs|py|sh|ps1|json|jsonl|txt|log|pdf|docx?|xlsx?|csv|png|jpe?g|html?|zip))$',
  'i'
);

/**
 * Separators of a word run: whitespace, quotes, |, <, > and \\. ASCII is a
 * table lookup; the rare non-ASCII character asks \s, which is exact.
 */
const RUN_SEP = new Uint8Array(128);
for (const c of [32, 9, 10, 11, 12, 13, 96, 39, 34, 124, 60, 62, 92]) RUN_SEP[c] = 1;

/**
 * Start and end offsets of every run in `text`, flat:
 * [start0, end0, start1, end1, ...] — the same runs as /[^\s`'"|<>\\]+/g,
 * without a match object and a string per run (111k runs of the recall
 * sample cost 95 ms that way, 19 ms this way).
 */
function scanRuns(text: string): number[] {
  const runs: number[] = [];
  const len = text.length;
  let i = 0;
  while (i < len) {
    const c = text.charCodeAt(i);
    if (c < 128 ? RUN_SEP[c] === 1 : /\s/.test(text[i])) { i++; continue; }
    const start = i;
    i++;
    while (i < len) {
      const d = text.charCodeAt(i);
      if (d < 128 ? RUN_SEP[d] === 1 : /\s/.test(text[i])) break;
      i++;
    }
    runs.push(start, i);
  }
  return runs;
}

/**
 * The VALUE ranges of passwords written near a password word, for the
 * past-work search only (redactCredentials). The rule is closeness, not
 * grammar: in the first PASSWORD_WORDS (14) words after a password word,
 * every run of 6+ characters that has both a letter and a digit is taken as a
 * value, however the sentence joins them ("is", "was changed to", "->",
 * brackets, a new line, escaped JSON). Further away, words 15 to
 * PASSWORD_QUOTED_WORDS (40), a run is taken only when written as a quoted
 * value — the note can spell the value out in 'quotes' or `backticks` after a
 * long explanation. A far hit never moves the shared offset and is remembered,
 * so a later password word still sees the runs before it and no run is
 * returned twice. Hiding one word too many in a search snippet is harmless,
 * showing a password is not. Values without a digit, or without a letter,
 * stay readable: they cannot be told from ordinary words. Linear: each word
 * looks at a bounded window, and only the region between the first and the
 * last password word's window is scanned. Returns sorted, non-overlapping
 * [start, end) pairs over the text.
 */
export function findPasswordValues(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  if (!text) return ranges;
  // Most texts carry no password word: return before the whole-text blanking
  // and split below. search() ignores lastIndex and leaves none behind on the
  // global regex, unlike test().
  if (text.search(PASSWORD_WORD_RE) === -1) return ranges;
  // The password words decide the region worth scanning: from the first word
  // to the last word's window. Collected once as flat [start, end) pairs.
  const words: number[] = [];
  for (const m of text.matchAll(PASSWORD_WORD_RE)) {
    // The word inside our own "<redacted:password>" is not a password word.
    if (/<redacted:[^<>\s]*$/.test(text.slice(Math.max(0, m.index - 60), m.index))) continue;
    words.push(m.index, m.index + m[0].length);
  }
  if (words.length === 0) return ranges;
  let pos = 0; // everything before this offset has been looked at
  const farTaken = new Set<number>(); // runs already returned by a far quoted hit
  let farPushed = false;
  // Escapes inside a JSON string (\n, \") separate words; blanking keeps the
  // same length, so offsets hold. The blanked copy and the run list are made
  // ONCE, and only over the region that can matter: a long document with one
  // password word must not cost its whole length. `runs` holds absolute
  // offsets; `blanked` starts at regionStart, so its indexes are offset by it.
  const regionStart = words[0];
  const regionEnd = Math.min(text.length, words[words.length - 1] + PASSWORD_WINDOW + PASSWORD_VALUE_MAX);
  const blanked = text.slice(regionStart, regionEnd).replace(/\\[nrt"'\\/]/g, '  ');
  const runs = scanRuns(blanked);
  for (let i = 0; i < runs.length; i++) runs[i] += regionStart;
  const runCount = runs.length / 2;
  let cursor = 0; // first run that may reach past the current password word
  for (let wi = 0; wi < words.length; wi += 2) {
    const wordEnd = words[wi + 1];
    const limit = wordEnd + PASSWORD_WINDOW;
    // The looked-at region ends where the per-word slice used to.
    const sliceEnd = limit + PASSWORD_VALUE_MAX;
    while (cursor < runCount && runs[2 * cursor + 1] <= wordEnd) cursor++;
    let wordsSeen = 0;
    for (let ri = cursor; ri < runCount; ri++) {
      // A run straddling wordEnd ("password-manager2") is seen from wordEnd,
      // exactly as the slice that used to begin there; a run's tail is cut at
      // the region end like the slice cut it.
      let start = Math.max(runs[2 * ri], wordEnd);
      const end = Math.min(runs[2 * ri + 1], sliceEnd);
      if (start >= limit || ++wordsSeen > PASSWORD_QUOTED_WORDS) break;
      if (start < pos) continue; // already looked at for an earlier password word
      if (farTaken.has(ri)) continue; // already returned by a far hit of an earlier word
      const far = wordsSeen > PASSWORD_WORDS;
      if (far) {
        // Past the near zone a run counts as a value only when written as a
        // quoted value: the character directly before it and directly after
        // it in the text are the same quote character (`, ' or "). Quotes
        // split runs, so the neighbours sit at start - 1 and end. An escaped
        // quote \" inside JSON is blanked to spaces in `blanked`, so the pair
        // is also accepted when the ORIGINAL text has \" on both sides.
        // Neighbours past the region end are unread, as before.
        const before = start - 1;
        const after = end;
        const pair =
          (before >= regionStart && after < sliceEnd &&
            (blanked[before - regionStart] === '`' || blanked[before - regionStart] === "'" || blanked[before - regionStart] === '"') &&
            blanked[after - regionStart] === blanked[before - regionStart]) ||
          (after + 1 < sliceEnd &&
            text[before - 1] === '\\' && text[before] === '"' &&
            text[after] === '\\' && text[after + 1] === '"');
        if (!pair) continue; // not marked as looked at: a later password word near it must still see it
      }
      // The slice waits for the far-zone check above: most far runs are not
      // values, and a string per run was the second cost after the split.
      let value = blanked.slice(start - regionStart, end - regionStart);
      // Only near-zone work marks the offset as looked at: a far quoted value
      // must not hide the runs before it from a later password word.
      if (!far) pos = start + value.length;
      // Text glued to the password word ("password-manager2", "PASSWORD_NAME=x")
      // is part of the word up to an assignment sign.
      if (start === wordEnd && /^[\w-]/.test(value)) {
        const eq = value.search(/[=:]/);
        if (eq === -1) continue;
        start += eq + 1;
        value = value.slice(eq + 1);
      }
      const lead = /^[([{*_:=,;.>-]*/.exec(value)![0].length;
      start += lead;
      value = value.slice(lead).replace(/[)\]}*_:=,;.?]+$/, '');
      if (value.length < 6 || !/[A-Za-z]/.test(value) || !/\d/.test(value)) continue;
      if (value.includes('://') || NOT_A_PASSWORD_RE.test(value)) continue;
      ranges.push([start, start + value.length]);
      if (far) {
        farTaken.add(ri);
        farPushed = true;
      }
    }
  }
  // A far hit does not move `pos`, so a later word can return a range that
  // starts before an earlier one: sort once. Distinct runs never overlap.
  if (farPushed) ranges.sort((a, b) => a[0] - b[0]);
  return ranges;
}

/**
 * Recursively collect string leaf values out of a parsed JSON value, at any
 * nesting depth (auth broker Phase A, 2026-09-10 — D-E11).
 */
function collectStringLeaves(
  value: unknown,
  out: Array<{ key: string | undefined; value: string }>,
  key?: string,
): void {
  if (typeof value === 'string') {
    out.push({ key, value });
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringLeaves(item, out, key);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      collectStringLeaves(v, out, k);
    }
  }
}

/** Every failure (missing file, unreadable, torn JSON) is swallowed — same
 * degrade-silently contract as the missing-secrets.env path below. */
function addPatternsFromJsonFile(patterns: SecretPattern[], filePath: string, name: string): void {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    const leaves: Array<{ key: string | undefined; value: string }> = [];
    collectStringLeaves(parsed, leaves);
    const baseName = name.startsWith('auth:') ? name.slice('auth:'.length) : name;
    // hasOwn, never a plain lookup: `constructor`, `toString`, `__proto__` and
    // friends would otherwise resolve to Object.prototype members.
    const allowlist = Object.hasOwn(ORDINARY_JSON_KEYS, baseName) ? ORDINARY_JSON_KEYS[baseName] : undefined;
    for (const { key, value } of leaves) {
      if (value.length >= 8) {
        const escapedValue = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // A field marked ordinary is a plain word (often the app's own name):
        // masking it blanked that word in every log line and message.
        if (allowlist !== undefined && key !== undefined && allowlist.has(key)) continue;
        patterns.push({ name, value, pattern: new RegExp(escapedValue, 'g'), ordinary: false });
      }
    }
  } catch {
    // Torn/unparseable/unreadable token file — never let one bad file break
    // redaction for everything else.
  }
}

/**
 * Stored provider tokens under `~/.pa/auth/*.json` (auth broker Phase A,
 * 2026-09-10 — D-E11, C7(b)): `requests/` (broker-private, short-lived
 * handoff rows) and `standing.json` (no token material) are excluded by
 * construction — the former because `entry.isFile()` skips directories, the
 * latter by name. `~/.pa/google-token.json` is included too, so a stored
 * refresh/access token can never reach a log line.
 */
function loadAuthTokenPatterns(patterns: SecretPattern[]): void {
  try {
    const authDirPath = join(paHome(), 'auth');
    if (existsSync(authDirPath)) {
      for (const entry of readdirSync(authDirPath, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (!entry.name.endsWith('.json')) continue;
        if (entry.name === 'standing.json') continue;
        const basename = entry.name.slice(0, -'.json'.length);
        addPatternsFromJsonFile(patterns, join(authDirPath, entry.name), `auth:${basename}`);
      }
    }
  } catch {
    // auth dir unreadable — degrade silently, same contract as above.
  }

  const googleTokenPath = join(paHome(), 'google-token.json');
  if (existsSync(googleTokenPath)) {
    addPatternsFromJsonFile(patterns, googleTokenPath, 'auth:google-token');
  }
}

/**
 * Load secret patterns from secrets.env once per process.
 * Only values >= 8 chars are considered, sorted longest-first.
 */
function loadSecretPatterns(): SecretPattern[] {
  if (cachedSecrets !== null) {
    return cachedSecrets;
  }

  const secretsPath = `${paHome()}/secrets.env`;
  const patterns: SecretPattern[] = [];

  if (existsSync(secretsPath)) {
    try {
      const content = readFileSync(secretsPath, 'utf8');
      const lines = content.split('\n');

      for (const line of lines) {
        const trimmed = line.trim();
        // Skip empty lines, comments, and lines without '='
        if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) {
          continue;
        }

        const eqIndex = trimmed.indexOf('=');
        const name = trimmed.slice(0, eqIndex).trim();
        let value = trimmed.slice(eqIndex + 1).trim();

        // Remove quotes if present
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1);
        }

        // Only consider values >= 8 chars
        if (value.length >= 8) {
          // Escape special regex characters in the value for safe pattern matching
          const escapedValue = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          patterns.push({
            name,
            value,
            pattern: new RegExp(escapedValue, 'g'),
            ordinary: isOrdinarySetting(name, value),
          });
        }
      }
    } catch (err) {
      // If we fail to read secrets.env, log a warning but continue
      console.warn('[redact] Failed to load secrets.env, redaction will be incomplete:', err);
    }
  }

  // Stored auth-broker tokens (D-E11) — additive, regardless of whether
  // secrets.env exists or parsed cleanly.
  loadAuthTokenPatterns(patterns);

  // Sort by value length descending to prevent substring overlaps
  // (longer values get replaced first)
  patterns.sort((a, b) => b.value.length - a.value.length);

  cachedSecrets = patterns;
  return patterns;
}

/**
 * Redact secrets from a string.
 * Replaces literal secret values with <redacted:NAME>.
 * Also applies generic shape patterns for common token forms.
 * Generic patterns do not overwrite literal secret redactions.
 *
 * `keepOrdinary` (redactCredentials) leaves a literal value alone when EVERY
 * loaded entry for it is an ordinary setting; a value stored both as an
 * ordinary setting and as a credential is still masked (its credential entry
 * remains). Generic shapes are unaffected.
 */
function redactString(text: string, keepOrdinary: boolean): string {
  let result = text;

  // First, redact known literal secrets from secrets.env
  const secrets = loadSecretPatterns();
  for (const secret of secrets) {
    if (keepOrdinary && secret.ordinary) continue;
    result = result.replace(secret.pattern, `<redacted:${secret.name}>`);
  }

  // Then, apply generic shape patterns, but skip matches that overlap
  // with existing <redacted:...> tags
  for (const generic of GENERIC_PATTERNS) {
    result = result.replace(generic.regex, (match, offset) => {
      // Look backward to see if we're inside a <redacted:...> tag
      const before = result.substring(0, offset);

      // Count open <redacted: tags before this match
      const openTags = (before.match(/<redacted:/g) || []).length;
      // Count closing > tags before this match
      const closeTags = (before.match(/>/g) || []).length;

      // If there are more open tags than close tags, we're inside a redaction
      if (openTags > closeTags) {
        return match; // Skip, already inside a redaction tag
      }

      return `<redacted:${generic.name}>`;
    });
  }

  // Password masking is for the past-work search only (redactCredentials):
  // logs keep the sentence readable. A placeholder is never a range (the "<"
  // and ">" end a run and "redacted:" is excluded), so no inside-a-tag guard
  // is needed: the ranges are cut out in one pass.
  if (keepOrdinary) {
    // A password baked into a web address: scheme://user:VALUE@host. Anchored
    // at "://" so a long unbroken run stays linear — a scheme-leading pattern
    // retries every start position inside the run.
    result = result.replace(
      /(:\/\/[^@\s/:]+:)([^@\s/]+)(?=@[^@\s/])/g,
      '$1<redacted:password>'
    );
    const passwordRanges = findPasswordValues(result);
    if (passwordRanges.length > 0) {
      let out = '';
      let pos = 0;
      for (const [start, end] of passwordRanges) {
        out += result.slice(pos, start) + '<redacted:password>';
        pos = end;
      }
      result = out + result.slice(pos);
    }
  }

  return result;
}

/**
 * Reset the secret pattern cache.
 * Exported for tests to clear cached secrets between runs.
 */
export function resetRedactCache(): void {
  cachedSecrets = null;
}

/** Own keys whose string values go through the neighbour rule when a password
 *  word is near: the free-text fields of a doc or review entry. Id-ish fields
 *  (doc_id, ref ids, ts, session ids) are never covered by this. */
const MASK_BESIDE_KEYS = new Set([
  'title', 'recap', 'snippet', 'text', 'value', 'update', 'new_text',
  'old_text', 'existing_text',
]);

/** Longest own string value read as possible password-word evidence: a title
 *  or key names the secret beside it, a paragraph does not. */
const MASK_BESIDE_LABEL_MAX = 160;

/**
 * Recursively redact secrets from an object.
 */
function redactObject(obj: unknown, keepOrdinary: boolean): unknown {
  if (obj === null || obj === undefined) {
    return obj;
  }

  if (typeof obj === 'string') {
    return redactString(obj, keepOrdinary);
  }

  if (Array.isArray(obj)) {
    return obj.map(item => redactObject(item, keepOrdinary));
  }

  if (typeof obj === 'object') {
    // A password word in a neighbouring key name or short string value covers
    // the free-text fields beside it: "title: Router password" + "snippet: V"
    // masks V in the snippet though the word is not in that field. Decided
    // once per object — redactCredentials only, redactSecrets is unchanged.
    let beside: string | null = null;
    if (keepOrdinary) {
      for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
        if (key.search(PASSWORD_WORD_RE) !== -1) {
          beside = key;
          break;
        }
        if (typeof value === 'string' && value.length <= MASK_BESIDE_LABEL_MAX && value.search(PASSWORD_WORD_RE) !== -1) {
          beside = value;
          break;
        }
      }
    }
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      if (
        beside !== null &&
        typeof value === 'string' &&
        (MASK_BESIDE_KEYS.has(key) || key.search(PASSWORD_WORD_RE) !== -1)
      ) {
        result[key] = maskBeside(beside, value);
      } else {
        result[key] = redactObject(value, keepOrdinary);
      }
    }
    return result;
  }

  // Numbers, booleans, etc. are returned as-is
  return obj;
}

function redactValue(
  textOrObject: string | Record<string, unknown>,
  keepOrdinary: boolean
): string | Record<string, unknown> {
  if (typeof textOrObject === 'string') {
    return redactString(textOrObject, keepOrdinary);
  }
  return redactObject(textOrObject, keepOrdinary) as Record<string, unknown>;
}

/**
 * Redact secrets from text or objects.
 *
 * - For strings: returns redacted string with <redacted:NAME> placeholders
 * - For objects: recursively redacts string values in nested structures
 * - Other types are returned as-is
 *
 * This function loads literal secret values from secrets.env once per process
 * (lazy-loaded and cached). Only values >= 8 characters are considered, sorted
 * longest-first to prevent substring overlaps.
 *
 * Generic shape patterns are also applied for common token forms that may not
 * be in secrets.env (Stripe, Slack, Google, GitHub, Bearer tokens).
 *
 * @param textOrObject - String or object to redact
 * @returns Redacted string or object (same type as input)
 */
export function redactSecrets(textOrObject: string | Record<string, unknown>): string | Record<string, unknown> {
  return redactValue(textOrObject, false);
}

/**
 * The same walk as redactSecrets, but ordinary settings (redact.ts's
 * `ordinary: true` entries: app names, paths, providers) are left readable.
 * For surfaces whose job is to be searchable and readable - the recall index,
 * its query text, embed() input and the recall CLI output - where masking a
 * setting value made titles unreadable AND unfindable (the index stored the
 * placeholder, so the real word could not be searched). Credentials, unknown
 * shapes and generic token forms are masked exactly as redactSecrets masks
 * them; a value stored both as an ordinary setting and as a credential is
 * masked. It also masks password values written in sentences ("the password
 * is X", "PASSWORD=X", a password inside a web address); redactSecrets does
 * not — that masking is for the searchable index, not for logs.
 */
export function redactCredentials(textOrObject: string | Record<string, unknown>): string | Record<string, unknown> {
  return redactValue(textOrObject, true);
}

/**
 * Mask `text` as if `label` sat right next to it (past-work search only). A
 * password word in a neighbouring field — a conversation title over its
 * summary, a fact key over its value — covers the value just like the word
 * written in the same sentence: prepend the sentinel line, mask, strip it.
 * PASSWORD_WORD_RE is global, so search() — never test(), which would carry
 * lastIndex between calls.
 */
export function maskBeside(label: string, text: string): string {
  if (label.search(PASSWORD_WORD_RE) !== -1) {
    const prefix = 'password\n';
    return (redactCredentials(prefix + text) as string).slice(prefix.length);
  }
  return redactCredentials(text) as string;
}

/**
 * Narrower yes/no test for the cross-profile gates: redactSecrets masks
 * ordinary values in logs too, but only a credential blocks a message.
 * Unknown/unrecognised values are credentials (fail closed); a value stored
 * both as an ordinary setting and as a credential still blocks.
 */
export function containsCredential(text: string): boolean {
  for (const secret of loadSecretPatterns()) {
    if (!secret.ordinary && text.includes(secret.value)) return true;
  }
  for (const generic of GENERIC_PATTERNS) {
    // The generic regexes are global; .test() would carry lastIndex between
    // calls, so search instead.
    if (text.search(generic.regex) !== -1) return true;
  }
  return false;
}
