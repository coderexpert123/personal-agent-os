/**
 * Pictures on a floating note (operator, 27 Dec 2026: "whenever it needs to show a flow chart ... whenever it needs to draw, it
 * should be able to draw on the screen"). The planner says what is in a chart and the server lays it out: a model's coordinates
 * are never trusted. A model's own drawing is parsed and written anew from a list of what is allowed; nothing is cleaned by
 * deleting from the text. Pure: no network, no files.
 */
export interface LivePicture { svg: string; ratio: number; words: string }

export const LIVE_SVG_MOST = 60_000;
export const LIVE_SVG_MODEL_MOST = 12_000;
const WIDTH = 360;
const CYAN = '#5CE1FF';
const VIOLET = '#A78BFA';
const INK = '#EAF6FF';
const DARK = '#0B1220';

// --- Reading XML, strictly ------------------------------------------------------------------

interface Node { name: string; attrs: Array<[string, string]>; kids: Array<Node | string> }

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** null when an entity is none we know: then the markup is broken. */
function decode(text: string): string | null {
  let bad = false;
  const out = text.replace(/&([^;&<]{0,10});?/g, (all, name: string) => {
    if (!all.endsWith(';')) { bad = true; return ''; }
    if (Object.hasOwn(ENTITIES, name)) return ENTITIES[name];
    const number = /^#(?:x([0-9a-fA-F]{1,6})|(\d{1,7}))$/.exec(name);
    const code = number ? parseInt(number[1] ?? number[2], number[1] ? 16 : 10) : -1;
    if (code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) { bad = true; return ''; }
    return String.fromCodePoint(code);
  });
  return bad ? null : out;
}

const OPEN = /<([A-Za-z_][\w.:-]*)((?:\s+[^\s=/<>"']+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
const ATTR = /([^\s=/<>"']+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g;
const CLOSE = /<\/([A-Za-z_][\w.:-]*)\s*>/y;

/** The one element the text is, with all inside it; null for anything broken, and for a document type. */
function parseXml(text: string): Node | null {
  const top: Node = { name: '', attrs: [], kids: [] };
  const stack: Node[] = [top];
  let count = 0;
  let at = 0;
  const skip = (end: string): boolean => {
    const found = text.indexOf(end, at + 2);
    at = found + end.length;
    return found >= 0;
  };
  while (at < text.length) {
    const here = stack[stack.length - 1];
    if (text[at] !== '<') {
      const next = text.indexOf('<', at);
      const words = decode(text.slice(at, next < 0 ? text.length : next));
      if (words === null) return null;
      here.kids.push(words);
      at = next < 0 ? text.length : next;
      continue;
    }
    if (text.startsWith('<!--', at)) { if (!skip('-->')) return null; continue; }
    if (text.startsWith('<![CDATA[', at)) { if (!skip(']]>')) return null; continue; }
    if (text.startsWith('<?', at)) { if (!skip('?>')) return null; continue; }
    CLOSE.lastIndex = at;
    const close = CLOSE.exec(text);
    if (close) {
      if (stack.length === 1 || close[1] !== here.name) return null;
      stack.pop();
      at = CLOSE.lastIndex;
      continue;
    }
    OPEN.lastIndex = at;
    const open = OPEN.exec(text);
    if (!open || stack.length > 40 || ++count > 3_000) return null;
    const node: Node = { name: open[1], attrs: [], kids: [] };
    for (const [, name, double, single] of open[2].matchAll(ATTR)) {
      const value = decode(double ?? single);
      if (value === null || node.attrs.some(([other]) => other === name)) return null;
      node.attrs.push([name, value]);
    }
    here.kids.push(node);
    if (open[3] !== '/') stack.push(node);
    at = OPEN.lastIndex;
  }
  const roots = top.kids.filter((kid) => typeof kid !== 'string');
  if (stack.length !== 1 || roots.length !== 1 || top.kids.some((kid) => typeof kid === 'string' && kid.trim() !== '')) return null;
  return roots[0] as Node;
}

// --- What is allowed ------------------------------------------------------------------------

const ELEMENTS = new Set(['svg', 'g', 'defs', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'title', 'desc',
  'linearGradient', 'radialGradient', 'stop', 'marker', 'clipPath', 'mask', 'symbol', 'filter', 'feGaussianBlur', 'feDropShadow', 'feMerge', 'feMergeNode',
  'feOffset', 'feFlood', 'feComposite', 'feColorMatrix']);
/** Presentation: also what a style attribute may set. */
const LOOKS = ['fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset',
  'stroke-opacity', 'opacity', 'font-size', 'font-family', 'font-weight', 'font-style', 'text-anchor', 'dominant-baseline', 'letter-spacing', 'paint-order',
  'stop-color', 'stop-opacity', 'marker-start', 'marker-mid', 'marker-end', 'clip-path', 'mask', 'filter', 'flood-color', 'flood-opacity', 'vector-effect'];
const ATTRIBUTES = new Set([...LOOKS, 'id', 'class', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'width', 'height', 'viewBox',
  'preserveAspectRatio', 'transform', 'offset', 'gradientUnits', 'gradientTransform', 'fx', 'fy', 'markerWidth', 'markerHeight', 'markerUnits', 'refX', 'refY',
  'orient', 'clipPathUnits', 'maskUnits', 'filterUnits', 'stdDeviation', 'dx', 'dy', 'in', 'in2', 'result', 'mode', 'operator', 'type', 'values', 'pathLength',
  'textLength', 'lengthAdjust']);
const STYLES = new Set(LOOKS);

/** A value may point inside the document and nowhere else. A backslash would let CSS spell "url" another way. */
function safeValue(value: string): boolean {
  const rest = value.replace(/url\(\s*#[A-Za-z0-9_-]+\s*\)/g, '');
  return !/url\s*\(|\/\/|\\|@|javascript:|data:|https?:|expression|image-set|[\x00-\x08\x0b\x0c\x0e-\x1f<>]/i.test(rest);
}

/** A size no drawing needs would only stall whatever paints it: a blur over everything, a line wider than the world. */
const SIZES = new Set(['stroke-width', 'font-size', 'r', 'rx', 'ry', 'width', 'height', 'markerWidth', 'markerHeight', 'stdDeviation', 'dx', 'dy', 'letter-spacing']);
function sane(name: string, value: string): boolean {
  if (!SIZES.has(name)) return true;
  const most = name === 'stdDeviation' ? 30 : 100_000;
  return value.split(/[\s,]+/).every((one) => !(Math.abs(parseFloat(one)) > most));
}

/**
 * How a picture comes on (operator, 27 Dec 2026: "that sci-fi kind of things"): lines draw themselves, boxes fade in in reading
 * order. It only ever starts from hidden, so without the animation the picture is complete.
 */
const MOTION = '<style>@media (prefers-reduced-motion: no-preference){.lp-d{stroke-dasharray:1 1;animation:lp-draw .6s ease both}.lp-f{animation:lp-in .35s ease both}'
  + Array.from({ length: 10 }, (_, i) => '.lp-t' + i + '{animation-delay:' + (i * 0.07).toFixed(2) + 's}').join('')
  + '@keyframes lp-draw{from{stroke-dashoffset:1}to{stroke-dashoffset:0}}@keyframes lp-in{from{opacity:0}to{opacity:1}}}</style>';

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function write(node: Node, filled: boolean, hide: (text: string) => string): string {
  const attrs = node.attrs.flatMap(([name, value]): string[] => {
    if (name === 'style') {
      const kept = value.split(';').map((one) => one.split(':')).filter((one) => one.length === 2 && STYLES.has(one[0].trim()) && safeValue(one[1]) && sane(one[0].trim(), one[1].trim())).map(([k, v]) => k.trim() + ':' + v.trim());
      return kept.length ? [' style="' + esc(kept.join(';')) + '"'] : [];
    }
    return ATTRIBUTES.has(name) && safeValue(value) && sane(name, value) ? [' ' + name + '="' + esc(value) + '"'] : [];
  });
  const painted = filled || node.attrs.some(([name, value]) => name === 'fill' || (name === 'style' && /(^|;)\s*fill\s*:/.test(value)));
  // Black letters, SVG's own default, cannot be read on the dark glass.
  if (node.name === 'text' && !painted) attrs.push(' fill="' + INK + '"');
  const kids = node.kids.map((kid) => (typeof kid === 'string' ? (/^(?:text|tspan|title|desc)$/.test(node.name) ? esc(hide(kid)) : '') : ELEMENTS.has(kid.name) ? write(kid, painted, hide) : '')).join('');
  return '<' + node.name + attrs.join('') + (kids ? '>' + kids + '</' + node.name + '>' : '/>');
}

const rawText = (node: Node): string => node.kids.map((kid) => (typeof kid === 'string' ? kid : rawText(kid))).join(' ');
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
/** A description has a line for each box, bar or row, and is read so in a kept note. */
const byLine = (text: string): string => text.split(/[\r\n]+/).map(oneLine).filter((line) => line !== '').join('\n');
function found(node: Node, name: string): string[] {
  return node.name === name ? [rawText(node)] : node.kids.flatMap((kid) => (typeof kid === 'string' ? [] : found(kid, name)));
}

/** A drawing made safe: written anew from what is allowed. null when it is broken, has no viewBox or is too long. */
export function cleanSvg(raw: unknown, most = LIVE_SVG_MOST, hide: (text: string) => string = (text) => text): LivePicture | null {
  if (typeof raw !== 'string' || raw.length > most) return null;
  const root = parseXml(raw.trim());
  if (!root || root.name !== 'svg') return null;
  const box = (root.attrs.find(([name]) => name === 'viewBox')?.[1] ?? '').trim().split(/[\s,]+/).map(Number);
  if (box.length !== 4 || !box.every((n) => Math.abs(n) <= 100_000) || box[2] <= 0 || box[3] <= 0) return null;
  // The app gives the note this shape: a ratio of 0 or without end is none.
  const ratio = Math.round((box[2] / box[3]) * 1000) / 1000;
  // The app takes 0.05 to 20 (LivePanels.java) and shows anything else as a square. A little past it is still drawn, fitted into 0.05.
  if (!(ratio >= 0.04 && ratio <= 20)) return null;
  const inner = root.kids.map((kid) => (typeof kid !== 'string' && ELEMENTS.has(kid.name) ? write(kid, root.attrs.some(([name]) => name === 'fill'), hide) : '')).join('');
  // The server's own frame: no width or height, so that it takes the note's.
  const own = root.attrs.filter(([name, value]) => (name === 'fill' || name === 'stroke' || name.startsWith('font-')) && safeValue(value) && sane(name, value)).map(([name, value]) => ' ' + name + '="' + esc(value) + '"').join('');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + box.join(' ') + '"' + (own.includes('font-family') ? '' : ' font-family="sans-serif"') + own + '>' + MOTION + inner + '</svg>';
  if (svg.length > LIVE_SVG_MOST) return null;
  const words = byLine(found(root, 'desc').join('\n')) || found(root, 'text').map(oneLine).filter((one) => one !== '').join(', ');
  return { svg, ratio: Math.max(0.05, ratio), words: hide(words) };
}

// --- Words in boxes -------------------------------------------------------------------------

const clusters = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const split = (text: string): string[] => [...clusters.segment(text)].map((one) => one.segment);

/** How wide a cluster is, in font sizes; a guess on the generous side, for a font nobody here sees. */
function wide(cluster: string): number {
  if (/^[ .,:;'!|il1()]$/.test(cluster)) return 0.35;
  if (/^[MWmw@%]$/.test(cluster)) return 0.9;
  if (/^[\x21-\x7e]$/.test(cluster)) return /[A-Z]/.test(cluster) ? 0.68 : 0.56;
  // Indic clusters carry their signs beside the letter; Chinese and pictures are square.
  return /[\u0900-\u0dff]/.test(cluster) ? Math.min(1.6, 0.7 * (1 + (cluster.match(/\p{Mc}|\p{Lo}/gu)?.length ?? 1) - 1) + 0.1) : 1;
}
export const textWidth = (text: string, size: number): number => split(text).reduce((sum, one) => sum + wide(one), 0) * size;

/** Lines no wider than the room, broken at spaces; a word longer than a line is cut between clusters, never inside one. */
export function wrap(text: string, room: number, size: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter((one) => one !== '')) {
    const joined = line ? line + ' ' + word : word;
    if (textWidth(joined, size) <= room) { line = joined; continue; }
    if (line) lines.push(line);
    line = '';
    for (const cluster of split(word)) {
      if (line && textWidth(line + cluster, size) > room) { lines.push(line); line = ''; }
      line += cluster;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

const words = (value: unknown, most: number): string => {
  const flat = typeof value === 'string' || typeof value === 'number' ? String(value).replace(/[\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim() : '';
  const all = split(flat);
  return all.length <= most ? flat : all.slice(0, most - 1).join('').trimEnd() + '…';
};
const r = (n: number): number => Math.round(n * 10) / 10;

function lettering(lines: string[], x: number, top: number, size: number, more = ''): string {
  const step = size * 1.25;
  return '<text font-size="' + size + '" fill="' + INK + '"' + more + '>' + lines.map((line, i) => '<tspan x="' + r(x) + '" y="' + r(top + size + i * step) + '">' + esc(line) + '</tspan>').join('') + '</text>';
}
const tall = (lines: number, size: number): number => size * 1.25 * lines;

/**
 * One cheap glow for every line of a picture. Measured on the drawing, not on the line: a filter sized by a straight line's own
 * box has no width, and the line is then not drawn at all.
 */
const glow = (height: number): string => '<defs><filter id="lp-glow" filterUnits="userSpaceOnUse" x="-8" y="-8" width="' + (WIDTH + 16) + '" height="' + (height + 16) + '"><feDropShadow dx="0" dy="0" stdDeviation="2" flood-color="' + CYAN + '" flood-opacity="0.55"/></filter></defs>';

/** The server's own drawing goes through the same door as a model's. */
function framed(height: number, body: string, told: string): LivePicture | null {
  return cleanSvg('<svg viewBox="0 0 ' + WIDTH + ' ' + Math.ceil(height) + '"><desc>' + esc(told) + '</desc>' + glow(Math.ceil(height)) + body + '</svg>');
}

// --- A flow -----------------------------------------------------------------------------------

export interface FlowBox { id: string; kind: string; x: number; y: number; w: number; h: number; lines: string[]; size: number; row: number }
export interface FlowArrow { from: string; to: string; text: string; points: Array<[number, number]> }
export interface FlowLayout { width: number; height: number; boxes: FlowBox[]; arrows: FlowArrow[] }

const PER_ROW = 3;

/**
 * Top to bottom in layers. A line leaves a box at its foot, runs in the gap under the row on a track of its own, and ends at
 * the head of its box; one that goes further than the next row, or back up, goes round at the side. So no line crosses a box.
 */
export function flowLayout(raw: unknown): FlowLayout | null {
  const flow = raw as { nodes?: unknown; links?: unknown } | null | undefined;
  const nodes: Array<{ id: string; text: string; kind: string }> = [];
  for (const one of Array.isArray(flow?.nodes) ? flow.nodes : []) {
    const node = one as { id?: unknown; text?: unknown; kind?: unknown } | null;
    const id = words(node?.id, 40);
    const text = words(node?.text, 80);
    if (id && text && !nodes.some((other) => other.id === id)) nodes.push({ id, text, kind: ['start', 'choice', 'end'].includes(String(node?.kind)) ? String(node?.kind) : 'step' });
    if (nodes.length === 16) break;
  }
  if (nodes.length === 0) return null;
  const at = new Map(nodes.map((node, i) => [node.id, i]));
  const links: Array<{ a: number; b: number; text: string; back?: boolean }> = [];
  for (const one of Array.isArray(flow?.links) ? flow.links : []) {
    const link = one as { from?: unknown; to?: unknown; text?: unknown } | null;
    const a = at.get(words(link?.from, 40));
    const b = at.get(words(link?.to, 40));
    if (a !== undefined && b !== undefined && !links.some((other) => other.a === a && other.b === b)) links.push({ a, b, text: words(link?.text, 24) });
    if (links.length === 32) break;
  }
  // A line to something already on the way here is a loop: it does not push its end further down.
  const state = nodes.map(() => 0);
  const order: number[] = [];
  const visit = (i: number): void => {
    state[i] = 1;
    for (const link of links) {
      if (link.a !== i) continue;
      if (state[link.b] === 1) link.back = true;
      else if (state[link.b] === 0) visit(link.b);
    }
    state[i] = 2;
    order.unshift(i);
  };
  const first = nodes.map((_, i) => i).sort((a, b) => Number(nodes[b].kind === 'start') - Number(nodes[a].kind === 'start') || Number(links.some((l) => l.b === a)) - Number(links.some((l) => l.b === b)) || a - b);
  for (const i of first) if (state[i] === 0) visit(i);
  const layer = nodes.map(() => 0);
  for (const i of order) for (const link of links) if (link.a === i && !link.back) layer[link.b] = Math.max(layer[link.b], layer[i] + 1);
  const rows: number[][] = [];
  for (let level = 0; level <= Math.max(...layer); level++) {
    const above = rows.flat();
    const here = nodes.map((_, i) => i).filter((i) => layer[i] === level);
    const from = (i: number): number => {
      const seen = links.filter((l) => l.b === i && !l.back).map((l) => above.indexOf(l.a));
      return seen.length ? seen.reduce((x, y) => x + y, 0) / seen.length : above.length;
    };
    here.sort((a, b) => from(a) - from(b) || a - b);
    for (let i = 0; i < here.length; i += PER_ROW) rows.push(here.slice(i, i + PER_ROW));
  }
  const rowOf = new Map(rows.flatMap((row, i) => row.map((n): [number, number] => [n, i])));
  const next = (link: { a: number; b: number }): boolean => rowOf.get(link.b) === rowOf.get(link.a)! + 1;
  const round = links.filter((link) => !next(link));
  const lefts = round.filter((link) => rowOf.get(link.b)! <= rowOf.get(link.a)!);
  const rights = round.filter((link) => !lefts.includes(link));
  const margin = (count: number): number => (count ? Math.min(56, 14 + 8 * count) : 8);
  const [left, right] = [margin(lefts.length), margin(rights.length)];
  const room = WIDTH - left - right;
  const boxes: FlowBox[] = new Array(nodes.length);
  const sized = rows.map((row, at2) => {
    const gap = 10;
    const w = Math.min(230, (room - gap * (row.length - 1)) / row.length);
    const size = w < 130 ? 12.5 : 14;
    let x = left + (room - (w * row.length + gap * (row.length - 1))) / 2;
    return row.map((i) => {
      const inset = nodes[i].kind === 'choice' ? 34 : 16;
      const lines = wrap(nodes[i].text, w - inset, size);
      const box = { id: nodes[i].id, kind: nodes[i].kind, x: r(x), y: 0, w: r(w), h: r(tall(lines.length, size) + 18), lines, size, row: at2 };
      boxes[i] = box;
      x += w + gap;
      return box;
    });
  });
  // Where each line leaves and arrives along the box, so that two never share a place.
  const share = (i: number, end: 'a' | 'b', link: object): number => {
    const all = links.filter((l) => l[end] === i);
    return r(boxes[i].x + (boxes[i].w * (all.indexOf(link as (typeof links)[number]) + 1)) / (all.length + 1) + (end === 'b' ? 3 : -3));
  };
  // A gap holds one track for each line that turns in it.
  const tracks: Array<Array<{ link: object; end: 'out' | 'in' }>> = rows.map(() => []);
  tracks.push([]);
  for (const link of links) {
    // gap g lies above row g.
    tracks[rowOf.get(link.a)! + 1].push({ link, end: 'out' });
    if (!next(link)) tracks[rowOf.get(link.b)!].push({ link, end: 'in' });
  }
  const trackY = new Map<string, number>();
  const id = (link: object, end: string): string => links.indexOf(link as (typeof links)[number]) + end;
  let y = 6;
  for (let g = 0; g <= rows.length; g++) {
    let inside = y + (g === 0 ? 0 : 6);
    for (const track of tracks[g]) {
      const labelled = track.end === 'out' && (track.link as (typeof links)[number]).text !== '';
      inside += labelled ? 18 : 8;
      trackY.set(id(track.link, track.end), inside);
    }
    y = Math.max(inside + 14, y + (g === 0 || g === rows.length ? 0 : 24));
    if (g < rows.length) {
      for (const box of sized[g]) box.y = r(y);
      y += Math.max(...sized[g].map((box) => box.h));
    }
  }
  const arrows = links.map((link): FlowArrow => {
    const [a, b] = [boxes[link.a], boxes[link.b]];
    const sx = share(link.a, 'a', link);
    const tx = share(link.b, 'b', link);
    const out = r(trackY.get(id(link, 'out'))!);
    const points: Array<[number, number]> = [[sx, r(a.y + a.h)], [sx, out]];
    if (next(link)) points.push([tx, out]);
    else {
      const side = lefts.includes(link) ? lefts : rights;
      const lane = ((side === lefts ? left : right) - 12) / Math.max(1, side.length);
      const x = r(side === lefts ? left - 6 - lane * side.indexOf(link) : WIDTH - right + 6 + lane * side.indexOf(link));
      const into = r(trackY.get(id(link, 'in'))!);
      points.push([x, out], [x, into], [tx, into]);
    }
    points.push([tx, b.y]);
    return { from: a.id, to: b.id, text: link.text, points };
  });
  return { width: WIDTH, height: Math.ceil(y), boxes, arrows };
}

function shape(box: FlowBox, i: number): string {
  const look = ' class="lp-f lp-t' + Math.min(9, i) + '" fill="#10203A" fill-opacity="0.82" stroke="' + (box.kind === 'choice' || box.kind === 'end' ? VIOLET : CYAN) + '" stroke-width="1.5"';
  if (box.kind === 'choice') {
    const [x, y, w, h] = [box.x, box.y, box.w, box.h];
    return '<polygon' + look + ' points="' + [[x, y + h / 2], [x + 16, y], [x + w - 16, y], [x + w, y + h / 2], [x + w - 16, y + h], [x + 16, y + h]].map(([a, b]) => r(a) + ',' + r(b)).join(' ') + '"/>';
  }
  return '<rect' + look + ' x="' + box.x + '" y="' + box.y + '" width="' + box.w + '" height="' + box.h + '" rx="' + (box.kind === 'step' ? 8 : Math.min(20, box.h / 2)) + '"/>';
}

function flowSvg(raw: unknown): LivePicture | null {
  const layout = flowLayout(raw);
  if (!layout) return null;
  const lines = layout.arrows.map((arrow, i) => {
    const [x, y] = arrow.points[arrow.points.length - 1];
    const delay = ' lp-t' + Math.min(9, i);
    return '<path class="lp-d' + delay + '" pathLength="1" fill="none" stroke="' + (i % 2 ? VIOLET : CYAN) + '" stroke-width="1.6" filter="url(#lp-glow)" d="M'
      + arrow.points.map(([a, b]) => a + ' ' + b).join(' L') + '"/><polygon class="lp-f' + delay + '" fill="' + (i % 2 ? VIOLET : CYAN) + '" points="' + [x, y].join(',') + ' ' + r(x - 4) + ',' + r(y - 7) + ' ' + r(x + 4) + ',' + r(y - 7) + '"/>';
  }).join('');
  const boxes = layout.boxes.map((box, i) => {
    const top = box.y + (box.h - tall(box.lines.length, box.size)) / 2 - 1;
    return shape(box, i) + lettering(box.lines, box.x + box.w / 2, top, box.size, ' class="lp-f lp-t' + Math.min(9, i) + '" text-anchor="middle"');
  }).join('');
  // Link words last, with a dark rim, so that a line behind them does not cross them out.
  const said = layout.arrows.filter((arrow) => arrow.text !== '').map((arrow) => {
    const [sx, y] = arrow.points[1];
    const to = arrow.points[2][0];
    const width = textWidth(arrow.text, 12);
    const x = to >= sx ? Math.min(sx + 4, WIDTH - width - 2) : Math.max(sx - 4 - width, 2);
    return '<text font-size="12" fill="' + INK + '" stroke="' + DARK + '" stroke-width="3" paint-order="stroke" x="' + r(x) + '" y="' + r(y - 4) + '">' + esc(arrow.text) + '</text>';
  }).join('');
  const name = (boxId: string): string => layout.boxes.find((box) => box.id === boxId)!.lines.join(' ');
  const told = [...layout.boxes.map((box) => '- ' + box.lines.join(' ')), ...layout.arrows.map((a) => name(a.from) + ' -> ' + name(a.to) + (a.text ? ' (' + a.text + ')' : ''))].join('\n');
  return framed(layout.height, lines + boxes + said, told);
}

// --- Bars -------------------------------------------------------------------------------------

function barsSvg(raw: unknown): LivePicture | null {
  const bars = raw as { unit?: unknown; rows?: unknown } | null | undefined;
  const unit = words(bars?.unit, 12);
  const rows = (Array.isArray(bars?.rows) ? bars.rows : []).flatMap((one): Array<{ label: string; value: number }> => {
    const row = one as { label?: unknown; value?: unknown } | null;
    // "₹1,200" or "Rs 900" is still that amount: a chart with rows missing says something untrue.
    const value = typeof row?.value === 'string' ? Number(row.value.replace(/,|[₹$€£%]|^\s*(?:rs\.?|inr|usd)\s*/gi, '').trim()) : row?.value;
    const label = words(row?.label, 60);
    return label && typeof value === 'number' && Number.isFinite(value) && String(row?.value).trim() !== '' ? [{ label, value }] : [];
  }).slice(0, 10);
  if (rows.length === 0) return null;
  const shown = rows.map((row) => String(Math.round(row.value * 100) / 100) + (unit ? ' ' + unit : ''));
  const numbers = Math.max(...shown.map((text) => textWidth(text, 13))) + 8;
  const most = Math.max(...rows.map((row) => Math.abs(row.value))) || 1;
  let y = 4;
  const body = rows.map((row, i) => {
    const label = wrap(row.label, WIDTH - 16, 14);
    const top = y;
    const bar = top + tall(label.length, 14) + 3;
    const length = Math.max(2, ((WIDTH - 16 - numbers) * Math.abs(row.value)) / most);
    y = bar + 22;
    return lettering(label, 8, top, 14, ' class="lp-f lp-t' + i + '"')
      + '<line class="lp-d lp-t' + i + '" pathLength="1" x1="8" y1="' + r(bar + 7) + '" x2="' + r(8 + length) + '" y2="' + r(bar + 7.01) + '" stroke="' + (i % 2 ? VIOLET : CYAN) + '" stroke-width="12"/>'
      + '<text class="lp-f lp-t' + i + '" font-size="13" fill="' + INK + '" x="' + r(14 + length) + '" y="' + r(bar + 12) + '">' + esc(shown[i]) + '</text>';
  }).join('');
  return framed(y, body, rows.map((row, i) => '- ' + row.label + ': ' + shown[i]).join('\n'));
}

// --- A table ----------------------------------------------------------------------------------

/** Narrower than this a column is not read on a phone. */
const COLUMN_LEAST = 62;

export function tableLayout(raw: unknown): { head: string[]; rows: string[][]; widths?: number[] } | null {
  const table = raw as { head?: unknown; rows?: unknown } | null | undefined;
  const head = (Array.isArray(table?.head) ? table.head : []).slice(0, 5).map((cell) => words(cell, 40));
  const rows = (Array.isArray(table?.rows) ? table.rows : []).filter(Array.isArray).slice(0, 12).map((row: unknown[]) => row.slice(0, 5).map((cell) => words(cell, 120)));
  const columns = Math.max(head.length, ...rows.map((row) => row.length), 0);
  if (rows.length === 0 || columns === 0) return null;
  const cells = [head, ...rows];
  // What a column needs: its longest word, and more the more it says.
  const need = Array.from({ length: columns }, (_, c) => Math.max(COLUMN_LEAST, ...cells.map((row) => Math.max(0, ...(row[c] ?? '').split(' ').map((word) => textWidth(word, 12.5))) + 10)));
  const want = Array.from({ length: columns }, (_, c) => Math.max(need[c], Math.min(200, Math.max(...cells.map((row) => textWidth(row[c] ?? '', 12.5))) + 10)));
  const room = WIDTH - 8;
  const least = need.reduce((a, b) => a + b, 0);
  // Long cells in narrow columns make a tower of two words a line.
  const towers = columns > 3 && want.reduce((a, b) => a + b, 0) > room * 2;
  if (least > room || towers) return { head, rows };
  const extra = want.map((w, c) => w - need[c]);
  const all = extra.reduce((a, b) => a + b, 0);
  return { head, rows, widths: need.map((w, c) => w + (all ? ((room - least) * extra[c]) / all : (room - least) / columns)) };
}

function tableSvg(raw: unknown): LivePicture | null {
  const table = tableLayout(raw);
  if (!table) return null;
  const { head, rows, widths } = table;
  let y = 4;
  let body = '';
  const rule = (at: number, color: string, i: number): string => '<line class="lp-d lp-t' + Math.min(9, i) + '" pathLength="1" x1="4" y1="' + r(at) + '" x2="' + (WIDTH - 4) + '" y2="' + r(at + 0.01) + '" stroke="' + color + '" stroke-width="1"/>';
  if (widths) {
    [...(head.length ? [head] : []), ...rows].forEach((row, i) => {
      const titles = i === 0 && head.length > 0;
      const cells = widths.map((w, c) => wrap(row[c] ?? '', w - 10, 12.5));
      let x = 4;
      body += cells.map((lines, c) => {
        const made = lettering(lines, x + 5, y + 4, 12.5, ' class="lp-f lp-t' + Math.min(9, i) + '"' + (titles ? ' font-weight="bold"' : ''));
        x += widths[c];
        return titles ? made.replace('fill="' + INK + '"', 'fill="' + CYAN + '"') : made;
      }).join('');
      y += tall(Math.max(...cells.map((lines) => lines.length)), 12.5) + 12;
      body += rule(y - 2, titles ? CYAN : VIOLET, i);
    });
  } else {
    rows.forEach((row, i) => {
      row.forEach((cell, c) => {
        if (cell === '') return;
        const lines = wrap(c === 0 || !head[c] ? cell : head[c] + ': ' + cell, WIDTH - 20, c === 0 ? 14 : 13);
        body += lettering(lines, 10, y, c === 0 ? 14 : 13, ' class="lp-f lp-t' + Math.min(9, i) + '"' + (c === 0 ? ' font-weight="bold"' : ''));
        y += tall(lines.length, c === 0 ? 14 : 13) + 2;
      });
      y += 10;
      body += rule(y - 5, VIOLET, i);
    });
  }
  return framed(y + 2, body, [...(head.length ? [head] : []), ...rows].map((row) => row.join(' | ')).join('\n'));
}

/** Every string of a chart, before it is laid out. */
const hidden = (value: unknown, hide: (text: string) => string): unknown => (typeof value === 'string' ? hide(value)
  : Array.isArray(value) ? value.map((one) => hidden(one, hide))
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hidden(v, hide)])) : value);

/**
 * A secret split over two places of a chart: "ATM PIN" heads a column or a row and the digits stand in a cell of their own,
 * where hide() alone sees only a number.
 */
function paired(value: unknown, hide: (text: string) => string): unknown {
  const chart = value as { table?: { head?: unknown; rows?: unknown }; bars?: { rows?: unknown } };
  const told = (name: unknown, cell: unknown): boolean => {
    const [a, b] = [String(name ?? ''), String(cell ?? '')];
    return a !== '' && b !== '' && [' ', ': '].some((joint) => hide(a + joint + b) !== hide(a) + joint + hide(b));
  };
  const head = Array.isArray(chart.table?.head) ? chart.table.head : [];
  const table = chart.table && Array.isArray(chart.table.rows) ? {
    ...chart.table, rows: chart.table.rows.map((row: unknown) => (Array.isArray(row)
      ? row.map((cell, c) => (told(head[c], cell) || (c > 0 && told(row[0], cell)) ? '****' : cell)) : row)),
  } : chart.table;
  const bars = chart.bars && Array.isArray(chart.bars.rows) ? {
    ...chart.bars, rows: chart.bars.rows.filter((row: unknown) => !told((row as { label?: unknown } | null)?.label, (row as { value?: unknown } | null)?.value)),
  } : chart.bars;
  return { ...chart, table, bars };
}

/** The picture a panel asks for, in one of its four forms; null when none of them can be made. */
export function pictureOf(given: Record<string, unknown>, hide: (text: string) => string = (text) => text): LivePicture | null {
  try {
    const raw = hidden(paired({ flow: given.flow, bars: given.bars, table: given.table }, hide), hide) as Record<string, unknown>;
    return (raw.flow ? flowSvg(raw.flow) : null) ?? (raw.bars ? barsSvg(raw.bars) : null) ?? (raw.table ? tableSvg(raw.table) : null)
      ?? (given.svg ? cleanSvg(given.svg, LIVE_SVG_MODEL_MOST, hide) : null);
  } catch { return null; }
}

/** A kept picture, for the inbox card: the same drawing on a dark ground, on one line. */
export function onDark(svg: string): string {
  const box = /viewBox="([^"]*)"/.exec(svg)![1].split(' ').map(Number);
  return svg.replace('<svg ', () => '<svg width="100%" ').replace('>', () => '><rect x="' + box[0] + '" y="' + box[1] + '" width="' + box[2] + '" height="' + box[3] + '" fill="' + DARK + '"/>').replace(/[\r\n]+/g, ' ');
}
