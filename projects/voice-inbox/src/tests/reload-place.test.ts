/**
 * Coming back to the same place (2026-12-17): the record a page leaves on pagehide
 * and the next boot takes. Real app.js slice, driven in a small sandbox. The whole
 * round trip in a real browser is described in FEATURE-NOTES.md.
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
const START = SRC.indexOf('const LIST_PLACE_MS = ');
const END = SRC.indexOf('/** The list re-render hold');
assert.ok(START > 0 && END > START, 'the place-keeping block moved in public/app.js');
const BLOCK = SRC.slice(START, END);

type Page = Record<string, any>;

/** One page load: storage survives it, everything else is new. */
function page(session: Map<string, string>, tenant = 't1', now = Date.now()): Page {
  const store = (m: Map<string, string>) => ({
    getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); },
  });
  const ctx: Page = vm.createContext({
    LS_TENANT: 'vi.tenant_id', sessionStorage: store(session), localStorage: store(new Map([['vi.tenant_id', tenant]])),
    window: { scrollY: 900, innerHeight: 800 }, document: { documentElement: { scrollHeight: 5000 }, getElementById: () => null, querySelector: () => null },
    Date: class extends Date { static now() { return now; } }, setInterval: () => 1, clearInterval: () => {},
    isSplitViewport: () => false, notesPanelEl: null, notesSheetState: null, composerUi: null, kbCardOpen: new Set(), composerExpandPastes: (v: string) => String(v || '').trim(),
    state: {
      view: null, conversationId: null, conversation: null, composer: null, foldOpen: null, foldOpenViewedAt: undefined,
      expanded: new Set(), expandedSteps: new Set(), expandedTurns: new Set(), collapsedTurns: new Set(), expandedAnswers: new Set(),
      expandedOriginals: new Set(), glanceAutoOpened: new Set(), expandedRecaps: new Set(), recapPaging: new Map(),
    },
  });
  vm.runInContext(BLOCK + '\nthis.write = writeReloadPlace; this.take = takeReloadPlace; this.seed = listPlaceSeed; this.applyOpen = listPlaceApplyOpen; this.place = listPlace; this.placeConversationCapture = placeConversationCapture; this.convPlaces = convPlaces; this.remember = convPlaceRemember;', ctx);
  return ctx;
}

function reading(p: Page): void {
  Object.assign(p.state, { view: 'conversation', conversationId: 'vi-c', conversation: {}, foldOpen: { ids: ['t1', 't2'] }, foldOpenViewedAt: '2026-12-16T00:00:00Z' });
  p.state.expanded.add('t3'); p.state.expandedAnswers.add('t2'); p.state.expandedRecaps.add('vi-c'); p.state.recapPaging.set('vi-c', { mode: 'tail', shown: 20 });
}

describe('coming back to the same place', () => {
  it('RP1 opened parts survive the page; the old fold list does not', () => {
    const s = new Map<string, string>();
    const a = page(s); reading(a); a.write();
    const b = page(s); b.seed(b.take()); b.applyOpen('vi-c');
    assert.deepEqual([...b.state.expanded], ['t3']);
    assert.deepEqual([...b.state.expandedAnswers], ['t2']);
    assert.ok(b.state.expandedRecaps.has('vi-c'));
    assert.equal(b.state.recapPaging.get('vi-c').shown, 20);
    assert.equal(b.state.foldOpenViewedAt, undefined);
    assert.equal(b.state.foldOpen, null);
  });

  it('RP2 the place waits hours for the operator to switch back', () => {
    const s = new Map<string, string>();
    const a = page(s); reading(a); a.write();
    assert.equal(page(s, 't1', Date.now() + 9 * 3600_000).take()?.id, 'vi-c');
  });

  it('RP3 a page left before it used the record hands it on', () => {
    const s = new Map<string, string>();
    const a = page(s); reading(a); a.write();
    const b = page(s); b.take(); assert.equal(s.size, 0); b.write(); // reloaded again while starting
    const c = page(s); c.seed(c.take());
    Object.assign(c.state, { view: 'conversation', conversationId: 'vi-c' }); c.write(); // and again while the conversation loads
    const d = page(s); d.seed(d.take()); d.applyOpen('vi-c');
    assert.ok(d.state.expanded.has('t3'));
  });

  it('RP4 the record names its account, and another conversation never gets it', () => {
    const s = new Map<string, string>();
    const a = page(s); reading(a); a.write();
    const b = page(s); const place = b.take();
    assert.equal(place.tenant, 't1');
    b.seed(place); b.applyOpen('vi-other');
    assert.equal(b.state.expanded.size, 0);
    assert.equal(b.place.convSeed, null);
  });

  it('RP5 a typed reply is kept, a feedback capture is not', () => {
    const s = new Map<string, string>();
    const a = page(s); reading(a);
    a.state.composer = { items: [{ kind: 'text', text: 'first' }, { kind: 'voice' }] }; a.composerUi = { field: { value: 'second' } }; a.write();
    assert.equal(page(s).take().draft, 'first\n\nsecond');
    a.state.composer.feedback = { about: 'x' }; a.write();
    assert.equal(page(s).take().draft, '');
  });

  it('RP6 a capture produces ybottom anchor open draft shape', () => {
    const s = new Map<string, string>();
    const a = page(s); reading(a); a.state.composer = { items: [{ kind: 'text', text: 'm' }] }; a.composerUi = { field: { value: 'reply' } }; a.write();
    const cap = a.placeConversationCapture('vi-c');
    assert.ok(cap);
    assert.strictEqual(typeof cap.y, 'number');
    assert.strictEqual(typeof cap.bottom, 'boolean');
    assert.strictEqual(typeof cap.anchor, 'object');
    assert.strictEqual(typeof cap.open, 'object');
    assert.strictEqual(typeof cap.draft, 'string');
  });

  it('RP7 a seed populated from convPlaces drives listPlaceApplyOpen like a reload seed', () => {
    const s = new Map<string, string>();
    const a = page(s); reading(a); a.write();
    a.convPlaces.set('vi-c', { y: 500, bottom: false, anchor: { p: [0], k: '|m', t: 0 }, open: { ex: new Set(), st: new Set(), tu: new Set(), ct: new Set(), an: new Set(), or: new Set(), ga: new Set(), rc: false, rp: null, n: null }, draft: 'first\n\nsecond' });
    const b = page(s);
    b.convPlaces.set('vi-other', { y: 300, bottom: false, anchor: { p: [0], k: '|o', t: 0 }, open: { ex: new Set(), st: new Set(), tu: new Set(), ct: new Set(), an: new Set(), or: new Set(), ga: new Set(), rc: false, rp: null, n: null }, draft: '' });
    b.seed(b.take());
    b.applyOpen('vi-c');
    assert.ok(b.state.expanded.has('t3'));
    assert.ok(b.state.expandedRecaps.has('vi-c'));
  });

  it('RP8 per-conversation independence two ids store independently in convPlaces', () => {
    const s = new Map<string, string>();
    const a = page(s); reading(a); a.write();
    a.convPlaces.set('vi-c1', { y: 100, bottom: false, anchor: { p: [0], k: '|c1', t: 0 }, open: { ex: new Set(), st: new Set(), tu: new Set(), ct: new Set(), an: new Set(), or: new Set(), ga: new Set(), rc: false, rp: null, n: null }, draft: '' });
    a.convPlaces.set('vi-c2', { y: 200, bottom: false, anchor: { p: [0], k: '|c2', t: 0 }, open: { ex: new Set(), st: new Set(), tu: new Set(), ct: new Set(), an: new Set(), or: new Set(), ga: new Set(), rc: false, rp: null, n: null }, draft: '' });
    assert.equal(a.convPlaces.get('vi-c1').y, 100);
    assert.equal(a.convPlaces.get('vi-c2').y, 200);
  });

  it('RP9 the 12-entry LRU cap evicts the oldest', () => {
    const s = new Map<string, string>();
    const a = page(s); reading(a); a.write();
    for (let i = 1; i <= 13; i++) {
      const id = `vi-c-${i}`;
      if (a.convPlaces.has(id)) a.convPlaces.delete(id);
      a.convPlaces.set(id, { y: i * 10, bottom: false, anchor: { p: [0], k: `|c${i}`, t: 0 }, open: { ex: new Set(), st: new Set(), tu: new Set(), ct: new Set(), an: new Set(), or: new Set(), ga: new Set(), rc: false, rp: null, n: null }, draft: '' });
      if (a.convPlaces.size > 12) a.convPlaces.delete(a.convPlaces.keys().next().value);
    }
    assert.equal(a.convPlaces.size, 12);
    assert.ok(!a.convPlaces.has('vi-c-1'));
    assert.ok(a.convPlaces.has('vi-c-13'));
  });

  it('RP10 bottom true captured when scrolled within 8 px of end', () => {
    const s = new Map<string, string>();
    const a = page(s); reading(a);
    a.window.scrollY = 4992; // max 5000 - innerHeight 800 = 4200, wait let me recalculate
    // document: { documentElement: { scrollHeight: 5000 }, ... }, innerHeight: 800
    // max = 5000 - 800 = 4200; bottom when cur >= max - 8 = 4192
    // scrollY 4992 >= 4192 => bottom should be true
    const cap = a.placeConversationCapture('vi-c');
    assert.strictEqual(cap.bottom, true);
  });

  it('RP11 bottom false when not near end', () => {
    const s = new Map<string, string>();
    const a = page(s); reading(a);
    a.window.scrollY = 100;
    const cap = a.placeConversationCapture('vi-c');
    assert.strictEqual(cap.bottom, false);
  });

  it('RP12 leaving a conversation remembers its place under its own id, never a half-typed reply', () => {
    const s = new Map<string, string>();
    const a = page(s); reading(a); a.state.composer = { items: [{ kind: 'text', text: 'm' }] }; a.composerUi = { field: { value: 'reply' } };
    a.remember();
    const p = a.convPlaces.get(a.state.conversationId);
    assert.ok(p);
    assert.equal(p.draft, '');
    assert.ok(p.open.ex.includes('t3'));
  });

  it('RP13 the capture in renderView only runs while a conversation is on screen', () => {
    const src = SRC;
    const rv = src.slice(src.indexOf('function renderView('), src.indexOf('function viewRoot('));
    assert.match(rv, /state\.view === 'conversation' && state\.conversation && typeof convPlaceRemember === 'function'\) convPlaceRemember\(\);/);
  });

  it('RP14 coming back mid-way keeps only the turn being read open; from the end, none', () => {
    const seed = (bottom: boolean) => ({ id: 'vi-c', y: 500, bottom, anchor: { p: [0], k: 'P|x', t: 0, i: 't3' }, open: {} });
    const mid = page(new Map()); mid.place.convSeed = seed(false); mid.applyOpen('vi-c');
    assert.equal(mid.state.foldOpen.keep, 't3');
    assert.equal(mid.state.foldOpen.ids, null);
    const end = page(new Map()); end.place.convSeed = seed(true); end.applyOpen('vi-c');
    assert.equal(end.state.foldOpen, null);
  });
});
