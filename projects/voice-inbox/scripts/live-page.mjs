// Live mode on a web page: the server's own live-mode rules and mac/live_mac.py, unchanged, on the page open in a Chrome.
// This file only stands in for the Mac app: it reads the page, presses, and answers the questions. See live-page/README.md.
//
//   node scripts/live-page.mjs --url <address> "what to do"      --help for the options
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { Agent as PlainAgent, createServer, request as plainRequest } from 'node:http';
import { Agent as TlsAgent, request as tlsRequest } from 'node:https';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const { chromium } = createRequire(import.meta.url)('playwright-core');
const MARKER = 'live-page-browser', OPTION = 24, STALE = 300, PROVIDERS = ['credit', 'plan', 'zclaude', 'agy'];
const sleep = ms => new Promise(r => setTimeout(r, ms));

export class Usage extends Error {}

// What is running, so that a signal can end it: talks first (they let go of the page), then browsers.
const talks = new Set(), browsers = new Set(), homes = new Set();
let stopping = false;
const within = (what, ms) => Promise.race([Promise.resolve(what).catch(() => {}), sleep(ms)]);

/** Kills what this process started and is still there (engine, model processes), but for the ones named. */
function killChildren(keep = []) {
  try {
    for (const l of execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n')) {
      const [pid, parent] = l.trim().split(/\s+/).map(Number);
      if (parent === process.pid && !keep.includes(pid) && !/ ps -axo /.test(l)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
  } catch { /* no ps here */ }
}

async function endAll(code) {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(code), 2800);
  await within(Promise.all([...talks].map(close => close())), 2000);
  await within(Promise.all([...browsers].map(stop => stop())), 700);
  killChildren();
  process.exit(code);
}

/** On SIGINT and SIGTERM, and on an error nobody caught: ends everything within 3 s and exits with 130, 143 or 1. */
export function stopOnSignals() {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.on(signal, () => endAll(code));
  // A browser and temporary folders would stay behind a process that just dies.
  for (const kind of ['uncaughtException', 'unhandledRejection']) process.on(kind, e => { console.error(e?.stack ?? e); endAll(1); });
}

// A late line of the server's log makes a removed folder again: each is removed once more as the process ends.
process.on('exit', () => { for (const home of homes) try { rmSync(home, { recursive: true, force: true }); } catch { /* as much as goes */ } });

const HELP = `node scripts/live-page.mjs --url <address> "Add two of the blue mugs to the basket and stop there"
  --task-file <file>     the request from a file
  --port <n>             use the browser with this debugging port, on the page that is open
  --profile <folder>     profile of the browser this command starts (a temporary one when left out)
  --stay                 only start that browser and leave it open; prints its port and profile
  --headed               with a window
  --yes                  answer every question with "Yes.", and print each such answer
  --model <id> --hands-model <id> --provider <credit|plan|zclaude|agy>   this run's own settings
  --counted              exit code 4 when an answer came from another provider or model than declared
  --dist <folder>        the compiled server (dist when left out)
  --log <file>           the full record, one JSON object a line
  --usage-file <file>    one JSON line for each model call: {model, usage}, the cost in US dollars`;

// --- the browser ---------------------------------------------------------

function chromePath() {
  const found = [process.env.PA_CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome',
    'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(one => one && existsSync(one));
  if (!found) throw new Usage('Chrome was not found; PA_CHROME names it');
  return found;
}

/** A Chrome of this command's own, on a port it chooses itself; the marker says that this command made it. */
async function startChrome({ profile, headed, stay }) {
  const made = !profile, folder = profile ? resolve(profile) : mkdtempSync(join(tmpdir(), 'live-page-'));
  // A folder somebody has used is not this command's own, also when the command starts a browser on it.
  const unused = !existsSync(folder) || !readdirSync(folder).length;
  mkdirSync(folder, { recursive: true });
  if (unused) writeFileSync(join(folder, MARKER), '');
  const portFile = join(folder, 'DevToolsActivePort');
  rmSync(portFile, { force: true });
  const chrome = spawn(chromePath(), [...(headed ? [] : ['--headless=new']), '--remote-debugging-port=0', `--user-data-dir=${folder}`,
    '--window-size=1280,900', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore', detached: !!stay });
  const stop = async () => {
    const gone = chrome.exitCode !== null || chrome.signalCode !== null ? Promise.resolve() : new Promise(r => chrome.once('exit', r));
    chrome.kill();
    const hard = setTimeout(() => chrome.kill('SIGKILL'), stopping ? 300 : 3000);
    await Promise.race([gone, sleep(5000)]);
    clearTimeout(hard);
    // Chrome's helpers may write on for a moment, and rmSync's own retries do not cover a folder deep inside.
    if (made) for (let i = 0; ; i++) try { rmSync(folder, { recursive: true, force: true }); break; } catch (e) { if (i === 25) throw e; await sleep(200); }
    browsers.delete(stop);
  };
  browsers.add(stop);
  let port = 0;
  for (let i = 0; i < 200 && !port; i++) {
    await sleep(50);
    try { port = Number(readFileSync(portFile, 'utf8').split('\n')[0]) || 0; } catch { /* not yet */ }
  }
  if (!port) { await stop(); throw new Error('Chrome did not start'); }
  if (stay) { chrome.unref(); browsers.delete(stop); }
  return { port, profile: folder, stop, pid: chrome.pid };
}

/** --yes presses without a person, so only in a browser that this command started. */
async function ownBrowser(browser) {
  const session = await browser.newBrowserCDPSession();
  const { commandLine } = await session.send('SystemInfo.getInfo');
  await session.detach();
  const folder = /--user-data-dir=(.*?)(?= --|$)/.exec(commandLine)?.[1]?.replace(/^"|"$/g, '');
  return !!folder && existsSync(join(folder, MARKER));
}

// --- the page, as the Mac app would see and press it ------------------------

const WALK = OPTION => {
  const esc = (s, most = 1100) => String(s || '').slice(0, most).replace(/[\x00-\x1f\ufffe\uffff]/g, ' ').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]), sq = s => (s || '').replace(/\s+/g, ' ').trim();
  const KIND = { link: 'Link', button: 'Button', tab: 'Button', menuitem: 'MenuItem', checkbox: 'CheckBox', switch: 'Switch', radio: 'RadioButton', slider: 'SeekBar', select: 'Spinner', textbox: 'EditText', searchbox: 'EditText', spinbutton: 'EditText', combobox: 'EditText', image: 'ImageView', img: 'ImageView', option: 'Button', row: 'Row', gridcell: 'Row' };
  // A text field is only what can really be typed into; what merely calls itself one is a button.
  const typable = e => e.tagName === 'INPUT' ? /^(text|search|email|url|tel|number|password|date|time|datetime-local|month|week|file)$/.test(e.type) && !e.readOnly : e.tagName === 'TEXTAREA' ? !e.readOnly : e.isContentEditable;
  const role = e => {
    if (e.tagName === 'SELECT') return 'select';
    const said = e.getAttribute('role') || (e.tagName === 'INPUT' ? ({ checkbox: 'checkbox', radio: 'radio', range: 'slider' })[e.type] || (typable(e) ? 'textbox' : 'button')
      : ({ A: 'link', BUTTON: 'button', TEXTAREA: 'textbox', SUMMARY: 'button', IMG: 'image', CANVAS: 'image' })[e.tagName] || (e.isContentEditable && !e.parentElement?.isContentEditable ? 'textbox' : ''));
    return /^(textbox|searchbox|spinbutton|combobox)$/.test(said) && !typable(e) ? 'button' : said;
  };
  const label = e => { const by = e.getAttribute('aria-labelledby'); return sq(by ? by.split(/\s+/).map(i => document.getElementById(i)?.innerText || '').join(' ') : '') || sq(e.getAttribute('aria-label') || caption(e) || e.title || e.alt || ''); };
  // The words of a field's label; a list inside its label brings its entries, which are not its name.
  const caption = e => { const l = e.labels?.[0]; return !l ? '' : e.tagName === 'SELECT' && l.contains(e) ? [...l.childNodes].filter(c => c !== e && !c.contains(e)).map(c => c.textContent).join(' ') : l.innerText; };
  // A control named otherwise than it looks says both.
  const spoken = (e, clicks) => {
    const name = label(e), seen = !clicks || e.tagName === 'SELECT' ? '' : sq(e.tagName === 'INPUT' ? (/^(checkbox|radio|range|image|color)$/.test(e.type) || typable(e) ? '' : e.value) : e.innerText);
    return name && /[\p{L}\p{N}]/u.test(seen) && !name.toLowerCase().includes(seen.toLowerCase()) ? name + ' / ' + seen : name;
  };
  // The button Enter in a field presses: its form's first submit button. "": the form has none but still sends.
  const sends = e => {
    if (e.tagName !== 'INPUT' || !typable(e) || !e.form) return undefined;
    const b = [...e.getRootNode().querySelectorAll('button, input')].find(x => x.form === e.form && /^(submit|image)$/.test(x.type));
    if (b) return spoken(b, true) || sq(b.innerText || b.value);
    return [...e.form.elements].filter(x => x.tagName === 'INPUT' && typable(x)).length === 1 ? '' : undefined;
  };
  let pw = false; const frames = [];
  // The list of an open select is not drawn without a window: its entries stand below it here, over what is there.
  const open = document.querySelector('[data-live-open]'), opts = [];
  if (open) {
    const r = open.getBoundingClientRect(), n = open.options.length, h = Math.min(OPTION, innerHeight / Math.max(1, n));
    const top = r.bottom + n * h <= innerHeight ? r.bottom : Math.max(0, r.top - n * h);
    [...open.options].forEach((o, i) => opts.push({ x1: r.left, y1: top + i * h, x2: r.left + Math.max(r.width, 120), y2: top + (i + 1) * h, i, text: sq(o.text) }));
  }
  const under = r => opts.length && r.left + r.width / 2 >= opts[0].x1 && r.left + r.width / 2 <= opts[0].x2 && r.top + r.height / 2 >= opts[0].y1 && r.top + r.height / 2 <= opts[opts.length - 1].y2;
  // What is left of a box inside [left, top, right, bottom]: the window, and every scrolling box around the thing.
  const win = [0, 0, innerWidth, innerHeight];
  const cut = (r, c) => [Math.max(r.left, c[0]), Math.max(r.top, c[1]), Math.min(r.right, c[2]), Math.min(r.bottom, c[3])];
  const none = p => p[2] - p[0] < 1 || p[3] - p[1] < 1;
  const box = p => '[' + [p[0], p[1]].map(Math.round) + '][' + [p[2], p[3]].map(Math.round) + ']';
  const within = (a, b) => { for (let x = a; x; x = x.assignedSlot || x.parentNode || x.host) if (x === b) return true; return false; };
  // Something else takes the pointer at the middle of what is seen of n; a label of n counts as n.
  const blocked = (n, p) => {
    const x = (p[0] + p[2]) / 2, y = (p[1] + p[3]) / 2;
    let h = document.elementFromPoint(x, y);
    for (let d; (d = h?.shadowRoot?.elementFromPoint(x, y)) && d !== h;) h = d;
    return !!h && !within(h, n) && !within(n, h) && h.closest('label')?.control !== n && ![...(n.labels || [])].some(l => within(h, l));
  };
  // clip: what a child is cut to; abs: the same for an absolutely placed one.
  const walk = (n, clip, abs) => {
    if (n.nodeType === 3) { const t = sq(n.data); if (!t) return ''; const g = document.createRange(); g.selectNode(n); const r = g.getBoundingClientRect(), p = cut(r, clip); return under(r) || none(p) || getComputedStyle(n.parentElement).visibility !== 'visible' ? '' : '<node class="TextView" package="com.google.Chrome" text="' + esc(t.length > 2000 ? t.slice(0, 1999) + '…' : t, 2000) + '" content-desc="" bounds="' + box(p) + '" enabled="true"/>'; }
    if (n.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD)$/.test(n.tagName)) return '';
    const s = getComputedStyle(n), r = n.getBoundingClientRect(); if (s.display === 'none' || +s.opacity === 0 && !/^(INPUT|SELECT|TEXTAREA)$/.test(n.tagName) || n.getAttribute('aria-hidden') === 'true' && !n.querySelector('canvas')) return '';
    if (n.tagName === 'IFRAME') { frames.push(1); return '<!--frame-->'; }
    const p = cut(r, s.position === 'fixed' ? win : s.position === 'absolute' ? abs : clip);
    const scrolls = n !== document.body && !/^(inline|contents)$/.test(s.display) && (s.overflowX !== 'visible' || s.overflowY !== 'visible');
    const inner = scrolls ? p : s.position === 'fixed' ? win : s.position === 'absolute' ? abs : clip;
    const kids = () => [...(n.shadowRoot || n).childNodes].map(c => walk(c, inner, s.position === 'static' ? abs : inner)).join('');
    const k = role(n), kind = KIND[k], out = r.width < 1 || r.height < 1 || none(p) || s.visibility !== 'visible';
    const loose = !kind && s.cursor === 'pointer' && n.parentElement && getComputedStyle(n.parentElement).cursor !== 'pointer';
    if (out || !kind && !loose) return kids();
    const pressable = kind !== 'ImageView';
    if (pressable && p[3] - p[1] < r.height / 4) return kids();
    if (under(r) && n !== open) return kids();
    // A covered control leaves out its own words too; a row or a plain clickable box keeps what is in it.
    if (pressable && s.pointerEvents !== 'none' && blocked(n, p)) return kind && kind !== 'Row' ? '' : kids();
    const edits = kind === 'EditText', secret = n.type === 'password'; if (secret) pw = true;
    const clicks = !edits && kind !== 'ImageView', checks = /checkbox|switch|radio/.test(k), on = n.checked || n.getAttribute('aria-checked') === 'true';
    const name = spoken(n, clicks), words = edits ? (secret ? '' : n.value ?? n.innerText) : k === 'select' ? name : name || (clicks ? sq(n.innerText || n.value) : ''), about = edits ? name : k === 'select' ? n.selectedOptions?.[0]?.text : k === 'slider' ? n.value : '';
    const enter = edits ? sends(n) : undefined;
    const a = '<node class="' + (kind || 'ViewGroup') + '" package="com.google.Chrome" text="' + esc(edits && String(words || '').length > 2000 ? words.slice(0, 1000) + ' … ' + words.slice(-997) : words, edits ? 2000 : undefined) + '" content-desc="' + esc(about) + '"' + (enter === undefined ? '' : ' sends="' + esc(enter) + '"') + ' hint="' + esc(n.placeholder) + '" bounds="' + box(p) + '" enabled="' + !(n.disabled || n.getAttribute('aria-disabled') === 'true') + '"' + (clicks ? ' clickable="true"' : '') + (checks ? ' checkable="true"' : '') + (on ? ' checked="true"' : '') + (edits ? ' editable="true"' : '') + (secret ? ' password="true"' : '') + (n === document.activeElement ? ' focused="true"' : '') + (n.getAttribute('aria-selected') === 'true' || n.getAttribute('aria-pressed') === 'true' ? ' selected="true"' : '') + '>';
    return a + (edits || k === 'select' || clicks && words && kind !== 'Row' && kind || k === 'image' ? '' : kids()) + '</node>';
  };
  const list = opts.map(o => '<node class="MenuItem" package="com.google.Chrome" text="' + esc(o.text) + '" content-desc="" bounds="' + box(cut({ left: o.x1, top: o.y1, right: o.x2, bottom: o.y2 }, win)) + '" enabled="true" clickable="true"/>').join('');
  // What has the keys, also off screen or covered, where the walk does not list it.
  let has = document.activeElement;
  while (has?.shadowRoot?.activeElement) has = has.shadowRoot.activeElement;
  let focus = null;
  if (has?.type === 'password') focus = { secret: true };
  else if (has?.tagName === 'IFRAME') focus = { inFrame: true };
  else if (has && has !== document.body && has !== document.documentElement) {
    const kind = KIND[role(has)], field = kind === 'EditText';
    focus = { role: field ? 'TextInput' : kind === 'SeekBar' ? 'Slider' : kind || 'Button', name: label(has) || (kind && !field ? sq(has.innerText || has.value) : '') };
  }
  return { xml: walk(document.body, win, win) + list, pw, w: innerWidth, h: innerHeight, opts, focus };
};

/** The page and its frames, in the order they stand in the page. */
async function readFrame(f, dx, dy, z = 1) {
  const got = await f.evaluate(WALK, OPTION);
  const shift = got.xml.replace(/bounds="\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]"/g,
    (_, a, b, c, d) => 'bounds="[' + Math.round(+a * z + dx) + ',' + Math.round(+b * z + dy) + '][' + Math.round(+c * z + dx) + ',' + Math.round(+d * z + dy) + ']"');
  const parts = shift.split('<!--frame-->'), kids = f.childFrames();
  let xml = parts[0];
  for (let i = 1; i < parts.length; i++) {
    const k = kids[i - 1];
    if (k) try {
      // The frame's page begins inside the border and the padding.
      const g = await (await k.frameElement()).evaluate(e => { const r = e.getBoundingClientRect(), c = getComputedStyle(e), s = r.width / (e.offsetWidth || r.width) || 1; return { x: r.x + (e.clientLeft + parseFloat(c.paddingLeft)) * s, y: r.y + (e.clientTop + parseFloat(c.paddingTop)) * s, w: r.width, h: r.height, k: s }; });
      if (g.w > 1 && g.h > 1) { const inner = await readFrame(k, dx + g.x * z, dy + g.y * z, z * g.k); xml += inner.xml; got.pw ||= inner.pw; }
    } catch { /* it went away */ }
    xml += parts[i];
  }
  return { ...got, xml };
}

/** What has the keys, followed into the frame that has them; a frame that cannot be read has them unnamed. */
async function focusOf(frame, focus) {
  if (!focus?.inFrame) return focus;
  try {
    const has = await frame.evaluateHandle(() => { let e = document.activeElement; while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement; return e; });
    const child = await has.asElement().contentFrame();
    return await focusOf(child, (await child.evaluate(WALK, OPTION)).focus);
  } catch { return { role: 'Frame', name: '' }; }
}

const KEY = { enter: 'Enter', return: 'Enter', escape: 'Escape', tab: 'Tab', left: 'ArrowLeft', right: 'ArrowRight', up: 'ArrowUp', down: 'ArrowDown', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', delete: 'Backspace', space: 'Space', cmd: 'Meta', command: 'Meta', ctrl: 'Control', control: 'Control', alt: 'Alt', option: 'Alt', shift: 'Shift' };
const keyName = k => KEY[k.toLowerCase()] || k;

/** Is a password box laid out in the window? Much cheaper than the whole reading, and stricter: a covered one counts. */
const BOXED = () => {
  const seek = root => [...root.querySelectorAll('*')].some(e => {
    if (e.tagName === 'INPUT' && e.type === 'password') {
      const r = e.getBoundingClientRect();
      if (r.width >= 1 && r.height >= 1 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight && getComputedStyle(e).visibility === 'visible') return true;
    }
    return !!e.shadowRoot && seek(e.shadowRoot);
  });
  return { boxed: seek(document), width: innerWidth, height: innerHeight };
};

/** The words to be seen at a point: those of the control there, else of the small thing that was hit. What is typed is no such word. */
const AT = ([x, y]) => {
  let h = document.elementFromPoint(x, y);
  for (let d; (d = h?.shadowRoot?.elementFromPoint(x, y)) && d !== h;) h = d;
  if (!h) return { words: '' };
  if (h.tagName === 'IFRAME') return { frame: true };
  const controls = 'a,button,summary,label,select,textarea,input,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=switch],[role=radio]';
  let c = null;
  for (let e = h; e && !c; e = e.parentElement || e.getRootNode().host) if (e.matches(controls)) c = e;
  if (h.isContentEditable || c && /^(SELECT|TEXTAREA)$/.test(c.tagName)) return { words: '' };
  let words;
  // An input shows its value: a button's words, or what stands in a field nobody can type into.
  if (c?.tagName === 'INPUT') words = /^(button|submit|reset)$/.test(c.type) || c.readOnly && !/^(checkbox|radio|range|image|color)$/.test(c.type) ? c.value : '';
  else if (c) words = c.innerText;
  else words = (h.innerText || '').length <= 80 ? h.innerText : [...h.childNodes].filter(n => n.nodeType === 3).map(n => n.data).join(' ');
  return { words: String(words || '').replace(/\s+/g, ' ').trim().slice(0, 1000) };
};
/** A point of the window as a point of a frame, which may stand inside others and be drawn smaller or bigger. */
async function inFrame(frame, x, y) {
  if (!frame.parentFrame()) return [x, y];
  const around = await inFrame(frame.parentFrame(), x, y);
  return (await frame.frameElement()).evaluate((e, [x, y]) => {
    const r = e.getBoundingClientRect(), c = getComputedStyle(e), s = r.width / (e.offsetWidth || r.width) || 1;
    return [(x - r.x) / s - e.clientLeft - parseFloat(c.paddingLeft), (y - r.y) / s - e.clientTop - parseFloat(c.paddingTop)];
  }, around);
}
async function wordsAt(frame, x, y) {
  const at = await inFrame(frame, x, y), got = await frame.evaluate(AT, at);
  if (!got.frame) return got.words;
  const inner = await (await frame.evaluateHandle(([x, y]) => document.elementFromPoint(x, y), at)).asElement()?.contentFrame();
  return inner ? wordsAt(inner, x, y) : '';
}

/** Has a text field the keys, and is it a password box? Followed into frames. */
async function keysAt(frame) {
  const has = await frame.evaluateHandle(() => { let e = document.activeElement; while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement; return e; });
  const el = has.asElement();
  if (!el) return { field: false, secret: false };
  const got = await el.evaluate(e => ({ frame: e.tagName === 'IFRAME', secret: e.type === 'password',
    field: e.tagName === 'INPUT' ? /^(text|search|email|url|tel|number|password|date|time|datetime-local|month|week)$/.test(e.type) && !e.readOnly : e.tagName === 'TEXTAREA' ? !e.readOnly : !!e.isContentEditable }));
  if (!got.frame) return { field: got.field, secret: got.secret };
  const inner = await el.contentFrame();
  return inner ? keysAt(inner) : { field: false, secret: false };
}

/**
 * Puts a date or time into the box that has the keys, through frames, whole. Typed key by key it would depend on the
 * region's order, and a space opens the calendar. False: no such box, or the text names nothing it can hold.
 */
async function setWhole(frame, text) {
  const el = (await frame.evaluateHandle(() => { let e = document.activeElement; while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement; return e; })).asElement();
  if (!el) return false;
  const kind = await el.evaluate(e => e.tagName === 'IFRAME' ? 'frame' : e.tagName === 'INPUT' && !e.readOnly && !e.disabled ? e.type : '');
  if (kind === 'frame') { const inner = await el.contentFrame(); return !!inner && setWhole(inner, text); }
  if (!/^(date|time|datetime-local|month|week)$/.test(kind)) return false;
  let value = text.trim();
  // "1 May 2027", "May 1st, 2027": a day that does not exist would come back as another one.
  if (kind === 'date' && /[a-z]{3}/i.test(value) && /\b\d{4}\b/.test(value)) {
    const d = new Date(value.replace(/(\d)(st|nd|rd|th)\b/i, '$1')), two = n => String(n).padStart(2, '0');
    if (!isNaN(d) && RegExp('\\b0?' + d.getDate() + '(\\D|$)').test(value)) value = d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate());
  }
  // Only a text the box cannot hold is typed instead. After a timeout the box may have it already, and the keys may be elsewhere.
  try { await el.fill(value, { timeout: 1000 }); return true; } catch (e) { return !/malformed value/i.test(e.message); }
}

/** The select element at a place, through frames, or null. */
async function selectAt(frame, x, y) {
  const el = (await frame.evaluateHandle(([x, y]) => document.elementFromPoint(x, y), await inFrame(frame, x, y))).asElement();
  if (!el) return null;
  const tag = await el.evaluate(e => e.tagName);
  if (tag === 'SELECT') return (await el.evaluate(e => e.disabled)) ? null : el;
  if (tag !== 'IFRAME') return null;
  const inner = await el.contentFrame();
  return inner ? selectAt(inner, x, y) : null;
}

function pageOps(page, cdp) {
  let cast = null, open = null;  // the running screencast; the select whose list is open
  const held = new Set();        // keys and 'mouse' that are down in the page
  const release = async () => {
    for (const what of [...held]) { held.delete(what); await (what === 'mouse' ? page.mouse.up() : page.keyboard.up(keyName(what))).catch(() => {}); }
  };
  const close = async () => { const was = open; open = null; await was?.el.evaluate(e => e.removeAttribute('data-live-open')).catch(() => {}); };
  const press = async m => {
    if (open) {
      const { opts } = await open.frame.evaluate(WALK, OPTION);
      const [x, y] = await inFrame(open.frame, m.x, m.y);
      const hit = opts.find(o => x >= o.x1 && x <= o.x2 && y >= o.y1 && y <= o.y2);
      if (hit) await open.el.selectOption({ index: hit.i });
      return close();
    }
    const el = await selectAt(page.mainFrame(), m.x, m.y);
    if (el && !m.right) {
      await el.evaluate(e => { e.focus(); e.setAttribute('data-live-open', ''); });
      open = { el, frame: await el.ownerFrame() };
      return;
    }
    await page.mouse.click(m.x, m.y, { button: m.right ? 'right' : 'left', clickCount: m.times || 1 });
  };
  const screencast = async longest => {
    if (cast?.longest === longest) return;
    if (cast) await cdp.send('Page.stopScreencast');
    else cdp.on('Page.screencastFrame', f => {
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
      // The first frame after a change of size may still have the old one.
      const head = Buffer.from(f.data.slice(0, 32), 'base64'), side = Math.max(head.readUInt32BE(16), head.readUInt32BE(20));
      const full = Math.max(f.metadata.deviceWidth, f.metadata.deviceHeight);
      if (cast && side <= cast.longest + 1 && side >= Math.min(cast.longest, full) - 2) cast.frame = { data: f.data, at: f.metadata.timestamp * 1000 || Date.now() };
    });
    cast = { longest, frame: null };
    await cdp.send('Page.startScreencast', { format: 'png', maxWidth: longest, maxHeight: longest, everyNthFrame: 1 });
  };
  return {
    release,
    look: async () => {
      const g = await readFrame(page.mainFrame(), 0, 0);
      return { xml: '<hierarchy>' + g.xml + '</hierarchy>', bundle: 'com.google.Chrome', app: 'Google Chrome', title: await page.title(), page: page.url(), password: g.pw, width: g.w, height: g.h, focus: await focusOf(page.mainFrame(), g.focus) };
    },
    peek: async () => {
      const seen = await Promise.all(page.frames().map(f => f.evaluate(BOXED)));
      return { bundle: 'com.google.Chrome', password: seen.some(s => s.boxed), width: seen[0].width, height: seen[0].height };
    },
    picture: async m => {
      const asked = Date.now();
      if (m.png) {
        await screencast(m.longest);
        for (let i = 0; i < 40 && !cast.frame; i++) await sleep(10);  // the first one of a new size
        const f = cast.frame;
        // A page that stands still sends no frames, and neither does a browser that stalls: then a picture is taken now.
        if (f && Date.now() - f.at <= STALE) {
          const head = Buffer.from(f.data.slice(0, 32), 'base64');
          return { data: f.data, width: head.readUInt32BE(16), height: head.readUInt32BE(20), age_ms: Math.max(0, Math.round(Date.now() - f.at)) };
        }
      }
      const v = await page.evaluate(() => ({ w: innerWidth, h: innerHeight, d: devicePixelRatio })), k = Math.min(1, m.longest / Math.max(v.w, v.h));
      const r = await cdp.send('Page.captureScreenshot', { format: m.png ? 'png' : 'jpeg', ...(m.png ? {} : { quality: 60 }), clip: { x: 0, y: 0, width: v.w, height: v.h, scale: k / v.d } });
      return { data: r.data, width: Math.round(v.w * k), height: Math.round(v.h * k), age_ms: Date.now() - asked };
    },
    // An open list is drawn over the page here: what lies under it is not to be seen.
    spot: async m => ({ words: open ? '' : await wordsAt(page.mainFrame(), m.x, m.y) }),
    typing: async () => keysAt(page.mainFrame()),
    click: press,
    drag: async m => { await page.mouse.move(m.x1, m.y1); held.add('mouse'); await page.mouse.down(); await page.mouse.move(m.x2, m.y2, { steps: 15 }); await page.mouse.up(); held.delete('mouse'); },
    // The wheel answers before the page has moved.
    scroll: async m => { await page.mouse.move(m.x, m.y); await page.mouse.wheel(0, -m.dy); await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); },
    hold: async m => {
      if (m.x !== undefined && m.y !== undefined) await page.mouse.move(m.x, m.y);
      if (m.down === undefined) return;
      if (m.down) held.add(m.what); else held.delete(m.what);
      if (m.what === 'mouse') await (m.down ? page.mouse.down() : page.mouse.up());
      else await (m.down ? page.keyboard.down(keyName(m.what)) : page.keyboard.up(keyName(m.what)));
    },
    keys: async m => {
      if (/(cmd|command)\+([\[\]wtrlqn]|left|right)$|^f5$/i.test(m.text)) throw Error('this page must stay open');
      if (open && m.text === 'escape') return close();
      await page.keyboard.press(m.text.split('+').map(keyName).join('+'));
    },
    type: async m => {
      // As the Mac app does: nothing is typed while a password box has the keyboard.
      if (await page.evaluate(() => { let e = document.activeElement; while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement; return e?.type === 'password'; })) throw Error('a password box has the keyboard');
      if (m.replace && await setWhole(page.mainFrame(), m.text)) return;
      // The rest as the Mac app does too: new text takes the place of the old, or goes after its end.
      if (m.replace) await page.keyboard.press('ControlOrMeta+A');
      else if ((await keysAt(page.mainFrame())).field) await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End');
      if (m.replace && m.text === '') await page.keyboard.press('Backspace');
      // A line end goes in with the text: as a key it would be Enter, which sends where a box sends on Enter.
      await page.keyboard[/[\r\n]/.test(m.text) ? 'insertText' : 'type'](m.text);
    },
    open: async m => { if (m.text !== 'com.google.Chrome') throw Error('only this page may be used'); },
    go: async () => { throw Error('this page must stay open and no other one may be opened'); },
    media: async () => {},
    playing: async () => ({ playing: false }),
  };
}

// --- one talk --------------------------------------------------------------

/** The server and the client read the key from the environment, else the secrets file of the real home. */
function typesafeKey() {
  if (process.env.TYPESAFE_API_KEY) return process.env.TYPESAFE_API_KEY;
  try {
    const text = readFileSync(join(process.env.PA_HOME || join(homedir(), '.pa'), 'secrets.env'), 'utf8');
    return /^TYPESAFE_API_KEY=(.*)$/m.exec(text)?.[1]?.trim().replace(/^["']|["']$/g, '') || '';
  } catch { return ''; }
}

const lines = file => { try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };

/** Which of the providers an answer's name stands for. */
const providerOf = by => / on API credits$/.test(by) ? 'credit' : /^claude-|^(opus|sonnet|haiku)\b/.test(by) ? 'plan' : /^glm/i.test(by) ? 'zclaude' : /^(devin|groq|model)$/i.test(by) ? by : 'agy';

/** Who answered, and whether that is what was declared. */
export function count(entries, settings = {}) {
  const tally = kind => entries.filter(e => e.kind === kind && e.ok !== false).reduce((all, e) => all.set(e.by, (all.get(e.by) || 0) + 1), new Map());
  const decided = tally('model'), hands = tally('hands');
  const fallbacks = entries.filter(e => e.kind === 'hands' && e.fallback === true).length + entries.filter(e => e.kind === 'model' && /^(Devin|Groq)$/.test(e.by)).length;
  const wrong = [[decided, settings.model], [hands, settings.hands_model ?? settings.model]].some(([names, model]) => [...names.keys()].some(by =>
    (settings.provider && providerOf(by) !== settings.provider) || (model && by.replace(/ on API credits$/, '') !== model)));
  const named = names => [...names].map(([by, n]) => `${by} ${n}`).join(', ') || 'nobody';
  return { decided: named(decided), hands: named(hands), fallbacks, other: wrong || fallbacks > 0 };
}

// US dollars per million tokens of the small judge, as of 29 Dec 2026.
const JUDGE_PRICE = { 'jev-1.16.0': { input: 0.042, output: 0 } };

/**
 * The usage file: one line {model, usage} for each model call, numbers only, a cost in US dollars.
 * use() takes the lines of the server's log. The small judge is counted by a pass-through, which
 * TYPESAFE_BASE_URL names until close().
 */
async function meter(file) {
  const unit = new Map();  // what one input token of a model cost, from its earlier answers
  const note = (model, usage, cost) => appendFileSync(file, JSON.stringify({ model, usage: typeof cost === 'number' ? { ...usage, cost } : usage }) + '\n');
  const numbers = usage => Object.fromEntries(Object.entries(usage ?? {}).filter(([, v]) => typeof v === 'number'));
  const use = entry => {
    if (entry.kind !== 'use') return;
    const model = entry.model ?? entry.by, usage = numbers(entry.usage);
    const weight = (usage.input_tokens ?? 0) + 2 * (usage.cache_creation_input_tokens ?? 0) + 0.1 * (usage.cache_read_input_tokens ?? 0) + 5 * (usage.output_tokens ?? 0);
    let cost = entry.cost;
    if (typeof cost === 'number') { if (weight) unit.set(model, cost / weight); }
    else if (entry.cut && unit.has(model)) cost = unit.get(model) * weight;  // a call that was cut off says no cost
    note(model, usage, cost);
  };

  const was = process.env.TYPESAFE_BASE_URL;
  const to = new URL((was?.trim() || 'https://api.typesafe.ai').replace(/\/+$/, '') + '/v1/systemone');
  const [Agent, request] = to.protocol === 'http:' ? [PlainAgent, plainRequest] : [TlsAgent, tlsRequest];
  const agent = new Agent({ keepAlive: true });
  const counted = (asked, answered) => {
    try {
      const answer = JSON.parse(answered), model = String(answer.model ?? JSON.parse(asked).model);
      const usage = { input_tokens: Number(answer.usage?.input_tokens) || 0, output_tokens: Number(answer.usage?.output_tokens) || 0 };
      const price = JUDGE_PRICE[model];
      note(model, usage, price && (usage.input_tokens * price.input + usage.output_tokens * price.output) / 1e6);
    } catch { /* not an answer of the judge */ }
  };
  const server = createServer((q, r) => {
    if (q.method !== 'POST' || q.url !== '/v1/systemone') return r.writeHead(404).end();
    const chunks = [];
    q.on('data', d => chunks.push(d));
    q.on('end', () => {
      const body = Buffer.concat(chunks);
      const { host, connection, 'keep-alive': _a, 'transfer-encoding': _b, 'accept-encoding': _c, ...heads } = q.headers;
      const send = again => {
        const up = request(to, { method: 'POST', agent, headers: { ...heads, 'content-length': body.length } }, res => {
          const parts = [];
          res.on('data', d => parts.push(d));
          res.on('end', () => {
            const answered = Buffer.concat(parts), back = { 'content-length': answered.length };
            for (const name of ['content-type', 'retry-after', 'retry-after-ms', 'typesafe-danger-zone-images']) if (res.headers[name] !== undefined) back[name] = res.headers[name];
            if (res.statusCode === 200) counted(body, answered);
            r.writeHead(res.statusCode, back).end(answered);
          });
        });
        // A connection that was kept open may have been shut at the far end meanwhile.
        up.on('error', () => { if (again && up.reusedSocket) send(false); else r.writeHead(502).end(); });
        up.end(body);
      };
      send(true);
    });
  });
  server.keepAliveTimeout = 120_000;  // a client of the judge keeps its connection between two questions
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  process.env.TYPESAFE_BASE_URL = 'http://127.0.0.1:' + server.address().port;
  const close = () => {
    if (was === undefined) delete process.env.TYPESAFE_BASE_URL; else process.env.TYPESAFE_BASE_URL = was;
    server.closeAllConnections();
    server.close();
    agent.destroy();
  };
  return { use, close };
}

export function commit() {
  // A copy without git names its commit in a file at its root.
  const written = () => { for (const up of ['../..', '..']) try { return readFileSync(resolve(ROOT, up, 'COMMIT'), 'utf8').trim(); } catch { /* none */ } return ''; };
  try {
    const git = args => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return git(['rev-parse', '--short', 'HEAD']) + (git(['status', '--porcelain', '--untracked-files=no']) ? '+' : '');
  } catch { return written() || 'unknown'; }
}

async function atTerminal(question) {
  if (!process.stdin.isTTY) return 'No.';
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  ask.on('SIGINT', () => process.kill(process.pid, 'SIGINT'));  // a waiting question takes Ctrl-C itself
  const said = await new Promise(r => ask.question(question + ' > ', r));
  ask.close();
  return said.trim() || 'No.';
}

/**
 * Starts the browser (or takes the one at `port`), the server's live-mode route and the Mac client.
 * Resolves to { page, say(text), done, close(), port, profile, settings (its folder), server }.
 * For the proofs: around(op, run) wraps each thing the stand-in does, received(route, bytes) sees each request
 * of the client and answered(route, body) each reply.
 */
export async function livePage(o) {
  const print = o.print ?? (line => console.log(line));
  const settings = o.settings ?? {};
  let usage = null, own = null, browser = null, server = null, child = null, home = null, deps = null, timer = null, copier = null, ops = null, closed = null;
  let copyLog = () => {};
  const sessions = new Set();
  const shut = async () => {
    clearInterval(timer);
    clearInterval(copier);
    // The client is gone before its folders are: what it leaves behind is read on its exit.
    const exited = child && child.exitCode === null && child.signalCode === null ? new Promise(r => child.once('exit', r)) : null;
    child?.kill();
    await within(exited, 500);
    await within(ops?.release(), 500);
    for (const s of sessions) deps?.hands?.end(s, 'the page command is over');
    await sleep(50);  // the line about the end is written a moment later, once its secrets are blanked
    if (usage) {
      // A model call that is cut off reaches the log only as its process goes: end them, and give the server that moment.
      killChildren(own ? [own.pid] : []);
      await sleep(250);
    }
    copyLog();
    usage?.close();
    server?.closeAllConnections();
    server?.close();
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await within(browser?.close(), stopping ? 300 : 5000);
    if (!o.stay) await own?.stop();
    talks.delete(close);
  };
  const close = () => closed ??= shut();
  talks.add(close);
  try {
    if (o.usageFile) usage = await meter(resolve(o.usageFile));
    if (!o.port) own = await startChrome(o);
    const port = o.port ?? own.port;
    try { browser = await chromium.connectOverCDP('http://127.0.0.1:' + port); } catch { throw new Usage(`no browser answers on port ${port}`); }
    if (o.yes && o.port && !await ownBrowser(browser)) throw new Usage('--yes works only in a browser that this command started');
    const context = browser.contexts()[0], page = context.pages()[0] ?? await context.newPage();
    if (o.url) await page.goto(o.url);
    if (o.stay) return { page, port, profile: own?.profile, say: () => {}, done: Promise.resolve({ shown: [], answers: [], exit: 0 }), close };
    page.on('dialog', d => d.dismiss().catch(() => {}));
    ops = pageOps(page, await context.newCDPSession(page));

    // Its own folders: the live-mode record, this run's settings, and the home of the Python client.
    home = mkdtempSync(join(tmpdir(), 'live-page-home-'));
    homes.add(home);
    const dir = join(home, 'voice-inbox', 'live-mode'), set = join(home, 'settings');
    for (const one of [dir, set, join(home, 'live-mode')]) mkdirSync(one, { recursive: true });
    writeFileSync(join(home, 'live-mode', 'mac-session'), 'practice');
    writeFileSync(join(set, 'model.json'), JSON.stringify({ model: settings.model, hands_model: settings.hands_model, provider: settings.provider }));
    if (!settings.off) writeFileSync(join(set, 'hands.on'), '');
    process.env.PA_LIVE_SETTINGS = set;

    const dist = resolve(ROOT, o.dist ?? 'dist');
    if (!existsSync(join(dist, 'live-mode-route.js'))) throw new Usage(`no compiled server in ${dist}`);
    // Rules files of its own, so that no other copy changes them under this run. One folder for each compiled folder,
    // the same from run to run: its name is part of what the model provider caches.
    process.env.PA_LIVE_RULES_DIR = resolve(process.env.PA_HOME || join(homedir(), '.pa'), 'quick-ask', 'page-' + createHash('sha256').update(dist).digest('hex').slice(0, 8));
    const { handleVoiceLiveRoute, defaultLiveDeps } = await import(pathToFileURL(join(dist, 'live-mode-route.js')).href);
    // Nothing that leads to the inbox, the person's notes or the web.
    const base = {
      ...defaultLiveDeps(dir, { toAssistant: async () => false, cancel: async () => false, outcome: async () => null }, fetch, undefined, 'mac'),
      brain: async () => '', webSearch: async () => null, names: () => [], card: undefined, keepTalk: () => {}, findTalk: () => '',
    };
    deps = o.deps ? o.deps(base) : base;

    // What was typed stands in no line of the record, in no letter case.
    const typed = new Set();
    const masked = text => [...typed].reduce((all, value) => all.replace(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '<typed>'), text);
    const record = entry => { if (o.log) appendFileSync(o.log, JSON.stringify({ at: Date.now(), ...entry }, (_, v) => (typeof v === 'string' ? masked(v) : v)) + '\n'); };
    const logged = m => {
      if (m.op === 'type') {
        const { text, ...rest } = m;
        return { ...rest, characters: text.length };
      }
      return m.op === 'keys' && /(^|\+).$/.test(m.text) ? { ...m, text: '<a character>' } : m;
    };
    // The server's own lines go into the record as they come: a stopped run keeps what was written.
    let copied = 0;
    copyLog = () => {
      let text;
      try { text = readFileSync(join(dir, 'log.jsonl'), 'utf8'); } catch { return; }
      const end = text.lastIndexOf('\n') + 1;
      for (const l of text.slice(copied, end).split('\n').filter(Boolean)) try { const entry = JSON.parse(l); record({ server: entry }); usage?.use(entry); } catch { /* not a line of it */ }
      copied = Math.max(copied, end);
    };
    copier = setInterval(copyLog, 1000);
    const shown = [], answers = [];
    let active = Date.now(), inFlight = 0, pending = null, failed = false, over = false, finished;
    const done = new Promise(r => { finished = r; });
    const finish = () => {
      if (over || stopping) return;  // a stopped run has no result
      over = true;
      clearInterval(timer);
      const entries = lines(join(dir, 'log.jsonl'));
      copyLog();
      const counted = count(entries, settings);
      finished({ shown, answers, counted, entries, exit: failed ? 3 : o.counted && counted.other ? 4 : 0 });
    };

    server = createServer((q, r) => {
      const chunks = [];
      q.on('data', d => chunks.push(d));
      q.on('end', async () => {
        const what = q.url.split('/').pop(), body = Buffer.concat(chunks);
        active = Date.now();
        inFlight++;
        o.received?.(what, body);
        let made;
        try {
          try { const s = JSON.parse(body).session; if (s) sessions.add(s); } catch { /* the route refuses it */ }
          made = await handleVoiceLiveRoute({ body, headers: q.headers, method: q.method, url: q.url }, 'POST', ['voice-live', what], 'operator', deps, () => deps);
        } catch (e) {
          failed = true;
          print('ERROR ' + e.stack);
          made = { status: 500, body: { ok: false, error: String(e) } };
        }
        inFlight--;
        active = Date.now();
        const b = made.body;
        await o.answered?.(what, b);
        if (b?.route && b.route !== 'thinking') {
          pending = b.pending ?? null;
          if (b.route === 'failed') failed = true;
          record({ reply: what, route: b.route, show: b.show, pending: b.pending?.kind });
        }
        r.writeHead(made.status, { 'Content-Type': 'application/json' });
        r.end(JSON.stringify(b));
        copyLog();
      });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));

    child = spawn(process.env.PA_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), [join(ROOT, 'mac', 'live_mac.py')], {
      env: { ...process.env, PA_HOME: home, LIVE_MAC_PORT: String(server.address().port), TYPESAFE_API_KEY: typesafeKey() },
    });
    const tell = m => { if (child.exitCode === null) child.stdin.write(JSON.stringify(m) + '\n'); };
    child.stdin.on('error', () => {});
    child.stderr.on('data', d => { const text = String(d).trim(); print('py: ' + text); record({ py: text }); });
    child.on('exit', code => { if (!over && code) failed = true; finish(); });

    let words = '';
    const question = async () => {
      active = Date.now();
      inFlight++;
      await sleep(150);  // the question's words come just after its sound
      const asked = words, kind = /takes longer/.test(asked) ? 'wait' : pending?.kind ?? '';
      const answer = kind === 'hand' ? 'No. Do it here on this page.' : o.answer ? await o.answer(asked, kind) : o.yes ? 'Yes.' : await atTerminal(asked);
      answers.push({ question: asked, answer, kind });
      print(`ANSWERED "${answer}" to: ${asked}`);
      record({ question: asked, answer, kind });
      inFlight--;
      active = Date.now();
      tell({ ev: 'say', text: answer });
    };

    createInterface({ input: child.stdout }).on('line', async line => {
      const m = JSON.parse(line);
      active = Date.now();
      if (m.op === 'words') {
        if (m.text && !/^[•\s]+$/.test(m.text)) { words = m.text; shown.push(m.text); print('SHOWS ' + m.text); record({ shows: m.text }); }
        return;
      }
      if (m.op === 'off') { print('live mode switched off: ' + m.text); return finish(); }
      if (m.op === 'beep') { if (m.text === 'ask') await question(); return; }
      const at = Date.now();
      let made;
      inFlight++;
      if (m.op === 'type' && m.text.trim().length > 2) typed.add(m.text.trim());
      try {
        if (!ops[m.op]) throw Error('unknown: ' + m.op);
        const run = async () => ({ ok: true, ...(await ops[m.op](m) || {}) });
        made = await (o.around ? o.around(m, run) : run());
      } catch (e) { made = { ok: false, why: String(e.message || e).split('\n')[0] }; }
      inFlight--;
      active = Date.now();
      if (!['look', 'picture', 'spot', 'typing'].includes(m.op)) record({ did: logged(m), ok: made.ok, ms: Date.now() - at });
      tell({ id: m.id, ...made });
    });

    tell({ ev: 'apps', apps: [{ label: 'Google Chrome', package: 'com.google.Chrome', browser: true, standard: true }] });
    tell({ ev: 'start', full: true, hold: true });
    await sleep(o.warm ?? 6000);
    const say = text => {
      active = Date.now();
      tell({ ev: 'say', text: text.replace(/\s+/g, ' ') });
      timer ??= setInterval(() => { if (!inFlight && Date.now() - active > (o.quiet ?? 25_000)) finish(); }, 250);
    };
    return { page, port, profile: own?.profile, settings: set, server, say, done, close };
  } catch (e) {
    await close();
    throw e;
  }
}

// --- the command -------------------------------------------------------------

export function options(argv) {
  const args = [...argv], o = { settings: {} };
  const value = name => { const i = args.indexOf(name); if (i < 0) return undefined; const [, v] = args.splice(i, 2); if (v === undefined) throw new Usage(name + ' needs a value'); return v; };
  const flag = name => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
  value('--first-model'); // taken by older commands; it sets nothing
  const port = value('--port'), taskFile = value('--task-file');
  Object.assign(o, { url: value('--url'), profile: value('--profile'), dist: value('--dist'), log: value('--log'), usageFile: value('--usage-file') });
  Object.assign(o.settings, { model: value('--model'), hands_model: value('--hands-model'), provider: value('--provider') });
  Object.assign(o, { stay: flag('--stay'), headed: flag('--headed'), yes: flag('--yes'), counted: flag('--counted'), help: flag('--help') });
  if (port !== undefined) {
    o.port = Number(port);
    if (!Number.isInteger(o.port) || o.port < 1) throw new Usage('--port needs a number');
  }
  if (o.settings.provider && !PROVIDERS.includes(o.settings.provider)) throw new Usage('--provider is one of ' + PROVIDERS.join(', '));
  const unknown = args.find(a => a.startsWith('--'));
  if (unknown) throw new Usage('unknown option ' + unknown);
  o.task = taskFile !== undefined ? readFileSync(taskFile, 'utf8').trim() : args.join(' ').trim();
  if (!o.help && !o.stay && !o.task) throw new Usage('say what to do, or give --task-file');
  return o;
}

async function main() {
  stopOnSignals();
  const o = options(process.argv.slice(2));
  if (o.help) { console.log(HELP); return 0; }
  if (o.stay) {
    const made = await livePage(o);
    console.log(`browser left open: port ${made.port}${made.profile ? ', profile ' + made.profile : ''}`);
    return 0;
  }
  const declared = o.settings;
  console.log(`live page: commit ${commit()}, model ${declared.model ?? "the server's own"}, hands model ${declared.hands_model ?? "the server's own"}, `
    + `provider ${declared.provider ?? "the server's own"}, yes ${o.yes ? 'on' : 'off'}, dist ${o.dist ?? 'dist'}`);
  const talk = await livePage(o);
  talk.say(o.task);
  const out = await talk.done;
  console.log(`decided by ${out.counted.decided}`);
  console.log(`hands by ${out.counted.hands}`);
  console.log(`fallbacks ${out.counted.fallbacks}`);
  await talk.close();
  return out.exit;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) { // also when its folder is reached through a link
  main().then(code => process.exit(code), e => {
    if (stopping) return;
    console.error(e instanceof Usage ? e.message : e.stack);
    process.exit(e instanceof Usage ? 2 : 3);
  });
}
