/**
 * WP-B5: one turn in the conversation view.
 * CT1 two running tasks with a shared turn marker → ONE turn node set, two `.said`, one `.work-live`
 * CT2 after completion (member `answered_in`) → one answer region (from the anchor)
 * CT3 an `awaiting_input` member renders separately
 * CT4 no marker → today's output
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
// index.html loads answer-shapes.js before app.js (answerTier & co. are free
// globals the renderer calls); the vm render tests need the same order.
const SHAPES_SRC = readFileSync(join(PKG_ROOT, 'public', 'answer-shapes.js'), 'utf8');

// --- source invariant -------------------------------------------------------------

describe('combined turn rendering (source invariant)', () => {
  it('groupCombinedTurns function exists and is referenced by renderConversationBody', () => {
    assert.ok(APP_SRC.includes('function groupCombinedTurns('), 'groupCombinedTurns must be defined');
    assert.ok(APP_SRC.includes('conversationTurns(foldAnswerVersions(attachCoveredFollowups(groupCombinedTurns('), 'renderConversationBody must call groupCombinedTurns (with covered follow-ups attached after grouping)');
  });

  it('renderTurnContent handles turn_requests for multiple .said nodes', () => {
    assert.ok(APP_SRC.includes('turn_requests'), 'renderTurnContent must reference turn_requests');
    assert.ok(APP_SRC.includes('.turn-said'), 'renderTurnContent must render .turn-said for each request');
  });

  it('workBlock appends "messages together" label when turn_requests present', () => {
    assert.ok(APP_SRC.includes('messages together'), 'workBlock must append the messages together label');
  });

  it('isSteerMarkerEvent checks for turn_group', () => {
    assert.ok(APP_SRC.includes('typeof p.turn_group === \'string\''), 'isSteerMarkerEvent must check turn_group');
  });
});

// --- vm-level render --------------------------------------------------------------

// Minimal DOM mock for app.js vm execution
interface MockEl {
  tagName: string;
  nodeType: number;
  className: string;
  attrs: Record<string, string>;
  children: unknown[];
  dataset: Record<string, string>;
  style: Record<string, string>;
  hidden: boolean;
  src: string;
  removed: boolean;
  listeners: Record<string, Array<(e?: unknown) => void>>;
  setAttribute: (k: string, v: string) => void;
  addEventListener: (t: string, fn: (e?: unknown) => void) => void;
  append: (...kids: unknown[]) => void;
  remove: () => void;
}

function makeEl(tag: string): MockEl {
  const el: MockEl = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    className: '',
    attrs: {},
    children: [],
    dataset: {},
    style: {},
    hidden: false,
    src: '',
    removed: false,
    listeners: {},
    setAttribute: (k, v) => {
      el.attrs[k] = String(v);
      if (k === 'hidden') el.hidden = true;
    },
    addEventListener: (t, fn) => {
      (el.listeners[t] ||= []).push(fn);
    },
    append: (...kids) => {
      el.children.push(...kids);
    },
    remove: () => {
      el.removed = true;
    },
  };
  return el;
}

function makeDoc() {
  const byId = new Map<string, MockEl>();
  const convBody = makeEl('div');
  (convBody as unknown as { replaceChildren: (...kids: unknown[]) => void }).replaceChildren = (...kids: unknown[]) => {
    convBody.children = kids;
  };
  byId.set('conv-body', convBody);
  // renderConversationBody toggles the view root's footer padding class.
  const viewRoot = makeEl('div');
  const classes = new Set<string>();
  (viewRoot as unknown as { classList: unknown }).classList = {
    add: (...c: string[]) => c.forEach((x) => classes.add(x)),
    remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
    toggle: (c: string, on?: boolean) => { if (on === false || (on === undefined && classes.has(c))) classes.delete(c); else classes.add(c); return classes.has(c); },
    contains: (c: string) => classes.has(c),
  };
  byId.set('view-root', viewRoot);
  return {
    byId,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag),
    createTextNode: (t: string) => ({ nodeType: 3, textContent: t }),
    addEventListener: () => {},
    removeEventListener: () => {},
    hidden: false,
  };
}

function textOf(node: unknown): string {
  if (node === null || node === undefined || node === false) return '';
  const n = node as { nodeType?: number; textContent?: string; children?: unknown[] };
  if (n.nodeType === 3) return n.textContent ?? '';
  if (Array.isArray(n.children)) return n.children.map(textOf).join('');
  return '';
}

function findByClass(node: unknown, cls: string): MockEl[] {
  const out: MockEl[] = [];
  const walk = (v: unknown): void => {
    const n = v as MockEl;
    if (!n || typeof n !== 'object' || !Array.isArray(n.children)) return;
    if (String(n.className || '').split(/\s+/).includes(cls)) out.push(n);
    for (const c of n.children) walk(c);
  };
  walk(node);
  return out;
}

function countByClass(node: unknown, cls: string): number {
  return findByClass(node, cls).length;
}

interface AppVm {
  doc: { byId: Map<string, MockEl> };
  app: {
    renderConversationBody: (conv: Record<string, unknown>) => unknown;
    groupCombinedTurns: (conv: Record<string, unknown>) => Record<string, unknown>;
    coveredFollowupOf: (task: Record<string, unknown>) => string | null;
    attachCoveredFollowups: (conv: Record<string, unknown>) => Record<string, unknown>;
    state: Record<string, unknown>;
  };
}

function loadApp(): AppVm {
  // Strip the boot() call
  const appStripped = APP_SRC.replace(/\nboot\(\);\s*$/, '\n');
  assert.notEqual(appStripped.length, APP_SRC.length, 'the trailing boot() call was not found to strip');
  const stripped = SHAPES_SRC + '\n' + appStripped;
  const fetchMock = (_url: string, _opts: unknown) => Promise.resolve({
    status: 200,
    ok: true,
    blob: () => Promise.resolve({}),
  });
  class UrlShim extends URL {
    static createObjectURL(_blob: unknown): string {
      return 'blob:mock';
    }
  }
  const factory = new Function(
    'document',
    'window',
    'localStorage',
    'navigator',
    'history',
    'location',
    'fetch',
    'getComputedStyle',
    'WebSocket',
    'Image',
    'Notification',
    'URL',
    'requestAnimationFrame',
    stripped +
      '\n; return { renderConversationBody, groupCombinedTurns, coveredFollowupOf, attachCoveredFollowups, state };'
  );
  const storage = new Map<string, string>([['vi.session_token', 'sess-tok']]);
  const doc = makeDoc();
  const app = factory(
    doc,
    { addEventListener: () => {}, removeEventListener: () => {} },
    {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, String(v)),
      removeItem: (k: string) => void storage.delete(k),
    },
    {},
    {},
    {},
    fetchMock,
    () => ({ getPropertyValue: () => '' }),
    class {},
    class {},
    class {}, // WS, Image, Notification — the retired EventSource arg went too (ws-push cutover)
    UrlShim,
    (_fn: () => void) => 0
  );
  return { app, doc };
}

const NOW = '2026-10-22T10:00:00.000Z';
const A = 'vi-aaaaaaaaaaaa';
const B = 'vi-bbbbbbbbbbbb';
const C = 'vi-cccccccccccc';

function baseTask(id: string, state: string = 'running', events: unknown[] = []): Record<string, unknown> {
  return {
    task_id: id,
    state,
    created_at: NOW,
    updated_at: NOW,
    events,
    source: 'voice',
    request_text: 'test request',
    input_requests: [],
    attachments: [],
    snap_event_ids: [],
    result_summary: 'test answer',
  };
}

function turnMarkerEvent(turnGroup: string, turnTasks: string[]): Record<string, unknown> {
  // The real marker payload (scripts/task_steer.py turn) carries turn_group +
  // turn_tasks and NO step — the fake step this helper used to add masked the
  // per-member copies (adjacent copies folded on the shared step, hiding that
  // real markers do not fold).
  return {
    kind: 'task.progress',
    ts: NOW,
    payload: {
      turn_group: turnGroup,
      turn_tasks: turnTasks,
    },
  };
}

function completedEvent(answeredIn?: string): Record<string, unknown> {
  return {
    kind: 'task.completed',
    ts: NOW,
    payload: {
      answered_in: answeredIn || null,
      turn_tasks: [],
    },
  };
}

interface TaskWithRequests extends Record<string, unknown> {
  turn_requests?: Array<TaskWithRequests>;
  events?: Array<Record<string, unknown>>;
}

interface GroupedConv {
  tasks: Array<TaskWithRequests>;
  conversation_id: string;
  state: string;
  updated_at: string;
  task_count: number;
  status: string;
  next_action: string | null;
  next_action_suppressed: boolean;
  viewed_at: string;
}

describe('CT1: two running tasks with shared turn marker → ONE turn, two .said, one .work-live', () => {
  it('renders combined turn with two request bubbles', () => {
    const { app } = loadApp();
    const conv = {
      conversation_id: 'vi-test1',
      state: 'running',
      updated_at: NOW,
      tasks: [
        baseTask(A, 'running', [turnMarkerEvent('turn-1', [A, B]), { kind: 'task.progress', ts: NOW, payload: { step: 'working' } }]),
        baseTask(B, 'running', [turnMarkerEvent('turn-1', [A, B]), { kind: 'task.progress', ts: NOW, payload: { step: 'building' } }]),
      ],
      task_count: 2,
      status: 'running',
      next_action: null,
      next_action_suppressed: false,
      viewed_at: NOW,
    };
    const grouped = app.groupCombinedTurns(conv) as unknown as GroupedConv;
    assert.equal(grouped.tasks.length, 1, 'should group two tasks into one anchor');
    assert.ok(grouped.tasks[0].turn_requests, 'anchor should have turn_requests');
    assert.equal(grouped.tasks[0].turn_requests.length, 2, 'should have two turn requests');
    assert.ok(grouped.tasks[0].events && grouped.tasks[0].events.length >= 2, 'should have merged events');

    // Check the turn_requests contain the right task ids
    const reqIds = grouped.tasks[0].turn_requests!.map((r: Record<string, unknown>) => r.task_id);
    assert.ok(reqIds.includes(A) && reqIds.includes(B), 'turn_requests should contain both task ids');
  });
});

describe('CT2: after completion (member answered_in) → one answer region from anchor', () => {
  it('groups completed turn and uses anchor answer', () => {
    const { app } = loadApp();
    const conv = {
      conversation_id: 'vi-test2',
      state: 'done',
      updated_at: NOW,
      tasks: [
        baseTask(A, 'done', [turnMarkerEvent('turn-2', [A, B]), completedEvent()]),
        baseTask(B, 'done', [turnMarkerEvent('turn-2', [A, B]), completedEvent(A)]),
      ],
      task_count: 2,
      status: 'done',
      next_action: null,
      next_action_suppressed: false,
      viewed_at: NOW,
    };
    const grouped = app.groupCombinedTurns(conv) as unknown as GroupedConv;
    assert.equal(grouped.tasks.length, 1, 'should group two completed tasks into one anchor');
    assert.ok(grouped.tasks[0].turn_requests);
    assert.equal(grouped.tasks[0].turn_requests.length, 2);
    // The anchor should be the one without answered_in - check turn_requests[0] which is the anchor
    const anchorTask = grouped.tasks[0].turn_requests[0] as TaskWithRequests;
    const anchorCompleted = anchorTask.events?.find((e: unknown) => (e as Record<string, unknown>).kind === 'task.completed');
    const anchorPayload = anchorCompleted ? (anchorCompleted as Record<string, unknown>).payload as Record<string, unknown> : null;
    const anchorAnsweredIn = anchorPayload ? anchorPayload.answered_in : null;
    assert.ok(anchorAnsweredIn === null || anchorAnsweredIn === undefined, 'anchor should not have answered_in on its completion');
  });
});

describe('CT3: stable answer cards (2026-12-18) — a member waiting for the operator stays in its turn and anchors it', () => {
  const convOf = (tasks: Array<Record<string, unknown>>) => ({
    conversation_id: 'vi-test3', state: 'awaiting_input', updated_at: NOW, tasks, task_count: tasks.length,
    status: 'awaiting_input', next_action: 'waiting', next_action_suppressed: false, viewed_at: NOW,
  });
  it('groups the waiting member with the running one, the waiting member as the anchor (its question card renders there)', () => {
    const { app } = loadApp();
    const grouped = app.groupCombinedTurns(convOf([
      baseTask(A, 'running', [turnMarkerEvent('turn-3', [A, B])]),
      baseTask(B, 'awaiting_input', [turnMarkerEvent('turn-3', [A, B])]),
    ])) as unknown as GroupedConv;
    assert.equal(grouped.tasks.length, 1, 'one turn while it waits for the operator');
    assert.equal(grouped.tasks[0].task_id, B, 'the waiting member anchors the turn');
    assert.equal(grouped.tasks[0].turn_requests!.length, 2);
  });
  it('a second waiting member still renders on its own, so its question card is kept', () => {
    const { app } = loadApp();
    const C = 'vi-cccccccccccc';
    const grouped = app.groupCombinedTurns(convOf([
      baseTask(A, 'awaiting_input', [turnMarkerEvent('turn-3', [A, B, C])]),
      baseTask(B, 'running', [turnMarkerEvent('turn-3', [A, B, C])]),
      baseTask(C, 'awaiting_input', [turnMarkerEvent('turn-3', [A, B, C])]),
    ])) as unknown as GroupedConv;
    assert.deepEqual(grouped.tasks.map((t) => t.task_id), [A, C]);
    assert.equal(grouped.tasks[0].turn_requests!.length, 2);
  });
});

describe('CT5: stable answer cards (2026-12-18) — an answer never jumps out of the turn or swaps for another', () => {
  const Q = 'vi-dddddddddddd';
  const part = { id: 'w-' + A + '-picture', origin: 'worker', order: 10, at: NOW, rev: 1, title: 'Picture straight from the phone', text: 'The phone could send it.', for_task: Q, folded: true, after_final: false };
  const carrier = (state: string, events: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) =>
    ({ ...baseTask(A, state, [turnMarkerEvent('turn-5', [A, Q]), ...events]), result_summary: state === 'done' ? 'All three changes built.' : null, answer_parts: [part], ...extra });
  const question = (events: Array<Record<string, unknown>>) =>
    ({ ...baseTask(Q, 'done', [turnMarkerEvent('turn-5', [A, Q]), ...events]), request_text: 'why does the picture go back to the Mac?', result_summary: 'The phone could send it. The build waits for your yes.', answer_parts: [] });
  const conv = (tasks: Array<Record<string, unknown>>) => ({ conversation_id: A, state: 'running', updated_at: NOW, tasks, task_count: 2, status: 'running', next_action: null, next_action_suppressed: false, viewed_at: NOW });
  const own = { kind: 'task.completed', event_id: 11, ts: NOW, payload: { answered_in: null } };
  const fin = { kind: 'task.completed', event_id: 20, ts: NOW, payload: { answered_in: null } };

  for (const [label, state, events] of [
    ['while the work runs', 'running', [] as Array<Record<string, unknown>>],
    ['while the turn waits for the operator', 'awaiting_input', [] as Array<Record<string, unknown>>],
    ['after the turn closes', 'done', [fin]],
  ] as const) {
    it(`${label}: the carrier anchors, the message answered on its own keeps its fuller answer in its part, open`, () => {
      const { app } = loadApp();
      const grouped = app.groupCombinedTurns(conv([carrier(state, [...events]), question([own])])) as unknown as GroupedConv;
      assert.equal(grouped.tasks.length, 1, 'one turn, never a separate card');
      assert.equal(grouped.tasks[0].task_id, A, 'the anchor never flips to the answered message');
      const parts = (grouped.tasks[0] as Record<string, unknown>).answer_parts as Array<Record<string, unknown>>;
      assert.equal(parts.length, 1);
      assert.equal(parts[0].text, 'The phone could send it. The build waits for your yes.', 'updated in place with the fuller answer');
      assert.equal(parts[0].folded, false, 'an answer to a message never folds');
    });
  }

  it('a message answered on its own with no shared part gets its own open part, named by the message', () => {
    const { app } = loadApp();
    const grouped = app.groupCombinedTurns(conv([carrier('done', [fin], { answer_parts: [] }), question([own])])) as unknown as GroupedConv;
    const parts = (grouped.tasks[0] as Record<string, unknown>).answer_parts as Array<Record<string, unknown>>;
    assert.equal(parts.length, 1);
    assert.equal(parts[0].for_task, Q);
    assert.equal(parts[0].folded, false);
    assert.match(String(parts[0].title), /^Your message: \u201cwhy does the picture go back to the Mac\?\u201d$/);
  });

  it('a message closed by the shared part (answered_in the carrier) is not shown twice', () => {
    const { app } = loadApp();
    const by = { kind: 'task.completed', event_id: 11, ts: NOW, payload: { answered_in: A, answered_by_part: 'picture' } };
    const grouped = app.groupCombinedTurns(conv([carrier('done', [fin]), { ...question([by]), result_summary: 'The phone could send it.' }])) as unknown as GroupedConv;
    const parts = (grouped.tasks[0] as Record<string, unknown>).answer_parts as Array<Record<string, unknown>>;
    assert.equal(parts.length, 1);
    assert.equal(parts[0].text, 'The phone could send it.');
    assert.equal(parts[0].folded, false);
  });
});

// 2026-12-18 (vi-f4dfa12b8f79): a turn dispatched again writes a fresh marker
// that lists only the messages still open. A message the turn had already
// answered with a shared part kept the old marker, fell out of the turn and
// rendered a second time as its own card below it.
describe('CT7: a message answered by a shared part stays in its turn when the turn is dispatched again', () => {
  const Q = 'vi-dddddddddddd';
  const T1 = '2026-12-18T00:18:00.000Z';
  const T2 = '2026-12-18T00:25:00.000Z';
  const T3 = '2026-12-18T00:40:00.000Z';
  const mk = (g: string, ids: string[], ts: string) => ({ ...turnMarkerEvent(g, ids), ts });
  const part = { id: 'w-' + A + '-deid', origin: 'worker', order: 10, at: T2, rev: 2, title: 'De-identification', text: 'Built, run and checked four times.', for_task: Q, folded: true, after_final: false };
  const by = { kind: 'task.completed', event_id: 11, ts: T2, payload: { answered_in: A, turn_group: 'turn-1', answered_by_part: 'deid' } };
  const answered = { ...baseTask(Q, 'done', [mk('turn-1', [A, B, Q], T1), by]), request_text: 'would it take a lot of effort?', result_summary: 'Built and run once.', answer_parts: [] };
  const conv = (tasks: Array<Record<string, unknown>>) => ({ conversation_id: A, state: 'running', updated_at: T3, tasks, task_count: tasks.length, status: 'running', next_action: null, next_action_suppressed: false, viewed_at: T3 });

  it('while the restarted turn still works: one turn, the answered message inside it, its part shown once and open', () => {
    const { app } = loadApp();
    const grouped = app.groupCombinedTurns(conv([
      { ...baseTask(A, 'running', [mk('turn-1', [A, B, Q], T1), mk('turn-2', [A, B], T3)]), answer_parts: [part] },
      baseTask(B, 'running', [mk('turn-1', [A, B, Q], T1), mk('turn-2', [A, B], T3)]),
      answered,
    ])) as unknown as GroupedConv;
    assert.equal(grouped.tasks.length, 1, 'no second card for the answered message');
    assert.equal(grouped.tasks[0].task_id, A, 'a member still working carries the turn');
    assert.deepEqual(grouped.tasks[0].turn_requests?.map((r) => r.task_id), [A, B, Q]);
    const parts = (grouped.tasks[0] as Record<string, unknown>).answer_parts as Array<Record<string, unknown>>;
    assert.equal(parts.length, 1);
    assert.equal(parts[0].text, 'Built, run and checked four times.', 'the newest shared text, not the older stored one');
    assert.equal(parts[0].folded, false);
  });

  it('after the restarted turn closes: still one turn, carried by the message that closed it', () => {
    const { app } = loadApp();
    const fin = { kind: 'task.completed', event_id: 30, ts: T3, payload: { answered_in: null, turn_tasks: [B] } };
    const inA = { kind: 'task.completed', event_id: 31, ts: T3, payload: { answered_in: A, turn_group: 'turn-2' } };
    const grouped = app.groupCombinedTurns(conv([
      { ...baseTask(A, 'done', [mk('turn-1', [A, B, Q], T1), mk('turn-2', [A, B], T3), fin]), result_summary: 'All done.', answer_parts: [part] },
      baseTask(B, 'done', [mk('turn-1', [A, B, Q], T1), mk('turn-2', [A, B], T3), inA]),
      answered,
    ])) as unknown as GroupedConv;
    assert.equal(grouped.tasks.length, 1);
    assert.equal(grouped.tasks[0].task_id, A);
    assert.equal(((grouped.tasks[0] as Record<string, unknown>).answer_parts as unknown[]).length, 1);
  });

  it('a part-answered message whose answering turn is not in the list keeps its own card (never hide the only copy)', () => {
    const { app } = loadApp();
    const grouped = app.groupCombinedTurns(conv([answered, baseTask(B, 'running', [mk('turn-9', [B, C], T3)]), baseTask(C, 'running', [mk('turn-9', [B, C], T3)])])) as unknown as GroupedConv;
    assert.deepEqual(grouped.tasks.map((t) => t.task_id), [Q, B]);
  });
});

describe('CT4: no marker → today\'s output (no grouping)', () => {
  it('returns conversation unchanged when no turn markers present', () => {
    const { app } = loadApp();
    const conv = {
      conversation_id: 'vi-test4',
      state: 'running',
      updated_at: NOW,
      tasks: [
        baseTask(A, 'running', [{ kind: 'task.progress', ts: NOW, payload: { step: 'working' } }]),
        baseTask(B, 'running', [{ kind: 'task.progress', ts: NOW, payload: { step: 'working' } }]),
      ],
      task_count: 2,
      status: 'running',
      next_action: null,
      next_action_suppressed: false,
      viewed_at: NOW,
    };
    const grouped = app.groupCombinedTurns(conv) as unknown as GroupedConv;
    // Should return the same conversation unchanged
    assert.equal(grouped.tasks.length, 2, 'should not group without turn markers');
    assert.ok(!grouped.tasks[0].turn_requests, 'should not have turn_requests');
    assert.ok(!grouped.tasks[1].turn_requests, 'should not have turn_requests');
  });
});
// Predeploy deep-recheck 2026-10-22: spec D9 groups by the NEWEST turn marker.
// A re-dispatch writes a second marker whose membership can differ (here the
// first run held A+B, the re-dispatch folded C in); the events arrive oldest
// first, so a first-match read grouped A+B and left C as its own turn.
describe('CT5: the newest turn marker decides the group', () => {
  it('groups A, B and C by the re-dispatch marker, not the first one', () => {
    const { app } = loadApp();
    const T1 = '2026-10-22T10:00:00.000Z';
    const T2 = '2026-10-22T10:05:00.000Z';
    const mk = (g: string, ids: string[], ts: string) => ({ ...turnMarkerEvent(g, ids), ts });
    const conv = {
      conversation_id: 'vi-test5',
      state: 'running',
      updated_at: T2,
      tasks: [
        baseTask(A, 'running', [mk('turn-1', [A, B], T1), mk('turn-2', [A, B, C], T2)]),
        baseTask(B, 'running', [mk('turn-1', [A, B], T1), mk('turn-2', [A, B, C], T2)]),
        baseTask(C, 'running', [mk('turn-2', [A, B, C], T2)]),
      ],
      task_count: 3,
      status: 'running',
      next_action: null,
      next_action_suppressed: false,
      viewed_at: T2,
    };
    const grouped = app.groupCombinedTurns(conv) as unknown as GroupedConv;
    assert.equal(grouped.tasks.length, 1, 'one combined turn for the run that answered all three');
    assert.equal(grouped.tasks[0].turn_requests?.length, 3);
  });
});

describe('CT6: only a side-by-side repeated step folds', () => {
  it('keeps a step that recurs later in the run', () => {
    const { app } = loadApp();
    const at = (s: number) => new Date(Date.parse(NOW) + s * 1000).toISOString();
    const step = (s: number, label: string) => ({ kind: 'task.progress', ts: at(s), payload: { step: label } });
    const conv = {
      conversation_id: 'vi-test6',
      state: 'running',
      updated_at: NOW,
      tasks: [
        baseTask(A, 'running', [turnMarkerEvent('turn-6', [A, B]), step(1, 'reading'), step(3, 'writing'), step(5, 'reading')]),
        baseTask(B, 'running', [turnMarkerEvent('turn-6', [A, B]), step(2, 'reading')]),
      ],
      task_count: 2,
      status: 'running',
      next_action: null,
      next_action_suppressed: false,
      viewed_at: NOW,
    };
    const grouped = app.groupCombinedTurns(conv) as unknown as GroupedConv;
    const steps = (grouped.tasks[0].events || [])
      .map((e) => (e.payload as Record<string, unknown> | undefined)?.step)
      .filter((s) => s === 'reading' || s === 'writing');
    assert.deepEqual(steps, ['reading', 'writing', 'reading'], 'the side-by-side duplicate folds; the later recurrence stays');
  });
});

// Merge bookkeeping folds to one display line (2026-12-18): task_steer.py
// writes the SAME turn marker onto every member (and again per redispatch),
// and task_complete.py writes a coverage receipt onto every covered member —
// machine rows the close logic reads member-by-member. The combined turn's
// progress log must show that bookkeeping exactly once, however many prompts
// were merged and however often the turn was redispatched.
describe('CT8: one merge bookkeeping line survives in the merged progress log', () => {
  const T = (s: number) => new Date(Date.parse('2026-12-18T09:00:00.000Z') + s * 1000).toISOString();
  const mk = (g: string, ids: string[], ts: string) => ({ ...turnMarkerEvent(g, ids), ts });
  const coverage = (anchor: string, ts: string) => ({
    kind: 'task.progress',
    ts,
    payload: { step: 'Answered together with your other messages in one reply', coverage_declared_by: anchor },
  });
  const done = (answeredIn: string | null, ts: string) => ({
    kind: 'task.completed',
    ts,
    payload: { answered_in: answeredIn },
  });
  const conv = (tasks: Array<Record<string, unknown>>) => ({
    conversation_id: 'vi-test8', state: 'done', updated_at: T(40), tasks, task_count: 3,
    status: 'done', next_action: null, next_action_suppressed: false, viewed_at: T(40),
  });

  it('exactly one turn_group event and zero coverage_declared_by events survive; the survivor is the oldest merge marker', () => {
    const { app } = loadApp();
    // Three prompts merged, then the turn redispatched with the same
    // membership: each member carries BOTH markers; the covered members also
    // carry close-time coverage receipts, interleaved with the completions
    // exactly the way task_complete.py writes them (the receipt lands on the
    // covered member, the completion of the covering anchor sits between
    // them, so the adjacent-step fold can never collapse them).
    const grouped = app.groupCombinedTurns(conv([
      baseTask(A, 'done', [mk('turn-1', [A, B, C], T(1)), mk('turn-2', [A, B, C], T(5)), done(null, T(20))]),
      baseTask(B, 'done', [mk('turn-1', [A, B, C], T(1)), mk('turn-2', [A, B, C], T(5)), coverage(A, T(10)), done(A, T(11))]),
      baseTask(C, 'done', [mk('turn-1', [A, B, C], T(1)), mk('turn-2', [A, B, C], T(5)), coverage(A, T(30)), done(A, T(31))]),
    ])) as unknown as GroupedConv;
    assert.equal(grouped.tasks.length, 1, 'the three messages group into one combined turn');
    const events = grouped.tasks[0].events || [];
    const markers = events.filter((e) => typeof (e.payload as Record<string, unknown> | undefined)?.turn_group === 'string');
    assert.equal(markers.length, 1, 'one merge marker line no matter how many members or redispatches');
    assert.equal((markers[0].payload as Record<string, unknown>).turn_group, 'turn-1', 'the first/oldest merge marker survives, not a redispatch copy');
    assert.equal(markers[0].ts, T(1), 'the surviving marker is the oldest by time');
    const receipts = events.filter((e) => typeof (e.payload as Record<string, unknown> | undefined)?.coverage_declared_by === 'string');
    assert.equal(receipts.length, 0, 'coverage receipts never reach the merged display stream');
    // The turn markers keep ordering sanity: no second copy anywhere later.
    const markerIdx = events.findIndex((e) => typeof (e.payload as Record<string, unknown> | undefined)?.turn_group === 'string');
    assert.equal(markerIdx, 0, 'the marker sits where the oldest member event sorted');
  });

  it('the fold stays inside the grouped turn: a task outside it keeps its bookkeeping events untouched', () => {
    const { app } = loadApp();
    const D = 'vi-dddddddddddd';
    // A+B form a combined turn; D is an ungrouped task in the same
    // conversation whose events carry the same bookkeeping shapes — they must
    // pass through exactly as they arrived (the filter lives only inside the
    // grouped-turn event merge).
    const grouped = app.groupCombinedTurns(conv([
      baseTask(A, 'done', [mk('turn-1', [A, B], T(1)), done(null, T(20))]),
      baseTask(B, 'done', [mk('turn-1', [A, B], T(1)), coverage(A, T(10)), done(A, T(11))]),
      baseTask(D, 'done', [coverage(D, T(12)), done(null, T(13))]),
    ])) as unknown as GroupedConv;
    assert.equal(grouped.tasks.length, 2, 'the pair groups; the ungrouped task stays its own row');
    const ownRow = grouped.tasks.find((t) => t.task_id === D);
    assert.ok(ownRow, 'the ungrouped task is still present');
    const dEvents = (ownRow!.events || []) as Array<Record<string, unknown>>;
    const dReceipts = dEvents.filter((e) => typeof (e.payload as Record<string, unknown> | undefined)?.coverage_declared_by === 'string');
    assert.equal(dReceipts.length, 1, 'an ungrouped task keeps its coverage receipt event byte-for-byte');
    assert.deepEqual((dReceipts[0] as Record<string, unknown>).ts, T(12));
    const anchor = grouped.tasks.find((t) => t.task_id !== D);
    const aEvents = (anchor!.events || []) as Array<Record<string, unknown>>;
    assert.equal(aEvents.filter((e) => typeof (e.payload as Record<string, unknown> | undefined)?.coverage_declared_by === 'string').length, 0, 'inside the turn the receipt still folds away');
  });
});

describe('CT-WB: a batched anchor RENDERS (workBlock label is reassigned, so it must be a let)', () => {
  // Regression for the 2026-10-23 outage: WP-B5 appended ' · N messages together' to
  // workBlock's `const label`, so every conversation holding a batched task threw
  // "Assignment to constant variable" inside renderConversationBody and stayed on
  // 'Loading…' forever. The earlier tests only checked the source text contained the
  // label, which certified the crash; this one runs the renderer against #conv-body.
  it('renderConversationBody does not throw for an anchor with 3 turn_requests and shows the label', () => {
    const { app, doc } = loadApp();
    const conv = {
      conversation_id: 'vi-testwb',
      state: 'done',
      updated_at: NOW,
      tasks: [
        baseTask(A, 'done', [turnMarkerEvent('turn-1', [A, B, C]), { kind: 'task.progress', ts: NOW, payload: { step: 'working' } }, completedEvent()]),
        baseTask(B, 'done', [turnMarkerEvent('turn-1', [A, B, C]), completedEvent(A)]),
        baseTask(C, 'done', [turnMarkerEvent('turn-1', [A, B, C]), completedEvent(A)]),
      ],
      task_count: 3,
      status: 'done',
      next_action: null,
      next_action_suppressed: false,
      viewed_at: NOW,
    };
    const grouped = app.groupCombinedTurns(conv) as unknown as GroupedConv;
    assert.equal(grouped.tasks[0].turn_requests?.length, 3, 'precondition: the anchor carries 3 turn requests');
    app.state.conversationId = 'vi-testwb';
    assert.doesNotThrow(() => app.renderConversationBody(grouped as unknown as Record<string, unknown>), 'the batched anchor must render');
    const body = doc.byId.get('conv-body');
    assert.ok(body, 'the mock document exposes #conv-body');
    const rendered = textOf(body);
    assert.ok(rendered.includes('3 messages together'), 'the work line names the batched messages: ' + rendered.slice(0, 200));
  });
});

// --- covered follow-ups (2026-12-01): a parked message the running reply answered ---

function convOf(tasks: Array<Record<string, unknown>>, task_count?: number) {
  return {
    conversation_id: 'vi-covered',
    state: 'done',
    updated_at: NOW,
    tasks,
    task_count: task_count ?? tasks.length,
    status: 'done',
    next_action: null,
    next_action_suppressed: false,
    viewed_at: NOW,
  };
}

/** A message parked as a follow-up, then closed `done` by the running reply's --covers. */
function coveredTask(id: string, answeredIn: string, createdAt: string = NOW): Record<string, unknown> {
  return {
    ...baseTask(id, 'done', [{
      kind: 'task.completed',
      ts: NOW,
      payload: { answered_in: answeredIn, covered_while_parked: true, turn_tasks: [] },
    }]),
    created_at: createdAt,
    followup: { state: 'covered', kind: 'queue' },
  };
}

describe('covered follow-ups join the turn that answered them', () => {
  it('a covered task leaves the list; the answering task gains turn_requests = [itself, covered]; task_count drops by one; inputs are not mutated', () => {
    const { app } = loadApp();
    const conv = convOf([
      baseTask(A, 'done', [completedEvent()]),
      coveredTask(B, A),
    ], 2);
    const out = app.attachCoveredFollowups(conv) as unknown as GroupedConv;
    assert.equal(out.tasks.length, 1, 'the covered message is not a turn of its own');
    assert.equal(out.tasks[0].task_id, A);
    const reqs = out.tasks[0].turn_requests!;
    assert.equal(reqs.length, 2);
    assert.equal(reqs[0].task_id, A, 'the covering task itself leads when it had no turn_requests');
    assert.equal(reqs[1].task_id, B);
    assert.ok(!('events' in (reqs[1] as object)), 'request copies drop events, like groupCombinedTurns');
    assert.equal(out.task_count, 1, 'task_count drops by the number removed');
    // no input mutation
    assert.equal(conv.tasks.length, 2);
    assert.ok(!conv.tasks[0].turn_requests, 'the input covering task is untouched');
    assert.ok(conv.tasks[1].events, 'the input covered task keeps its events');
  });

  it('an answering task that already has turn_requests (a batch anchor) gets the covered task appended after the existing members', () => {
    const { app } = loadApp();
    const first = { task_id: 'vi-zzzzzzzzzzzz', request_text: 'first of the batch' };
    const anchor = { ...baseTask(A, 'done', [completedEvent()]), turn_requests: [first] };
    const conv = convOf([anchor, coveredTask(B, A)], 2);
    const out = app.attachCoveredFollowups(conv) as unknown as GroupedConv;
    assert.equal(out.tasks.length, 1);
    const reqs = out.tasks[0].turn_requests!;
    assert.equal(reqs.length, 2);
    assert.equal(reqs[0], first, 'the existing member stays first, by identity');
    assert.equal(reqs[1].task_id, B, 'the covered task appends after the existing members');
    assert.equal(out.task_count, 1);
  });

  it('two covered tasks join in send order (created_at, then task_id)', () => {
    const { app } = loadApp();
    const T_EARLY = '2026-10-22T09:00:00.000Z';
    const T_LATE = '2026-10-22T09:30:00.000Z';
    const conv = convOf([
      baseTask(A, 'done', [completedEvent()]),
      coveredTask('vi-dddddddddddd', A, T_LATE), // same ts as C; task_id sorts after it
      coveredTask(B, A, T_EARLY),
      coveredTask(C, A, T_LATE),
    ], 4);
    const out = app.attachCoveredFollowups(conv) as unknown as GroupedConv;
    assert.equal(out.tasks.length, 1);
    const reqs = out.tasks[0].turn_requests!;
    assert.deepEqual(reqs.map((r) => r.task_id), [A, B, C, 'vi-dddddddddddd'],
      'send order: earliest created_at first; ties by task_id');
    assert.equal(out.task_count, 1);
  });

  it('a covered task whose answering turn is NOT in the list returns conv unchanged (same object) — never hide the only copy', () => {
    const { app } = loadApp();
    const conv = convOf([coveredTask(B, 'vi-ffffffffffff')], 1);
    assert.equal(app.attachCoveredFollowups(conv), conv);
  });

  it('a done member whose completion lacks covered_while_parked (an ordinary batched answer) is neither attached nor removed', () => {
    const { app } = loadApp();
    const conv = convOf([
      baseTask(A, 'done', [completedEvent()]),
      baseTask(B, 'done', [completedEvent(A)]), // answered_in set, covered_while_parked absent
    ], 2);
    assert.equal(app.attachCoveredFollowups(conv), conv);
    assert.equal(app.coveredFollowupOf(conv.tasks[1]), null);
  });

  it('the render call site attaches covered follow-ups AFTER grouping', () => {
    assert.ok(APP_SRC.includes('conversationTurns(foldAnswerVersions(attachCoveredFollowups(groupCombinedTurns('),
      'renderConversationBody must call attachCoveredFollowups(groupCombinedTurns(...))');
  });
});
