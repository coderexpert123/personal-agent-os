/**
 * A read shared or question card folds again when the conversation is reopened (2026-12-31).
 * Slices clearCardOpenState and listPlaceApplyOpen out of public/app.js and runs them
 * through new Function with the names they need, like fold-restore.test.ts.
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

function sliceFn(name: string): string {
  const rest = APP_SRC.slice(APP_SRC.indexOf(`function ${name}(`));
  const m = /\n}\n/.exec(rest);
  assert.ok(m, `${name} not found in public/app.js`);
  return rest.slice(0, m.index + 3);
}

describe('a read card folds again when the conversation is reopened', () => {
  it('CF1 a fresh open clears every card\'s open state', () => {
    const clearCardOpenStateSrc = sliceFn('clearCardOpenState');
    const state = { expanded: new Set(['part-open:tA:p1', 'part-closed:tB:p2', 'tA:parts', 'expandedX']) };
    const isCardKey = (k: string) => typeof k === 'string' && (k.startsWith('part-open:') || k.startsWith('part-closed:') || k.endsWith(':parts'));
    const clearCardOpenState = new Function('state', 'isCardKey', clearCardOpenStateSrc + '\nreturn clearCardOpenState;')(state, isCardKey);
    clearCardOpenState();
    assert.ok(!state.expanded.has('part-open:tA:p1'), 'part-open key should be cleared');
    assert.ok(!state.expanded.has('part-closed:tB:p2'), 'part-closed key should be cleared');
    assert.ok([...state.expanded].every((k) => !k.endsWith(':parts')), 'no :parts key should remain');
    assert.ok(state.expanded.has('expandedX'), 'non-card key should survive');
  });

  it('CF2 a return keeps the open cards of the turn being read only', () => {
    const listPlaceApplyOpenSrc = sliceFn('listPlaceApplyOpen');
    const listPlace: { convSeed: any } = { convSeed: null };
    const state = {
      expanded: new Set<string>(),
      expandedSteps: new Set<string>(),
      expandedTurns: new Set<string>(),
      collapsedTurns: new Set<string>(),
      expandedAnswers: new Set<string>(),
      expandedOriginals: new Set<string>(),
      glanceAutoOpened: new Set<string>(),
      expandedRecaps: new Set<string>(),
      recapPaging: new Map<string, any>(),
      foldOpen: null,
    };
    const isSplitViewport = () => false;
    const isCardKey = (k: string) => typeof k === 'string' && (k.startsWith('part-open:') || k.startsWith('part-closed:') || k.endsWith(':parts'));
    const listPlaceApplyOpen = new Function('listPlace', 'state', 'isSplitViewport', 'isCardKey', listPlaceApplyOpenSrc + '\nreturn listPlaceApplyOpen;')(listPlace, state, isSplitViewport, isCardKey);
    listPlace.convSeed = { id: 'c1', bottom: false, anchor: { i: 'tA' }, open: { ex: ['part-open:tA:p1', 'part-open:tB:p2', 'part-closed:tB:p3', 'tA:parts', 'tB:parts', 'part-open:tA:p9'] } };
    listPlaceApplyOpen('c1');
    assert.deepEqual([...state.expanded].sort(), ['part-open:tA:p1', 'part-open:tA:p9', 'tA:parts'].sort());
    assert.deepEqual(state.foldOpen, { ids: null, keep: 'tA' });
  });
});

describe('a card read while its answer is still running folds on the next open', () => {
  function load(hidden: boolean, store: Map<string, string>) {
    const a = APP_SRC.indexOf('const LS_CARDS_SEEN');
    const b = APP_SRC.indexOf('/** Turn parts: a part\'s ONE work-log line');
    assert.ok(a >= 0 && b > a, 'cards-seen block not found in public/app.js');
    const localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
    return new Function('document', 'localStorage', APP_SRC.slice(a, b) + '\nreturn { noteCardsSeen, cardsSeenMs, partReadAtOpen };')({ hidden }, localStorage);
  }
  const early = { at: '2026-12-31T10:00:00Z' };
  const late = { at: '2026-12-31T11:00:00Z' };
  const conv = { conversation_id: 'c1', tasks: [{ answer_parts: [early] }] };

  it('CF3 a card shown on screen is read on the next open; a later one is not', () => {
    const store = new Map<string, string>();
    const f = load(false, store);
    f.noteCardsSeen(conv);
    const next = { conversation_id: 'c1', fold_viewed_at: null, fold_cards_seen: f.cardsSeenMs('c1') };
    assert.equal(f.partReadAtOpen(next, early), true);
    assert.equal(f.partReadAtOpen(next, late), false);
  });
  it('CF5 a card revised after it was seen stays open until the new version is seen', () => {
    const f = load(false, new Map<string, string>());
    const v1 = { id: 'w-vi-aaaaaaaaaaaa-k', rev: 1, at: early.at };
    const v2 = { ...v1, rev: 2 };
    const ev = (rev: number, ts: string) => ({ kind: 'task.result_ready', ts, payload: { part: { key: 'k', rev } } });
    const before = { events: [ev(1, early.at)], answer_parts: [v1] };
    const after = { events: [ev(1, early.at), ev(2, late.at)], answer_parts: [v2] };
    const nextOpen = () => ({ conversation_id: 'c1', fold_viewed_at: null, fold_cards_seen: f.cardsSeenMs('c1') });
    f.noteCardsSeen({ conversation_id: 'c1', tasks: [before] });
    assert.equal(f.partReadAtOpen(nextOpen(), v2, after), false);
    f.noteCardsSeen({ conversation_id: 'c1', tasks: [after] });
    assert.equal(f.partReadAtOpen(nextOpen(), v2, after), true);
  });
  it('CF4 nothing is recorded while the page is hidden, and the first open folds nothing', () => {
    const store = new Map<string, string>();
    const f = load(true, store);
    f.noteCardsSeen(conv);
    assert.equal(f.cardsSeenMs('c1'), 0);
    assert.equal(f.partReadAtOpen({ conversation_id: 'c1', fold_viewed_at: null, fold_cards_seen: 0 }, early), false);
  });
});
