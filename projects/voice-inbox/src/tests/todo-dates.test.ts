/**
 * To-do dates in the app (2026-12-29, schema v37). The functions are sliced
 * from the served public/app.js and run; the rows fed to them in the seam test
 * come from the real store (src/todos.ts) over a real ledger.
 */

process.env.TZ = 'Asia/Kolkata';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLedger, upsertTenant } from '../ledger.js';
import { createTodo, listTodos } from '../todos.js';

const APP = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'app.js'), 'utf8')
  .replace(/\r\n/g, '\n');

/** One top-level function: its `function` line to the first line that is only `}`. */
function slice(name: string): string {
  const m = new RegExp(`\\n((?:async )?function ${name}\\()`).exec(APP);
  assert.ok(m, `function ${name}() not found in public/app.js`);
  const rest = APP.slice(m!.index + 1);
  return rest.slice(0, /\n}\n/.exec(rest)!.index + 3);
}

const NAMES = [
  'todoLocalDay', 'isTodoDay', 'todoPlace', 'todoPositionAt', 'todoBlock', 'moveTodoTo', 'todoMoveHandle', 'orderTodos', 'todoDateLabel', 'todoDateControl', 'todoDateClear',
  'todoSignature', 'renderTodoSection', 'renderTodoStripIntoDom', 'fetchTodos', 'addTodo', 'updateTodo',
  'openTodoSheet', 'saveLinkedTodo',
];

interface Node {
  tag: string;
  attrs: Record<string, any>;
  children: any[];
  value: string;
  className: string;
  on: Record<string, (e?: any) => any>;
  addEventListener(type: string, fn: (e?: any) => any): void;
  append(...c: any[]): void;
  focus(): void;
}

function h(tag: string, attrs: Record<string, any> | null = {}, ...children: any[]): Node {
  const node: Node = {
    tag, attrs: attrs || {}, value: '', className: (attrs && attrs.class) || '', on: {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
    addEventListener(type, fn) { this.on[type] = fn; },
    append(...c) { this.children.push(...c.filter((x) => x !== null && x !== undefined)); },
    focus() {},
  };
  for (const [k, v] of Object.entries(attrs || {})) if (k.startsWith('on')) node.on[k.slice(2)] = v;
  return node;
}

function walk(n: any, out: Node[] = []): Node[] {
  if (n && typeof n === 'object') { out.push(n); for (const c of n.children) walk(c, out); }
  return out;
}
const find = (n: any, cls: string) => walk(n).filter((x) => String(x.className).split(' ').includes(cls));
const words = (n: any): string => (typeof n === 'string' ? n : n.children.map(words).join(''));

type Item = Record<string, any>;

/** The app's to-do code with everything around it stubbed. `at` is the instant
 *  the page's clock reads. */
function app(items: Item[], opts: { dueDates?: boolean; showAll?: boolean; at?: string; reply?: Item } = {}) {
  const clock = { at: opts.at || '2026-12-29T06:00:00.000Z' };
  class FakeDate extends Date {
    constructor(...a: any[]) { if (a.length) super(...(a as [any])); else super(clock.at); }
    static now() { return Date.parse(clock.at); }
  }
  const sent: Array<{ path: string; method?: string; body: any }> = [];
  const sheet: Node[] = [];
  const state = { todoState: { loaded: true, items, shortMax: 50, dueDates: opts.dueDates !== false }, capture: null };
  const noop = () => {};
  const free: Record<string, unknown> = {
    h, Date: FakeDate, todoState: state.todoState, state: { capture: null },
    todoCollapsedPref: () => false, todoSetCollapsedPref: noop, TODO_VISIBLE_ROWS: 5, TODO_TEXT_MAX: 500, TODO_MAX: 200,
    todoChevronIcon: () => null, todoPlusIcon: () => null, checkIcon: () => null, crossIcon: () => null,
    strokeIcon: () => null, notesIcon: () => null, toggleTodo: noop, deleteTodo: noop, clearCompletedTodos: noop,
    todoRefocus: noop, todoBringIntoView: noop, openTodo: noop, stepRecorderControls: null, confirm: () => true,
    getToken: () => 'token', showNotice: noop, closeSheet: noop, armSheetKeyboard: noop,
    refreshConversation: async () => {}, refreshConversations: async () => {},
    document: { activeElement: null, body: { append: (...n: Node[]) => sheet.push(...n) }, querySelector: () => null, querySelectorAll: () => [] },
    api: async (path: string, init?: { method?: string; body?: string }) => {
      sent.push({ path, method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined });
      return opts.reply ?? { ok: true, todo: { id: 'td-new', text: 'x', done: false } };
    },
  };
  const lib = new Function(...Object.keys(free), `
    let todoShowAll = ${Boolean(opts.showAll)}, todoDraft = '', todoDraftDate = '', todoRenderedSig = null;
    let sheetEl = null, sheetTrigger = null, scrimEl = null;
    ${NAMES.map(slice).join('\n')}
    return { ${NAMES.join(', ')}, showAll: () => todoShowAll, draftDate: () => todoDraftDate };
  `)(...Object.values(free)) as Record<string, any>;
  return { ...lib, sent, sheet, clock, todoState: state.todoState } as Record<string, any>;
}

const todo = (id: string, dueDate?: string | null, extra: Item = {}): Item =>
  ({ id, text: id, done: false, ...(dueDate === undefined ? {} : { dueDate }), ...extra });

/** Creation order is wrong for every group on purpose. */
const MIXED = [
  todo('done-old', '2026-12-01', { done: true }),
  todo('later', '2027-01-04'),
  todo('undated-a', null),
  todo('overdue-newer', '2026-12-28'),
  todo('today', '2026-12-29'),
  todo('soon-a', '2026-12-31'),
  todo('overdue-older', '2026-12-19'),
  todo('undated-b'),
  todo('soon-b', '2026-12-31'),
];
const ORDERED = ['overdue-older', 'overdue-newer', 'undated-a', 'today', 'undated-b', 'soon-a', 'soon-b', 'later', 'done-old'];
const rowIds = (card: Node) => find(card, 'todo-item').map((r) => r.attrs['data-todo-id']);
const tick = () => new Promise((r) => setTimeout(r, 5));

describe('to-do dates in the app', () => {
  it('D1: overdue oldest day first, then today and undated as they came, then later days, then done', () => {
    const a = app(MIXED);
    assert.deepEqual(a.orderTodos(MIXED, '2026-12-29').map((t: Item) => t.id), ORDERED);
    // The list as it was (creation order, done last) is not that order.
    const byCreation = [...MIXED.filter((t) => !t.done), ...MIXED.filter((t) => t.done)].map((t) => t.id);
    assert.notDeepEqual(byCreation, ORDERED);
    const undated = [todo('b'), todo('a'), todo('c')];
    assert.deepEqual(a.orderTodos(undated, '2026-12-29'), undated, 'an old server\'s list is left as it is');
  });

  it('D2: today is the local day, also between midnight and 05:30 in India', () => {
    const at = '2026-12-28T20:00:00.000Z'; // 29 Dec, 01:30 in India
    assert.equal(at.slice(0, 10), '2026-12-28', 'the UTC day is the wrong one');
    const a = app([todo('a', '2026-12-29'), todo('b', '2026-12-28')], { at, showAll: true });
    assert.equal(a.todoLocalDay(), '2026-12-29');
    assert.deepEqual(find(a.renderTodoSection(), 'todo-date-words').map(words), ['28 Dec', 'Today']);
  });

  it('D3: the label says Today, Overdue, the day, and the year only when it is not this one', () => {
    const { todoDateLabel } = app([]);
    const label = (d: string | null) => todoDateLabel(d, '2026-12-29');
    assert.equal(label('2026-12-29'), 'Today');
    assert.equal(label('2026-12-28'), '28 Dec');
    assert.equal(label('2025-12-28'), '28 Dec 2025');
    assert.equal(label('2027-01-04'), '4 Jan');
    assert.equal(label(null), '');
  });

  it('D4: every row, linked ones too, can set a date; a dated one can clear it', async () => {
    const items = [todo('undated', null, { conversationId: 'vi-1' }), todo('dated', '2026-12-30', { conversationId: 'vi-2' }), todo('temp-1', null)];
    const a = app(items);
    const card = a.renderTodoSection();
    const inputs = find(card, 'todo-date-input');
    assert.deepEqual(inputs.map((i) => [i.attrs.type, i.value]), [['date', ''], ['date', '2026-12-30'], ['date', '']], 'one per saved row, none for the unsaved one, plus the add row');
    const rowOf = (id: string) => find(card, 'todo-item').find((r) => r.attrs['data-todo-id'] === id)!;
    const set = find(rowOf('undated'), 'todo-date-input')[0]!;
    set.value = '2027-01-02';
    set.on.change!();
    assert.equal(a.todoState.items[0].dueDate, '2027-01-02', 'the row changes at once');
    assert.equal(find(rowOf('dated'), 'todo-date-clear').length, 0, 'the picker clears it: no extra button on the row');
    assert.equal(find(rowOf('dated'), 'todo-dateline').length, 0, 'no second line');
    const clear = find(rowOf('dated'), 'todo-date-input')[0]!;
    clear.value = '';
    clear.on.change!();
    assert.equal(a.todoState.items[1].dueDate, null);
    assert.equal('due_date' in a.todoState.items[1], false);
    assert.deepEqual(a.sent.map((s: any) => [s.path, s.body]), [['/todos/undated', { due_date: '2027-01-02' }], ['/todos/dated', { due_date: null }]]);
  });

  it('D5: a server without dates gets no date controls; fetchTodos detects support', async () => {
    const old = app([], { reply: { ok: true, todos: [{ id: 'a', text: 'a', done: false }] } });
    await old.fetchTodos();
    assert.equal(old.todoState.dueDates, false);
    assert.equal(find(old.renderTodoSection(), 'todo-date-input').length, 0);
    for (const reply of [{ ok: true, todos: [], has_due_dates: true }, { ok: true, todos: [todo('a', null)] }]) {
      const now = app([], { dueDates: false, reply });
      await now.fetchTodos();
      assert.equal(now.todoState.dueDates, true);
    }
  });

  it('D6: the add row sends the picked day once, and never unfolds the list', async () => {
    const later = [1, 2, 3, 4, 5, 6].map((n) => todo('l' + n, '2027-02-0' + n));
    const a = app(later);
    const card = a.renderTodoSection();
    const picker = find(card, 'todo-add').flatMap((r) => find(r, 'todo-date-input'))[0]!;
    picker.value = '2027-03-01';
    picker.on.change!();
    const redrawn = a.renderTodoSection();
    assert.deepEqual(find(redrawn, 'todo-add-date').map(words), ['For 1 MarClear']);
    const input = find(redrawn, 'todo-input')[0]!;
    input.value = 'Renew it';
    find(redrawn, 'todo-submit')[0]!.on.click!();
    assert.equal(a.sent[0].body.due_date, '2027-03-01');
    assert.equal(a.todoState.items.at(-1).dueDate, '2027-03-01', 'the unsaved row carries the day');
    assert.equal(a.draftDate(), '');
    assert.equal(a.showAll(), false, 'it sorts behind the fold, which stays closed');
    await tick();
    const b = app(later);
    b.addTodo('No day');
    assert.equal(b.showAll(), false, 'an undated row sorts above the later days');
    assert.deepEqual(b.sent[0].body, { text: 'No day' });
  });

  it('D7: the sheet sends due_date in both modes, and null only to clear a date it showed', async () => {
    const save = (a: any, value: string) => {
      const sheet = a.sheet.at(-1);
      find(sheet, 'todo-sheet-date')[0]!.value = value;
      find(sheet, 'act-primary')[0]!.on.click!();
      return a.sent.at(-1).body;
    };
    const a = app([todo('one', '2026-12-30')]);
    a.openTodoSheet(a.todoState.items[0]);
    assert.equal(find(a.sheet.at(-1), 'todo-sheet-date')[0]!.value, '2026-12-30');
    assert.equal(save(a, '2027-01-05').due_date, '2027-01-05');
    a.openTodoSheet(a.todoState.items[0]);
    assert.equal(save(a, '').due_date, null);
    const link = app([todo('held', '2026-12-30', { conversationId: 'vi-held' })]);
    link.openTodoSheet({ text: 'Step' }, { conversation_id: 'vi-new' });
    assert.equal('due_date' in save(link, ''), false, 'nothing picked: the server decides');
    link.openTodoSheet({ text: 'Step' }, { conversation_id: 'vi-new' });
    assert.equal(save(link, '2027-01-06').due_date, '2027-01-06');
    link.openTodoSheet({ text: 'Step' }, { conversation_id: 'vi-held' });
    assert.equal(save(link, '').due_date, null);
    await tick();
  });

  it('D8: the card is rebuilt for a new date or a new local day, not for a new instant', () => {
    const items = [todo('a', '2026-12-29')];
    const a = app(items, { at: '2026-12-29T06:00:00.000Z' });
    const first = a.todoSignature();
    a.clock.at = '2026-12-29T18:29:59.000Z'; // 23:59 in India
    assert.equal(a.todoSignature(), first);
    a.clock.at = '2026-12-29T18:30:00.000Z'; // midnight in India
    const nextDay = a.todoSignature();
    assert.notEqual(nextDay, first);
    items[0]!.dueDate = '2027-01-01';
    assert.notEqual(a.todoSignature(), nextDay);
  });

  it('D9: rows from the real store are ordered and labelled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-todo-dates-'));
    const db = openLedger(join(dir, 'ledger.sqlite'));
    try {
      const tenant = upsertTenant(db, { telegramUserId: 1, telegramChatId: 1, displayName: 'Op' }).tenant_id;
      for (const [text, dueDate] of [['Book the van', '2027-01-04'], ['Water plants', null], ['Pay the fee', '2026-12-28']] as const) {
        createTodo(db, tenant, text, { dueDate });
      }
      const rows = listTodos(db, tenant) as unknown as Item[];
      const a = app(rows);
      const card = a.renderTodoSection();
      assert.deepEqual(rowIds(card), [rows[2]!.id, rows[1]!.id, rows[0]!.id]);
      assert.deepEqual(find(card, 'todo-date-words').map(words), ['28 Dec', '4 Jan']);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('to-do order by hand', () => {
  const todo = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, text: id, done: false, createdAt: '2026-12-0' + extra.n + 'T00:00:00.000Z', dueDate: null, ...extra }) as any;
  const rows = () => [todo('a', { n: 1 }), todo('b', { n: 2 }), todo('c', { n: 3 }), todo('later', { n: 4, dueDate: '2999-01-01' })];
  const ids = (a: any) => a.orderTodos(a.todoState.items, a.todoLocalDay()).map((t: any) => t.id);

  it('O1: a moved undated row takes its new place and is saved', () => {
    const a = app(rows());
    a.moveTodoTo(a.todoState.items[2], 0);
    assert.deepEqual(ids(a), ['c', 'a', 'b', 'later']);
    a.moveTodoTo(a.todoState.items[2], 1);
    assert.deepEqual(ids(a), ['a', 'c', 'b', 'later']);
    assert.deepEqual(a.sent.map((s: any) => [s.path, Object.keys(s.body)]), [['/todos/c', ['position']], ['/todos/c', ['position']]]);
  });

  it('O2: a low-priority row sits after the later days; a date overrides the mark', () => {
    const a = app(rows());
    a.updateTodo('a', { low_priority: true, position: Date.now() });
    assert.deepEqual(ids(a), ['b', 'c', 'later', 'a']);
    a.updateTodo('a', { due_date: '2998-01-01' });
    assert.deepEqual(ids(a), ['b', 'c', 'a', 'later']);
  });
});
