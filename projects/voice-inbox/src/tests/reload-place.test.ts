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
  vm.runInContext(BLOCK + '\nthis.write = writeReloadPlace; this.take = takeReloadPlace; this.seed = listPlaceSeed; this.applyOpen = listPlaceApplyOpen; this.place = listPlace;', ctx);
  return ctx;
}

function reading(p: Page): void {
  Object.assign(p.state, { view: 'conversation', conversationId: 'vi-c', conversation: {}, foldOpen: { ids: ['t1', 't2'] }, foldOpenViewedAt: '2026-12-16T00:00:00Z' });
  p.state.expanded.add('t3'); p.state.expandedAnswers.add('t2'); p.state.expandedRecaps.add('vi-c'); p.state.recapPaging.set('vi-c', { mode: 'tail', shown: 20 });
}

describe('coming back to the same place', () => {
  it('RP1 opened parts and the earlier-messages fold survive the page', () => {
    const s = new Map<string, string>();
    const a = page(s); reading(a); a.write();
    const b = page(s); b.seed(b.take()); b.applyOpen('vi-c');
    assert.deepEqual([...b.state.expanded], ['t3']);
    assert.deepEqual([...b.state.expandedAnswers], ['t2']);
    assert.ok(b.state.expandedRecaps.has('vi-c'));
    assert.equal(b.state.recapPaging.get('vi-c').shown, 20);
    assert.equal(JSON.stringify(b.state.foldOpen.ids), '["t1","t2"]');
    assert.equal(b.state.foldOpenViewedAt, '2026-12-16T00:00:00Z');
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
});
