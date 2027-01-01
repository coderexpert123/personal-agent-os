/**
 * The helpers of a quick hands program. PRELUDE is the text that runs inside the sandbox: it gets two functions of the
 * outer part, ask(name, id, argsJson) and fill(pictureId, array), and only text and numbers cross between them.
 */

/** @type {Record<string, '' | 'hold'>} 'hold': only for an app that can keep a key or button down. */
export const HELPERS = {
  ui: '', text: '', news: '', press: '', type: '', select: '', seek: '', key: '',
  keyDown: 'hold', keyUp: 'hold', move: 'hold', mouseDown: 'hold', mouseUp: 'hold',
  drag: '', scroll: '', picture: '', moving: '', follow: '', reach: '', findWay: '', judge: '', watch: '', choose: '', sleep: '', until: '', now: '', log: '', mem: '', values: '',
};

/** Equal to HANDS.result, HANDS.line and HANDS.lines. */
export const RESULT = 4000, LINE = 1500, LINES = 40;

function sandbox(ask, fill, K) {
  'use strict';
  // Shared memory and compiled code are ways around the limits of a program.
  for (const name of ['Atomics', 'SharedArrayBuffer', 'WebAssembly']) delete globalThis[name];
  // Kept here: looked up as a global in this sandbox, it takes longer than the whole sum, and a picture asks for it a million times.
  const Math = globalThis.Math;
  const toText = JSON.stringify, fromText = JSON.parse, Bytes = Uint8Array, Counts = Uint16Array, clock = Date.now.bind(Date), tag = Object.prototype.toString;
  const waiting = new Map(); let n = 0, lacks = [], last = null, began = clock();
  const send = (name, id, text) => { let taken = false; try { taken = ask(name, id, text); } catch { /* not taken */ } if (taken !== true) throw Error(typeof taken === 'string' ? taken : 'the call could not be made'); };
  const call = (name, args) => new Promise((yes, no) => {
    const id = ++n; waiting.set(id, [yes, no]);
    try { send(name, id, toText(args === undefined ? {} : args)); } catch (e) { waiting.delete(id); no(e); }
  });
  const settle = (id, ok, text) => {
    const w = waiting.get(id); waiting.delete(id); if (!w) return;
    if (ok) w[0](text === '' ? undefined : fromText(text)); else w[1](Error(text));
  };
  const isRe = v => tag.call(v) === '[object RegExp]';
  const show = x => typeof x === 'string' ? x : toText(x, (k, v) => k === 'data' ? undefined : v);
  const fold = s => String(s === undefined || s === null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim();

  // --- acting, and answers that are waited for
  let acted = -Infinity; // when the last press or key of the program came back: only those bring up another screen
  let listed = null; // the screen's names since the act, and since when they stand
  // An act before the first reading: what changes then is the program's own doing, so there is nothing to compare.
  const act = async (name, args) => { basis = null; const r = await call(name, args); if (name === 'press' || name === 'key') { acted = clock(); listed = null; } return r; };
  // What judge(), watch() and choose() give is a thing to await, not a promise: it stays here until it was asked for, by
  // await or Promise.all too. A program that acts with one left over has used a promise as if it were the answer.
  const unasked = new Map(); // answer -> the helper's name
  const answered = (name, helper) => (...args) => {
    const p = helper(...args);
    p.catch(() => {});
    const take = () => { unasked.delete(a); return p; };
    const a = { then: (yes, no) => take().then(yes, no), catch: no => take().catch(no), finally: f => take().finally(f) };
    unasked.set(a, name);
    return a;
  };
  // One kept under a name that the program awaits later, or listed for Promise.all, counts as asked for: repair() marks it.
  const kept = a => { unasked.delete(a); return a; };
  const forgotten = () => { for (const name of unasked.values()) return name + '(...) gives a promise; write await ' + name + '(...)'; };
  const acting = helper => async (...args) => { const say = forgotten(); if (say) throw Error(say); return helper(...args); };

  // --- reading
  const read = async () => {
    const r = await call('elements', {}), at = clock(), names = toText(r.items.map(o => o.name));
    if (!listed || listed.names !== names) listed = { names, at };
    last = { at, r };
    // The first reading tells what came while the program was written: it compares only with its own readings.
    if (basis !== null) { const was = basis; basis = null; cameSince(was, r.outline); }
    return r;
  };
  const recent = async () => last && clock() - last.at < 150 ? last.r : read();
  const far = (a, b) => (a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y);
  const same = (items, t) => items.filter(o => o.role === t.role && fold(o.name) === fold(t.name)).sort((a, b) => far(a, t) - far(b, t))[0];
  // exactly: a text counts only as a whole name, or by its parts
  const named = (items, t, exactly) => {
    const free = list => list.find(o => !o.disabled) || list[0];
    if (isRe(t)) { const re = new RegExp(t.source, t.flags.replace(/[gy]/g, '')); return free(items.filter(o => re.test(o.name))); }
    const want = fold(t);
    return free(items.filter(o => fold(o.name) === want)) || (want ? (exactly ? undefined : free(items.filter(o => fold(o.name).includes(want)))) || joined(items, t, want) : undefined);
  };
  // The outline shows a control as "value / label / hint", ui() by its label alone: a name copied from a line is looked
  // for by its parts.
  const joined = (items, t, want) => {
    if (!want.includes(' / ')) return undefined;
    const parts = want.split(' / '), among = text => fold(text).split(' / ').filter(Boolean);
    const fit = items.filter(o => {
      const made = among(o.name).concat(among(o.value));
      return fold(o.name) !== '' && parts.includes(fold(o.name)) || made.length > 0 && made.every(piece => parts.includes(piece));
    });
    if (new Set(fit.map(o => toText([fold(o.name), fold(o.value)]))).size > 1) throw Error('nothing on the screen is called ' + String(t) + '; it could be: ' + fit.map(o => o.name || o.value).slice(0, 12).join(', '));
    return fit.find(o => !o.disabled) || fit[0];
  };
  const isName = t => typeof t === 'string' || isRe(t);
  const isItem = t => !!t && typeof t === 'object' && typeof t.role === 'string';
  const isPoint = t => !!t && typeof t === 'object' && !isItem(t) && typeof t.x === 'number' && typeof t.y === 'number';
  const missing = (t, items, only) => Error('nothing on the screen ' + (only ? 'to press is called ' + String(t) + ', it is only plain text there' : 'is called ' + String(t)) + '; there is: ' + items.map(o => o.name).filter(Boolean).slice(0, 12).join(', '));
  // --- the plain words of the screen
  const bare = new WeakSet(); // the items that are words only
  // The items in reading order, each where its mark stands in the outline, and between them the words of the lines
  // without a mark. Words under a control that only repeat what it says are left out.
  const worded = r => {
    const marked = new Map(r.items.map(o => [o.id, o])), placed = new Set(), out = [], under = []; // under: the controls a line stands in
    for (const line of String(r.outline).split('\n')) {
      const [, indent, role, id, rest] = /^( *)- ([^\s"]+)(?: \[([^\]]*)\])?(.*)$/.exec(line) || [];
      if (role === undefined) continue;
      while (under.length && under[under.length - 1].depth >= indent.length) under.pop();
      const [, words = '', states = ''] = /^[^"]*"([\s\S]*)"(?: \(([a-z, ]+)\))?$/.exec(rest) || [];
      if (id !== undefined) {
        const o = marked.get(id);
        if (o && !placed.has(o)) { placed.add(o); out.push(o); }
        under.push({ depth: indent.length, says: fold([words, o && o.name, o && o.value].filter(Boolean).join(' / ')) });
        continue;
      }
      const said = fold(words);
      if (!said || under.some(c => c.says.includes(said))) continue;
      const o = { role, name: words };
      for (const state of states.split(', ')) {
        if (state === 'on' || state === 'off') o.on = state === 'on';
        else if (state) o[state] = true;
      }
      bare.add(o); out.push(o);
    }
    return out.concat(r.items.filter(o => !placed.has(o)));
  };
  const control = t => { if (bare.has(t)) throw Error('"' + t.name + '" is plain text, not something to press; press a control near it'); };
  const absent = (t, r) => {
    let only; try { only = named(worded(r).filter(x => bare.has(x)), t); } catch { /* several by their parts */ }
    return missing(t, r.items, only);
  };
  // A target as it is on the screen now: an item of the reading in hand, or the point as given.
  const find = async t => {
    if (isName(t)) {
      const r = await read(), o = named(r.items, t);
      if (!o) throw absent(t, r);
      return o;
    }
    control(t);
    if (isItem(t)) { const o = same((await recent()).items, t); if (!o) throw Error((t.name || t.role) + ' is no longer there'); return o; }
    if (isPoint(t)) return { x: t.x, y: t.y, point: true };
    throw Error('a target is an item of ui(), a name, or {x,y}');
  };
  const enabled = o => { if (o.disabled) throw Error((o.name || o.role) + ' is disabled'); return o; };
  // Right after the program acted the screen may still be the one before: a part of a name does not count until the list of
  // names stood still for 300 ms, or a second passed.
  const early = t => typeof t === 'string' && clock() - acted < 1000 && !(listed && clock() - listed.at >= 300);
  // The target of press, type and select, waited for: a name until it is there and not disabled, an item while it is
  // disabled. A stopped program gets no answer to its sleep, so its wait ends there.
  const target = async (t, how) => {
    const wait = how.wait === undefined ? 2000 : Math.max(0, Number(how.wait) || 0), end = clock() + wait;
    let most; // how many items of the same role and name there were at the start
    for (;;) {
      let o, r, over = false;
      // At the end of the wait a part of a name is taken as it is.
      if (isName(t)) { r = await read(); over = clock() >= end; o = named(r.items, t, early(t) && !over); } else o = await find(t);
      if (isItem(t)) {
        // With one of them gone, another of the same name is not the item that was waited for.
        const alike = last.r.items.filter(x => x.role === t.role && fold(x.name) === fold(t.name)).length;
        most ??= alike;
        if (alike < most) throw Error((t.name || t.role) + ' is no longer there');
      }
      if (o && !o.disabled) return o;
      if (over || !isName(t) && clock() >= end) { if (!o) throw absent(t, r); return enabled(o); }
      // Not past the moment the list of names has stood long enough.
      const still300 = listed && early(t) ? listed.at + 300 - clock() : 0;
      await sleep(still300 > 0 && still300 < 80 ? still300 : 80);
      last = null; // an item is looked for in a new reading too
    }
  };
  const spot = o => !o.point && o.name ? { x: o.x, y: o.y, label: o.name } : { x: o.x, y: o.y };

  // --- doing
  // long: true holds the usual time; a number is the milliseconds the finger stays down, and 0 or less, or NaN, is no long press.
  const lasting = long => !long || (typeof long === 'number' && !(long > 0)) ? null
    : Number.isFinite(long) ? { long: true, held: Math.round(Math.min(3000, Math.max(50, long))) } : { long: true };
  // takes and late are for the server alone, which knows how much time is left.
  const push = (o, how) => act('press', Object.assign(spot(o), how.double ? { times: 2 } : null, lasting(how.long), typeof how.takes === 'number' && how.takes >= 0 ? { takes: how.takes === Infinity ? 86400 : how.takes } : null, how.late ? { late: true } : null));
  const press = async (t, how = {}) => {
    const o = await target(t, how);
    try { await push(o, how); } catch (e) {
      if (!isName(t)) throw e;
      const again = named((await read()).items, t, early(t));
      if (!again || again.x === o.x && again.y === o.y) throw e;
      await push(enabled(again), how);
    }
  };
  // The day a whole text names, as yyyy-mm-dd. Null when it names none, or could be two days (01/05/2027).
  const NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const dayOf = s => {
    const text = String(s).toLowerCase().replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
    let y, m, d, a;
    const month = word => word === 'sept' ? 9 : NAMES.findIndex(name => name.startsWith(word)) + 1;
    if (a = /^(\d{4})([-\/.])(\d{1,2})\2(\d{1,2})$/.exec(text)) { y = +a[1]; m = +a[3]; d = +a[4]; }
    else if (a = /^(\d{1,2})(?:st|nd|rd|th)?[ -]([a-z]{3,9})\.?[ -](\d{4})$/.exec(text)) { d = +a[1]; m = month(a[2]); y = +a[3]; }
    else if (a = /^([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)? (\d{4})$/.exec(text)) { m = month(a[1]); d = +a[2]; y = +a[3]; }
    else if (a = /^(\d{1,2})([-\/.])(\d{1,2})\2(\d{4})$/.exec(text)) {
      const p = +a[1], q = +a[3];
      if (p <= 12 && q <= 12 && p !== q) return null;
      y = +a[4]; if (p > 12) { d = p; m = q; } else { m = p; d = q; }
    } else return null;
    const last = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
    if (!last || d < 1 || d > last) return null;
    const two = n => String(n).padStart(2, '0');
    return String(y).padStart(4, '0') + '-' + two(m) + '-' + two(d);
  };
  // Did a field take the text? It may write it its own way (capitals, currency, spaces, a date in another order), but nothing may be missing.
  const plain = s => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Extended_Pictographic}.\-+@/:_=*]/gu, '');
  const took = (value, want) => {
    const v = plain(value), w = plain(want), digits = s => s.replace(/\D/g, '');
    const groups = s => (s.match(/\d+/g) || []).map(Number).sort((a, b) => a - b).join();
    if (!want.trim()) return !value.trim();
    const held = dayOf(value), asked = dayOf(want);
    if (held && asked) return held === asked; // day and month changed about is another day
    if (!w) return value.includes(want.trim());
    if (/\d,\d{1,2}\s*$/.test(want) && !/[.,]\d{1,2}\D*$/.test(value)) return false; // a decimal comma was lost
    if (/^-?\d*\.?\d+$/.test(w)) {
      if (RegExp('(^|[^\\d.-])' + w.replace('.', '\\.') + '(?!\\d|\\.\\d)').test(v) || /^-?\d*\.?\d+$/.test(v) && Number(v) === Number(w)) return true; // not 15 or -5 for 5
    } else if (v.includes(w)) return true;
    if (/^\d+$/.test(want) && /[\/:]/.test(value) && value.replace(/[\s\/:]/g, '') === want) return true;
    if (/^\s*\d{1,4}([\/.\- ])\d{1,2}\1\d{1,4}\s*$/.test(want) && groups(value) === groups(want)) return true;
    if (/^[\d\s()+-]+$/.test(want) && !/^\s*-/.test(want) && digits(want).length >= 6 && digits(value).endsWith(digits(want))) return true;
    return /^\d{8}$/.test(want) && /^\d{4}-\d\d-\d\d$/.test(value) && [...digits(value)].sort().join('') === [...want].sort().join('');
  };
  const key = async (keys, ms) => {
    if (!ms) { await act('key', { keys }); return; }
    if (lacks.includes('hold')) throw Error('this app cannot keep a key down');
    await act('hold', { what: keys, down: true });
    try { await sleep(ms); } finally { await act('hold', { what: keys, down: false }); }
  };
  // Types once: a field that works on every key would get the text twice. The one exception is below.
  const type = async (t, text, how = {}) => {
    const want = String(text), o = t === undefined || t === null ? null : await target(t, how);
    const put = async () => { const got = await act('type', Object.assign(o ? spot(o) : {}, { text: want, replace: !how.add })); return got && got.value; };
    let value = await put();
    // An app that empties its field late, after the Enter before this one, swallows the first letters. What is there is
    // the end of the text then, so the field does take text, and it is written once more.
    // Never a password box: it is written once. Nor a text with a line end: a field that takes each line at its Enter
    // holds the last one only, and would get the first ones twice.
    if (!how.add && !(o && o.secure) && !/[\r\n]/.test(want) && typeof value === 'string' && plain(value).length * 2 >= plain(want).length && plain(value) !== plain(want) && plain(want).endsWith(plain(value))) { await sleep(150); value = await put(); }
    const tail = how.enter ? ', so Enter was not pressed' : '';
    if (typeof value === 'string' && !(how.add ? plain(value).includes(plain(want)) : took(value, want))) {
      const secret = o && o.secure;
      throw Error('the field ' + (secret ? 'did not take the text' : value ? 'now holds "' + value.slice(0, 80) + '", not what was typed' : 'is empty after typing: it used the keys at once, or took none') + tail + '. Look before you type again');
    }
    if (how.enter) await act('key', { keys: 'enter' });
  };
  // The wanted entry of an open list that shows only a part of itself: scroll the list, which is where the new items
  // are, toward its start and then toward its end, until it is there or nothing changes any more.
  const search = async (came, entry, was) => {
    let left, right, top, bottom, head, at, step;
    const measure = list => {
      left = Math.min(...list.map(x => x.x - x.w / 2)); right = Math.max(...list.map(x => x.x + x.w / 2));
      top = Math.min(...list.map(x => x.y - x.h / 2)); bottom = Math.max(...list.map(x => x.y + x.h / 2));
      head = list[0]; at = { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) }; step = Math.round((bottom - top) * 0.8) || 1;
    };
    measure(came);
    const roles = new Set(came.map(x => x.role));
    const inside = x => x.x >= left && x.x <= right && x.y >= top && x.y <= bottom;
    const names = new Set(), seen = items => { for (const x of items) if (x.name && inside(x) && !was(x)) names.add(x.name); };
    let items = came;
    const state = () => toText(items.filter(inside).map(x => [x.role, x.name, x.x, x.y]));
    seen(items);
    items = (await read()).items;
    for (const way of [-1, 1]) {
      for (let i = 0; i < 25; i++) {
        const then = state();
        await act('scroll', { dy: way * step, x: at.x, y: at.y });
        await sleep(60);
        items = (await read()).items;
        const hit = entry(items);
        if (hit) return { hit };
        seen(items);
        if (state() === then) break;
      }
      // At the end of a list the wheel may move the page, and the list with it: find where it stands now.
      await sleep(60);
      items = (await read()).items;
      const list = items.filter(x => roles.has(x.role) && names.has(x.name));
      if (list.length && (list[0].x !== head.x || list[0].y !== head.y)) measure(list);
    }
    return { names: [...names] };
  };
  // option: a pattern, or a name; a name that no entry has stands for the only entry that holds it.
  const select = async (t, option, how = {}) => {
    const re = isRe(option) ? new RegExp(option.source, option.flags.replace(/[gy]/g, '')) : null;
    // What was there before the list opened is taken after the wait, or all that loaded meanwhile would count as the list.
    const o = await target(t, how), before = (await (isName(t) ? recent() : read())).items, want = re ? '' : fold(option);
    let fits = name => (re ? re.test(name) : fold(name) === want);
    await push(o, {});
    const was = x => before.some(b => b.role === x.role && fold(b.name) === fold(x.name) && b.x === x.x && b.y === x.y);
    const under = x => !o.point && Math.abs(x.x - o.x) <= o.w / 2 && x.y >= o.y - o.h / 2;
    const itself = x => x.role === o.role && x.x === o.x && x.y === o.y;
    const usable = x => !x.disabled && !itself(x);
    const pick = (items, test) => { const fit = items.filter(x => test(x.name) && usable(x)); return fit.find(x => !was(x)) || fit.find(under); };
    const entry = items => pick(items, fits);
    let hit, came, names = [];
    for (const start = clock(); ;) {
      const items = (await read()).items;
      hit = entry(items);
      if (hit) break;
      came = items.filter(x => !was(x) && !itself(x));
      const ran = clock() - start;
      if (came.length && ran >= 600 || ran >= 2000) break;
      await sleep(50);
    }
    if (!hit && came.length) ({ hit, names = [] } = await search(came, entry, was));
    // A part of a name counts only when the whole list, seen by now, has one entry that holds it.
    if (!hit && want) {
      let items = (await read()).items;
      const near = came.length ? names : items.filter(x => usable(x) && (!was(x) || under(x))).map(x => x.name);
      const holds = [...new Set(near.map(fold).filter(name => name.includes(want)))];
      if (holds.length === 1) {
        fits = name => fold(name).includes(want);
        const exactly = list => pick(list, name => fold(name) === holds[0]);
        hit = exactly(items);
        items = items.filter(x => !was(x) && !itself(x));
        if (!hit && came.length) hit = (await search(items.length ? items : came, exactly, was)).hit;
      }
    }
    if (!hit) throw Error(came.length ? 'no entry ' + option + ' in the list; it has: ' + names.slice(0, 12).join(', ') : 'no entry ' + option + ' came up');
    await push(hit, {});
    if (o.point) return;
    const now = same((await read()).items, o);
    if (now && typeof now.value === 'string' && !fits(now.value)) throw Error((o.name || o.role) + ' now holds "' + now.value.slice(0, 80) + '", not ' + option);
  };
  const seek = async (t, most = 12) => {
    control(t);
    let r = await read(), downs = 0;
    const hit = () => isItem(t) ? same(r.items, t) : named(r.items, t);
    const state = () => toText([r.outline, r.items.map(o => [o.role, o.name, o.x, o.y])]);
    for (const way of [1, -1]) {
      const turns = way > 0 ? most : most + downs;
      for (let i = 0; ; i++) {
        if (hit()) return hit();
        if (i >= turns) break;
        const was = state();
        await act('scroll', { dy: way * Math.round(r.h * 0.8) });
        if (way > 0) downs++;
        r = await read();
        if (state() === was) break;
      }
    }
    return null;
  };
  const move = async (x, y) => { await act('hold', { what: 'mouse', x, y }); };
  const keyDown = async k => { await act('hold', { what: k, down: true }); };
  const keyUp = async k => { await act('hold', { what: k, down: false }); };
  const mouse = down => async (x, y) => { await act('hold', Object.assign({ what: 'mouse', down }, x === undefined ? null : { x, y })); };
  const drag = async (a, b) => { const p = await find(a), q = await find(b); await act('drag', { x1: p.x, y1: p.y, x2: q.x, y2: q.y }); };
  const scroll = async (dy, at) => {
    const p = at === undefined || at === null ? null : await find(at);
    await act('scroll', p ? { dy, x: p.x, y: p.y } : { dy });
  };

  // --- the picture
  // An area of the screen, in any of the usual notations; blobs and items (centre in x,y) fit too.
  const area = (b, whole) => {
    if (b === undefined || b === null) return whole;
    const num = v => typeof v === 'number' && Number.isFinite(v), w = b.w ?? b.width ?? (b.right - b.left), h = b.h ?? b.height ?? (b.bottom - b.top);
    const x = b.left ?? (isItem(b) ? b.x - w / 2 : b.x), y = b.top ?? (isItem(b) ? b.y - h / 2 : b.y);
    if (Array.isArray(b) || ![x, y, w, h].every(num) || w <= 0 || h <= 0) throw Error('an area is {left, top, w, h} in screen pixels, not ' + String(toText(b, (k, v) => (k === 'data' ? undefined : v))).slice(0, 200));
    return { x, y, w, h };
  };
  // Connected patches of matching pixels.
  const blobs = (p, test, o = {}) => {
    const s = o.step || 2, b = area(o.box, p.box), W = Math.floor(b.w / s), H = Math.floor(b.h / s), hit = like(test, o.by), out = [];
    if (!(W * H <= 8e6)) throw Error('too many places to look at: a larger step or a smaller box');
    const on = new Bytes(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const c = p.at(b.x + x * s, b.y + y * s); if (hit(c[0], c[1], c[2])) on[y * W + x] = 1; }
    for (let i = 0; i < on.length; i++) {
      if (on[i] !== 1) continue; let count = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1, sx = 0, sy = 0; const st = [i]; on[i] = 2;
      while (st.length) { const q = st.pop(), x = q % W, y = (q - x) / W; count++; sx += x; sy += y; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); for (const [a, c] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) if (a >= 0 && c >= 0 && a < W && c < H && on[c * W + a] === 1) { on[c * W + a] = 2; st.push(c * W + a); } }
      if (count >= (o.min || 2)) out.push({ x: b.x + s * sx / count, y: b.y + s * sy / count, left: b.x + x0 * s, top: b.y + y0 * s, w: (x1 - x0 + 1) * s, h: (y1 - y0 + 1) * s, n: count });
    }
    return out.sort((a, c) => c.n - a.n);
  };
  const picture = async longest => {
    const size = Math.round(Math.min(1280, Math.max(64, Number(longest) || 800)));
    const m = await call('picture', { longest: size, png: true }), data = new Bytes(m.width * m.height * 4), t = clock() - (m.age_ms || 0);
    fill(m.id, data);
    const box = { x: m.left, y: m.top, w: m.w, h: m.h }, k = m.width / box.w;
    const place = (x, y) => 4 * (Math.min(m.height - 1, Math.max(0, Math.round((y - box.y) * k))) * m.width + Math.min(m.width - 1, Math.max(0, Math.round((x - box.x) * k))));
    const pic = { t, width: m.width, height: m.height, scale: k, box, data, at: (x, y) => { const i = place(x, y); return [data[i], data[i + 1], data[i + 2]]; },
      cells: (cols, rows, where) => { const b = area(where, box); if (!(cols >= 1 && rows >= 1 && cols * rows <= 1e6)) throw Error('cells(cols, rows, area) and board(area, cols, rows) take a number of columns and of rows from 1 up, a million cells at most'); return Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => { const sum = [0, 0, 0]; for (let q = 0; q < 9; q++) { const i = place(b.x + (c + .3 + .2 * (q % 3)) * b.w / cols, b.y + (r + .3 + .2 * Math.floor(q / 3)) * b.h / rows); sum[0] += data[i]; sum[1] += data[i + 1]; sum[2] += data[i + 2]; } return sum.map(v => Math.round(v / 9)); })); } };
    pic.blobs = (test, o) => blobs(pic, test, o);
    // The kinds of colour on a board, the commonest first, or as in an earlier board that is given.
    pic.board = (where, cols, rows, o = {}) => {
      const b = area(where, box), by = o.by || 60, had = (o.kinds || []).map(k => ({ rgb: k.rgb || k, n: 0 })), kinds = had.slice();
      const cells = pic.cells(cols, rows, where).map(row => row.map(rgb => {
        let best = -1, d = Infinity; kinds.forEach((k, i) => { const e = apart(k.rgb, rgb); if (e < d) { d = e; best = i; } });
        if (d > by && kinds.length < 24) best = kinds.push({ rgb, n: 0 }) - 1;
        kinds[best].n++; return best;
      }));
      if (!had.length) { const order = kinds.map((k, i) => i).sort((i, j) => kinds[j].n - kinds[i].n), to = order.reduce((m, i, n) => m.set(i, n), new Map()); kinds.sort((a, c) => c.n - a.n); for (const row of cells) row.forEach((k, c) => { row[c] = to.get(k); }); }
      return { cells, kinds, at: (c, r) => ({ x: b.x + (c + .5) * b.w / cols, y: b.y + (r + .5) * b.h / rows }), cell: (x, y) => ({ c: Math.floor((x - b.x) / b.w * cols), r: Math.floor((y - b.y) / b.h * rows) }),
        find: kind => cells.flatMap((row, r) => row.flatMap((k, c) => k === kind ? [{ c, r }] : [])) };
    };
    return pic;
  };

  // --- judging, time, log
  // The small model's yes or no, and how sure it is of a yes, from 0 to 1.
  const small = async (question, context, how) => {
    const a = await call('judge', { question: String(question), context, picture: !!how.picture });
    if (!a || typeof a.yes !== 'boolean') throw Error('no answer from the small model');
    return a;
  };
  let doubts = 0; // unsure lines of this program: at most 10, or they would fill its log
  const unsure = (a, context) => { if (a.sure > 0.2 && a.sure < 0.8 && doubts < 10 && ++doubts) log('unsure (' + a.sure.toFixed(2) + '): ' + context.slice(0, 120).replace(/\s+/g, ' ')); };
  const judge = async (question, context, how = {}) => {
    const text = String(context), a = await small(question, text, how);
    unsure(a, text);
    return a.yes;
  };
  const choose = (question, options, context, how = {}) => call('choose', { question: String(question), options, context: String(context), picture: !!how.picture });
  const sleep = ms => call('sleep', Number(ms) || 0);
  const log = (...a) => { send('log', 0, (((clock() - began) / 1000).toFixed(1) + 's ' + a.map(show).join(' ')).slice(0, K.LINE)); };
  const until = async (fn, ms = 60000, every = 40) => {
    const end = clock() + ms; let bad = '';
    for (;;) {
      let v; try { v = await fn(); bad = ''; } catch (e) { bad = String(e && e.message || e); }
      if (v) return v;
      if (clock() > end) { if (bad) log('until gave up; the condition itself failed: ' + bad); return null; }
      await sleep(every);
    }
  };

  // --- what is drawn: a colour, what moves, a value brought to a goal, a way
  const apart = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
  const held = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  // [r, g, b] stands for the test "about this colour": the three differences together are no more than by.
  const like = (what, by) => {
    if (typeof what === 'function') return what;
    if (!Array.isArray(what) || what.length < 3 || !what.every(n => typeof n === 'number')) throw Error('a colour is [r, g, b] or a test (r, g, b) => true or false');
    const most = by === undefined ? 90 : Number(by);
    return (r, g, b) => apart([r, g, b], what) <= most;
  };
  // Pictures until something stands elsewhere than in the first one. In each patch that changed, the colour that stands out
  // from what lies round it is looked for in both pictures: that is the thing, and how far it came is its speed.
  const moving = async (o = {}) => {
    const end = clock() + (o.ms === undefined ? 1200 : Math.max(0, Number(o.ms) || 0)), s = 4, first = await picture(o.size), all = first.box, want = area(o.box, all);
    const x0 = held(want.x, all.x, all.x + all.w), y0 = held(want.y, all.y, all.y + all.h);
    const b = { x: x0, y: y0, w: Math.max(1, held(want.x + want.w, all.x, all.x + all.w) - x0), h: Math.max(1, held(want.y + want.h, all.y, all.y + all.h) - y0) };
    const W = Math.max(1, Math.floor(b.w / s)), H = Math.max(1, Math.floor(b.h / s)), min = o.min || 3;
    const mode = list => { const n = new Map(); let best = null, top = 0; for (const c of list) { const k = (c[0] >> 5) * 64 + (c[1] >> 5) * 8 + (c[2] >> 5), m = (n.get(k) || 0) + 1; n.set(k, m); if (m > top) { top = m; best = c; } } return best; };
    for (;;) {
      await sleep(50);
      const p = await picture(o.size), dt = p.t - first.t, diff = new Bytes(W * H), found = [];
      if (dt >= 120) {
        const place = i => [b.x + i % W * s, b.y + Math.floor(i / W) * s];
        for (let i = 0; i < diff.length; i++) { const [x, y] = place(i); if (apart(first.at(x, y), p.at(x, y)) > 60) diff[i] = 1; }
        for (let i = 0; i < diff.length && found.length < 40; i++) {
          if (diff[i] !== 1) continue;
          const all = [], st = [i]; diff[i] = 2; let x0 = W, x1 = 0, y0 = H, y1 = 0;
          while (st.length) {
            const q = st.pop(), x = q % W, y = (q - x) / W; all.push(q);
            x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
            for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const c = x + dx, r = y + dy, j = r * W + c; if (c >= 0 && r >= 0 && c < W && r < H && diff[j] === 1) { diff[j] = 2; st.push(j); } }
          }
          if (all.length >= min) found.push({ all, left: b.x + x0 * s, top: b.y + y0 * s, w: (x1 - x0 + 1) * s, h: (y1 - y0 + 1) * s, n: all.length });
        }
        const out = [];
        for (const patch of found.sort((a, c) => c.n - a.n).slice(0, 8)) {
          const ring = [], step = Math.max(2, patch.w / 12), down = Math.max(2, patch.h / 12);
          for (let x = patch.left - 6; x <= patch.left + patch.w + 6; x += step) ring.push(p.at(x, patch.top - 6), p.at(x, patch.top + patch.h + 6));
          for (let y = patch.top - 6; y <= patch.top + patch.h + 6; y += down) ring.push(p.at(patch.left - 6, y), p.at(patch.left + patch.w + 6, y));
          const round = mode(ring), rgb = mode(patch.all.map(i => p.at(...place(i))).filter(c => apart(c, round) > 90));
          let thing = null;
          if (rgb) {
            const now = p.blobs(rgb, { box: b, step: s, min: 2 }), was = first.blobs(rgb, { box: b, step: s, min: 2 }).filter(a => !now.some(c => Math.abs(c.x - a.x) + Math.abs(c.y - a.y) < 2 && c.n === a.n));
            const one = now.filter(c => c.left < patch.left + patch.w && c.left + c.w > patch.left && c.top < patch.top + patch.h && c.top + c.h > patch.top)[0];
            const from = one && was.filter(a => a.n < one.n * 2.5 && a.n * 2.5 > one.n && Math.sqrt(far(a, one)) < 20 + 1.5 * dt).sort((a, c) => far(a, one) - far(c, one))[0];
            if (from && Math.sqrt(far(from, one)) >= 4) thing = Object.assign(one, { vx: Math.round((one.x - from.x) / dt * 1000), vy: Math.round((one.y - from.y) / dt * 1000), rgb });
          }
          if (!thing && patch.w * patch.h > b.w * b.h / 20 && patch.n * s * s > b.w * b.h / 40) thing = { x: patch.left + patch.w / 2, y: patch.top + patch.h / 2, left: patch.left, top: patch.top, w: patch.w, h: patch.h, n: patch.n, vx: 0, vy: 0, rgb, big: true };
          if (thing && !out.some(a => a.x === thing.x && a.y === thing.y)) out.push(thing);
        }
        if (out.length) return out;
      }
      if (clock() >= end) return [];
    }
  };
  // One thing kept in sight from picture to picture. Its place is given for now, from the last picture that showed it and its
  // speed over the last third of a second; a picture that misses it changes nothing until the time for that is over.
  const follow = async (what, o = {}) => {
    const hit = like(what, o.by), keep = o.lost === undefined ? 800 : Math.max(0, Number(o.lost) || 0), within = o.within && area(o.within);
    let last = null, seen = false; const past = { x: [], y: [] }, speed = { x: 0, y: 0 };
    const back = (v, lo, hi) => { const l = hi - lo; if (!(l > 0)) return v; const m = ((v - lo) % (2 * l) + 2 * l) % (2 * l); return lo + (m > l ? 2 * l - m : m); };
    const spot = t => {
      let x = last.x + speed.x * (t - last.t) / 1000, y = last.y + speed.y * (t - last.t) / 1000;
      if (within) { x = back(x, within.x + last.w / 2, within.x + within.w - last.w / 2); y = back(y, within.y + last.h / 2, within.y + within.h - last.h / 2); }
      return { x, y };
    };
    const learn = (axis, t, v) => {
      let list = past[axis]; list.push([t, v]);
      const n = list.length, step = n > 1 ? (v - list[n - 2][1]) / (t - list[n - 2][0]) * 1000 : 0;
      if (n > 2 && Math.abs(step) > 40 && step * speed[axis] < 0) list = list.slice(-2); // it turned round
      while (list.length > 2 && t - list[0][0] > 350) list.shift();
      past[axis] = list;
      if (list.length < 2) { speed[axis] = 0; return; }
      const mt = list.reduce((a, p) => a + p[0], 0) / list.length, mv = list.reduce((a, p) => a + p[1], 0) / list.length;
      let up = 0, low = 0; for (const [a, c] of list) { up += (a - mt) * (c - mv); low += (a - mt) * (a - mt); }
      speed[axis] = low ? up / low * 1000 : 0;
    };
    const thing = {
      get x() { return last ? spot(clock()).x : null; }, get y() { return last ? spot(clock()).y : null; },
      get vx() { return Math.round(speed.x); }, get vy() { return Math.round(speed.y); }, get w() { return last ? last.w : 0; }, get h() { return last ? last.h : 0; },
      get seen() { return seen; }, get lost() { return !last || clock() - last.t > keep; },
      at: (ms = 0) => last ? spot(clock() + ms) : null,
      cross: line => {
        const axis = line.y === undefined ? 'x' : 'y', v = speed[axis];
        if (thing.lost || Math.abs(v) < 5) return null;
        const ms = (line[axis] - last[axis]) / v * 1000 - (clock() - last.t);
        return ms < 0 ? null : Object.assign({ ms: Math.round(ms) }, spot(clock() + ms), { [axis]: line[axis] });
      },
      see: async given => {
        const p = given || await picture(o.size);
        if (last && p.t <= last.t) return !thing.lost;
        const list = p.blobs(hit, { box: o.box, step: o.step, min: o.min }), dt = last ? p.t - last.t : Infinity;
        let one;
        if (dt <= keep) {
          const want = spot(p.t), room = Math.max(40, 1.5 * Math.max(last.w, last.h)) + dt * (0.6 + Math.hypot(speed.x, speed.y) / 1000);
          const cost = a => Math.sqrt(far(a, want)) + 40 * Math.abs(Math.log(a.w * a.h / (last.w * last.h)));
          one = list.filter(a => Math.sqrt(far(a, want)) <= room).sort((a, c) => cost(a) - cost(c))[0];
        } else {
          one = o.near ? list.sort((a, c) => far(a, o.near) - far(c, o.near))[0] : list[0];
          if (one) { past.x = []; past.y = []; speed.x = speed.y = 0; }
        }
        seen = !!one;
        if (one) { last = { t: p.t, x: one.x, y: one.y, w: one.w, h: one.h }; learn('x', p.t, one.x); learn('y', p.t, one.y); }
        return !thing.lost;
      },
    };
    await thing.see();
    return thing;
  };
  // A value brought to a goal by two keys. What one press does, or how fast the value goes while a key is down, and how long it
  // takes to show, is learnt from what is read, and is kept for the next call with the same keys and reading.
  const learnt = new Map();
  const bring = async (read, goal, o = {}) => {
    const keys = [o.less === undefined ? 'left' : o.less, o.more === undefined ? 'right' : o.more], wrap = Number(o.wrap) || 0, tol = o.tol === undefined ? 1 : Math.abs(Number(o.tol)) || 0;
    if (typeof read !== 'function') throw Error('reach(read, goal, {less, more, tol}): read is a function that gives the value now');
    if (o.hold && (lacks.includes('hold') || !keys.every(k => typeof k === 'string'))) throw Error(lacks.includes('hold') ? 'this app cannot keep a key down' : 'with hold, less and more are names of keys');
    const end = clock() + (o.ms === undefined ? 5000 : Math.max(0, Number(o.ms) || 0)), tiny = Math.max(1e-6, tol * 0.4);
    const id = toText([keys.map(String), !!o.hold, String(read)]), k = learnt.get(id) || { per: 0, rate: 0, took: 15, lag: o.hold ? 150 : 250 };
    learnt.set(id, k);
    const off = (to, from) => { const d = to - from; return wrap ? ((d % wrap) + 1.5 * wrap) % wrap - wrap / 2 : d; };
    const number = async f => { for (let i = 0; i < 5; i++) { const v = await f(); if (typeof v === 'number' && Number.isFinite(v)) return v; await sleep(40); } return null; };
    const wish = () => typeof goal === 'function' ? goal() : goal;
    let v = null, g = null, presses = 0;
    const say = why => ({ done: why === 'reached', why, value: v, goal: g, presses, each: o.hold ? k.rate * 1000 : k.per });
    if (!o.hold) {
      // After presses: until the change is there and stands still; what is read before that is from before the press.
      const settled = async (before, want) => {
        const from = clock(); let was = null, moved = 0, bad = 0;
        for (;;) {
          await sleep(25);
          const now = await number(read), t = clock() - from;
          if (now === null) return null;
          const c = off(now, before);
          if (!moved && Math.abs(c) > tiny) moved = t;
          if (moved && was !== null && Math.abs(off(now, was)) <= tiny && (want === null || Math.abs(c - want) <= Math.abs(k.per) * 0.4 || ++bad > 2)) { k.lag = held(0.7 * k.lag + 0.3 * moved, 60, 500); return now; }
          if (t > 2 * k.lag + 300) return now;
          was = now;
        }
      };
      v = await number(read);
      for (let dull = 0; ;) {
        g = await number(wish);
        if (v === null || g === null) return say('lost');
        const e = off(g, v);
        if (Math.abs(e) <= Math.max(tol, Math.abs(k.per) * 0.51)) return say('reached');
        if (clock() >= end) return say('time');
        const n = k.per ? held(Math.round(Math.abs(e / k.per)), 1, 12) : 1, up = e > 0 === k.per >= 0, tap = keys[up ? 1 : 0], before = v;
        for (let i = 0; i < n; i++) { if (typeof tap === 'string') await act('key', { keys: tap }); else await tap(); presses++; }
        v = await settled(before, k.per ? (up ? n : -n) * k.per : null);
        if (v === null) return say('lost');
        const c = off(v, before);
        if (Math.abs(c) <= tiny) { if (++dull > 2) return say('no effect'); continue; }
        dull = 0;
        const per = c / (up ? n : -n);
        k.per = k.per * per > 0 ? (k.per + per) / 2 : per;
      }
    }
    // A key kept down. What was held in the last lag milliseconds does not show yet, so it is added to what is read; the last
    // bit is a press just long enough. took: how long the shortest press lasts.
    let down = null, since = 0, shows = false, start = null, prev = null, spans = [], pace = 0;
    const to = async next => {
      if (down === next) return;
      if (down !== null) { const was = down; down = null; spans.push([since, clock(), was ? 1 : -1]); await act('hold', { what: keys[was], down: false }); }
      if (next !== null) { start = spans.length ? null : v; since = clock(); await act('hold', { what: keys[next], down: true }); down = next; shows = false; k.took = 0.7 * k.took + 0.3 * (clock() - since); }
    };
    const unseen = t => {
      spans = spans.filter(s => s[1] > t - k.lag - (o.keep ? 0 : 60));
      return (down === null ? spans : spans.concat([[since, t, down ? 1 : -1]])).reduce((sum, [from, till, way]) => sum + way * Math.max(0, till - Math.max(from, t - k.lag)), 0);
    };
    try {
      for (;;) {
        v = await number(read); g = await number(wish);
        const t = clock();
        if (v === null || g === null) return say('lost');
        const c = prev ? off(v, prev.v) : 0, gap = prev ? t - prev.t : 100;
        if (prev && o.keep) pace = 0.6 * pace + 0.4 * off(g, prev.g) / gap; // how fast the goal goes
        if (prev && down !== null && prev.down === down) {
          if (Math.abs(c) <= tiny) { if (!shows && t - since > 1000 && !o.keep) return say('no effect'); }
          else if (!shows) shows = true;
          else {
            const r = c / gap * (down ? 1 : -1); k.rate = k.rate * r > 0 ? 0.7 * k.rate + 0.3 * r : r;
            if (start !== null) { k.lag = held(0.4 * k.lag + 0.6 * (t - since - Math.abs(off(v, start) / k.rate)), 30, 400); start = null; }
          }
        }
        prev = { v, g, t, down };
        const wait = unseen(t), e = off(g + pace * gap, v + k.rate * wait), close = Math.abs(e) <= Math.max(tol, Math.abs(k.rate) * k.took * 0.51), next = e > 0 === k.rate >= 0 ? 1 : 0;
        if (clock() >= end) { await to(null); return say(Math.abs(off(g, v)) <= tol ? 'reached' : 'time'); }
        if (down !== null) { if (close || k.rate && next !== down) await to(null); }
        else if (spans.length && !o.keep) { /* what was done may not show yet */ }
        else if (close) { if (!o.keep) return say('reached'); }
        else if (k.rate && Math.abs(e / k.rate) < gap) { await to(next); await sleep(Math.max(0, Math.abs(e / k.rate) - k.took)); await to(null); presses++; }
        else { await to(next); presses++; }
        await sleep(5);
      }
    } finally { await to(null); }
  };
  // The shortest way over cells, by one step at a time to a side. free: which kinds may be walked on, or a test (kind, c, r).
  // to: a cell, a test (c, r, kind), or left out: then the free cell farthest away. null when there is no way.
  const findWay = (cells, from, to, free) => {
    const cell = v => !!v && Number.isInteger(v.c) && Number.isInteger(v.r);
    if (!Array.isArray(cells) || !cells.every(row => row && row.length >= 0) || !cell(from) || to && typeof to !== 'function' && !cell(to)) throw Error('findWay(cells, from, to, free) takes board.cells, from as {c, r}, and to as {c, r}, a test or nothing');
    const rows = cells.length, cols = rows ? cells[0].length : 0;
    const open = typeof free === 'function' ? free : k => (Array.isArray(free) ? free : [free]).includes(k);
    const came = new Map([[from.r * cols + from.c, null]]), line = [[from.c, from.r]]; let end = null, far1 = null;
    const is = (c, r) => typeof to === 'function' ? to(c, r, cells[r][c]) : !!to && to.c === c && to.r === r;
    for (let i = 0; i < line.length && !end; i++) {
      const [c, r] = line[i]; far1 = line[i];
      if (to && is(c, r)) { end = [c, r]; break; }
      for (const [dc, dr, key] of [[0, -1, 'up'], [1, 0, 'right'], [0, 1, 'down'], [-1, 0, 'left']]) {
        const x = c + dc, y = r + dr, at = y * cols + x;
        if (x < 0 || y < 0 || x >= cols || y >= rows || came.has(at) || !(open(cells[y][x], x, y) || to && is(x, y))) continue;
        came.set(at, [c, r, key]); line.push([x, y]);
      }
    }
    if (!to) end = far1;
    if (!end || !to && line.length < 2) return null;
    const out = [];
    for (let [c, r] = end; ;) { const b = came.get(r * cols + c); if (!b) break; out.unshift({ c, r, key: b[2] }); [c, r] = b; }
    return out;
  };

  // --- what came onto the screen
  // Where in b the lines stand that are not in a, by the longest run of lines both have in order. On a tie the old line is the one
  // dropped: it left at the top.
  const added = (a, b) => {
    let from = 0, atA = a.length, atB = b.length;
    if (atA > 400 || atB > 400) {
      while (from < atA && from < atB && a[from] === b[from]) from++;
      while (atA > from && atB > from && a[atA - 1] === b[atB - 1]) { atA--; atB--; }
    }
    // Numbers in place of the lines: comparing them is cheap however long the lines are.
    const ids = new Map(), id = line => { let v = ids.get(line); if (v === undefined) ids.set(line, v = ids.size); return v; };
    const n = atA - from, m = atB - from, w = m + 1, most = new Counts((n + 1) * w), out = [];
    const x = new Counts(n), y = new Counts(m);
    for (let i = 0; i < n; i++) x[i] = id(a[from + i]);
    for (let j = 0; j < m; j++) y[j] = id(b[from + j]);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1, at = i * w + j, mine = x[i]; j >= 0; j--, at--) {
        const down = most[at + w], right = most[at + 1];
        most[at] = mine === y[j] ? most[at + w + 1] + 1 : down > right ? down : right;
      }
    }
    for (let i = 0, j = 0; j < m;) {
      if (i < n && x[i] === y[j]) { i++; j++; }
      else if (i < n && most[(i + 1) * w + j] >= most[i * w + j + 1]) i++;
      else out.push(from + j++);
    }
    return out;
  };
  let shown = null; // the lines news() compares with; kept like mem from one program to the next
  let basis = null; // the lines the model was shown, until the program's first reading has been compared with them
  let written = false; // the line of what came is in the log, and the program has not read the news itself since
  // The lines of an outline, without the dash and the mark: the marks are numbered anew at each reading.
  const linesOf = outline => String(outline).split('\n').map(line => line.trim().replace(/^- /, '').replace(/^([^"]*?) ?\[e\d+\]/, '$1').trim()).filter(Boolean);
  // A line under which a running figure does not show: words that are figures only, and a clock inside other words.
  const still = line => {
    const [, role = '', words = line, state = ''] = /^([A-Za-z]+ ")([\s\S]*)("(?: \([a-z, ]+\))?)$/.exec(line) || [];
    return role + (/^[\d\s:.,%+\-−\/]*\d[\d\s:.,%+\-−\/]*$/.test(words) ? '#' : words.replace(/\d{1,2}:\d\d(:\d\d)?([.,]\d+)?/g, '#:#')) + state;
  };
  // A line that tells an age, a clock or a crowd is here the same whatever its figures are.
  const PASSING = /(?<!\p{L})(?:ago|sec|seconds?|min|minutes?|hours?|left|remaining|viewing|watching|online|looking|people)(?!\p{L})/iu;
  const cameKey = line => PASSING.test(line) && /\p{Nd}/u.test(line) ? still(line).replace(/\p{Nd}+/gu, '#') : still(line);
  // 110 characters at most, and no half word; of many lines the first and the newest.
  const short = line => line.length > 110 ? line.slice(0, 111).replace(/\s+\S*$/, '').slice(0, 110) : line;
  const cameSince = (was, outline) => {
    const lines = linesOf(outline), came = added(was.map(cameKey), lines.map(cameKey)).map(at => short(lines[at]));
    if (!came.length) return;
    const said = came.length > 12 ? [...came.slice(0, 4), '… ' + (came.length - 12) + ' more …', ...came.slice(-8)] : came;
    log('CAME WHILE YOU WROTE: ' + said.join(' | '));
    written = true;
  };
  // Reads the screen and compares it with the lines seen before: all its lines, and the places of those that are new.
  // given: what was given already, so that a line that went and came back is not given again.
  const look = async (key, given) => {
    basis = null; // a program that takes its news itself is not told twice
    if (written) { written = false; send('read_news', 0, ''); } // and the model is not asked about it
    const r = await read(), lines = linesOf(r.outline), before = shown, fresh = [];
    shown = lines;
    const counted = list => { const n = new Map(); for (const k of list) n.set(k, (n.get(k) || 0) + 1); return n; };
    const keys = lines.map(key), stands = counted(keys);
    // At most as often as it stands there.
    for (const at of before ? added(before.map(key), keys) : []) {
      const k = keys[at], times = given.get(k) || 0;
      if (times >= stands.get(k)) continue;
      given.set(k, times + 1); fresh.push(at);
    }
    return { r, lines, fresh, before };
  };
  // Without wait, what came since the last time. With it, the first of that and what follows: until nothing more came
  // for 300 ms, for a second at most.
  const news = async (how = {}) => {
    const wait = Number(how.wait) || 0, key = how.figures ? line => line : still;
    const out = [], given = new Map(), start = clock();
    let first = 0, last = 0, bad = '';
    for (;;) {
      let seen = null;
      try { seen = await look(key, given); bad = ''; } catch (e) { if (!wait) throw e; bad = String(e && e.message || e); }
      if (seen) for (const at of seen.fresh) {
        out.push(seen.lines[at]);
        last = clock(); first = first || last;
      }
      const time = clock();
      if (!wait || (first ? time - last >= 300 || time - first >= 1000 : time - start >= wait)) break;
      await sleep(100);
    }
    if (bad && !out.length) log('news() gave up; the reading failed: ' + bad);
    return out;
  };

  // --- waiting for a line that means something
  // The items in the same block as the line, or directly beside it, the nearest in lines first. Of one before and one
  // after at the same distance: the one before where what the line stands in begins with a control, as buttons above
  // their text do, else the one after. A block is what the line stands in, if that is no more than 12 lines; in a longer
  // one, as on the top level, only the line with what stands in it and its neighbour on either side count.
  const beside = (r, at) => {
    const rows = String(r.outline).split('\n').filter(line => linesOf(line).length);
    const depth = i => /^ */.exec(rows[i])[0].length;
    const end = i => { let j = i + 1; while (j < rows.length && depth(j) > depth(i)) j++; return j; };
    let up = at - 1;
    while (up >= 0 && depth(up) >= depth(at)) up--;
    const first = up < 0 ? 0 : up + 1; // the first line of what the line stands in
    let from = up, to = up < 0 ? 0 : end(up);
    if (up < 0 || to - from > 12) {
      from = at; to = end(at);
      for (let j = at - 1; j > up; j--) if (depth(j) <= depth(at)) { from = j; break; }
      if (to < rows.length && depth(to) === depth(at)) to = end(to);
    }
    const marked = new Map(r.items.map(o => [o.id, o])), found = [];
    const control = i => marked.get((/^ *- [^\s"]+ \[([^\]]*)\]/.exec(rows[i]) || [])[1]);
    for (let i = from; i < to; i++) { const o = control(i); if (o) found.push([i, o]); }
    const leads = !!control(first), far = ([i]) => 2 * Math.abs(i - at) + (i < at === leads ? 0 : 1);
    return found.sort((a, b) => far(a) - far(b)).map(([, o]) => o);
  };
  // Each new line is judged by itself, six at once and 24 in one look; the first yes in screen order comes back with the
  // items beside it. A line that was not judged, got no answer, or was a yes and is not given now stays new.
  // A line that differs only in figures from one there before or judged is judged at its first change, then at most
  // every 2 s for lines of its shape, as it stands then.
  const shape = line => still(line).replace(/\p{Nd}+/gu, '#');
  const watch = async (question, how = {}) => {
    const most = how.ms === undefined ? 50000 : Math.max(0, Number(how.ms) || 0), start = clock();
    const extra = how.context === undefined || how.context === null ? '' : '\n' + show(how.context);
    const given = new Map(), logged = new Set();
    let bad = '', failed = null; // failed: why the last look that asked got no answer at all
    const judged = new Set(), changed = new Map(); // shapes: of the lines judged, and when one that changed was judged last
    for (;;) {
      let seen = null;
      try { seen = await look(still, given, shape); bad = ''; } catch (e) { bad = String(e && e.message || e); }
      if (seen) {
        const { r, lines, fresh } = seen;
        const about = at => 'THE NEW LINE: ' + lines[at].slice(0, 4000) + extra
          + lines.slice(Math.max(0, at - 3), at).map(line => '\naround it, before: ' + line.slice(0, 500)).join('')
          + lines.slice(at + 1, at + 4).map(line => '\naround it, after: ' + line.slice(0, 500)).join('');
        const left = []; // places of the lines that stay new
        const leave = () => {
          if (!left.length) return;
          const out = new Set(left);
          shown = lines.filter((line, at) => !out.has(at));
          for (const at of left) { const k = still(lines[at]); given.set(k, given.get(k) - 1); }
        };
        const now = clock(), had = new Set((seen.before || []).map(shape)), due = [];
        for (const at of fresh) {
          const kind = /\p{Nd}/u.test(lines[at]) ? shape(lines[at]) : null;
          if (kind !== null && changed.has(kind) && now - changed.get(kind) < 2000) left.push(at);
          else due.push(at);
        }
        let i = 0, asked = 0, missed = 0, why;
        const sent = []; // shapes asked about in this look
        for (; i < Math.min(due.length, 24); i += 6) {
          if (i && clock() - start >= most) break;
          const some = due.slice(i, Math.min(i + 6, 24)), texts = some.map(about);
          for (const at of some) {
            if (!/\p{Nd}/u.test(lines[at])) continue;
            const kind = shape(lines[at]);
            if (changed.has(kind) || judged.has(kind) || had.has(kind)) changed.set(kind, now);
          }
          for (const at of some) if (/\p{Nd}/u.test(lines[at])) sent.push(shape(lines[at]));
          const answers = await Promise.allSettled(texts.map(text => small(question, text, {})));
          let hit = -1;
          answers.forEach(({ status, value, reason }, n) => {
            asked++;
            if (status !== 'fulfilled') { missed++; why = reason; left.push(some[n]); return; }
            if (!logged.has(lines[some[n]])) { logged.add(lines[some[n]]); unsure(value, texts[n]); }
            if (!value.yes) return;
            if (hit < 0) hit = n; else left.push(some[n]);
          });
          if (hit < 0) continue;
          left.push(...due.slice(i + some.length));
          leave();
          return { text: lines[some[hit]], items: beside(r, some[hit]) };
        }
        left.push(...due.slice(i));
        leave();
        for (const kind of sent) judged.add(kind);
        if (asked) failed = missed === asked ? why : null;
      }
      if (clock() - start >= most) break;
      await sleep(100);
    }
    if (failed) throw failed;
    if (bad) log('watch() gave up; the reading failed: ' + bad);
    return null;
  };

  // --- a helper read without await
  // ui().x, text().x and news().x are always a mistake, so they are repaired in the program's text before it is compiled.
  // The text with strings, template texts, comments and patterns blanked, place for place.
  const mask = code => {
    const out = code.split(''), open = []; // for each open brace: whether it opened a part of a template text
    const blank = (from, to, by) => { for (let j = from; j < to; j++) if (out[j] !== '\n') out[j] = by; };
    const tick = '\x60';
    let i = 0, prev = ''; // the last word or sign
    const template = () => {
      const from = i;
      while (i < code.length && code[i] !== tick && !(code[i] === '$' && code[i + 1] === '{')) i += code[i] === '\\' ? 2 : 1;
      blank(from, i, 's');
      if (code[i] === '$') { open.push(true); i += 2; prev = '('; } else { i++; prev = ')'; }
    };
    // Where the string or pattern that starts at i ends; 0 when it does not end on its line.
    const close = quote => {
      for (let j = i + 1, set = false; j < code.length && code[j] !== '\n'; j++) {
        if (code[j] === '\\') j++;
        else if (quote === '/' && (code[j] === '[' || code[j] === ']')) set = code[j] === '[';
        else if (code[j] === quote && !set) return j + 1;
      }
      return 0;
    };
    while (i < code.length) {
      const c = code[i], d = code[i + 1];
      if (c === '/' && (d === '/' || d === '*')) {
        const found = code.indexOf(d === '/' ? '\n' : '*/', i + 2), end = found < 0 ? code.length : found + (d === '/' ? 0 : 2);
        blank(i, end, ' '); i = end; continue;
      }
      const pattern = c === '/' && /^$|^[(,=:\[!&|?{};}+\-*%<>~^]$|^(return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/.test(prev);
      if (c === '"' || c === "'" || pattern) {
        const end = close(c);
        if (end) { blank(i, end, 's'); i = end; prev = ')'; continue; }
      }
      if (c === tick) { i++; template(); continue; }
      if (c === '{') open.push(false);
      if (c === '}' && open.pop()) { i++; template(); continue; }
      const word = /^[\w$]+/.exec(code.slice(i, i + 80));
      if (word) { prev = word[0]; i += prev.length; continue; }
      if (!/\s/.test(c)) prev = c;
      i++;
    }
    return out.join('');
  };
  // Where the bracket that ends text was opened; -1 when it was not.
  const opening = text => {
    for (let i = text.length - 1, depth = 0; i >= 0; i--) {
      if (text[i] === ')') depth++;
      else if (text[i] === '(' && !--depth) return i;
    }
    return -1;
  };
  // A new line that begins with a bracket would call what stands before it.
  const joins = head => {
    const t = head.trimEnd();
    if (!head.slice(t.length).includes('\n') || !/[\w$)\]}]$/.test(t) || /(?<![\w$.])(else|do|typeof|void|delete|new|in|of|instanceof|throw|await)$/.test(t)) return false;
    return !(t.endsWith(')') && /(?<![\w$.])(if|while|with|switch|for(\s+await)?)$/.test(t.slice(0, Math.max(0, opening(t))).trimEnd()));
  };
  // The places to repair: a chain on a helper that reads or answers, and a plain name, an "of" or a spread that takes one.
  // judge() and watch() are repaired in the plain places of a test too: in if( and while(, after ! && || ?, and at the
  // start of a statement; not in the list given to Promise.all, not directly after => or return.
  // An arrow given to until() whose body begins with such a place has to be async. Any other arrow stays: made async, a
  // test like the one of filter() would get a promise, which counts as true.
  const repair = (code, own) => {
    const m = mask(code), sites = [], asyncs = []; // an edit is [place, length taken out, text put in]
    const theirs = (name, at) => own.some(d => name === d.name && d.scope[0] <= at && at <= d.scope[1]);
    const plainly = call => call.replace(/^__/, '');
    const site = (at, edits, what, write) => sites.push({ edits, say: 'line ' + code.slice(0, at).split('\n').length + ': ' + what + ' gives a promise; write ' + write + ' in an async function' });
    const marks = pairs(m);
    const arrowed = head => {
      const arrow = /=>\s*(?:!\s*)*$/.exec(head);
      if (!arrow) return;
      const params = head.slice(0, arrow.index).trimEnd();
      const from = params.endsWith(')') ? opening(params) : params.length - (/[\w$]*$/.exec(params)[0].length || -1);
      if (from >= 0 && from < params.length && /(?<![\w$.])until\s*\(\s*$/.test(params.slice(0, from))) asyncs.push([from, 0, 'async ']);
    };
    const lists = new Set([...m.matchAll(/(?<![\w$.])Promise\s*\.\s*[\w$]+\s*\(\s*\[/g)].map(x => x.index + x[0].length - 1));
    const listed = at => { let inner = -1; for (const [a, b] of marks.to) if (a < at && at < b && a > inner) inner = a; return lists.has(inner); };
    const tested = (head, rest, at) => {
      const t = head.trimEnd();
      if (listed(at)) return false;
      if (/(?:&&|\|\||\?)$/.test(t)) return 'soft'; // the answer may be handed on
      if (t.endsWith('!') || /(?<![\w$.])(?:if|while)\s*\($/.test(t)) return true;
      // At the start of a statement; { on the same line after the call makes it a method, not a call.
      const starts = !t || /[;{}]$/.test(t) || /(?<![\w$.])(?:else|do)$/.test(t) || joins(head)
        || t.endsWith(')') && /(?<![\w$.])(?:if|while|for|with)$/.test(t.slice(0, Math.max(0, opening(t))).trimEnd());
      return starts && !/^[ \t]*\{/.test(rest);
    };
    // Is every later use of the name one that waits for it: await name, or an entry of a list given to Promise.all?
    // The whole program is read, for in a loop a use that stands earlier runs later. given: where the answer gets the name.
    const awaited = (name, given) => {
      let found = false;
      for (const use of m.matchAll(RegExp('(?<![\\w$])' + name.replace(/\$/g, '\\$&') + '(?![\\w$])', 'g'))) {
        const at = use.index, head = m.slice(0, at).trimEnd(), rest = m.slice(at + name.length);
        if (head.endsWith('.') && !head.endsWith('...')) continue; // a property of something else
        if (at === given || /(?<![\w$.])(?:const|let|var)$/.test(head) && /^\s*(?:[;,=\n]|$)/.test(rest)) continue;
        if (!(/(?<![\w$.])await$/.test(head) && !/^\s*[.[(]/.test(rest) || listed(at) && /[[,]$/.test(head) && /^\s*[,\]]/.test(rest))) return false;
        found = true;
      }
      return found;
    };
    for (const found of m.matchAll(/(?:__)?(?:ui|text|news|watch|judge|choose)(?=\()/g)) {
      const at = found.index, open = at + found[0].length, end = marks.to.get(open) + 1, name = plainly(found[0]);
      const head = m.slice(0, at), t = head.trimEnd(), rest = m.slice(end);
      // text() takes nothing; ui() and news() may.
      if (!end || name === 'text' && end !== open + 2 || /[\w$]$/.test(head) || theirs(name, at)) continue;
      const later = name === 'watch' || name === 'judge' || name === 'choose';
      if (later && !/^\s*(?:\??\.|\[|\(|\?\.)/.test(rest)) {
        const under = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*=\s*$/.exec(head);
        if (listed(at) && /[[,]$/.test(t) && /^\s*[,\]]/.test(rest) || under && awaited(under[1], under.index)) {
          asyncs.push([at, 0, '__kept('], [end, 0, ')']);
          continue;
        }
      }
      if (name === 'choose') continue;
      const call = name + (end === open + 2 ? '()' : '(...)');
      if (/^\s*(?:\??\.(?!\d)|\[)/.test(rest)) {
        if (t.endsWith('.') && !t.endsWith('...') || /^\s*\??\.\s*(then|catch|finally)(?![\w$])/.test(rest)) continue;
        const next = /^\s*(?:(\??\.)\s*([\w$]+)(\s*\()?|\[)/.exec(rest);
        site(at, [[at, 0, (joins(head) ? ';' : '') + '(await '], [end, 0, ')']], call,
          '(await ' + call + ')' + (next && next[2] ? next[1] + next[2] + (next[3] ? '(...)' : '') : '[...]'));
        arrowed(head);
        continue;
      }
      // A promise kept under a name fails where the name is used, maybe after something was pressed; one that is walked
      // through (of, ...) fails or gives nothing there.
      const kept = /(?:(?<![\w$.])(?:[A-Za-z_$][\w$]*\s*=|of(?![\w$]))|\.\.\.)\s*$/.test(head);
      if (!(kept || (name === 'judge' || name === 'watch') && tested(head, rest, at)) || /^\s*(?:\(|\?\.)/.test(rest)) continue;
      site(at, [[at, 0, 'await ']], call, 'await ' + call);
      sites[sites.length - 1].soft = !kept && tested(head, rest, at) === 'soft';
      arrowed(head);
    }
    return { sites, asyncs };
  };
  // --- a name of the program that hides a helper
  // In "const text = await text()" the call reaches the new name, not the helper: __text is the helper there. Where the
  // program means both by one name, nothing of it runs. A function of its own with a helper's name is its business.
  const pairs = m => { // of each bracket, where the other one is
    const open = [], to = new Map(), from = new Map();
    for (let i = 0; i < m.length; i++) {
      if ('([{'.includes(m[i])) open.push(i);
      else if (')]}'.includes(m[i]) && open.length) { const a = open.pop(); to.set(a, i); from.set(i, a); }
    }
    return { to, from };
  };
  const blank = (m, i) => { while (/\s/.test(m[i] || '')) i++; return i; };
  // Where the expression that starts at i ends.
  const reach = (m, i) => {
    for (let depth = 0; i < m.length; i++) {
      const c = m[i];
      if ('([{'.includes(c)) depth++;
      else if (')]}'.includes(c)) { if (!depth--) break; }
      else if (!depth && (c === ';' || c === ',')) break;
      else if (!depth && c === '\n' && !/(?:[=+\-*\/&|?:.,<>!(]|(?<![\w$.])(?:await|async|new|typeof))\s*$/.test(m.slice(0, i)) && !/^\s*[.?:+\-*\/&|=<>]/.test(m.slice(i))) break;
    }
    return i;
  };
  // The names a pattern or a list of parameters declares.
  const bound = text => text.match(/(?<=(?:[({[,:]|\.\.\.)\s*)[A-Za-z_$][\w$]*(?=\s*(?:[,)}\]]|=(?![=>])))/g) || [];
  // Every declaration: its name, where it holds, its initializer or own body, and whether it is a function.
  const declarations = (m, { to, from }) => {
    const found = [], add = (name, scope, init, fn) => found.push({ name, scope, init, fn });
    const closing = a => to.has(a) ? to.get(a) : m.length;
    const functionBrace = a => {
      const head = m.slice(0, a).trimEnd();
      return head.endsWith('=>') || head.endsWith(')') && !/(?<![\w$.])(if|for|while|switch|catch|with)$/.test(m.slice(0, from.get(head.length - 1)).trimEnd());
    };
    const block = (p, fits) => { // the innermost pair of braces around p
      let best = [0, m.length];
      for (const [a, b] of to) if (m[a] === '{' && a < p && p < b && a >= best[0] && fits(a)) best = [a, b];
      return best;
    };
    const body = at => m[at] === '{' ? closing(at) : reach(m, at);
    for (const key of m.matchAll(/(?<![\w$.])(const|let|var)(?![\w$])/g)) {
      let pos = blank(m, key.index + key[0].length), loop = null;
      const head = m.slice(0, key.index).trimEnd();
      if (head.endsWith('(') && /(?<![\w$.])for(\s+await)?$/.test(head.slice(0, -1).trimEnd())) loop = [key.index, body(blank(m, closing(head.length - 1) + 1))];
      const scope = loop || block(key.index, key[1] === 'var' ? functionBrace : () => true);
      for (;;) {
        const word = /^[A-Za-z_$][\w$]*/.exec(m.slice(pos, pos + 80));
        if (!word && m[pos] !== '{' && m[pos] !== '[') break;
        const names = word ? [word[0]] : bound(m.slice(pos, closing(pos) + 1));
        let end = word ? pos + word[0].length : closing(pos) + 1, init = null;
        const given = /^\s*(?:=(?![=>])|(?:of|in)(?![\w$]))/.exec(m.slice(end));
        if (given) { init = [end + given[0].length, 0]; end = init[1] = reach(m, blank(m, init[0])); }
        const value = init && word ? m.slice(init[0], init[1]).trim() : '';
        const fn = /^(async\s+)?function(?![\w$])/.test(value) || /^(async\s*)?([A-Za-z_$][\w$]*\s*=>)/.test(value)
          || /^(async\s*)?\(/.test(value) && /^\s*=>/.test(m.slice(closing(m.indexOf('(', init[0])) + 1));
        for (const name of names) add(name, scope, init, fn);
        const next = blank(m, end);
        if (m[next] !== ',') break;
        pos = blank(m, next + 1);
      }
    }
    for (const key of m.matchAll(/(?<![\w$.])(?:function(?![\w$])\s*\*?\s*([A-Za-z_$][\w$]*)?|catch)\s*\(/g)) {
      const list = key.index + key[0].length - 1, open = blank(m, closing(list) + 1), own = [open, closing(open)];
      for (const name of bound(m.slice(list, closing(list) + 1))) add(name, own, null, false);
      const value = /(?:[=(,:]|(?<![\w$.])(?:return|async))\s*$/.test(m.slice(0, key.index));
      if (key[1]) add(key[1], value ? own : block(key.index, () => true), own, true);
    }
    for (const arrow of m.matchAll(/=>/g)) {
      const head = m.slice(0, arrow.index).trimEnd(), word = /[A-Za-z_$][\w$]*$/.exec(head);
      const list = head.endsWith(')') ? from.get(head.length - 1) : word ? word.index : undefined;
      if (list === undefined) continue;
      const scope = [list, body(blank(m, arrow.index + 2))];
      for (const name of word ? [word[0]] : bound(head.slice(list))) add(name, scope, null, false);
    }
    return found;
  };
  // Gives the program with __ before the calls that mean the helper, and where its own functions of such names hold.
  const unhide = code => {
    const m = mask(code), marks = pairs(m), places = [], own = [];
    const all = declarations(m, marks).filter(d => Object.hasOwn(K.HELPERS, d.name) || d.name === 'console');
    for (const name of new Set(all.map(d => d.name))) {
      const mine = all.filter(d => d.name === name);
      for (const d of mine) if (d.fn) own.push(d);
      for (const call of m.matchAll(new RegExp('(?<![\\w$])' + name + '(?=\\s*(?:\\?\\.)?\\()', 'g'))) {
        const at = call.index, head = m.slice(0, at).trimEnd();
        if (head.endsWith('.') && !head.endsWith('...') || /(?<![\w$.])function\s*\*?$/.test(head)) continue;
        const after = marks.to.get(m.indexOf('(', at));
        if (/[{,]$/.test(head) && /^[ \t]*\{/.test(m.slice(after + 1))) continue; // a method of an object
        const held = mine.filter(d => d.scope[0] <= at && at <= d.scope[1]).sort((a, b) => a.scope[1] - a.scope[0] - (b.scope[1] - b.scope[0]))[0];
        if (!held) continue;
        const inside = held.init && held.init[0] <= at && at < held.init[1];
        if (!held.fn && inside) { places.push(at); continue; }
        if (held.fn && !inside) continue;
        const line = 'line ' + code.slice(0, at).split('\n').length + ': ' + name + ' is a helper: give your ';
        return { refusal: line + (held.fn ? 'function another name; inside it ' + name + '() calls itself' : 'variable another name') };
      }
    }
    return { code: places.sort((a, b) => b - a).reduce((s, at) => s.slice(0, at) + '__' + s.slice(at), code), own };
  };
  // The program with its places repaired, or null when it has none. Where one of them stands where await is not
  // allowed, nothing of the program runs. Making it only compiles it.
  // A promise of the program's own async function, kept under a name and tested without await, counts as true whatever
  // comes of it: nothing of such a program runs.
  const untested = code => {
    const m = mask(code), word = '[A-Za-z_$][\\w$]*';
    const all = re => [...m.matchAll(RegExp(re, 'g'))];
    const mine = new Set(all('(?<![\\w$.])async\\s+function\\s+(' + word + ')').concat(all('(' + word + ')\\s*=\\s*async(?![\\w$])')).map(x => x[1]));
    for (const [, name, from] of all('(?<![\\w$.])(' + word + ')\\s*=\\s*(' + word + ')\\s*\\(')) {
      if (!mine.has(from)) continue;
      const own = '(?<![\\w$.])' + name.replace(/\$/g, '\\$&') + '(?![\\w$])';
      // after if ( or while (, after ! && ||, or before && || ?
      const test = all('(?:(?<![\\w$.])(?:if|while)\\s*\\(|!|&&|\\|\\|)\\s*' + own + '(?!\\s*[.(=\\[])|' + own + '(?=\\s*(?:&&|\\|\\||\\?(?![.?])))')
        .find(x => !/(?<![\w$.])await\s*$/.test(m.slice(0, x.index)));
      if (test) return 'line ' + code.slice(0, test.index).split('\n').length + ': ' + name + ' holds what ' + from + '(...) gives, a promise; write await ' + from + '(...) where ' + name + ' gets it';
    }
  };
  const repaired = (code, make) => {
    let loose;
    try { loose = untested(code); } catch { /* as written */ }
    if (loose) throw Error(loose);
    let names = { code, own: [] };
    try { names = unhide(code); } catch { /* as written */ }
    if (names.refusal) throw Error(names.refusal);
    const renamed = names.code !== code;
    code = names.code;
    let found;
    try { found = repair(code, names.own); } catch { return renamed ? make(code) : null; }
    const { sites, asyncs } = found;
    if (!sites.length && !asyncs.length) return renamed ? make(code) : null;
    const build = list => make(list.flatMap(x => x.edits).concat(asyncs).sort((a, b) => b[0] - a[0]).reduce((s, [at, length, text]) => s.slice(0, at) + text + s.slice(at + length), code));
    try { return build(sites); } catch { /* found below */ }
    // Inside a function that is not async a test may still hand its answer on, as in until(() => ready && judge(q)). What
    // does not is found while it runs.
    const firm = sites.filter(x => !x.soft);
    if (firm.length < sites.length) try { return firm.length || asyncs.length ? build(firm) : renamed ? make(code) : null; } catch { /* found below */ }
    throw Error((sites.find(x => { try { build([x]); return false; } catch { return true; } }) || sites[0]).say);
  };

  const ui = async how => { const r = await read(); return how && how.words ? worded(r) : r.items; };
  const all = { ui, text: async () => (await read()).outline, news, press: acting(press), type: acting(type), select: acting(select), seek: acting(seek), key: acting(key), keyDown: acting(keyDown), keyUp: acting(keyUp), move: acting(move), mouseDown: acting(mouse(true)), mouseUp: acting(mouse(false)), drag: acting(drag), scroll: acting(scroll), picture, moving, follow, reach: acting(bring), findWay, judge: answered('judge', judge), watch: answered('watch', watch), choose: answered('choose', choose), sleep, until, now: () => clock(), log, mem: {}, values: {} };
  const console = { log, error: log, warn: log };
  const names = Object.keys(all).concat('console');
  const aliases = names.map(name => '__' + name + ' = h.' + name).join(', ');
  const body = (0, eval)('(h => { const { ' + names.join(', ') + ' } = h; const ' + aliases + '; const __kept = h.__kept; const { Math } = globalThis; return code => eval("(async () => {" + code + "\\n})"); })');
  const run = (number, code, values, missingParts, seen) => {
    lacks = fromText(missingParts); last = null; began = clock(); waiting.clear(); unasked.clear(); acted = -Infinity; doubts = 0; basis = null; written = false;
    if (seen) basis = shown = linesOf(seen); // what the model was shown: news() begins there
    const h = Object.assign({}, all, { console, values: fromText(values), __kept: kept });
    for (const name of Object.keys(K.HELPERS)) if (K.HELPERS[name] && lacks.includes(K.HELPERS[name])) h[name] = undefined;
    const end = (ok, text) => { try { send('end', number, toText({ ok, result: String(text).slice(0, K.RESULT) })); } catch { /* the outer part is gone */ } };
    const failed = e => { let text; try { text = String(e && e.message || e); } catch { text = 'the program failed'; } end(false, text); };
    let program;
    try {
      const make = body(h), asWritten = make(code); // its own syntax error comes first
      program = repaired(code, make) || asWritten;
    } catch (e) { failed(e); return; }
    try { program().then(v => { const say = forgotten(); let text; try { text = v === undefined ? '' : show(v) ?? ''; } catch (e) { failed(e); return; } end(true, say ? text.slice(0, K.RESULT - 200) + ' (note: ' + say + '; its answer was not used)' : text); }, failed); } catch (e) { failed(e); }
  };
  return { settle, run };
}

export const PRELUDE = '((ask, fill) => (' + sandbox + ')(ask, fill, ' + JSON.stringify({ HELPERS, RESULT, LINE, LINES }) + '))';
