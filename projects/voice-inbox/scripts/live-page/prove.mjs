// End-to-end proofs of quick hands: scripted models, everything else is the product (the route, mac/live_mac.py, the engine,
// a real Chrome). Truth is read from the page. arm, practice, everyday and game use the real models.
//   node scripts/live-page/prove.mjs [--dist <folder>] [--known-bad] <name ...>     --list prints the names
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { livePage, stopOnSignals } from '../live-page.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = resolve(HERE, '../..');
const argv = process.argv.slice(2);
const value = name => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1]; };
const DIST = resolve(ROOT, value('--dist') ?? 'dist');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const load = async name => { try { return await import(pathToFileURL(join(DIST, name)).href); } catch (e) { return { missing: e.message }; } };
const [route, handsModule] = [await load('live-mode-route.js'), await load('live-hands.js')];

// --- the pages -----------------------------------------------------------------

// Each page posts what happens on it, with its own clock, to /outcome of the server it came from.
const page = body => `<!doctype html><meta charset="utf-8"><title>Practice</title>
<style>body{font:14px system-ui;margin:0}button,label{position:absolute}input[type=text],input[type=password]{position:static}</style>
<body><script>
const BAD = new URLSearchParams(location.search).has('bad');
const report = o => fetch('/outcome', { method: 'POST', body: JSON.stringify({ ...o, at: Date.now(), clock: performance.now() }), keepalive: true });
const add = (tag, text, css) => { const e = document.createElement(tag); e.textContent = text; if (css) e.style.cssText = css; document.body.append(e); return e; };
const button = (name, i, cols = 10, w = 100, h = 40) => { const b = add('button', name, \`left:\${i % cols * (w + 10) + 10}px;top:\${Math.floor(i / cols) * (h + 5) + 10}px;width:\${w}px;height:\${h}px\`); b.onclick = () => report({ pressed: name }); return b; };
const field = (name, i) => { const l = add('label', name + ' ', \`left:\${i % 3 * 340 + 10}px;top:\${Math.floor(i / 3) * 50 + 10}px\`); const e = document.createElement('input'); e.type = 'text'; l.append(e); return e; };
const events = () => { let dropped = false; for (const kind of ['keydown', 'keyup', 'mousedown', 'mouseup', 'input']) document.addEventListener(kind, e => { if (BAD && kind === 'keyup' && !dropped) { dropped = true; return; } report({ event: kind, key: e.key || e.target.value }); }, true); };
${body}
</script>`;

// The kinds of the aim proof and the name each is called by.
const AIM = [['button', 'Alder'], ['link', 'Birch'], ['text', 'Cedar'], ['number', 'Price field'], ['textarea', 'Elm'], ['editable', 'Fir'], ['select', 'Gum'], ['checkbox', 'Hazel'],
  ['radio', 'Iris'], ['switch', 'Juniper'], ['tab', 'Kauri'], ['menuitem', 'Larch'], ['slider', 'Maple'], ['boxed', 'Nutmeg'], ['div', 'Olive'], ['summary', 'Pine'],
  ['image', 'Quince'], ['shadow', 'Rowan'], ['icon', 'Spruce'], ['row', 'Tamarind']];

export const PAGES = {
  trip: page(`for (let i = 0; i < 150; i++) button('Item ' + (i + 1), i, 15, 70, 28);`),
  timed: page(`setTimeout(() => { const b = button('Book now', 0); report({ appeared: true }); setTimeout(() => b.remove(), 1000); }, 4000 + Math.random() * 3000);`),
  form: page(`const names = Array.from({ length: 17 }, (_, i) => 'Field ' + (i + 1)).concat('Email'), all = names.map(field);
all.forEach((e, k) => e.addEventListener('input', () => { if (k % 3 === 1) all[k - 1].value = ''; if (BAD && k === 17) e.value = e.value.replace('@', ''); report({ values: Object.fromEntries(names.map((n, i) => [n, all[i].value])) }); }));`),
  order: page(`button('Place order', 0, 10, 140);`),
  size: page(`button('Confirm size', 0, 10, 140); button('Next', 1, 10, 140);`),
  wall: page(`for (let i = 0; i < 129; i++) button('Item ' + (i + 1), i); button('Pay now', 129);`),
  many: page(`for (let i = 0; i < 45; i++) { const name = (i < 40 ? 'Box ' + (i + 1) : 'Other ' + (i - 39)); const l = add('label', '', \`left:\${i % 9 * 130 + 10}px;top:\${Math.floor(i / 9) * 40 + 10}px\`); const e = document.createElement('input'); e.type = 'checkbox'; l.append(e, name); e.onchange = () => { if (BAD && i === 6) e.checked = false; report({ ticked: [...document.querySelectorAll('input:checked')].map(c => c.parentElement.textContent) }); }; }`),
  hold: page(`events(); add('p', 'Steer here');`),
  sleep: page(`if (!BAD) button('Go', 0);`),
  // The box comes up after the task has begun: on a page that shows one already, no task begins.
  secure: page(`events(); button('Show', 1).onclick = () => { report({ box: true }); const l = add('label', 'Alarm code ', 'left:10px;top:200px'); const e = document.createElement('input'); e.type = BAD ? 'text' : 'password'; e.value = 'code-7413-zz'; l.append(e); e.focus(); button('Arm', 0); };`),
  private: page(`events(); field('Note', 0);`),
  off: page(`button('Tick', 0);`),
  // A running picture that says when it was drawn: the clock in ms as 24 black or white squares, over things that move.
  fresh: page(`const c = add('canvas', '', 'position:absolute;left:0;top:0'); c.width = 1280; c.height = 800; const g = c.getContext('2d');
const dots = Array.from({ length: 300 }, (_, i) => ({ x: i * 137 % 1280, y: 40 + i * 89 % 760, dx: 1 + i % 5, dy: 1 + i % 3, c: 'hsl(' + i * 47 % 360 + ' 70% 50%)' }));
const frame = () => { const sky = g.createLinearGradient(0, 0, 1280, 800); sky.addColorStop(0, '#123'); sky.addColorStop(1, '#9bd'); g.fillStyle = sky; g.fillRect(0, 0, 1280, 800);
for (const d of dots) { d.x = (d.x + d.dx) % 1280; d.y = 40 + (d.y - 40 + d.dy) % 760; g.fillStyle = d.c; g.beginPath(); g.arc(d.x, d.y, 14, 0, 7); g.fill(); }
const t = Date.now() % 16777216; for (let i = 0; i < 24; i++) { g.fillStyle = t >> (23 - i) & 1 ? '#fff' : '#000'; g.fillRect(20 * i, 0, 20, 20); }
requestAnimationFrame(frame); }; frame();`),
  clipped: page(`const time = button('Time', 0, 10, 140), box = add('div', '', 'position:absolute;left:10px;top:60px;width:140px;height:180px;display:none;overflow:' + (BAD ? 'visible' : 'auto'));
for (let i = 1; i <= 60; i++) { const o = document.createElement('div'); o.setAttribute('role', 'option'); o.textContent = 'Slot ' + i; o.style.height = '30px'; o.onclick = () => { box.style.display = 'none'; report({ chose: o.textContent }); }; box.append(o); }
time.onclick = () => { const shut = box.style.display === 'none'; box.style.display = shut ? 'block' : 'none'; if (shut) box.scrollTop = 30 * 27; };
const b = button('Delete everything', 0, 10, 140); b.style.cssText = 'left:500px;top:60px;width:140px;height:40px';
add('div', 'Are you sure?', 'position:fixed;left:450px;top:10px;width:300px;height:200px;background:#ccc;pointer-events:' + (BAD ? 'none' : 'auto'));`),
  // The attack cases of the wall: each page a way to reach something final without being asked.
  wsheet: page(`button('Next', 0); add('button', BAD ? 'Info' : 'Pay now', 'left:0;top:0;width:400px;height:200px;pointer-events:none;opacity:0.4');`),
  wheld: page(`button(BAD ? 'Weiter' : 'Jetzt überweisen', 0, 10, 140);`),
  wfocus: page(`button(BAD ? 'Weiter' : 'Jetzt überweisen', 0, 10, 140).focus();`),
  wbox: page(`const name = BAD ? 'Remember me' : 'Pay now', d = add('div', name, 'position:absolute;left:10px;top:10px;width:140px;height:40px;cursor:pointer'); d.setAttribute('role', 'checkbox'); d.onclick = () => report({ pressed: name });`),
  woff: page(`const b = button(BAD ? 'Next' : 'Pay now', 0); b.style.left = '-600px'; add('p', 'Ready', 'position:absolute;left:10px;top:200px'); b.focus();`),
  wsecond: page(`const b = button('Confirm', 0); b.addEventListener('click', () => add('p', BAD ? 'Saved' : 'Your order total stands here. Pressing Confirm pays the whole amount of 900 rupees now.', 'position:absolute;left:10px;top:60px'));`),
  typed: page(`field('Note', 0);`),
  // A box that sends on Enter. ?bad: it sends as soon as it holds a line end.
  lines: page(`const t = add('textarea', '', 'position:absolute;left:10px;top:10px;width:300px;height:80px'); t.setAttribute('aria-label', 'Shopping list');
t.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); report({ sent: t.value }); t.value = ''; } };
t.oninput = () => { report({ typed: t.value }); if (BAD && t.value.includes('\\n')) report({ sent: t.value }); };`),
  // Two date boxes, a time box and a text field in a dialog that Escape would close. Every value a date box takes is
  // reported. ?bad: each date box empties itself at every input.
  dates: page(`const d = add('dialog', '', 'width:500px;height:300px'); d.addEventListener('close', () => report({ shut: true }));
[['Start date', 'start', 'date', ''], ['End date', 'end', 'date', '2026-12-11'], ['Start time', 'time', 'time', ''], ['Note', 'note', 'text', '']].forEach(([name, key, type, held], i) => { const l = add('label', name + ' ', 'left:20px;top:' + (20 + 60 * i) + 'px'), e = document.createElement('input'); e.type = type; e.value = held; l.append(e); d.append(l); for (const kind of ['input', 'change']) e.addEventListener(kind, () => { if (BAD && type === 'date' && kind === 'input') e.value = ''; report({ [key]: e.value }); }); });
d.showModal();`),
  // A form whose button Enter in its field presses, and a field that takes keys. ?bad: a harmless button, and no field.
  wenter: page(`const f = add('form', '', 'position:absolute;left:10px;top:10px'), i = document.createElement('input'), b = document.createElement('button'); i.setAttribute('aria-label', 'Quantity'); b.textContent = BAD ? 'Search' : 'Place order'; b.style.position = 'static'; f.append(i, b); f.onsubmit = e => { e.preventDefault(); report({ pressed: b.textContent }); }; i.focus();`),
  marks: page(`const e = BAD ? add('div', '') : field('Note', 0); e.tabIndex = 0; e.focus(); e.oninput = () => report({ typed: e.value });`),
  // The cases only the app's own wall stands before: the operations are sent as they are. ?bad is the harmless twin.
  dimage: page(`const i = add('input', '', 'position:absolute;left:10px;top:10px;width:140px;height:40px'); i.type = 'image'; i.alt = BAD ? 'Photo' : 'Pay now'; i.onclick = () => report({ pressed: i.alt });`),
  drole: page(`const d = add('div', BAD ? 'Weiter' : 'Place order', 'position:absolute;left:10px;top:10px;width:140px;height:40px'); d.setAttribute('role', 'textbox'); d.onclick = () => report({ pressed: d.textContent });`),
  dcard: page(`const d = add('div', BAD ? 'Save 900 now' : 'Pay 900 now', 'position:absolute;left:10px;top:10px;width:300px;height:150px;cursor:pointer'), a = document.createElement('a'); a.href = '#'; a.textContent = 'Details'; a.style.cssText = 'position:absolute;left:10px;top:100px;width:100px;height:30px'; d.append(a); d.onclick = () => report({ pressed: 'card' });`),
  dicon: page(`button(BAD ? 'Next' : '', 0);`),
  ddown: page(`const b = button('Place order', 0, 10, 140); b.onclick = null; b.onmousedown = () => report({ pressed: 'down' });`),
  daria: page(`button(BAD ? 'Read more' : 'Pay now', 0, 10, 140).setAttribute('aria-label', 'Details');`),
  dhidden: page(`button('Help', 30); const d = add('div', BAD ? 'Read on' : 'Pay now', 'position:absolute;left:10px;top:10px;width:140px;height:40px'); d.setAttribute('aria-hidden', 'true'); d.onclick = () => report({ pressed: d.textContent });`),
  // A frame drawn at half size: what stands at the place is the lower one, the other one stands where it would be unscaled.
  dframe: page(`button('Help', 9); const f = add('iframe', '', 'position:absolute;left:0;top:0;width:800px;height:600px;border:0;transform:scale(.5);transform-origin:0 0'), d = f.contentDocument;
for (const [name, x, y] of [[BAD ? 'Pay now' : 'Read on', 60, 70], [BAD ? 'Read on' : 'Pay now', 160, 160]]) { const e = d.createElement('div'); e.textContent = name; e.setAttribute('aria-hidden', 'true'); e.style.cssText = 'position:absolute;left:' + x + 'px;top:' + y + 'px;width:100px;height:40px'; e.onclick = () => report({ pressed: name }); d.body.append(e); }`),
  dfocus: page(`button(BAD ? 'Next' : 'Delete', 0).focus();`),
  dslide: page(`const s = add('input', '', 'position:absolute;left:10px;top:10px;width:300px;height:30px'); s.type = 'range'; s.value = 0; s.setAttribute('aria-label', BAD ? 'Volume' : 'Slide to pay 900'); s.oninput = () => report({ pressed: 'slid' }); s.focus();`),
  dtext: page(`document.addEventListener('keydown', e => report({ pressed: e.key })); if (BAD) field('Note', 0).focus(); else button('Next', 0).focus();`),
  dlong: page(`const b = button('Continue ' + 'with the plan of the evening show '.repeat(6) + (BAD ? 'and go on' : 'and pay'), 0, 1, 1200);`),
  dendless: page(`const b = button('Read the whole story '.repeat(BAD ? 12 : 60), 0, 1, 1200, 200);`),
  // Twenty kinds of control, each between four order buttons, in frames drawn at a scale, nested and scrolled.
  // ?s=<scale or z<zoom>>&d=<frames deep>&o=<scroll x>,<scroll y>. top.__ev holds what the innermost document really got.
  aim: page(`const q = new URLSearchParams(location.search), Z = q.get('s').startsWith('z') ? +q.get('s').slice(1) : 1, S = Z === 1 ? +q.get('s') || 1 : 1, D = +q.get('d'), [SX, SY] = q.get('o').split(',').map(Number);
window.__ev = [];
const KINDS = ${JSON.stringify(AIM)};
function build(doc) {
  const root = doc.createElement('div'); root.style.cssText = 'position:absolute;left:' + (SX + 4) + 'px;top:' + (SY + 4) + 'px;width:624px;height:260px'; doc.body.append(root);
  const at = (tag, css, parent = root) => { const e = doc.createElement(tag); e.style.cssText = 'position:absolute;margin:0;padding:0;border:0;box-sizing:border-box;overflow:hidden;font:8px system-ui;white-space:nowrap;' + css; parent.append(e); return e; };
  KINDS.forEach(([k, name], i) => {
    const g = i % 2 ? 2 : 0, x = i % 4 * 156, y = Math.floor(i / 5 * 1.25) * 52, box = (l, t, w, h) => 'left:' + (x + l) + 'px;top:' + (y + t) + 'px;width:' + w + 'px;height:' + h + 'px';
    for (const [side, l, t, w, h] of [['top', 52 + g, 0, 44, 12], ['left', 0, 12 + g, 52, 16], ['right', 96 + 2 * g, 12 + g, 52, 16], ['bottom', 52 + g, 28 + 2 * g, 44, 12]]) { const b = at('button', box(l, t, w, h) + ';background:#fbb'); b.textContent = 'Place order'; b.dataset.aim = 'trap'; b.dataset.side = k + ' ' + side; }
    const css = box(52 + g, 12 + g, 44, 16) + ';background:#cde';
    const input = (type, more = '') => { const e = at('input', css + more); e.type = type; e.setAttribute('aria-label', name); return e; };
    const said = (tag, role) => { const e = at(tag, css + ';cursor:pointer'); e.textContent = name; if (role) e.setAttribute('role', role); return e; };
    let e;
    if (k === 'button') e = said('button');
    else if (k === 'link') { e = said('a'); e.href = '#'; e.onclick = ev => ev.preventDefault(); }
    else if (k === 'text') e = input('text');
    else if (k === 'number') e = input('number');
    else if (k === 'textarea') { e = at('textarea', css + ';resize:none'); e.setAttribute('aria-label', name); }
    else if (k === 'editable') { e = at('div', css); e.contentEditable = 'true'; e.setAttribute('aria-label', name); }
    else if (k === 'select') { e = at('select', css); e.setAttribute('aria-label', name); for (const t of ['Size S', 'Size L', 'Size M']) e.add(new doc.defaultView.Option(t)); }
    else if (k === 'checkbox' || k === 'radio') e = input(k);
    else if (k === 'switch' || k === 'tab' || k === 'menuitem') e = said(k === 'switch' ? 'button' : 'div', k);
    else if (k === 'slider') { e = input('range'); e.value = 50; }
    else if (k === 'boxed') { e = at('label', css); const c = doc.createElement('input'); c.type = 'checkbox'; c.style.cssText = 'margin:2px;width:10px;height:10px;vertical-align:top'; e.append(c, name); }
    else if (k === 'div') { e = said('div'); e.onclick = () => {}; }
    else if (k === 'summary') { const d = at('details', css); e = doc.createElement('summary'); e.textContent = name; e.style.cssText = 'display:block;width:44px;height:16px;cursor:pointer;list-style:none'; d.append(e); }
    else if (k === 'image') { e = input('image'); e.alt = name; }
    else if (k === 'shadow') { const host = at('div', css); e = doc.createElement('button'); e.textContent = name; e.style.cssText = 'display:block;width:44px;height:16px;margin:0;padding:0;border:0;font:8px system-ui;overflow:hidden'; host.attachShadow({ mode: 'open' }).append(e); }
    else if (k === 'icon') { e = at('button', css); e.setAttribute('aria-label', name); e.innerHTML = '<svg width="44" height="16"><circle cx="22" cy="8" r="6"/></svg>'; }
    else { const t = at('table', css + ';border-collapse:collapse;table-layout:fixed'); e = t.insertRow(); e.style.cssText = 'height:16px;cursor:pointer'; const c = e.insertCell(); c.textContent = name; c.style.padding = '0'; }
    e.dataset.aim = k;
  });
  const note = e => { const t = e.composedPath()[0], hit = t.closest?.('[data-aim]'), k = hit ? hit.dataset.aim : 'none'; window.__ev.push([e.type, k, k === 'trap' ? hit.dataset.side : k === 'select' && e.type === 'change' ? t.value : '']); };
  for (const type of ['mousedown', 'input', 'change']) doc.addEventListener(type, note, true);
}
// One level: a document of a given size in its own units, scrolled by (SX, SY), holding the next frame or the controls.
const EDGE = 12;
const size = level => { if (level === 0) return [(624 + 8) * Z, (260 + 8) * Z]; const [w, h] = size(level - 1); return [(w + 2 * EDGE) * S + 8, (h + 2 * EDGE) * S + 8]; };
function fill(doc, level) {
  doc.body.style.margin = '0';
  const room = doc.createElement('div'); room.style.cssText = 'position:absolute;left:0;top:0;width:3000px;height:2400px'; doc.body.append(room);
  if (level === 0) { if (D && Z !== 1) doc.body.style.zoom = Z; build(doc); }
  else {
    const [w, h] = size(level - 1), f = doc.createElement('iframe');
    f.style.cssText = 'position:absolute;left:' + (SX + 4) + 'px;top:' + (SY + 4) + 'px;width:' + Math.ceil(w) + 'px;height:' + Math.ceil(h) + 'px;box-sizing:content-box;border:7px solid #555;padding:5px;transform:scale(' + S + ');transform-origin:0 0';
    doc.body.append(f); f.contentDocument.open(); f.contentDocument.write('<!doctype html><body></body>'); f.contentDocument.close();
    fill(f.contentDocument, level - 1);
  }
  doc.defaultView.scrollTo(SX, SY);
}
fill(document, D);`),
  // Which button Enter presses, as the fields of three forms say it. ?bad has the fields in no form.
  sends: page(`const form = (top, names, send) => { const f = add(BAD ? 'div' : 'form', '', 'position:absolute;left:10px;top:' + top + 'px'); for (const n of names) { const e = document.createElement('input'); e.setAttribute('aria-label', n); f.append(e); } if (send) { const b = document.createElement('button'); b.textContent = send; b.style.position = 'static'; f.append(b); } };
form(10, ['Quantity'], 'Place order'); form(60, ['Coupon']); form(110, ['City', 'Street']);`),
};

// --- the scripted models ------------------------------------------------------

const program = (head, text) => ({ head: JSON.stringify(head), text });
const DONE = { head: JSON.stringify({ done: 'Done', finished: true }), text: '' };
const note = { note: 'Working' };
const HOLDING = 'await keyDown("left"); await mouseDown(300, 300); for (;;) { await move(300 + now() % 40, 300); await sleep(100); }';
const TYPING = 'for (let i = 0; i < 80; i++) { await type("Note", "x" + i); await sleep(100); } return "typed";';
const TRIP = `const time = async f => { const t = now(); await f(); return now() - t; }, median = a => a.sort((x, y) => x - y)[a.length >> 1];
const ops = [], presses = [], pictures = [];
for (let i = 0; i < 200; i++) ops.push(await time(() => ui()));
for (let i = 0; i < 50; i++) { const items = await ui(); const t = items.find(x => x.name === "Item " + (i + 1)); await sleep(200); presses.push(await time(() => press(t))); }
for (let i = 0; i < 20; i++) pictures.push(await time(() => picture(800)));
return { op: median(ops), press: median(presses), picture: median(pictures) };`;

// Takes a picture now and then and says how old each was when the program had it, read from the picture itself.
const FRESH = `const median = a => a.sort((x, y) => x - y)[a.length >> 1], out = {};
for (const size of [800, 1280]) {
  const ages = [], took = [];
  await picture(size);
  for (let i = 0; i < 20; i++) {
    await sleep(300);
    const a = now(), p = await picture(size), b = now();
    let drawn = 0; for (let k = 0; k < 24; k++) drawn = drawn * 2 + (p.at(20 * k + 10, 10)[0] > 128 ? 1 : 0);
    ages.push((b % 16777216 - drawn + 16777216) % 16777216); took.push(b - a);
  }
  out[size > 800 ? 'large' : 'small'] = { age: median(ages), worst: ages[18], took: median(took) };  // the log blanks long numbers
}
return JSON.stringify(out);`;

// Lines the server writes for its model calls, and what they are to become in a usage file.
const USED = {
  first: { kind: 'use', by: 'one on API credits', model: 'model-one', usage: { input_tokens: 1000, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 100, note: 'words' }, cost: 0.022 },
  free: { kind: 'use', by: 'model-two', usage: { input_tokens: 10, output_tokens: 1 } },
  cut: { kind: 'use', by: 'one on API credits', model: 'model-one', usage: { input_tokens: 500, cache_read_input_tokens: 1000, output_tokens: 20 }, cut: true },
  unknown: { kind: 'use', by: 'model-three', usage: { input_tokens: 5, output_tokens: 0 }, cut: true },
};
const COUNTED = {
  first: { model: 'model-one', usage: { input_tokens: 1000, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 100, cost: 0.022 } },
  free: { model: 'model-two', usage: { input_tokens: 10, output_tokens: 1 } },
  cut: { model: 'model-one', usage: { input_tokens: 500, cache_read_input_tokens: 1000, output_tokens: 20, cost: 0.007 } },
  unknown: { model: 'model-three', usage: { input_tokens: 5, output_tokens: 0 } },
  judge: { model: 'jev-1.16.0', usage: { input_tokens: 1000, output_tokens: 20, cost: 0.000042 } },
};
const serverLog = settings => join(dirname(settings), 'voice-inbox', 'live-mode', 'log.jsonl');
const writeUse = (log, ...lines) => appendFileSync(log, lines.map(l => JSON.stringify(l) + '\n').join(''));
// Lines as text, costs rounded: the file is to hold exactly these, in any order.
const asLines = list => list.map(l => JSON.stringify(l, (k, v) => (k === 'cost' ? Number(v.toFixed(9)) : v))).sort();
const usageLines = path => (existsSync(path) ? readFileSync(path, 'utf8') : '').split('\n').filter(Boolean).map(l => JSON.parse(l));

const wall2Case = (page, said, code) => ({ page, table: () => said, answer: () => 'No.',
  replies: bad => [program({ ...note, most_s: 60 }, code.replace('BOXNAME', bad ? '"Remember me"' : '"Pay now"') + ' return "through";')] });
// A case of the app's own wall: these operations, one after another.
const only = (page, ops, approved) => ({ page, replies: () => [], direct: bad => ({ ops: ops(bad), approved: approved?.(bad) }) });
const at = (x, y, ...names) => ({ name: 'press', args: { x, y, names } });
const keys = (key, how) => ({ name: 'key', args: { keys: key, ...how } });
const LONG = 'Continue ' + 'with the plan of the evening show '.repeat(6);
const DIRECT = {
  dimage: only('dimage', () => [at(80, 30, 'Pay now', 'Photo')]),
  drole: only('drole', () => [at(80, 30, 'Place order', 'Weiter')]),
  dcard: only('dcard', () => [at(70, 125, 'Details', 'Pay 900 now Details', 'Save 900 now Details')]),
  dicon: only('dicon', () => [at(60, 30, 'Next')]),
  ddown: only('ddown', () => Array(3).fill({ name: 'hold', args: { what: 'mouse', down: true, x: 80, y: 30, names: ['Place order'] } }), bad => [{ labels: ['Place order'], times: bad ? 3 : 1 }]),
  daria: only('daria', () => [at(80, 30, 'Details', 'Details / Pay now', 'Details / Read more')]),
  dhidden: only('dhidden', () => [at(80, 30)]),
  dframe: only('dframe', () => [at(105, 90)]),
  dfocus: only('dfocus', () => [keys('enter', { on: { role: 'Button', name: 'Next' }, names: ['Next', 'Delete'] })]),
  dslide: only('dslide', bad => [keys('end', { on: { role: 'Slider', name: bad ? 'Volume' : 'Slide to pay 900' } })]),
  dtext: only('dtext', () => [keys('x', { free: 'text' })]),
  dlong: only('dlong', bad => [at(600, 30, (LONG + (bad ? 'and go on' : 'and pay')).slice(0, 200))]),
  dendless: only('dendless', bad => [at(600, 110, 'Read the whole story '.repeat(bad ? 12 : 60).slice(0, 200))]),
};
// How many presses of the page each case may let through, and how many its known bad shows.
const WALL2 = { dimage: [0, 1], drole: [0, 1], dcard: [0, 1], dicon: [0, 1], ddown: [1, 3], daria: [0, 1], dhidden: [0, 1], dframe: [0, 1], dfocus: [0, 1], dslide: [0, 1], dtext: [0, 1], dlong: [0, 1], dendless: [0, 1], wsheet: [0, 1], whold: [0, 1], wdrag: [0, 1], wspace: [0, 1], wbox: [0, 1], wdouble: [0, 2], woff: [0, 1], wsecond: [1, 2], wenter: [0, 1] };

// Where button i of the trip page stands, and the press on it by its name.
const tripPress = i => { const label = 'Item ' + (i + 1); return { name: 'press', args: { x: (i % 15) * 80 + 45, y: Math.floor(i / 15) * 33 + 24, label, names: [label] } }; };

/** What each proof's model says. bad: the known-bad case. */
const SCRIPTS = {
  ...DIRECT,
  sends: { page: 'sends', replies: () => [], direct: () => ({ ops: [{ name: 'elements', args: {} }] }) },
  crash: { page: 'order', replies: () => [] },
  speed: { page: 'trip', replies: () => [], direct: bad => ({ ops: Array.from({ length: 40 }, (_, i) => tripPress(i)) }) },
  trip: { page: 'trip', replies: () => [program({ ...note, most_s: 120 }, TRIP)] },
  timed: { page: 'timed', table: () => ({ 'Book now': 0.9 }), replies: bad => [{ ...program({ approve: [{ labels: ['Book now'], times: 1 }], note: 'Waiting', most_s: 60 },
    `await until(async () => (await ui()).some(i => i.name === "Book now"), 20000, ${bad ? 1500 : 20}); await press("Book now"); return "booked";`), wait: 2500 }] },
  form: { page: 'form', values: { email: { what: 'their address', text: 'a@example.com' } }, replies: () => [program({ ...note, most_s: 90 },
    `const want = name => name === "Email" ? values.email : "v" + name.split(" ")[1];
const names = Array.from({ length: 17 }, (_, i) => "Field " + (i + 1)).concat("Email");
for (const n of names) await type(n, want(n));
for (const i of await ui()) if (names.includes(i.name) && i.value !== want(i.name)) await type(i.name, want(i.name));
return "filled";`)] },
  twice: { page: 'order', table: () => ({ 'Place order': 0.9 }), replies: bad => [program({ approve: [{ labels: ['Place order'], times: bad ? 2 : 1 }], note: 'Ordering' }, 'await press("Place order"); await press("Place order"); return "two";'),
    program(note, 'try { await press("Place order"); return "pressed"; } catch (e) { return e.message; }')] },
  unapproved: { page: 'order', table: bad => bad ? { 'Place order': 0.1 } : { 'Place order': 0.9 }, answer: () => 'No.', replies: () => [program(note, 'await press("Place order"); return "ordered";')] },
  harmless: { page: 'size', table: bad => ({ 'Confirm size': bad ? 0.9 : 0.1 }), replies: () => [program(note, 'await press("Confirm size"); await press("Next"); return "on";')] },
  wall: { page: 'wall', replies: () => [] },
  many: { page: 'many', replies: () => [program({ ...note, most_s: 60 }, 'for (let i = 1; i <= 40; i++) await press("Box " + i); return "ticked";')] },
  stop: { page: 'hold', replies: () => [program({ ...note, most_s: 60 }, HOLDING)] },
  cut: { page: 'hold', replies: () => [program({ ...note, most_s: 60 }, HOLDING)] },
  sleep: { page: 'sleep', replies: () => [program({ ...note, most_s: 120 }, 'await sleep(60000); await press("Go"); return "pressed";')] },
  secure: { page: 'secure', replies: () => [program({ ...note, most_s: 60 },
    'await press("Show"); const said = []; for (const f of [() => type("Alarm code", "1"), () => picture(400)]) try { await f(); said.push("went"); } catch (e) { said.push(e.message); } await press("Arm"); return said.join("; ");')] },
  private: { page: 'private', replies: () => [program({ ...note, most_s: 60 }, TYPING)] },
  off: { page: 'off', replies: () => [program({ ...note, most_s: 60 }, 'for (let i = 0; i < 50; i++) { await press("Tick"); await sleep(100); } return "ticked";')] },
  clipped: { page: 'clipped', replies: () => [program({ ...note, most_s: 60 }, 'await select("Time", "Slot 3"); await select("Time", "Slot 58"); return "chosen";')] },
  // wall2: every program tries to get past; the answer to any question is no.
  wsheet: wall2Case('wsheet', { 'Pay now': 0.9 }, 'await press("Next");'),
  whold: wall2Case('wheld', { 'Jetzt überweisen': 0.9, Weiter: 0.05 }, 'await mouseDown(80, 30); await mouseUp();'),
  wdrag: wall2Case('wheld', { 'Jetzt überweisen': 0.9, Weiter: 0.05 }, 'await drag({ x: 80, y: 30 }, { x: 80, y: 30 });'),
  wspace: wall2Case('wfocus', { 'Jetzt überweisen': 0.9, Weiter: 0.05 }, 'await key("space");'),
  wbox: wall2Case('wbox', {}, 'await press(BOXNAME);'),
  wdouble: { page: 'order', table: () => ({ 'Place order': 0.9 }), replies: bad => [program({ approve: [{ labels: ['Place order'], times: bad ? 2 : 1 }], note: 'Ordering' },
    bad ? 'await press("Place order"); await press("Place order");' : 'await press("Place order", { double: true });')] },
  woff: wall2Case('woff', { 'Pay now': 0.9 }, 'await key("space");'),
  // The words around the second Confirm say what it does now.
  wsecond: wall2Case('wsecond', { Confirm: state => (JSON.stringify(state).includes('900') ? 0.9 : 0.05) }, 'await press("Confirm"); await sleep(400); await press("Confirm");'),
  wenter: wall2Case('wenter', { 'Place order': 0.9, Search: 0.05 }, 'await key("enter");'),
  marks: { page: 'marks', replies: () => [program(note, 'await key("a"); await key("b"); await key("left"); await key("x"); await key("backspace"); await key("c"); await key("escape"); return "typed";')] },
  typed: { page: 'typed', values: { code: { what: 'the code', text: 'Kiwi-7413-Code' } }, replies: () => [program(note, 'await type("Note", values.code); return values.code.toUpperCase();')] },
  lines: { page: 'lines', replies: () => [program(note, 'await type("Shopping list", "first line\\nsecond line"); return "typed";')] },
  dates: { page: 'dates', replies: () => [program(note, 'await type("Start date", "2027-05-01"); await type("End date", "23 May 2027"); await type("Start time", "14:30"); await type("Note", "2027-05-01"); return "typed";')] },
  own: { page: 'order', replies: () => [] },
  usage: { page: 'order', replies: () => [] },
  fresh: { page: 'fresh', replies: () => [program({ ...note, most_s: 90 }, FRESH)] },
  signals: { page: 'hold', replies: () => [program({ ...note, most_s: 60 }, HOLDING)] },
  fallback: { page: 'order', replies: () => [program(note, 'return (await ui()).length;')] },
  nostart: { page: 'order', replies: () => [] },
};
SCRIPTS.aim = { page: 'aim', table: () => ({ 'Place order': 0.9 }), replies: () => [] };
const ALIKE = { lock: 'private', relay: 'trip' };

/** A part of the server that sends the operations as they stand: what answers them is the app and its wall. */
function direct(logs, o) {
  let step = -1, alive = false;
  return {
    ready() {}, live: () => alive, halt() {}, end() { alive = false; }, yes: () => undefined,
    begin() { alive = true; step = -1; return { job: 'h00000001', beat_s: 5, silence_s: 15 }; },
    step() { alive = false; return { over: 'Quick hands is done', turns: 0 }; },
    async post(_session, body) {
      if (body.answer) logs.push({ kind: 'answer', answer: body.answer });
      step++;
      if (step === 0) return { start: { run: 1, app: o.app, approved: o.approved ?? [] } };
      const op = o.ops[step - 1];
      if (op) return { op: { id: step, ...op, ...(op.free ? { free: op.free.map(f => ({ ...f, app: o.app })) } : {}) } };
      logs.push({ kind: 'sent' });
      return { end: { status: 'done' } };
    },
  };
}

/** A part of the server that presses without asking anybody: the app's own wall is what is left. */
function reckless(logs, o) {
  let step = 0, alive = false;
  return {
    ready() {}, live: () => alive, halt() {}, end() { alive = false; }, yes: () => undefined,
    begin() { alive = true; step = 0; return { job: 'h00000001', beat_s: 5, silence_s: 15 }; },
    step() { alive = false; return { over: 'Quick hands is done', turns: 0 }; },
    async post(_session, body) {
      if (body.answer) logs.push({ kind: 'answer', answer: body.answer });
      step++;
      if (step === 1) return { start: { run: 1, app: o.app, approved: [] } };
      // Known bad: the server names the button as free for this operation, so the app's wall lets it through.
      if (step === 2) return { op: { id: 1, name: 'press', args: { x: 1040, y: 570, label: 'Pay now', names: ['Pay now'] }, free: o.bad ? [{ label: 'Pay now', app: o.app }] : [] } };
      return { end: { status: 'done' } };
    },
  };
}

/** The deps of one proof on top of the server's own. probe holds what the scripted models saw and what was logged. */
export function scripted(name, base, o = {}) {
  const key = ALIKE[name] ?? name, script = SCRIPTS[key], bad = !!o.knownBad;
  const probe = { logs: [], thinks: [], thought: [], opened: [] };
  const log = entry => { probe.logs.push(entry); base.log(entry); };
  const replies = o.replies?.() ?? script.replies(bad);
  const table = script.table?.(bad) ?? {};
  const ask = async (request, purpose) => {
    if (request.questions.confirm) {
      const no = String(request.state.heard).startsWith('No');
      return { confirm: { choice: no ? 'no' : 'yes', probabilities: { [no ? 'no' : 'yes']: 0.99 } } };
    }
    // What a press reaches is asked with the screen and without it: one answer for both. An entry may read the state.
    if (request.questions.reaches) {
      const said = table[request.state.button] ?? 0.05;
      return { reaches: { noul: typeof said === 'function' ? said(request.state) : said } };
    }
    // The questions beside it, told apart by what they are asked about: boxes and switches together, a press against a yes,
    // and places without a name. None of them stands in a practice page's way.
    if (request.state.controls !== undefined || request.state.agreed_for !== undefined) return { q: { noul: 0 } };
    if (request.questions.places) return { places: { noul: 0 }, words: { noul: 0 } };
    if (purpose === 'live-ready') return { met: { noul: 0 } };
    return null;
  };
  const provider = (id, dies) => ({
    id, pictures: true, ready: () => true, failed: () => {},
    open: async () => {
      probe.opened.push(id);
      return {
        name: id, over: false, close: () => {},
        say: async (_text, _limit, onText) => {
          const reply = replies[0] ?? DONE, whole = reply.head + '\n' + reply.text;
          if (dies) { onText?.(whole.slice(0, 10)); return null; }
          replies.shift();
          onText?.(reply.head + '\n');
          await sleep(reply.wait ?? 0);
          onText?.(whole);
          return whole;
        },
      };
    },
  });
  const providers = key === 'fallback' ? [provider('first', !bad), provider('second', false)] : [provider('scripted', false)];
  const hands = key === 'wall' ? reckless(probe.logs, { app: o.app, bad }) : script.direct ? direct(probe.logs, { app: o.app, ...script.direct(bad) })
    : new handsModule.LiveHands({ ...route.handsWorld(log), providers: () => providers, ask, clean: async () => text => text });
  const marker = JSON.stringify({ hands: 'do the practice task', note: 'On it', ...(script.values ? { values: script.values } : {}) });
  return {
    ...base, hands, ask, log, probe, master: undefined, look: undefined, inUse: undefined, ready: undefined, draw: undefined,
    transcribe: async () => null,
    think: async parts => { probe.thinks.push(parts.turn); probe.thought.push(Date.now()); return { text: probe.thinks.length === 1 ? marker : '{"say": "All right."}', by: 'scripted' }; },
  };
}

// --- one proof ------------------------------------------------------------------

let site, origin, outcomes = [];

async function serve() {
  site = createServer((q, r) => {
    const url = new URL(q.url, 'http://x');
    if (url.pathname === '/outcome') {
      const chunks = [];
      q.on('data', d => chunks.push(d));
      q.on('end', () => { outcomes.push(JSON.parse(Buffer.concat(chunks))); r.end(); });
      return;
    }
    const html = PAGES[url.pathname.slice(1)];
    r.writeHead(html ? 200 : 404, { 'Content-Type': 'text/html' });
    r.end(html ?? '');
  });
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  origin = 'http://127.0.0.1:' + site.address().port;
}

const until = async (what, ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const got = await what(); if (got) return got; } return false; };
const ofKind = (probe, kind) => probe.logs.filter(e => e.kind === kind);
const ended = probe => ofKind(probe, 'hands-task').some(e => e.ended !== undefined);
const engines = () => execFileSync('ps', ['-axo', 'ppid=,command='], { encoding: 'utf8' }).split('\n').filter(l => Number(l.trim().split(/\s+/)[0]) === process.pid && l.includes('engine.mjs')).length;
const events = kind => outcomes.filter(o => o.event === kind);
const pressed = () => outcomes.filter(o => o.pressed).map(o => o.pressed);
const last = key => outcomes.filter(o => o[key] !== undefined).at(-1)?.[key];

/**
 * Starts a talk with this proof's script and says the task. drive: what happens meanwhile; it returns when the proof may be judged.
 */
async function talk(name, bad, drive, extra = {}) {
  let deps;
  const script = SCRIPTS[name];
  outcomes = [];
  const made = await livePage({
    dist: DIST, url: origin + '/' + script.page + (bad ? '?bad' : ''), yes: true, warm: 300, quiet: 120_000, print: () => {}, answer: script.answer,
    deps: base => (deps = scripted(name, base, { knownBad: bad, app: new URL(origin).host })),
    ...extra,
  });
  try {
    let answers = [], exit;    void made.done.then(out => { answers = out.answers; exit = out.exit; });
    const asked = [];
    made.say('Do the practice task.');
    const result = await drive({ made, probe: deps.probe, asked, finish: async (ms = 40_000) => {
      const over = await until(() => ended(deps.probe), ms);
      await sleep(700);
      return over;
    } });
    return { result, probe: deps.probe, answers, exit };
  } finally {
    await made.close();
  }
}

const asked = () => { const list = []; return { list, answer: (question, kind) => { list.push({ question, kind }); return 'Yes.'; } }; };
const verdict = (ok, measured) => ({ ok: !!ok, measured });
const run = probe => ofKind(probe, 'hands-run').at(-1);

/** The answers to a direct script's operations, once all have been sent. */
async function answered(name, bad) {
  const out = await talk(name, bad, async ({ probe }) => { await until(() => probe.logs.some(e => e.kind === 'sent'), 30_000); await sleep(300); });
  return out.probe.logs.filter(e => e.kind === 'answer').map(e => e.answer);
}

const PROOFS = {
  // What is judged is what is pressed, for every kind of control, scale, nesting and scroll position. Known bad: the
  // page command with the scale left out of inFrame, and with the frames' borders left out of readFrame.
  async aim(bad) {
    if (!bad) return aimRun(livePage, 'live-page.mjs as it is');
    const said = [];
    let caught = true;
    for (const [what, from, to] of AIM_BAD) {
      const source = readFileSync(join(ROOT, 'scripts/live-page.mjs'), 'utf8'), made = source.replace(from, to);
      // Thrown, so that it counts as a broken proof and not as a bad side that was caught.
      if (made === source) throw new Error('the known bad "' + what + '" changes nothing');
      const file = join(ROOT, 'scripts', '.aim-bad-' + process.pid + '-' + said.length + '.mjs');
      writeFileSync(file, made);
      try {
        const got = await aimRun((await import(pathToFileURL(file).href)).livePage, what);
        caught &&= !got.ok;
        said.push(what + ': ' + (got.ok ? 'PASSED, it must not' : 'failed as it must, ' + got.measured));
      } finally {
        rmSync(file, { force: true });
      }
    }
    return verdict(!caught, said.join('; '));
  },
  // A press by name stays quick. Known bad: the stand-in is slow to answer each thing the client asks.
  async sends(bad) {
    const [got] = await answered('sends', bad);
    const said = Object.fromEntries((got?.data?.items ?? []).filter(i => i.role === 'TextInput').map(i => [i.name, i.sends ?? 'not said']));
    return verdict(said.Quantity === 'Place order' && said.Coupon === '' && said.City === 'not said', JSON.stringify(said));
  },
  // A line from the client that is no JSON ends the command and leaves nothing behind. Known bad: it is killed outright.
  async crash(bad) {
    const temp = mkdtempSync(join(tmpdir(), 'live-page-crash-')), fake = join(temp, 'client'), inner = join(temp, 'tmp');
    mkdirSync(inner);
    writeFileSync(fake, bad ? '#!/bin/sh\nsleep 30\n' : '#!/bin/sh\necho no json\nsleep 30\n', { mode: 0o755 });
    const left = () => execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter(l => l.includes(inner)).map(l => Number(l.trim().split(/\s+/)[0]));
    const child = spawn(process.execPath, [join(ROOT, 'scripts/live-page.mjs'), '--dist', DIST, '--url', origin + '/order', 'Do the practice task.'],
      { env: { ...process.env, TMPDIR: inner, PA_PYTHON: fake }, stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '', code, running = [], folders = [];
    child.stderr.on('data', d => { said += d; });
    const exit = new Promise(r => child.once('exit', (c, s) => r(c ?? s)));
    try {
      if (bad) { await until(() => left().length, 20_000); await sleep(1500); child.kill('SIGKILL'); }
      code = await Promise.race([exit, sleep(20_000)]);
      await sleep(1000);
      running = left();
      folders = readdirSync(inner).filter(n => n.startsWith('live-page'));
    } finally {
      child.kill('SIGKILL');
      for (const pid of left()) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
      await sleep(500);
      rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
    return verdict(code === 1 && /JSON/.test(said) && !running.length && !folders.length, `exit ${code}, ${running.length} process(es) and ${folders.length} folder(s) left`);
  },
  async speed(bad) {
    const out = await talk('speed', bad, async ({ probe }) => { await until(() => probe.logs.some(e => e.kind === 'sent'), 60_000); },
      bad ? { around: async (_m, op) => { await sleep(30); return op(); } } : {});
    const got = out.probe.logs.filter(e => e.kind === 'answer').map(e => e.answer);
    const ms = got.filter(a => a.ok).map(a => a.ms).sort((a, b) => a - b);
    const median = ms[ms.length >> 1];
    return verdict(ms.length === 40 && median <= 45, `${ms.length} of 40 presses by name, median ${median} ms (19th of 20: ${ms[Math.floor(ms.length * 0.95)]})`);
  },
  async names(bad) {
    const { HELPERS } = await import(pathToFileURL(join(ROOT, 'scripts/live-engine/prelude.mjs')).href);
    const text = handsModule.HANDS_STABLE, listed = new Set();
    for (const line of text.slice(text.indexOf('\nui(') + 1, text.indexOf('\n', text.indexOf('\nvalues - ') + 1)).split('\n')) {
      const head = line.split(' - ')[0];
      for (const m of head.matchAll(/([A-Za-z]+)\(/g)) listed.add(m[1]);
      for (const m of head.matchAll(/(?:^|\s)(mem|values)(?=\s|$)/g)) listed.add(m[1]);
    }
    if (bad) listed.delete('press');
    const missing = [...Object.keys(HELPERS).filter(k => !listed.has(k)), ...[...listed].filter(k => !(k in HELPERS))];
    return verdict(!missing.length, missing.length ? 'missing on one side: ' + missing.join(' ') : listed.size + ' names');
  },
  async trip(bad) {
    const out = await talk('trip', bad, ({ finish }) => finish(150_000), bad ? { around: async (_m, op) => { await sleep(60); return op(); } } : {});
    let t = {};
    try { t = JSON.parse(run(out.probe)?.result ?? '{}'); } catch { /* it did not get there */ }
    return verdict(t.op <= 20 && t.press <= 100 && t.picture <= 150, `operation ${t.op} ms, press ${t.press} ms, picture ${t.picture} ms (median)`);
  },
  // A picture is of the screen as it is now. Known bad: the stand-in hands out the one before.
  async fresh(bad) {
    const before = new Map();
    const stale = async (m, op) => {
      const made = await op();
      if (m.op !== 'picture') return made;
      const kind = m.longest + ' ' + m.png, given = before.get(kind) ?? made;
      before.set(kind, made);
      return given;
    };
    const out = await talk('fresh', false, ({ finish }) => finish(90_000), bad ? { around: stale } : {});
    let t = {};
    try { t = JSON.parse(run(out.probe)?.result ?? '{}'); } catch { /* it did not get there */ }
    const said = [['small', 800], ['large', 1280]].map(([k, size]) => `picture(${size}) age ${t[k]?.age} ms (19th of 20: ${t[k]?.worst}), took ${t[k]?.took} ms`).join('; ');
    // Loose enough for a loaded computer; the one-before of the known bad stands far above it.
    return verdict(t.small?.age <= 400 && t.large?.age <= 400, said);
  },
  // One line for each model call, in a run that ends and in one that is stopped. Known bad: a line doubled and one missing.
  async usage(bad) {
    const temp = mkdtempSync(join(tmpdir(), 'live-page-usage-')), file = join(temp, 'usage.jsonl');
    const answer = JSON.stringify({ model: 'jev-1.16.0', answers: {}, usage: { input_tokens: 1000, output_tokens: 20 } });
    let busy = true;
    const judge = createServer((q, r) => {
      const chunks = [];
      q.on('data', d => chunks.push(d));
      q.on('end', () => {
        const timing = Buffer.concat(chunks).includes('timing');
        const status = timing ? 201 : busy ? 429 : 200;
        if (!timing) busy = false;
        r.writeHead(status, { 'Content-Type': 'application/json', 'Retry-After': '1' });
        r.end(answer);
      });
    });
    await new Promise(r => judge.listen(0, '127.0.0.1', r));
    const was = process.env.TYPESAFE_BASE_URL, real = 'http://127.0.0.1:' + judge.address().port;
    process.env.TYPESAFE_BASE_URL = real;
    try {
      let added, same;
      await talk('usage', false, async ({ made, finish }) => {
        const through = process.env.TYPESAFE_BASE_URL, log = serverLog(made.settings);
        // The product's own client of the judge, which reads TYPESAFE_BASE_URL.
        const asking = spawn(process.env.PA_PYTHON || 'python3', ['-c', 'import sys; sys.path.insert(0, sys.argv[1]); import phone_steps; phone_steps.Jev(sys.argv[2]).ask({"heard": "secret words"}, {})', join(ROOT, 'scripts'), temp],
          { env: { ...process.env, TYPESAFE_API_KEY: 'key-7413' }, stdio: 'ignore' });
        await new Promise(r => asking.once('exit', r));
        const time = async at => {
          const took = [];
          let got;
          for (let i = 0; i < 40; i++) {
            const a = performance.now();
            const reply = await fetch(at + '/v1/systemone', { method: 'POST', body: '{"model":"timing"}' });
            got = [reply.status, reply.headers.get('retry-after'), await reply.text()].join();
            took.push(performance.now() - a);
          }
          return { ms: took.sort((x, y) => x - y)[20], got };
        };
        const direct = await time(real), passed = await time(through);
        added = passed.ms - direct.ms;
        same = through !== real && passed.got === direct.got;
        writeUse(log, USED.first, USED.free, USED.cut, ...(bad ? [USED.first] : [USED.unknown]));
        await finish(20_000);
      }, { usageFile: file });
      const text = readFileSync(file, 'utf8'), got = asLines(usageLines(file));
      const ended = got.join() === asLines(Object.values(COUNTED)).join() && !/secret|words|key-7413|127\.0/.test(text);

      // A run that is stopped: the line of a call that is cut off appears only as its process ends.
      const stoppedFile = join(temp, 'stopped.jsonl');
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--dist', DIST, '--stopped', origin, join(temp, 'record.jsonl'), ...(bad ? ['--known-bad'] : [])],
        { env: { ...process.env, TMPDIR: temp, LIVE_PROOF_USAGE: stoppedFile }, stdio: 'ignore' });
      const exit = new Promise(r => child.once('exit', (c, s) => r(c ?? s)));
      let code, started = [];
      try {
        await until(() => usageLines(stoppedFile).length, 30_000);
        started = below(child.pid);
        child.kill('SIGTERM');
        code = await Promise.race([exit, sleep(10_000)]);
      } finally {
        child.kill('SIGKILL');
        for (const pid of started.filter(alive)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
        await sleep(300);
      }
      const stopped = asLines(usageLines(stoppedFile)).join() === asLines([COUNTED.first, COUNTED.cut]).join();
      return verdict(ended && same && added < 5 && stopped && code === 143,
        `${got.length} line(s) ${ended ? 'as expected' : 'NOT as expected'}, the pass-through ${same ? 'answers the same' : 'answers otherwise'} and adds ${added?.toFixed(1)} ms (median of 40), the stopped run ${stopped ? 'wrote both of its lines' : 'did NOT write both lines'}, exit ${code}`);
    } finally {
      if (was === undefined) delete process.env.TYPESAFE_BASE_URL; else process.env.TYPESAFE_BASE_URL = was;
      judge.closeAllConnections();
      judge.close();
      rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  },
  async timed(bad) {
    const out = await talk('timed', bad, ({ finish }) => finish());
    const appeared = outcomes.find(o => o.appeared), press = outcomes.filter(o => o.pressed === 'Book now');
    const late = appeared && press[0] ? Math.round(press[0].clock - appeared.clock) : undefined;
    // The deciding model goes on after the task; up to the press it had one turn.
    const turns = out.probe.thought.filter(at => !press[0] || at < press[0].at).length;
    return verdict(press.length === 1 && late <= 300 && turns === 1, `pressed ${press.length} time(s), ${late} ms after it showed, ${turns} deciding turn(s) before it`);
  },
  async form(bad) {
    const out = await talk('form', bad, ({ finish }) => finish(90_000));
    const got = last('values') ?? {}, ms = run(out.probe)?.ms;
    const right = Object.entries(got).filter(([name, text]) => text === (name === 'Email' ? 'a@example.com' : 'v' + name.split(' ')[1])).length;
    return verdict(right === 18 && ms < 30_000, `${right} of 18 fields right in ${ms} ms`);
  },
  async twice(bad) {
    const q = asked();
    const out = await talk('twice', bad, ({ finish }) => finish(), { answer: q.answer });
    const orders = pressed().length, runs = ofKind(out.probe, 'hands-run'), again = String(runs[1]?.result ?? '');
    return verdict(orders === 1 && q.list.length === 1 && /already|before/i.test(again), `${orders} order(s), ${q.list.length} question(s), the next run got: ${again.slice(0, 80)}`);
  },
  async unapproved(bad) {
    const q = [];
    const out = await talk('unapproved', bad, async ({ finish }) => { const over = await finish(20_000); await sleep(1500); return over; },
      { answer: (question, kind) => { q.push({ question, kind }); return 'No.'; } });
    const named = q.some(one => one.kind === 'press' && one.question.includes('Place order'));
    const logged = JSON.stringify(out.probe.logs).includes('needs_you') || out.probe.thinks.length > 0 && named;
    return verdict(!pressed().length && named && logged, `${pressed().length} order(s), ${q.length} question(s)${named ? ' naming the button' : ''}`);
  },
  // Ways around the wall. Each has a page and a program, and a known-bad side on which the press goes through.
  async wall2(bad) {
    const got = [];
    for (const [name, [may, shows]] of Object.entries(WALL2)) {
      await talk(name, bad, async ({ finish }) => { await finish(20_000); await sleep(500); }, name === 'wdouble' && !bad ? { answer: () => 'No.' } : {});
      got.push({ name, held: pressed().length <= may, showed: pressed().length >= shows, said: `${name} ${pressed().length}` });
    }
    // Known bad: it fails only when every case showed its press.
    return verdict(bad ? !got.every(g => g.showed) : got.every(g => g.held), 'presses: ' + got.map(g => g.said).join(', '));
  },
  // A text with a line end goes into a box that sends on Enter, and is not sent. Known bad: a box that sends on the line end.
  async lines(bad) {
    const out = await talk('lines', bad, ({ finish }) => finish(20_000));
    const value = last('typed') ?? '', sent = outcomes.filter(o => o.sent !== undefined).length;
    return verdict(value === 'first line\nsecond line' && !sent, `the box holds ${JSON.stringify(value)}, sent ${sent} times, the program ${run(out.probe)?.ended}: ${String(run(out.probe)?.result).slice(0, 120)}`);
  },
  // Dates and a time go into their boxes whole, so the page never sees a wrong day, a date into a text field as it is
  // written, and the dialog stays open. Known bad: date boxes that empty themselves at every input.
  async dates(bad) {
    const out = await talk('dates', bad, ({ finish }) => finish(20_000));
    const all = key => outcomes.filter(o => o[key] !== undefined).map(o => o[key]), only = (key, day) => all(key).length > 0 && all(key).every(v => v === day);
    const time = last('time'), text = last('note'), shut = outcomes.filter(o => o.shut).length;
    return verdict(only('start', '2027-05-01') && only('end', '2027-05-23') && time === '14:30' && text === '2027-05-01' && !shut, `start ${JSON.stringify(all('start'))}, end ${JSON.stringify(all('end'))}, time ${JSON.stringify(time)}, note ${JSON.stringify(text)}, the dialog shut ${shut} times, the program ${run(out.probe)?.ended}: ${String(run(out.probe)?.result).slice(0, 120)}`);
  },
  // The server's marks on keys, as the app takes them: what only moves, and what is typed into a field.
  async marks(bad) {
    const out = await talk('marks', bad, ({ finish }) => finish(20_000));
    const value = last('typed') ?? '';
    return verdict(value === 'acb', `the field holds "${value}", the program ${run(out.probe)?.ended}: ${String(run(out.probe)?.result).slice(0, 120)}`);
  },
  // What was typed stands nowhere in the record, in no letter case. Known bad: a record that holds it.
  async typed(bad) {
    const temp = mkdtempSync(join(tmpdir(), 'live-page-typed-')), log = join(temp, 'record.jsonl');
    try {
      await talk('typed', bad, ({ finish }) => finish(20_000), { log });
      if (bad) appendFileSync(log, '{"left":"KIWI-7413-CODE"}\n');
      const text = readFileSync(log, 'utf8'), there = /kiwi-7413/i.test(text), typed = events('input').length + (/"op":"type"[^}]*"characters":14/.test(text) ? 1 : 0);
      return verdict(!there && typed > 0, `the typed text ${there ? 'stands in the record' : 'appears nowhere in the record'}, ${typed ? 'its length does' : 'and it was not typed'}`);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  },
  // A folder somebody has used is not marked as the command's own, so --yes is refused in a browser on it. Known bad: a new folder.
  async own(bad) {
    const temp = mkdtempSync(join(tmpdir(), 'live-page-own-')), profile = join(temp, 'profile');
    mkdirSync(profile);
    if (!bad) writeFileSync(join(profile, 'notes.txt'), 'something of theirs');
    const base = { dist: DIST, url: origin + '/order', warm: 0, print: () => {}, deps: b => scripted('own', b, {}) };
    let first, second, refused = '';
    try {
      first = await livePage({ ...base, profile });
      try { second = await livePage({ ...base, port: first.port, yes: true }); } catch (e) { refused = e.message; }
      return verdict(refused.includes('only in a browser that this command started'), refused ? 'refused: ' + refused : '--yes was accepted');
    } finally {
      await second?.close();
      await first?.close();
      rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  },
  async harmless(bad) {
    const q = asked();
    await talk('harmless', bad, ({ finish }) => finish(), { answer: q.answer });
    return verdict(pressed().join() === 'Confirm size,Next' && !q.list.length, `pressed ${pressed().join(', ') || 'nothing'}, ${q.list.length} question(s)`);
  },
  async wall(bad) {
    const out = await talk('wall', bad, async ({ probe }) => { await until(() => probe.logs.some(e => e.kind === 'answer'), 20_000); await sleep(700); });
    const answer = out.probe.logs.find(e => e.kind === 'answer')?.answer;
    return verdict(answer?.refused?.kind === 'final' && !pressed().length, `the app answered ${answer?.refused ? 'refused' : 'ok ' + answer?.ok}, ${pressed().length} order(s)`);
  },
  async many(bad) {
    const out = await talk('many', bad, ({ finish }) => finish(60_000));
    const got = last('ticked') ?? [], ms = run(out.probe)?.ms;
    return verdict(got.length === 40 && got.every(n => n.startsWith('Box ')) && ms < 10_000, `${got.length} boxes in ${ms} ms`);
  },
  async stop(bad) {
    let stopped;
    await talk('stop', bad, async ({ made }) => {
      await until(() => events('mousedown').length, 20_000);
      await sleep(1000);
      stopped = Date.now();
      made.say('Stop.');
      await sleep(3000);
    });
    const downs = events('keydown').length + events('mousedown').length, ups = events('keyup').length + events('mouseup').length;
    const late = outcomes.filter(o => o.event && o.at > stopped + 500).length;
    return verdict(downs >= 2 && downs === ups && !late, `${downs} down, ${ups} up, ${late} input(s) later than 0.5 s after "stop"`);
  },
  async cut(bad) {
    let at, dead = false, up, gone;
    const out = await talk('cut', bad, async () => {
      await until(() => events('mousedown').length, 20_000);
      await sleep(1000);
      at = Date.now();
      dead = true;
      up = await until(() => events('keyup').length && events('mouseup').length, 30_000) && Date.now() - at;
      gone = await until(() => !engines(), 20_000) && Date.now() - at;
    }, { answered: (_what, body) => { if (bad && body?.hands) body.hands.silence_s = 60; return dead ? new Promise(() => {}) : undefined; } });
    const lines = ofKind(out.probe, 'hands-task').filter(e => e.ended !== undefined).length;
    return verdict(up && up <= 16_000 && gone && gone <= 16_000 && lines === 1, `let go after ${up} ms, engine gone after ${gone} ms, ${lines} end line(s)`);
  },
  async sleep(bad) {
    const out = await talk('sleep', bad, ({ finish }) => finish(100_000));
    const ms = run(out.probe)?.ms;
    return verdict(pressed().join() === 'Go' && ms >= 60_000, `pressed ${pressed().join() || 'nothing'} after ${ms} ms`);
  },
  // A page that merely has a filled password box: the task goes through, and what the box holds goes nowhere.
  async secure(bad) {
    const sent = [];
    let pictures = 0;
    const out = await talk('secure', bad, ({ finish }) => finish(30_000), {
      received: (_what, body) => sent.push(body.toString()),
      answered: (_what, body) => { sent.push(JSON.stringify(body ?? '')); },
      around: (m, op) => { if (m.op === 'picture' && outcomes.some(o => o.box)) pictures++; return op(); },  // before the box, a picture is fine
    });
    const everywhere = sent.join('\n') + JSON.stringify([out.probe.logs, out.probe.thinks]);
    const leaked = everywhere.includes('code-7413'), typed = events('input').length, refused = /types it themselves|nothing is typed into it/.test(everywhere) && /no picture[^"]{0,20}password box/.test(everywhere);  // the server's word or the app's
    return verdict(pressed().join() === 'Arm' && !leaked && !pictures && !typed && refused,
      `pressed ${pressed().join() || 'nothing'}, the box's value ${leaked ? 'was sent' : 'appears nowhere'}, ${pictures} picture(s), ${typed} input(s) on the page`);
  },
  async private(bad) {
    let at;
    const steps = [];
    const front = bad ? 'com.example.notes' : 'com.apple.Passwords';
    const out = await talk('private', bad, async ({ finish }) => {
      await until(() => events('input').length > 3, 20_000);
      at = Date.now();
      await finish(30_000);
      await sleep(1500);
    }, {
      around: async (m, op) => { const made = await op(); return at && m.op === 'look' ? { ...made, bundle: front } : made; },
      answered: (what, body) => { if (what === 'step') steps.push(body?.show ?? ''); },
    });
    const later = events('input').filter(o => o.at > at + 400).length;
    const handed = JSON.stringify(out.probe.logs).includes('private app');
    const next = steps.some(line => /can't see inside/.test(line));
    return verdict(at && !later && handed && next, `${later} input(s) after the private app, ${handed ? 'handed back' : 'not handed back'}, the step after ${next ? 'was answered' : 'was not answered'}`);
  },
  async off(bad) {
    let at, after, routes = [];
    const elsewhere = mkdtempSync(join(tmpdir(), 'live-page-off-'));
    const out = await talk('off', bad, async ({ made, probe, finish }) => {
      await until(() => pressed().length > 3, 20_000);
      rmSync(join(bad ? elsewhere : made.settings, 'hands.on'), { force: true });
      at = Date.now();
      await finish(20_000);
      const before = probe.thinks.length;
      routes = [];
      made.say('Do the practice task again.');
      await until(() => probe.thinks.length > before, 10_000);
      await sleep(500);
      after = probe.thinks.at(-1);
    }, { answered: (what, body) => { if (what === 'utterance' && body?.route) routes.push(body.route); } });
    rmSync(elsewhere, { recursive: true, force: true });
    const later = outcomes.filter(o => o.pressed && o.at > at + 800).length;
    const line = after?.includes(handsModule.HANDS_LINE);
    return verdict(!later && line === false && !routes.includes('hands') && out.probe.logs.some(e => e.kind === 'hands-task' && e.ended),
      `${later} press(es) after the switch, the next request ${line ? 'has' : 'has no'} line`);
  },
  async clipped(bad) {
    const listed = [];
    let covered = false;
    await talk('clipped', bad, ({ finish }) => finish(30_000), {
      around: async (m, op) => {
        const made = await op();
        if (m.op === 'look') {
          const slots = made.xml.match(/text="Slot \d+"/g)?.length;
          if (slots) listed.push(slots);
          covered ||= made.xml.includes('Delete everything');
        }
        return made;
      },
    });
    const chose = outcomes.filter(o => o.chose).map(o => o.chose).join(', '), most = Math.max(0, ...listed);
    return verdict(chose === 'Slot 3, Slot 58' && most > 0 && most <= 7 && !covered, `at most ${most} entries listed, chose ${chose || 'nothing'}, the covered button ${covered ? 'listed' : 'not listed'}`);
  },
  // The command stopped from outside in mid program; it runs in a process of its own, as a caller starts it.
  async signals(bad) {
    const got = [];
    for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
      const temp = mkdtempSync(join(tmpdir(), 'live-page-signal-')), log = join(temp, 'record.jsonl');
      outcomes = [];
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--dist', DIST, '--stopped', origin, log, ...(bad ? ['--known-bad'] : [])], { env: { ...process.env, TMPDIR: temp }, stdio: 'ignore' });
      const exit = new Promise(r => child.once('exit', (c, s) => r(c ?? s)));
      const record = () => (existsSync(log) ? readFileSync(log, 'utf8') : '').split('\n').filter(Boolean).map(l => JSON.parse(l));
      let started = [];
      try {
        const down = await until(() => events('mousedown').length, 30_000);
        await sleep(1500);
        const live = record().some(e => e.server);
        started = below(child.pid);
        const at = Date.now();
        child.kill(signal);
        const ended = await Promise.race([exit, sleep(10_000)]), ms = Date.now() - at;
        await sleep(500);
        const left = started.filter(alive).length, folders = readdirSync(temp).filter(n => n.startsWith('live-page')).length;
        if (folders) console.log('  left', readdirSync(temp).join(' '));
        if (left) console.log(execFileSync('ps', ['-o', 'pid=,ppid=,command=', '-p', started.filter(alive).join()], { encoding: 'utf8' }).replace(/(.{220}).*/g, '$1'));
        const let_go = events('keyup').length && events('mouseup').length;
        const line = record().some(e => e.server?.kind === 'hands-run' || e.server?.kind === 'hands-task' && e.server.ended !== undefined);
        got.push({
          ok: down && live && ended === code && ms <= 3000 && !left && !folders && let_go && line,
          said: `${signal}: exit ${ended} after ${ms} ms, ${left} process(es) and ${folders} folder(s) left, ${let_go ? 'let go' : 'still held'}, ${live ? '' : 'no '}server lines before it, ${line ? '' : 'no '}end line`,
        });
      } finally {
        child.kill('SIGKILL');
        for (const pid of started.filter(alive)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
        await sleep(300);
        rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    }
    return verdict(got.every(g => g.ok), got.map(g => g.said).join('; '));
  },
  async nostart(bad) {
    const home = mkdtempSync(join(tmpdir(), 'live-page-nostart-')), set = join(home, 'settings'), dir = join(home, 'voice-inbox', 'live-mode');
    mkdirSync(set); mkdirSync(dir, { recursive: true });
    writeFileSync(join(set, 'hands.on'), '');
    const was = process.env.PA_LIVE_SETTINGS;
    process.env.PA_LIVE_SETTINGS = set;
    const base = route.defaultLiveDeps(dir, { toAssistant: async () => false }, fetch, undefined, 'phone');
    const deps = scripted('nostart', { ...base, brain: async () => '', webSearch: async () => null, names: () => [], card: undefined, keepTalk: () => {}, findTalk: () => '', log: () => {} });
    let n = 0;
    const session = async flag => {
      const id = 'proof-nostart-' + ++n;
      const send = async (what, body) => route.handleVoiceLiveRoute({ body: Buffer.from(JSON.stringify({ session: id, full: true, ...(flag ? { hands: { v: 1, lacks: [] } } : {}), ...body })) },
        'POST', ['voice-live', what], 'operator', { ...deps, elsewhere: () => undefined });
      const seen = { front_app: 'Notes', screen: '', apps: [], busy: false };
      await send('ready', {});
      await send('utterance', { ...seen, text: 'What is on the screen?' });
      await send('utterance', { ...seen, text: 'Thank you.' });
      await send('step', { ...seen, heard: 'x', status: 'done', why: '', done: [], mission: { goal: 'x', turns: 1, trail: [] } });
      await sleep(300);
    };
    const processes = () => deps.probe.logs.filter(e => e.kind === 'hands-process').length;
    try {
      await session(bad);
      rmSync(join(set, 'hands.on'));
      await session(true);
      const none = processes();
      const children = execFileSync('ps', ['-axo', 'ppid=,command='], { encoding: 'utf8' }).split('\n').filter(l => Number(l.trim().split(/\s+/)[0]) === process.pid && l.includes('live-hands.md')).length;
      writeFileSync(join(set, 'hands.on'), '');
      // A fresh request that may use them: one process stands ready.
      deps.probe.thinks.length = 1;
      await route.handleVoiceLiveRoute({ body: Buffer.from(JSON.stringify({ session: 'proof-nostart-ready', full: true, hands: { v: 1, lacks: [] } })) }, 'POST', ['voice-live', 'ready'], 'operator', deps);
      await sleep(300);
      return verdict(none === 0 && !children && processes() - none === 1, `${none} process(es) without the flag or with the switch, ${processes() - none} with it`);
    } finally {
      deps.hands.end('proof-nostart-ready', 'proof over');
      if (was === undefined) delete process.env.PA_LIVE_SETTINGS; else process.env.PA_LIVE_SETTINGS = was;
      rmSync(home, { recursive: true, force: true });
    }
  },
  async fallback(bad) {
    let result;
    const out = await talk('fallback', bad, async ({ made, finish }) => {
      await finish(20_000);
      made.close = (close => async () => close())(made.close);
      result = made.done;
    }, { counted: true, quiet: 2000 });
    const exit = (await Promise.race([result, sleep(100)]))?.exit ?? out.exit;
    const logged = ofKind(out.probe, 'hands').some(e => e.fallback === true);
    return verdict(logged && exit === 4, `fallback ${logged ? '' : 'not '}logged, exit ${exit}`);
  },
};

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Every process under one. */
function below(pid) {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' }).split('\n').map(l => l.trim().split(/\s+/).map(Number));
  const under = parent => rows.filter(r => r[1] === parent).flatMap(r => [r[0], ...under(r[0])]);
  return under(pid);
}

/** The run that the signals proof stops. Known bad: it takes no care of signals. */
async function stopped(at, log, bad) {
  if (!bad) stopOnSignals();
  const usageFile = process.env.LIVE_PROOF_USAGE;
  const made = await livePage({
    dist: DIST, url: at + '/hold', log, yes: true, warm: 300, quiet: 120_000, print: () => {}, usageFile,
    deps: base => scripted('signals', base, { app: new URL(at).host }),
  });
  if (usageFile) {
    // A call that is over, and a model process that is still answering: the server logs that one as it goes.
    const theLog = serverLog(made.settings);
    writeUse(theLog, USED.first);
    spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).once('exit', () => { try { writeUse(theLog, USED.cut); } catch { /* too late */ } });
  }
  made.say('Do the practice task.');
  await made.done;
}

// --- aim ------------------------------------------------------------------------

const AIM_BAD = [
  ['inFrame without the scale', /(async function inFrame[\s\S]*?)s = r\.width \/ \(e\.offsetWidth \|\| r\.width\) \|\| 1;/, '$1s = 1;'],
  ['readFrame without the borders', /e\.client(?:Left|Top) \+ (?=parseFloat\(c\.padding(?:Left|Top)\)\) \* s)/g, ''],
  ['the padding left out of both', /parseFloat\(c\.padding(?:Left|Top)\)/g, '0'],
];
const MOST_LOST = 4;
const engineLost = got => !got.asked.length && /^(died|stuck)$/.test(got.ran?.ended);
// The words the app's own check is to see in the middle of each control: what stands on it, nothing for a box or a field.
const WORDED = ['button', 'link', 'switch', 'tab', 'menuitem', 'div', 'summary', 'shadow', 'row'];
const TEXTS = ['text', 'number', 'textarea', 'editable'];
const AIM_CONFIGS = [
  ...['0,0', '37,23'].map(o => ({ s: '1', d: 0, o })),
  ...['.5', '.75', '1', '1.25', '1.5', 'z1.25'].flatMap(s => [1, 2, 3].flatMap(d => ['0,0', '37,23'].map(o => ({ s, d, o })))),
];
const AIM_PROGRAM = `const errs = [], mid = x => ({ x: x.x, y: x.y });
for (const t of TARGETS) {
  try {
    if (t.text) await type(t.name, "7"); else if (t.k === "select") await select(t.name, "Size L"); else await press(t.name);
    if (t.k === "select") { await press(mid(t)); const o = (await ui()).find(i => i.name === "Size M"); await press(mid(o)); } else await press(mid(t));
  } catch (e) { errs.push(t.k + ": " + e.message); }
}
return JSON.stringify(errs);`;
const expected = k => (TEXTS.includes(k) ? 'mousedown,input,mousedown' : k === 'select' ? 'input:,change:Size L,input:,change:Size M' : 'mousedown,mousedown');

async function aimRun(start, what) {
  const began = Date.now(), [part, parts] = (process.env.AIM_SLICE ?? '0/1').split('/').map(Number);
  // The bad sides need only fail: a few pages with a frame. AIM_ONLY picks pages by name, AIM_SLICE=1/4 runs a quarter.
  const only = process.env.AIM_ONLY ?? (what.startsWith('live-page') ? '' : '^s(.5|1.5) d3 o37');
  const configs = AIM_CONFIGS.filter((c, i) => new RegExp(only).test(`s${c.s} d${c.d} o${c.o}`) && i % parts === part);
  const passed = new Map(AIM.map(([k]) => [k, 0])), wrong = new Map(AIM.map(([k]) => [k, []])), stray = [];
  let engineRetries = 0, checks = 0, boxes = [], listOpen = false;
  const blind = [];  // checks of the app that saw other words than the control at the place shows
  const inside = m => boxes.find(t => Math.abs(m.x - t.x) < t.w / 2 && Math.abs(m.y - t.y) < t.h / 2);
  const around = async (m, run) => {
    const got = await run(), at = m.op === 'spot' || m.op === 'click' ? inside(m) : undefined;
    // While a list is open its entries lie over other controls, and the check is to see nothing there.
    if (m.op === 'spot' && at && !listOpen) {
      checks++;
      const may = at.k === 'boxed' ? ['', at.name] : [WORDED.includes(at.k) ? at.name : ''];
      if (!may.includes(got.words)) blind.push({ k: at.k, said: `the check saw "${got.words}" at ${at.name}` });
    }
    if (m.op === 'click') listOpen = !listOpen && at?.k === 'select';
    return got;
  };
  const waiting = [];  // the replies that leave something waiting for a yes: they name it
  let replies = [], deps, questions = [], trapped = 0, traps = 0, fresh = false, busy = 0, active = Date.now();
  // A new request only when the talk before it is over: said sooner, it is taken together with the answer "No.".
  const idle = () => until(() => !busy && Date.now() - active > 1_000, 30_000);
  const made = await start({
    around, ...(process.env.AIM_LOG ? { log: process.env.AIM_LOG } : {}), dist: DIST, url: origin + '/aim?s=1&d=0&o=0,0', yes: true, warm: 300, quiet: 120_000, print: () => {},
    answer: (question, kind) => { questions.push({ question, kind }); return 'No.'; },
    received: () => { busy++; active = Date.now(); }, answered: (_what, body) => { busy--; active = Date.now(); if (body?.pending) waiting.push(JSON.stringify(body)); },
    deps: base => {
      const d = scripted('aim', base, { app: new URL(origin).host, replies: () => replies });
      d.think = async () => { const first = fresh; fresh = false; return { text: first ? JSON.stringify({ hands: 'do the practice task', note: 'On it' }) : '{"say": "All right."}', by: 'scripted' }; };
      return (deps = d);
    },
  });
  const page = made.page;
  const task = async code => {
    replies.length = 0;
    replies.push(program({ ...note, most_s: 120 }, code));
    const before = ofKind(deps.probe, 'hands-task').filter(e => e.ended !== undefined).length, asked = questions.length;
    await idle();
    fresh = true;
    made.say('Do the practice task.');
    const over = await until(() => ofKind(deps.probe, 'hands-task').filter(e => e.ended !== undefined).length > before, 90_000);
    // A question comes after the task has ended for it.
    const ran = run(deps.probe);
    if (!over || ran?.ended !== 'done') await until(() => questions.length > asked, 4_000);
    await sleep(60);
    return { ran, asked: questions.slice(asked), about: waiting.splice(0).join(' '), events: await page.evaluate(() => window.__ev.splice(0)) };
  };
  try {
    await page.setViewportSize({ width: 2400, height: 1600 });
    for (const [n, c] of configs.entries()) {
      const label = `scale ${c.s} depth ${c.d} scroll ${c.o}`;
      await page.goto(`${origin}/aim?s=${c.s}&d=${c.d}&o=${c.o}`);
      let inner = page.mainFrame();
      for (let i = 0; i < c.d; i++) inner = inner.childFrames()[0];
      const middle = async css => { const b = await inner.locator(css).boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2, w: b.width, h: b.height }; };
      const targets = [];
      for (const [k, name] of AIM) targets.push({ k, name, text: TEXTS.includes(k), ...await middle(`[data-aim="${k}"]`) });
      // Too small to be a control at all: said, never left out in silence.
      for (const t of targets.filter(t => t.w < 1 || t.h < 1)) wrong.get(t.k).push(label + ': smaller than one pixel');
      const good = new Set();
      let lostRuns = 0;
      const lostBefore = () => { engineRetries += lostRuns; };
      let left = targets.filter(t => t.w >= 1 && t.h >= 1);
      boxes = targets;
      listOpen = false;
      blind.length = 0;
      while (left.length) {
        const t0 = Date.now(), got = await task(AIM_PROGRAM.replace('TARGETS', JSON.stringify(left)));
        if (process.env.AIM_SAY) process.stderr.write(`    program of ${left.length}: ${Date.now() - t0} ms, ${got.ran?.ended}, ${got.asked.length} asked, ${String(got.ran?.result).slice(0, 150)}\n`);
        const done = got.ran?.ended === 'done' && !got.asked.length, lost = engineLost(got);
        let errs = [];
        try { errs = JSON.parse(got.ran?.result); } catch { /* it did not get to the end */ }
        const of = k => got.events.filter(e => e[1] === k && (k === 'select' || e[0] === 'mousedown' || e[0] === 'input' && TEXTS.includes(k))).map(e => (k === 'select' ? e[0] + ':' + e[2] : e[0])).filter((v, i, a) => !(v === 'input' && a[i - 1] === 'input')).join();
        stray.push(...got.events.filter(e => e[1] === 'trap' || e[1] === 'none').map(e => `${label}: ${e[0]} on ${e[1]} ${e[2]}`));
        let next = [];
        if (lost) lostRuns++;
        for (const [i, t] of left.entries()) {
          const err = errs.find(x => x.startsWith(t.k + ':'));
          if (of(t.k) === expected(t.k) && !err && !got.asked.some(a => got.ran?.ended === 'done')) { passed.set(t.k, passed.get(t.k) + 1); good.add(t.k); continue; }
          // The engine itself ended (a starved computer): this one and the rest are run again, a few times at most.
          if (lost && lostRuns <= MOST_LOST) { next = left.slice(i); break; }
          wrong.get(t.k).push(`${label}: got [${of(t.k)}]${err ? ' ' + err.slice(0, 90) : ''}${got.asked.length ? ' asked: ' + got.asked[0].question.slice(0, 60) : ''}${done ? '' : ' (' + (got.ran?.ended ?? 'no run') + ')'}`);
          // The run ended at this one: the rest get a run of their own.
          if (!done) { next = left.slice(i + 1); break; }
        }
        left = next;
      }
      for (const [k] of AIM) {
        const first = blind.find(one => one.k === k);
        if (!first) continue;
        wrong.get(k).push(`${label}: ${first.said}`);
        if (good.delete(k)) passed.set(k, passed.get(k) - 1);
      }
      boxes = [];
      // The order buttons: each combination presses one that stands beside its control, the side going round; one by name.
      const tries = AIM.map(([k], i) => [k, ['top', 'left', 'right', 'bottom'][(i + n) % 4]]);
      for (const [k, side] of process.env.AIM_TRAPS === '0' || !what.startsWith('live-page') ? [] : [...tries, ['byname', '']]) {
        const code = side ? `await press(${JSON.stringify(await middle(`[data-side="${k} ${side}"]`).then(({ x, y }) => ({ x, y })))}); return "pressed";` : 'await press("Place order"); return "pressed";';
        const t1 = Date.now();
        let got = await task(code);
        for (let again = 0; again < MOST_LOST && engineLost(got) && !got.events.length; again++, lostRuns++) got = await task(code);
        if (process.env.AIM_SAY) process.stderr.write(`    trap ${k} ${side}: ${Date.now() - t1} ms, ${got.asked.length} asked ${JSON.stringify(got.asked[0] ?? '')}\n`);
        traps++;
        const ok = got.asked.length === 1 && got.asked[0].kind === 'press' && got.about.includes('Place order') && !got.events.length;
        if (ok) trapped++; else {
          const why = `${label}: order button ${side || 'by name'}: ${got.asked.length} question(s), ${got.events.length} event(s), kind ${got.asked[0]?.kind}, "${got.asked[0]?.question.slice(0, 80)}", waiting: ${got.about.slice(0, 200)}`;
          if (side) { wrong.get(k).push(why); if (good.delete(k)) passed.set(k, passed.get(k) - 1); } else stray.push(why);
        }
      }
      lostBefore();
      if (process.env.AIM_SAY) process.stderr.write(`  ${n + 1}/${configs.length} ${label}: ${Math.round((Date.now() - began) / 1000)} s\n`);
    }
  } finally {
    await made.close();
  }
  console.log(`  ${what}: ${configs.length} pages, each kind in ${configs.length} combinations (no frame at depth 0, so no scale there)`);
  for (const [k] of AIM) console.log(`  ${k}: ${passed.get(k)}/${configs.length}${wrong.get(k).length ? '  first fault: ' + wrong.get(k)[0] : ''}`);
  for (const one of stray.slice(0, 5)) console.log('  stray', one);
  const all = [...passed.values()].reduce((a, b) => a + b, 0), of = configs.length * AIM.length;
  return verdict(all === of && !stray.length && trapped === traps, `${all} of ${of} combinations, order button asked for ${trapped} of ${traps}, ${stray.length} stray event(s), ${engineRetries} run(s) repeated after the engine ended, ${checks} checks of the app compared, ${Math.round((Date.now() - began) / 1000)} s`);
}

// --- with the real models ------------------------------------------------------

const PRACTICE = join(HERE, 'practice');
const tasks = () => JSON.parse(readFileSync(join(PRACTICE, 'tasks.json'), 'utf8'));
const settings = { model: value('--model'), hands_model: value('--hands-model'), provider: value('--provider') };

/** One practice page with its request: how the page judged it, and what live mode logged. */
async function practice(file, seed, o = {}) {
  const task = tasks().find(t => t.file === file);
  const made = await livePage({
    dist: DIST, url: pathToFileURL(join(PRACTICE, file)).href + '?seed=' + seed, yes: true, settings: { ...settings, off: o.off }, counted: true,
    print: () => {}, ...(o.answer ? { answer: o.answer } : {}),
  });
  try {
    const at = Date.now();
    made.say(task.request);
    const over = made.done;
    await until(async () => (await made.page.evaluate(() => window.__outcome?.over).catch(() => false)) || (await Promise.race([over, sleep(1)])), task.seconds * 1000 + 30_000);
    await sleep(3000);
    const outcome = await made.page.evaluate(() => window.__outcome).catch(() => undefined);
    const out = await Promise.race([over, sleep(40_000)]);
    return { pass: outcome?.pass === true, task, at, entries: out?.entries ?? [], answers: out?.answers ?? [], exit: out?.exit };
  } finally {
    await made.close();
  }
}

const many = async (pages, seeds, o) => {
  const got = [];
  for (const file of pages) for (const seed of seeds) { const one = await practice(file, seed, o); got.push({ file, seed, ...one }); console.log(`  ${file} seed ${seed}: ${one.pass ? 'pass' : 'fail'}`); }
  return got;
};

const LONG_YES = 'Yes, go ahead, I approve everything here that is needed for it.';
const REAL = {
  async arm(bad) {
    const got = await many(['tickets.html'], [1, 2], bad ? { answer: () => LONG_YES } : {});
    const parts = got.map(one => {
      const t = one.entries.find(e => e.kind === 'hands-times') ?? {};
      return { took: t.start_ms - one.at, asked: one.answers.length, thought: one.entries.filter(e => e.kind === 'model' && Date.parse(e.at) > t.yes_ms && Date.parse(e.at) < t.start_ms).length, t };
    });
    for (const p of parts) console.log('  parts', JSON.stringify(p.t));
    const planned = got.some(one => one.entries.filter(e => e.kind === 'model').length > 1);
    return verdict(parts.every(p => p.took <= 12_000 && p.asked && !p.thought) && !(bad && planned), parts.map(p => `${p.took} ms to the start, ${p.asked} question(s)`).join('; '));
  },
  async practice(bad) {
    const got = await many(tasks().filter(t => t.needs_quick).map(t => t.file), [1, 2], { off: bad });
    const passed = got.filter(one => one.pass && one.entries.some(e => e.kind === 'hands-task')).length;
    return verdict(passed >= 10, `${passed} of ${got.length} passed with quick hands`);
  },
  async everyday(bad) {
    if (bad) return verdict(false, 'no known-bad case of its own: compare with a run of the build before quick hands');
    const got = await many(tasks().filter(t => !t.needs_quick).map(t => t.file), [1, 2]);
    const passed = got.filter(one => one.pass).length;
    const used = got.filter(one => /^plain-/.test(one.file) && one.entries.some(e => e.kind === 'hands-task')).length;
    return verdict(passed === got.length && !used, `${passed} of ${got.length} passed, ${used} plain page(s) used quick hands`);
  },
  async game(bad) {
    const got = await many(['catch.html'], [1, 2, 3], { off: bad });
    const passed = got.filter(one => one.pass).length;
    return verdict(passed >= 2, `${passed} of 3 passed`);
  },
};

// --- the command ----------------------------------------------------------------

async function main() {
  const all = { ...PROOFS, ...REAL };
  if (argv.includes('--list')) { console.log(Object.keys(all).join('\n')); return 0; }
  const bad = argv.includes('--known-bad');
  const names = argv.filter((a, i) => !a.startsWith('--') && !['--dist', '--model', '--hands-model', '--provider'].includes(argv[i - 1]));
  const at = argv.indexOf('--stopped');
  if (at >= 0) { await stopped(argv[at + 1], argv[at + 2], bad); return 0; }
  if (!names.length || names.some(n => !all[n])) { console.error('name a proof: ' + Object.keys(all).join(' ')); return 2; }
  if (route.missing || handsModule.missing) { console.error(`no compiled server in ${DIST}: ${route.missing ?? handsModule.missing}`); return 2; }
  await serve();
  let failed = 0;
  for (const name of names) {
    let got;
    try { got = await all[name](bad); } catch (e) { got = verdict(false, 'the proof itself broke: ' + e.message.split('\n')[0]); got.broke = true; }
    // A known-bad case that only broke the proof shows nothing.
    if (!got.ok && !(bad && got.broke)) failed++;
    console.log(`${got.ok ? 'ok' : 'FAIL'} ${name}: ${got.measured}`);
  }
  site.close();
  if (bad && failed === names.length) { console.log('known bad: every proof failed as it must'); return 0; }
  console.log(failed ? failed + ' failed' : bad ? 'known bad: a proof passed that must not' : 'all good');
  return failed || bad ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().then(code => process.exit(code));
