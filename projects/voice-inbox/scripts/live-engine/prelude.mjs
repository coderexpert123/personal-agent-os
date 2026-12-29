/**
 * The helpers of a quick hands program. PRELUDE is the text that runs inside the sandbox: it gets two functions of the
 * outer part, ask(name, id, argsJson) and fill(pictureId, array), and only text and numbers cross between them.
 */

/** @type {Record<string, '' | 'hold'>} 'hold': only for an app that can keep a key or button down. */
export const HELPERS = {
  ui: '', text: '', news: '', press: '', type: '', select: '', seek: '', key: '',
  keyDown: 'hold', keyUp: 'hold', move: 'hold', mouseDown: 'hold', mouseUp: 'hold',
  drag: '', scroll: '', picture: '', judge: '', choose: '', sleep: '', until: '', now: '', log: '', mem: '', values: '',
};

/** Equal to HANDS.result, HANDS.line and HANDS.lines. */
export const RESULT = 4000, LINE = 1500, LINES = 40;

function sandbox(ask, fill, K) {
  'use strict';
  // Shared memory and compiled code are ways around the limits of a program.
  for (const name of ['Atomics', 'SharedArrayBuffer', 'WebAssembly']) delete globalThis[name];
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

  // --- reading
  const read = async () => { const r = await call('elements', {}); last = { at: clock(), r }; return r; };
  const recent = async () => last && clock() - last.at < 150 ? last.r : read();
  const far = (a, b) => (a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y);
  const same = (items, t) => items.filter(o => o.role === t.role && fold(o.name) === fold(t.name)).sort((a, b) => far(a, t) - far(b, t))[0];
  const named = (items, t) => {
    const free = list => list.find(o => !o.disabled) || list[0];
    if (isRe(t)) { const re = new RegExp(t.source, t.flags.replace(/[gy]/g, '')); return free(items.filter(o => re.test(o.name))); }
    const want = fold(t);
    return free(items.filter(o => fold(o.name) === want)) || (want ? free(items.filter(o => fold(o.name).includes(want))) || joined(items, t, want) : undefined);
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
  // A target as it is on the screen now: an item of the reading in hand, or the point as given.
  const find = async t => {
    if (isName(t)) {
      const r = await read(), o = named(r.items, t);
      if (!o) {
        let only; try { only = named(worded(r).filter(x => bare.has(x)), t); } catch { /* several by their parts */ }
        throw missing(t, r.items, only);
      }
      return o;
    }
    control(t);
    if (isItem(t)) { const o = same((await recent()).items, t); if (!o) throw Error((t.name || t.role) + ' is no longer there'); return o; }
    if (isPoint(t)) return { x: t.x, y: t.y, point: true };
    throw Error('a target is an item of ui(), a name, or {x,y}');
  };
  const enabled = o => { if (o.disabled) throw Error((o.name || o.role) + ' is disabled'); return o; };
  const spot = o => !o.point && o.name ? { x: o.x, y: o.y, label: o.name } : { x: o.x, y: o.y };

  // --- doing
  const push = (o, how) => call('press', Object.assign(spot(o), how.double ? { times: 2 } : null, how.long ? { long: true } : null));
  const press = async (t, how = {}) => {
    const o = enabled(await find(t));
    try { await push(o, how); } catch (e) {
      if (!isName(t)) throw e;
      const again = named((await read()).items, t);
      if (!again || again.x === o.x && again.y === o.y) throw e;
      await push(enabled(again), how);
    }
  };
  // Did a field take the text? It may write it its own way (capitals, currency, spaces, a date in another order), but nothing may be missing.
  const plain = s => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Extended_Pictographic}.\-+@/:_=*]/gu, '');
  const took = (value, want) => {
    const v = plain(value), w = plain(want), digits = s => s.replace(/\D/g, '');
    const groups = s => (s.match(/\d+/g) || []).map(Number).sort((a, b) => a - b).join();
    if (!want.trim()) return !value.trim();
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
    if (!ms) { await call('key', { keys }); return; }
    if (lacks.includes('hold')) throw Error('this app cannot keep a key down');
    await call('hold', { what: keys, down: true });
    try { await sleep(ms); } finally { await call('hold', { what: keys, down: false }); }
  };
  // Types once: a field that works on every key would get the text twice. The one exception is below.
  const type = async (t, text, how = {}) => {
    const want = String(text), o = t === undefined || t === null ? null : enabled(await find(t));
    const put = async () => { const got = await call('type', Object.assign(o ? spot(o) : {}, { text: want, replace: !how.add })); return got && got.value; };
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
    if (how.enter) await call('key', { keys: 'enter' });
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
        await call('scroll', { dy: way * step, x: at.x, y: at.y });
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
  const select = async (t, option) => {
    const re = isRe(option) ? new RegExp(option.source, option.flags.replace(/[gy]/g, '')) : null;
    const before = (await read()).items, o = enabled(await find(t)), want = re ? '' : fold(option);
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
        await call('scroll', { dy: way * Math.round(r.h * 0.8) });
        if (way > 0) downs++;
        r = await read();
        if (state() === was) break;
      }
    }
    return null;
  };
  const move = async (x, y) => { await call('hold', { what: 'mouse', x, y }); };
  const keyDown = async k => { await call('hold', { what: k, down: true }); };
  const keyUp = async k => { await call('hold', { what: k, down: false }); };
  const mouse = down => async (x, y) => { await call('hold', Object.assign({ what: 'mouse', down }, x === undefined ? null : { x, y })); };
  const drag = async (a, b) => { const p = await find(a), q = await find(b); await call('drag', { x1: p.x, y1: p.y, x2: q.x, y2: q.y }); };
  const scroll = async (dy, at) => {
    const p = at === undefined || at === null ? null : await find(at);
    await call('scroll', p ? { dy, x: p.x, y: p.y } : { dy });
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
    const s = o.step || 2, b = area(o.box, p.box), W = Math.floor(b.w / s), H = Math.floor(b.h / s), on = new Bytes(W * H), out = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const c = p.at(b.x + x * s, b.y + y * s); if (test(c[0], c[1], c[2])) on[y * W + x] = 1; }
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
      cells: (cols, rows, where) => { const b = area(where, box); return Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => { const sum = [0, 0, 0]; for (let q = 0; q < 9; q++) { const i = place(b.x + (c + .3 + .2 * (q % 3)) * b.w / cols, b.y + (r + .3 + .2 * Math.floor(q / 3)) * b.h / rows); sum[0] += data[i]; sum[1] += data[i + 1]; sum[2] += data[i + 2]; } return sum.map(v => Math.round(v / 9)); })); } };
    pic.blobs = (test, o) => blobs(pic, test, o);
    return pic;
  };

  // --- judging, time, log
  const judge = (question, context, how = {}) => call('judge', { question: String(question), context: String(context), picture: !!how.picture }).then(Number);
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
  // The lines of an outline, without the dash and the mark: the marks are numbered anew at each reading.
  const linesOf = outline => String(outline).split('\n').map(line => line.trim().replace(/^- /, '').replace(/^([^"]*?) ?\[e\d+\]/, '$1').trim()).filter(Boolean);
  // A line under which a running figure does not show: words that are figures only, and a clock inside other words.
  const still = line => {
    const [, role = '', words = line, state = ''] = /^([A-Za-z]+ ")([\s\S]*)("(?: \([a-z, ]+\))?)$/.exec(line) || [];
    return role + (/^[\d\s:.,%+\-−\/]*\d[\d\s:.,%+\-−\/]*$/.test(words) ? '#' : words.replace(/\d{1,2}:\d\d(:\d\d)?([.,]\d+)?/g, '#:#')) + state;
  };
  // Without wait, what came since the last time. With it, the first of that and what follows: until nothing more came
  // for 300 ms, for a second at most.
  const news = async (how = {}) => {
    const wait = Number(how.wait) || 0, key = how.figures ? line => line : still;
    const out = [], given = new Map(), start = clock();
    let first = 0, last = 0, bad = '';
    for (;;) {
      let lines = null;
      try { lines = linesOf((await read()).outline); bad = ''; } catch (e) { if (!wait) throw e; bad = String(e && e.message || e); }
      if (lines) {
        const before = shown;
        shown = lines;
        const keys = lines.map(key), stands = new Map();
        for (const k of keys) stands.set(k, (stands.get(k) || 0) + 1);
        // One that went and came back is not given again: at most as often as it stands there.
        for (const at of before ? added(before.map(key), keys) : []) {
          const k = keys[at], times = given.get(k) || 0;
          if (times >= stands.get(k)) continue;
          given.set(k, times + 1); out.push(lines[at]);
          last = clock(); first = first || last;
        }
      }
      const time = clock();
      if (!wait || (first ? time - last >= 300 || time - first >= 1000 : time - start >= wait)) break;
      await sleep(100);
    }
    if (bad && !out.length) log('news() gave up; the reading failed: ' + bad);
    return out;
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
  // The places to repair: a chain on ui(), text() or news(), and a plain name, an "of" or a spread that takes one. An arrow given to
  // until() whose body begins with such a chain has to be async. Any other arrow stays: made async, a test like the
  // one of filter() would get a promise, which counts as true.
  const repair = (code, own) => {
    const m = mask(code), sites = [], asyncs = []; // an edit is [place, length taken out, text put in]
    const theirs = (name, at) => own.some(d => name === d.name && d.scope[0] <= at && at <= d.scope[1]);
    const plainly = call => call.replace(/^__/, '');
    const site = (at, edits, what, write) => sites.push({ edits, say: 'line ' + code.slice(0, at).split('\n').length + ': ' + what + ' gives a promise; write ' + write + ' in an async function' });
    const marks = pairs(m);
    for (const found of m.matchAll(/(?:__)?(?:ui|text|news)(?=\()/g)) {
      const at = found.index, open = at + found[0].length, end = marks.to.get(open) + 1, name = plainly(found[0]);
      const head = m.slice(0, at), t = head.trimEnd(), rest = m.slice(end);
      // text() takes nothing; ui() and news() may.
      if (!end || name === 'text' && end !== open + 2 || /[\w$]$/.test(head) || theirs(name, at)) continue;
      const call = name + (end === open + 2 ? '()' : '(...)');
      if (/^\s*(?:\??\.(?!\d)|\[)/.test(rest)) {
        if (t.endsWith('.') && !t.endsWith('...') || /^\s*\??\.\s*(then|catch|finally)(?![\w$])/.test(rest)) continue;
        const next = /^\s*(?:(\??\.)\s*([\w$]+)(\s*\()?|\[)/.exec(rest);
        site(at, [[at, 0, (joins(head) ? ';' : '') + '(await '], [end, 0, ')']], call,
          '(await ' + call + ')' + (next && next[2] ? next[1] + next[2] + (next[3] ? '(...)' : '') : '[...]'));
        const arrow = /=>\s*(?:!\s*)*$/.exec(head);
        if (!arrow) continue;
        const params = head.slice(0, arrow.index).trimEnd();
        const from = params.endsWith(')') ? opening(params) : params.length - (/[\w$]*$/.exec(params)[0].length || -1);
        if (from >= 0 && from < params.length && /(?<![\w$.])until\s*\(\s*$/.test(params.slice(0, from))) asyncs.push([from, 0, 'async ']);
        continue;
      }
      // A promise kept under a name fails where the name is used, maybe after something was pressed; one that is walked
      // through (of, ...) fails or gives nothing there.
      if (/(?:(?<![\w$.])(?:[A-Za-z_$][\w$]*\s*=|of(?![\w$]))|\.\.\.)\s*$/.test(head) && !/^\s*(?:\(|\?\.)/.test(rest)) site(at, [[at, 0, 'await ']], call, 'await ' + call);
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
  const repaired = (code, make) => {
    let names = { code, own: [] };
    try { names = unhide(code); } catch { /* as written */ }
    if (names.refusal) throw Error(names.refusal);
    const renamed = names.code !== code;
    code = names.code;
    let found;
    try { found = repair(code, names.own); } catch { return renamed ? make(code) : null; }
    const { sites, asyncs } = found;
    if (!sites.length) return renamed ? make(code) : null;
    const build = list => make(list.flatMap(x => x.edits).concat(asyncs).sort((a, b) => b[0] - a[0]).reduce((s, [at, length, text]) => s.slice(0, at) + text + s.slice(at + length), code));
    try { return build(sites); } catch { /* found below */ }
    throw Error((sites.find(x => { try { build([x]); return false; } catch { return true; } }) || sites[0]).say);
  };

  const ui = async how => { const r = await read(); return how && how.words ? worded(r) : r.items; };
  const all = { ui, text: async () => (await read()).outline, news, press, type, select, seek, key, keyDown, keyUp, move, mouseDown: mouse(true), mouseUp: mouse(false), drag, scroll, picture, judge, choose, sleep, until, now: () => clock(), log, mem: {}, values: {} };
  const console = { log, error: log, warn: log };
  const names = Object.keys(all).concat('console');
  const aliases = names.map(name => '__' + name + ' = h.' + name).join(', ');
  const body = (0, eval)('(h => { const { ' + names.join(', ') + ' } = h; const ' + aliases + '; return code => eval("(async () => {" + code + "\\n})"); })');
  const run = (number, code, values, missingParts, seen) => {
    lacks = fromText(missingParts); last = null; began = clock(); waiting.clear();
    if (seen) shown = linesOf(seen); // what the model was shown: news() begins there
    const h = Object.assign({}, all, { console, values: fromText(values) });
    for (const name of Object.keys(K.HELPERS)) if (K.HELPERS[name] && lacks.includes(K.HELPERS[name])) h[name] = undefined;
    const end = (ok, text) => { try { send('end', number, toText({ ok, result: String(text).slice(0, K.RESULT) })); } catch { /* the outer part is gone */ } };
    const failed = e => { let text; try { text = String(e && e.message || e); } catch { text = 'the program failed'; } end(false, text); };
    let program;
    try {
      const make = body(h), asWritten = make(code); // its own syntax error comes first
      program = repaired(code, make) || asWritten;
    } catch (e) { failed(e); return; }
    try { program().then(v => { let text; try { text = v === undefined ? '' : show(v) ?? ''; } catch (e) { failed(e); return; } end(true, text); }, failed); } catch (e) { failed(e); }
  };
  return { settle, run };
}

export const PRELUDE = '((ask, fill) => (' + sandbox + ')(ask, fill, ' + JSON.stringify({ HELPERS, RESULT, LINE, LINES }) + '))';
