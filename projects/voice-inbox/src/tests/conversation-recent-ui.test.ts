/**
 * Latest-first reads on screen (2026-12-27): the Earlier conversation bar is
 * always shown while turns are omitted, its count includes the omitted turns,
 * tapping it loads the full history and retries cleanly on failure, and older
 * turns that arrive with the full list fold as already seen (mail rule).
 *
 * Idiom: slice the REAL functions out of public/app.js (sliceFn) and drive
 * them against small fake collaborators — the recap-pagination / phone-fixes
 * eval style.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(TEST_DIR, '..', '..');
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

function sliceFn(src: string, name: string): string {
  const idx = src.indexOf(`function ${name}(`);
  assert.ok(idx !== -1, `${name} not found in public/app.js`);
  const start = src.slice(0, idx).endsWith('async ') ? idx - 6 : idx;
  const rest = src.slice(start);
  const m = /\n(?:async )?function \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

interface FakeNode {
  tag: string;
  className: string;
  attrs: Record<string, string>;
  children: unknown[];
  hidden: boolean;
  textContent?: string;
  onclick?: () => void;
  setAttribute(name: string, v: unknown): void;
  getAttribute(name: string): string | null;
  replaceChildren(...children: unknown[]): void;
}

function fakeH(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeNode {
  const el: FakeNode = {
    tag, className: '', attrs: {}, children: [], hidden: false, textContent: '',
    setAttribute(name: string, v: unknown) { this.attrs[name] = v === true ? '' : String(v); },
    getAttribute(name: string) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name]! : null; },
    replaceChildren(...newChildren: unknown[]) {
      this.children = [];
      for (const c of newChildren.flat()) if (c !== null && c !== undefined && c !== false) this.children.push(c);
    },
  };
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v as string;
    else if (k.startsWith('on') && typeof v === 'function') el.onclick = v as () => void;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.children.push(c);
  return el;
}

function findByClass(el: FakeNode, cls: string): FakeNode[] {
  const out: FakeNode[] = [];
  const want = cls.split(/\s+/);
  function walk(n: unknown) {
    if (!n || typeof n !== 'object') return;
    const node = n as FakeNode;
    if (typeof node.className === 'string' && want.every((c) => node.className.split(/\s+/).includes(c))) out.push(node);
    for (const c of node.children || []) walk(c);
  }
  walk(el);
  return out;
}

function textOf(n: unknown): string {
  if (typeof n === 'string') return n;
  if (!n || typeof n !== 'object') return '';
  const node = n as FakeNode;
  if (node.textContent) return node.textContent;
  return (node.children || []).map(textOf).join('');
}

const recapWindow = new Function(sliceFn(APP_SRC, 'recapWindow') + '\n; return recapWindow;')();

function makeRecap(loader?: (id: string) => boolean | Promise<boolean>) {
  const state = {
    expandedRecaps: new Set<string>(),
    recapPaging: new Map<string, { mode: 'tail' | 'head'; shown: number }>(),
  };
  const renderItem = (task: { task_id: string }) => fakeH('div', { class: 'recap-item', 'data-task': task.task_id }, task.task_id);
  const factory = new Function(
    'state', 'h', 'chevron', 'renderEarlierTurnItem', 'recapWindow', 'RECAP_PAGE', 'loadFullConversation',
    sliceFn(APP_SRC, 'earlierRecapSection') + '\n; return { earlierRecapSection };',
  );
  const { earlierRecapSection } = factory(
    state, fakeH, () => fakeH('svg', null, 'chevron'), renderItem, recapWindow, 10,
    loader || (() => true),
  ) as {
    earlierRecapSection: (tasks: Array<{ task_id: string }>, conv: Record<string, unknown>, newestAnswered: unknown) => FakeNode;
  };
  return { state, earlierRecapSection };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('latest-first: Earlier conversation bar while turns are omitted', () => {
  it('count is folded fetched turns + omitted_count (zero folded still shows the bar)', () => {
    const { earlierRecapSection } = makeRecap();
    const conv = { conversation_id: 'c1', omitted_count: 5 };
    const none = earlierRecapSection([], conv, null);
    assert.equal(textOf(findByClass(none, 'recap-count')[0]), '5 earlier messages');
    const two = earlierRecapSection([{ task_id: 't1' }, { task_id: 't2' }], conv, null);
    assert.equal(textOf(findByClass(two, 'recap-count')[0]), '7 earlier messages');
  });

  it('tapping the bar shows Loading…, calls loadFullConversation, and opens on success', async () => {
    const calls: string[] = [];
    const { state, earlierRecapSection } = makeRecap((id) => { calls.push(id); return Promise.resolve(true); });
    const section = earlierRecapSection([], { conversation_id: 'c1', omitted_count: 5 }, null);
    const bar = findByClass(section, 'recap-bar')[0]!;
    const list = findByClass(section, 'recap-list')[0]!;
    bar.onclick!();
    assert.deepEqual(calls, ['c1']);
    assert.ok(state.expandedRecaps.has('c1'), 'the bar is open while loading');
    assert.equal(textOf(findByClass(section, 'recap-count')[0]), 'Loading…');
    assert.equal(bar.getAttribute('aria-expanded'), 'true');
    assert.equal(list.hidden, false);
    assert.match(textOf(list), /Loading…/);
    await flush();
  });

  it('a failed load leaves the bar closed with a working retry', async () => {
    let attempt = 0;
    const { state, earlierRecapSection } = makeRecap(() => {
      attempt += 1;
      return attempt === 1 ? Promise.resolve(false) : Promise.resolve(true);
    });
    const section = earlierRecapSection([], { conversation_id: 'c1', omitted_count: 5 }, null);
    const bar = findByClass(section, 'recap-bar')[0]!;
    const list = findByClass(section, 'recap-list')[0]!;
    bar.onclick!();
    await flush();
    assert.equal(attempt, 1);
    assert.ok(!state.expandedRecaps.has('c1'), 'failure closes the bar');
    assert.equal(bar.getAttribute('aria-expanded'), 'false');
    assert.equal(textOf(findByClass(section, 'recap-count')[0]), '5 earlier messages');
    assert.equal(list.hidden, true);
    // Retry works.
    bar.onclick!();
    await flush();
    assert.equal(attempt, 2, 'the retry calls the loader again');
    assert.ok(state.expandedRecaps.has('c1'), 'the successful retry opens the bar');
  });
});

/** The REAL conversationTurns wired to recording stubs (UQ13's six names). */
function makeTurns() {
  const recapped: string[] = [];
  const rendered: string[] = [];
  const factory = new Function(
    'isWaitingTask', 'newestAnsweredRequest', 'turnHasAnswer', 'earlierRecapSection', 'renderTurnContent', 'isPendingFollowup',
    sliceFn(APP_SRC, 'conversationTurns') + '\n; return { conversationTurns };',
  );
  const api = factory(
    (t: { state?: string }) => t.state === 'received' || t.state === 'awaiting_input',
    () => null,
    (t: { state?: string }) => t.state === 'done',
    (tasks: Array<{ task_id: string }>) => { recapped.push(...tasks.map((t) => t.task_id)); return { recap: true }; },
    (t: { task_id: string }) => { rendered.push(t.task_id); return [{ render: t.task_id }]; },
    () => false,
  ) as { conversationTurns: (conv: Record<string, unknown>) => unknown[] };
  return { recapped, rendered, conversationTurns: api.conversationTurns };
}

describe('latest-first: omitted bar and older-loaded folding', () => {
  it('conversationTurns keeps the bar even when no fetched turn folds, and with a single turn', () => {
    const { recapped, rendered, conversationTurns } = makeTurns();
    const t1 = { task_id: 't1', state: 'done', updated_at: '2026-01-01T00:10:00Z', created_at: '2026-01-01T00:10:00Z' };
    const t2 = { task_id: 't2', state: 'done', updated_at: '2026-01-01T00:11:00Z', created_at: '2026-01-01T00:11:00Z' };
    // Both turns are newer than the open-time view stamp: they render expanded.
    const conv = {
      conversation_id: 'c1', omitted_count: 5,
      fold_viewed_at: '2026-01-01T00:00:00Z', fold_open: { ids: [] },
      tasks: [t1, t2],
    };
    const nodes = conversationTurns(conv);
    assert.equal(nodes.filter((n) => n && (n as { recap?: boolean }).recap).length, 1, 'bar rendered with zero folded turns');
    assert.deepEqual(recapped, []);
    assert.deepEqual(rendered, ['t1', 't2']);

    // One returned turn + omitted older turns: still the bar above the turn.
    recapped.length = 0; rendered.length = 0;
    const single = {
      conversation_id: 'c1', omitted_count: 3,
      fold_viewed_at: '2026-01-01T00:00:00Z', fold_open: { ids: [] },
      tasks: [t1],
    };
    const singleNodes = conversationTurns(single);
    assert.equal(singleNodes.filter((n) => n && (n as { recap?: boolean }).recap).length, 1);
    assert.deepEqual(rendered, ['t1']);
  });

  it('a sliced open polls with ?from, loads full, and older turns fold (mail rule)', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `t${i + 1}`);
    const taskObj = (id: string, n: number) => ({
      task_id: id, state: 'done', updated_at: `2026-01-01T00:${String(n).padStart(2, '0')}:00Z`,
      created_at: `2026-01-01T00:${String(n).padStart(2, '0')}:00Z`, result_summary: 'ok', events: [], input_requests: [],
    });
    const allTasks = ids.map((id, i) => taskObj(id, i + 1));
    const slicedTasks = allTasks.slice(2);
    const base = { conversation_id: 'c1', state: 'done', status: 'done', viewed_at: '2026-01-01T00:30:00Z', task_count: 10 };
    const urls: string[] = [];
    const st: Record<string, unknown> = {
      conversationId: 'c1', conversation: null, signature: '', foldOpen: null, foldOpenViewedAt: undefined,
      openScrolled: true, fullHistory: new Set<string>(), provenanceOpen: new Set<string>(),
    };
    let renderedConv: Record<string, unknown> | null = null;
    let sigN = 0;
    const factory = new Function(
      'state', 'api', 'clearNotice', 'showNotice', 'notice', 'h', 'postConversationViewed',
      'closeConversationNotifications', 'checkSteerOutcomes', 'annHydrateConversation', 'annRefreshConversation',
      'conversationSignature', 'perfNow', 'perfAfterRender', 'renderConversationBody', 'syncLiveWatch', 'document',
      'annDraftsOutside',
      sliceFn(APP_SRC, 'refreshConversation') + '\n; return { refreshConversation };',
    );
    const noop = () => undefined;
    const api = factory(
      st,
      async (path: string) => {
        urls.push(path);
        if (path.includes('?recent=8')) return { conversation: { ...base, tasks: slicedTasks, omitted_count: 2 } };
        if (path.includes('?from=')) return { conversation: { ...base, tasks: slicedTasks, omitted_count: 2 } };
        return { conversation: { ...base, tasks: allTasks } };
      },
      noop, noop, noop, fakeH, noop, noop, noop, () => Promise.resolve(0), noop,
      () => `sig${sigN++}`, () => 0, noop,
      (c: Record<string, unknown>) => { renderedConv = c; },
      noop, { getElementById: () => null, querySelector: () => null },
      () => false,
    ) as { refreshConversation: (opts?: { full?: boolean }) => Promise<boolean> };
    const turns = makeTurns();

    // First open: latest 8 only.
    assert.equal(await api.refreshConversation(), true);
    assert.equal(urls[0], '/conversations/c1?recent=8');
    const sliced = st.conversation as Record<string, unknown>;
    assert.equal(sliced.omitted_count, 2);
    turns.conversationTurns(sliced); // first pass freezes the fold set
    assert.deepEqual(turns.recapped, ['t3', 't4', 't5', 't6', 't7', 't8', 't9']);
    assert.deepEqual(turns.rendered, ['t10']);
    assert.deepEqual((st.foldOpen as { ids: string[] }).ids, ['t3', 't4', 't5', 't6', 't7', 't8', 't9']);

    // Later poll of the same open anchors on the first held turn.
    await api.refreshConversation();
    assert.equal(urls[1], '/conversations/c1?from=t3');

    // Full history arrives: the older turns are seeded into the fold set and fold.
    turns.recapped.length = 0; turns.rendered.length = 0;
    assert.equal(await api.refreshConversation({ full: true }), true);
    assert.equal(urls[2], '/conversations/c1');
    assert.ok((st.fullHistory as Set<string>).has('c1'));
    const full = st.conversation as Record<string, unknown>;
    assert.equal(full.omitted_count, undefined);
    turns.conversationTurns(full);
    assert.deepEqual(turns.recapped, ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9'],
      'older-loaded turns fold like the rest (never rendered as newly added)');
    assert.deepEqual(turns.rendered, ['t10']);
    assert.ok(renderedConv);
  });

  it('loadFullConversation fetches without params and restores the reading position', async () => {
    const st: Record<string, unknown> = { conversationId: 'c1', conversation: { conversation_id: 'c1' }, fullHistory: new Set<string>() };
    const calls: Array<Record<string, unknown>> = [];
    const scrolled: Array<Record<string, unknown>> = [];
    const factory = new Function(
      'state', 'refreshConversation', 'document', 'window',
      sliceFn(APP_SRC, 'loadFullConversation') + '\n; return { loadFullConversation };',
    );
    const { loadFullConversation } = factory(
      st,
      async (opts: Record<string, unknown>) => { calls.push(opts); return true; },
      { getElementById: () => null },
      { scrollY: 140, scrollTo: (o: Record<string, unknown>) => { scrolled.push(o); } },
    ) as { loadFullConversation: (id?: string) => Promise<boolean> };
    assert.equal(await loadFullConversation('c1'), true);
    assert.deepEqual(calls, [{ full: true }]);
    assert.equal(scrolled.length, 1);
    assert.equal(scrolled[0]!.top, 140);
  });
});
