/**
 * Live-pane vm smoke (AI-246 v2/v3, WP-H): public/app.js is a classic script —
 * every top-level function is a global — so the whole file evaluates inside
 * `new Function` against a minimal DOM mock, the same harness pattern as
 * answer-shapes.test.ts (which shadows the DOM globals to undefined). The
 * file's only top-level side effects are the two fullscreenchange listener
 * registrations and the trailing boot() call: the document mock captures the
 * first, and the loader strips the second — the smoke drives the live pane
 * by hand instead of booting the app.
 *
 * The invariant under test (SPEC gate 4): NO page input leaves the client
 * while the pane is not fullscreen (choosing a screen is not page input). Two independent checks enforce it — the
 * strictly-remote listeners (pane keydown, type-field input) attach only on
 * fullscreen entry and detach on exit, and postInput() (the single funnel
 * every command exits through) refuses to send while liveInput.on is false.
 * v3 splits the surface: the img's gesture listeners attach at pane MOUNT
 * and serve LOCAL view zoom/pan in both modes — this suite exercises both
 * halves plus the gesture→command mapping and the displayed→page coordinate
 * math through the view transform.
 */

import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

const TASK = 'vi-livepane01';

// --- minimal DOM mock ----------------------------------------------------------
//
// Just enough surface for the live-pane code to run: listener capture on
// document (fullscreenchange) and on elements (the gesture listeners),
// classList, fullscreen enter/exit that fire fullscreenchange like a real
// browser, getBoundingClientRect + naturalWidth/Height for the coordinate
// math, and focus/blur on the type field.

interface MockElement {
  tagName: string;
  nodeType: number; // 1 — h() nests element children only for nodeType-truthy nodes
  listeners: Record<string, Array<{ fn: (e: any) => void; opts: unknown }>>;
  classes: Set<string>;
  classList: {
    add: (c: string) => void;
    remove: (c: string) => void;
    contains: (c: string) => boolean;
  };
  attrs: Record<string, string>;
  children: unknown[];
  value: string;
  focused: boolean;
  rect: { left: number; top: number; width: number; height: number };
  naturalWidth: number;
  naturalHeight: number;
  isConnected: boolean;
  className: string;
  style: Record<string, string>;
  // v3 view math reads transform-immune layout values, not the client rect
  offsetLeft: number;
  offsetTop: number;
  offsetWidth: number;
  offsetHeight: number;
  clientWidth: number;
  clientHeight: number;
  firstChild: unknown;
  // Element-removal surface (wp-fix-lp defect 5): the drag-arm marker is
  // removed through DOM removal — the mock tracks the parent link append()
  // sets and flags remove() calls, so a test can name the specific mark.
  parent: MockElement | null;
  removed: boolean;
  remove: () => void;
  addEventListener: (type: string, fn: (e: any) => void, opts?: unknown) => void;
  removeEventListener: (type: string, fn: (e: any) => void) => void;
  dispatch: (type: string, ev: unknown) => void;
  setAttribute: (k: string, v: string) => void;
  append: (...kids: unknown[]) => void;
  replaceChildren: (...kids: unknown[]) => void;
  focus: () => void;
  blur: () => void;
  getBoundingClientRect: () => MockElement['rect'];
  closest: () => null;
  querySelector: (sel: string) => MockElement | null;
  requestFullscreen?: () => Promise<void>;
  webkitRequestFullscreen?: () => Promise<void>;
  listenerCount: () => number;
}

function makeElement(tag: string, doc: MockDocument, fullscreenCapable: boolean): MockElement {
  const el = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    listeners: {} as MockElement['listeners'],
    classes: new Set<string>(),
    attrs: {} as Record<string, string>,
    children: [] as unknown[],
    value: '',
    focused: false,
    rect: { left: 0, top: 0, width: 400, height: 200 },
    naturalWidth: 800,
    naturalHeight: 400,
    isConnected: true,
    className: '',
    style: {} as Record<string, string>,
    // The default element box: 400×200 at (0,0) — matches the pre-v3 rect
    // fixture so the coordinate math keeps its clean 2× scale on an 800×400
    // page.
    offsetLeft: 0,
    offsetTop: 0,
    offsetWidth: 400,
    offsetHeight: 200,
    clientWidth: 400,
    clientHeight: 200,
    parent: null,
    removed: false,
  } as MockElement;
  el.remove = () => {
    el.removed = true;
    if (el.parent) {
      const i = el.parent.children.indexOf(el);
      if (i >= 0) el.parent.children.splice(i, 1);
      el.parent = null;
    }
  };
  Object.defineProperty(el, 'firstChild', {
    get: () => el.children[0] ?? null,
    configurable: true,
  });
  el.classList = {
    add: (c) => el.classes.add(c),
    remove: (c) => el.classes.delete(c),
    contains: (c) => el.classes.has(c),
  };
  el.addEventListener = (type, fn, opts) => {
    (el.listeners[type] ||= []).push({ fn, opts });
  };
  el.removeEventListener = (type, fn) => {
    el.listeners[type] = (el.listeners[type] || []).filter((l) => l.fn !== fn);
  };
  el.dispatch = (type, ev) => {
    for (const l of [...(el.listeners[type] || [])]) l.fn(ev);
  };
  el.setAttribute = (k, v) => {
    el.attrs[k] = String(v);
  };
  el.append = (...kids) => {
    for (const k of kids) {
      const c = k as MockElement;
      if (c && typeof c === 'object' && 'children' in c) c.parent = el;
      el.children.push(k);
    }
  };
  el.replaceChildren = (...kids) => {
    el.children = kids;
  };
  el.focus = () => {
    el.focused = true;
  };
  el.blur = () => {
    el.focused = false;
  };
  el.getBoundingClientRect = () => el.rect;
  el.closest = () => null;
  // Real enough for the live pane's remount path: a recursive className
  // search over children (h() assigns className, not a class attribute).
  el.querySelector = (sel: string) => {
    const want = sel.replace(/^\./, '');
    const walk = (kids: unknown[]): MockElement | null => {
      for (const k of kids) {
        const c = k as MockElement;
        if (!c || typeof c !== 'object' || !Array.isArray(c.children)) continue;
        if (String(c.className || '').split(/\s+/).includes(want)) return c;
        const found = walk(c.children);
        if (found) return found;
      }
      return null;
    };
    return walk(el.children);
  };
  el.listenerCount = () =>
    Object.values(el.listeners).reduce((n, arr) => n + arr.length, 0);
  if (fullscreenCapable) {
    // Mirrors the real browser: the promise resolves, fullscreenElement is
    // set, and a fullscreenchange event fires — entering is a request, not a
    // flag, and app.js arms capture from the event.
    el.requestFullscreen = () => {
      doc.fullscreenElement = el;
      doc.fire('fullscreenchange');
      return Promise.resolve();
    };
  }
  return el;
}

interface MockDocument {
  fullscreenElement: MockElement | null;
  hidden: boolean;
  listeners: Record<string, Array<(e?: any) => void>>;
  byId: Map<string, MockElement>;
  addEventListener: (type: string, fn: (e?: any) => void) => void;
  removeEventListener: (type: string, fn: (e?: any) => void) => void;
  fire: (type: string) => void;
  exitFullscreen: () => Promise<void>;
  getElementById: (id: string) => MockElement | null;
  createElement: (tag: string) => MockElement;
  createElementNS: (ns: string, tag: string) => MockElement;
  createTextNode: (t: string) => { nodeType: number; textContent: string };
  documentElement: MockElement;
}

function makeDocument(): MockDocument {
  const doc = {
    fullscreenElement: null,
    hidden: false,
    listeners: {} as MockDocument['listeners'],
    byId: new Map<string, MockElement>(),
    documentElement: null,
  } as unknown as MockDocument;
  doc.addEventListener = (type, fn) => {
    (doc.listeners[type] ||= []).push(fn);
  };
  doc.removeEventListener = (type, fn) => {
    doc.listeners[type] = (doc.listeners[type] || []).filter((f) => f !== fn);
  };
  doc.fire = (type) => {
    for (const fn of [...(doc.listeners[type] || [])]) fn();
  };
  doc.exitFullscreen = () => {
    doc.fullscreenElement = null;
    doc.fire('fullscreenchange');
    return Promise.resolve();
  };
  // The v3 arm() drives the real mountLivePane, which needs the live-slot
  // element the conversation render would have made — tests register one.
  doc.getElementById = (id) => doc.byId.get(id) ?? null;
  doc.createElement = (tag) => makeElement(tag, doc, false);
  // h() builds the pane's buttons with inline SVG icons (expandIcon,
  // crossIcon) — svgEl goes through createElementNS.
  doc.createElementNS = (_ns, tag) => makeElement(tag, doc, false);
  doc.createTextNode = (t) => ({ nodeType: 3, textContent: t });
  doc.documentElement = makeElement('html', doc, false);
  return doc;
}

// --- the harness ----------------------------------------------------------------

interface Harness {
  app: any;
  doc: MockDocument;
  nav: Record<string, unknown>;
  win: { fire: (type: string) => void };
  calls: Array<{ url: string; opts: { method?: string; headers?: Record<string, string>; body?: string } }>;
  /** The commands that left, in order; those of a batch one by one. */
  bodies: () => Array<Record<string, unknown>>;
  arm: (opts?: { fullscreenApi?: boolean; dims?: { w: number; h: number } | null }) => {
    img: MockElement;
    pane: MockElement;
    viewport: MockElement;
    typeInput: MockElement;
    urlInput: MockElement;
  };
}

function loadApp(opts: { postMs?: number } = {}): Harness {
  // LIVE_PANE_JS points at another copy, as APP_JS does below: public/ is served
  // to phones straight from the tree, so a change is tried out elsewhere first.
  const paneJsEnv = process.env.LIVE_PANE_JS;
  let paneSrc = readFileSync(paneJsEnv ? resolve(PKG_ROOT, paneJsEnv) : join(PKG_ROOT, 'public', 'live-pane.js'), 'utf8');
  if (opts.postMs !== undefined) {
    const shortened = paneSrc.replace(/const LIVE_POST_MS = \d+;/, `const LIVE_POST_MS = ${opts.postMs};`);
    assert.notEqual(shortened, paneSrc, 'the POST limit was not found to shorten');
    paneSrc = shortened;
  }
  // APP_JS (inline-links.test.ts convention) points the loader at a different
  // app.js — used when a concurrent session has the real file mid-rewrite.
  const appJsEnv = process.env.APP_JS;
  const appJsPath = appJsEnv ? resolve(PKG_ROOT, appJsEnv) : join(PKG_ROOT, 'public', 'app.js');
  const appSrc = readFileSync(appJsPath, 'utf8');
  // Strip the boot() call — the one top-level entry point the smoke does not
  // want (it would run the login view against the mock). Everything else at
  // top level is declarations plus the fullscreenchange registrations, which
  // the document mock captures for the native-path tests.
  const stripped = appSrc.replace(/\nboot\(\);\s*$/, '\n');
  assert.notEqual(stripped.length, appSrc.length, 'the trailing boot() call was not found to strip');
  // Browser order: live-pane.js evals before app.js (the pane's globals must
  // exist when app.js's own top-level code could reach stopLiveWatch()).
  const src = paneSrc + '\n;\n' + stripped;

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
    src +
      '\n; return { liveInput, liveWatch, liveView, state, postInput, toPagePoint,' +
      ' livePageDims, livePaintedRect, liveDeltaScale, enterLiveFullscreen, setLiveKeyboard,' +
      ' enterCssFullscreen, exitLiveFullscreen, onLiveFullscreenChange,' +
      ' setLiveInputActive, attachLiveInput, attachLiveView, detachLiveInput,' +
      ' teardownLiveInput, noteLiveDims,' +
      ' onLiveTouchStart, onLiveTouchMove, onLiveTouchEnd, onLiveTouchCancel,' +
      ' onLiveMouseDown, onLiveMouseMove, onLiveMouseUp, onLiveWheel,' +
      ' onLiveDblClick, onLiveTypeInput, onLiveKeyDown, sendLiveKey,' +
      ' sendLiveScroll, mountLivePane, deactivateLive,' +
      ' syncLiveSpinner, onLiveImgLoad, LIVE_STALL_MS,' +
      ' liveStatusTick, liveFrameTick,' +
      ' LIVE_KEYS, LIVE_TAP_MAX_PX, LIVE_TAP_MAX_MS, LIVE_LONGPRESS_MS,' +
      ' LIVE_SCROLL_FLUSH_MS, LIVE_DRAG_ARM_MS, LIVE_DRAG_FLUSH_MS, LIVE_DRAG_MARK_MS,' +
      ' LIVE_INPUT_INFLIGHT_MAX, LIVE_DBLTAP_MS,' +
      ' LIVE_DBLTAP_ZOOM, openComposer, replySteerMode,' +
      // WP-4 (2026-09-22): let a test rebind the app.js function declarations
      // the pane's onclick closes over — assigning to an app property does NOT
      // reach the closure binding, so the setter must run inside the factory
      // scope itself.
      ' stubOpenComposer: (fn) => { openComposer = fn; },' +
      ' stubReplySteerMode: (fn) => { replySteerMode = fn; },' +
      // wp-fix-lp defect 2: the drag serializer must be observed while a POST
      // is still in flight — fetch must defer. Same rebinding caveat as
      // openComposer: assign inside the factory scope.
      ' stubFetch: (fn) => { fetch = fn; },' +
      // The page-hold tests drive the REAL refreshConversation; only the body
      // render (too big for this mock DOM) is stood in for.
      ' refreshConversation, stubRenderConversationBody: (fn) => { renderConversationBody = fn; } };'
  );

  const doc = makeDocument();
  const calls: Harness['calls'] = [];
  const fetchMock = (url: string, opts: Harness['calls'][number]['opts']) => {
    calls.push({ url, opts });
    return Promise.resolve({
      status: 200,
      ok: true,
      json: () => Promise.resolve({ ok: true, seq: calls.length }),
    });
  };
  const storage = new Map<string, string>([['vi.session_token', 'sess-tok']]);
  const localStorageMock = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, String(v)),
    removeItem: (k: string) => void storage.delete(k),
  };
  // The window mock captures listeners the same way the document mock does —
  // v3 arms a resize listener on it while the view is zoomed.
  const winListeners: Record<string, Array<() => void>> = {};
  const win = {
    addEventListener: (t: string, fn: () => void) => {
      (winListeners[t] ||= []).push(fn);
    },
    removeEventListener: (t: string, fn: () => void) => {
      winListeners[t] = (winListeners[t] || []).filter((f) => f !== fn);
    },
    fire: (t: string) => {
      for (const fn of [...(winListeners[t] || [])]) fn();
    },
  };
  const nav = {}; // a test puts a clipboard on it
  const app = factory(
    doc,
    win,
    localStorageMock,
    nav,
    {}, // history
    {}, // location
    fetchMock,
    () => ({ getPropertyValue: () => '' }), // getComputedStyle
    class {}, // WebSocket — ws-push cutover: the app opens a WebSocket here now
    class {}, // Image
    class {} // Notification
  );

  return {
    app,
    doc,
    nav,
    win,
    calls,
    bodies: () => calls.flatMap((c) => {
      const body = JSON.parse(String(c.opts.body));
      return body.type === 'batch' ? body.cmds : [body];
    }),
    arm: (opts = {}) => {
      // v3 arms the pane for real: the slot element the conversation render
      // would have created is registered, and mountLivePane builds the pane —
      // viewport wrapper, img, toolbar, type field — attaching the view-gesture
      // listeners exactly as production does.
      const slot = makeElement('div', doc, false);
      doc.byId.set('live-slot-' + TASK, slot);
      app.liveWatch.active = TASK;
      app.liveWatch.dims.set(TASK, opts.dims === undefined ? { w: 800, h: 400 } : opts.dims);
      // livePageDims keys the status dims off liveInput.taskId (the task being
      // driven), which enterLiveFullscreen sets — the pure mapping tests skip
      // fullscreen, so arm() seeds it to mirror the driven state.
      app.liveInput.taskId = TASK;
      app.mountLivePane(TASK);
      const img = app.liveWatch.img as MockElement;
      const pane = app.liveInput.pane as MockElement;
      const viewport = app.liveWatch.viewport as MockElement;
      const typeInput = app.liveInput.typeInput as MockElement;
      const urlInput = app.liveInput.urlInput as MockElement;
      if (opts.fullscreenApi !== false) {
        // h()-built elements are not fullscreen-capable in the mock — give the
        // pane the same requestFullscreen a real one carries.
        pane.requestFullscreen = () => {
          doc.fullscreenElement = pane;
          doc.fire('fullscreenchange');
          return Promise.resolve();
        };
      }
      return { img, pane, viewport, typeInput, urlInput };
    },
  };
}

// --- event fixtures ---------------------------------------------------------------

const ev = (over: Record<string, unknown> = {}) => ({ preventDefault() {}, ...over });
const pt = (x: number, y: number) => ({ clientX: x, clientY: y });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A fetch that records calls into the harness's `calls` array but does not
 * resolve until told — the way a test holds input POSTs "in flight" to prove
 * cap behaviour (defect 1) and POST ordering (defect 2). api() reads
 * res.headers/res.json on resolution, so the released value carries both.
 */
function deferredFetch(app: Harness['app'], calls: Harness['calls']) {
  const resolvers: Array<() => void> = [];
  app.stubFetch((url: string, opts: Harness['calls'][number]['opts']) => {
    calls.push({ url, opts });
    return new Promise((res) => {
      resolvers.push(() =>
        res({
          status: 200,
          ok: true,
          headers: { get: () => null },
          json: () => Promise.resolve({ ok: true, seq: calls.length }),
        } as unknown as Response));
    });
  });
  return {
    releaseAt: (i: number) => resolvers[i] && resolvers[i](),
    releaseAll: () => resolvers.forEach((r) => r()),
    pending: () => resolvers.length,
  };
}

// --- the pane head's honesty + chat path (WP-4, 2026-09-22) ----------------------
//
// The pane says what it IS — remote control of the agent's page — and offers
// the chat path (message the agent) beside take-over, so an operator who wants
// to TALK to the worker is not funneled into page input.

describe('pane head — remote-control honesty + Message the agent', () => {
  const els = (kids: unknown[]): MockElement[] =>
    kids.filter((k): k is MockElement => typeof (k as MockElement)?.tagName === 'string');
  const textOf = (el: MockElement): string =>
    el.children
      .map((c) => (typeof (c as { textContent?: string }).textContent === 'string'
        ? (c as { textContent: string }).textContent
        : ''))
      .join('');

  it('the head reads "Remote control — this drives the page, not the agent"', () => {
    const { arm } = loadApp();
    const { pane } = arm();
    const head = els(pane.children)[0];
    const label = els(head.children).find((c) => c.className.includes('live-label'));
    assert.ok(label, 'the head must carry the .live-label span');
    assert.equal(textOf(label), 'Remote control — this drives the page, not the agent');
  });

  it('the type field placeholder says it types into the page, not a message to the agent', () => {
    const { arm } = loadApp();
    const { typeInput } = arm();
    assert.equal(typeInput.attrs['placeholder'], 'Type into the page — not a message to the agent');
  });

  it('"Message the agent" opens the text sheet continuing the live conversation', () => {
    const { app, arm } = loadApp();
    const { pane } = arm();
    const conv = { state: 'running', latest_task_id: 'vi-ct1234567890' };
    app.state.conversation = conv;
    const seen: unknown[] = [];
    app.stubOpenComposer((opts: unknown) => { seen.push(opts); });
    app.stubReplySteerMode(() => 'interrupt');
    const head = els(pane.children)[0];
    const msgBtn = els(head.children).find((c) => c.attrs['aria-label'] === 'Message the agent');
    assert.ok(msgBtn, 'a "Message the agent" button must sit in the pane head');
    msgBtn.dispatch('click', {});
    assert.equal(seen.length, 1, 'the click must open the text sheet exactly once');
    assert.deepEqual(seen[0], {
      continuesTaskId: 'vi-ct1234567890',
      steer: 'interrupt',
      conv,
    });
  });

  it('"Message the agent" is a no-op while no conversation is open', () => {
    const { app, arm } = loadApp();
    const { pane } = arm();
    app.state.conversation = null;
    const seen: unknown[] = [];
    app.stubOpenComposer((opts: unknown) => { seen.push(opts); });
    const head = els(pane.children)[0];
    const msgBtn = els(head.children).find((c) => c.attrs['aria-label'] === 'Message the agent');
    assert.ok(msgBtn);
    msgBtn.dispatch('click', {});
    assert.equal(seen.length, 0);
  });
});


describe('fullscreen gating — no input POST while not fullscreen', () => {
  it('liveInput.on starts false and every gesture path stays silent', () => {
    const { app, calls, arm } = loadApp();
    arm(); // pane + img wired, but fullscreen never entered
    assert.equal(app.liveInput.on, false);
    const touch = { ...ev(), touches: [pt(100, 50)], changedTouches: [pt(100, 50)] };
    app.onLiveTouchStart(touch);
    app.onLiveTouchMove({ ...ev(), touches: [pt(100, 20)] });
    app.onLiveTouchEnd({ ...ev(), touches: [], changedTouches: [pt(100, 50)] });
    app.onLiveMouseDown(ev({ clientX: 100, clientY: 50 }));
    app.onLiveMouseUp(ev({ clientX: 100, clientY: 50 }));
    app.onLiveWheel(ev({ clientX: 100, clientY: 50, deltaX: 0, deltaY: 120, deltaMode: 0 }));
    app.onLiveDblClick(ev({ clientX: 100, clientY: 50 }));
    app.onLiveKeyDown(ev({ key: 'Enter', code: 'Enter', target: app.liveInput.typeInput }));
    app.onLiveTypeInput();
    app.sendLiveScroll({ x: 200, y: 100 }, 0, 40);
    app.postInput({ type: 'tap', x: 1, y: 1 }); // the funnel itself, bypassing gestures
    assert.equal(calls.length, 0, 'no input POST may leave the client outside fullscreen');
  });

  it('postInput also refuses when the driven task does not match the watched one', () => {
    const { app, calls, arm } = loadApp();
    arm();
    app.enterLiveFullscreen(TASK);
    assert.equal(app.liveInput.on, true);
    app.liveInput.taskId = 'vi-other-task'; // gate half two: taskId must equal liveWatch.active
    app.postInput({ type: 'tap', x: 1, y: 1 });
    assert.equal(calls.length, 0);
    app.liveInput.taskId = TASK;
    app.postInput({ type: 'tap', x: 1, y: 1 });
    assert.equal(calls.length, 1);
    app.exitLiveFullscreen();
  });
});

// --- fullscreen entry/exit -----------------------------------------------------------

describe('expand → fullscreen → exit lifecycle', () => {
  it('native Fullscreen API path: view listeners attach at mount; enter arms remote capture, exit detaches only it', async () => {
    const { app, arm } = loadApp();
    const { img, pane, typeInput } = arm();
    // v3: the img's gesture surface attaches at MOUNT and works in watch-only
    // — view gestures are not input. Only the strictly-remote listeners wait
    // for fullscreen.
    for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'mousedown', 'mousemove', 'mouseup', 'wheel', 'dblclick']) {
      assert.ok((img.listeners[type] || []).length > 0, `img must listen for ${type} from mount`);
    }
    assert.equal(pane.listenerCount(), 0, 'no remote-input listeners before fullscreen');
    assert.equal(typeInput.listenerCount(), 0, 'no type-field listener before fullscreen');
    app.enterLiveFullscreen(TASK);
    assert.equal(app.liveInput.on, true, 'fullscreenchange armed the input gate');
    assert.equal(app.liveInput.fallback, false);
    assert.ok((pane.listeners['keydown'] || []).length > 0, 'pane must listen for keydown');
    assert.ok((typeInput.listeners['input'] || []).length > 0, 'type field must listen for input');
    assert.equal(typeInput.focused, false, 'entering must NOT focus the type field: the keyboard is opt-in');
    app.setLiveKeyboard(true);
    assert.equal(typeInput.focused, true, 'the Keyboard toggle focuses the type field');
    app.exitLiveFullscreen();
    assert.equal(app.liveInput.on, false);
    assert.equal(img.listenerCount(), 10, 'exit leaves the mount-attached view listeners (9 gesture + the spinner load listener) in place');
    assert.equal(pane.listenerCount(), 0, 'exit detached the pane keydown listener');
    assert.equal(typeInput.listenerCount(), 0, 'exit detached the type-field listener');
    assert.deepEqual(app.liveInput.detach, []);
    assert.equal(typeInput.value, '', 'the type field clears on exit');
  });

  it('CSS fallback path (API absent): live-fullscreen class toggles with the gate', () => {
    const { app, arm } = loadApp();
    const { pane } = arm({ fullscreenApi: false });
    app.enterLiveFullscreen(TASK);
    assert.equal(app.liveInput.on, true);
    assert.equal(app.liveInput.fallback, true);
    assert.ok(pane.classes.has('live-fullscreen'));
    app.exitLiveFullscreen();
    assert.equal(app.liveInput.on, false);
    assert.equal(app.liveInput.fallback, false);
    assert.ok(!pane.classes.has('live-fullscreen'));
  });

  it('a denied fullscreen request lands on the CSS fallback', async () => {
    const { app, doc, arm } = loadApp();
    const { pane } = arm();
    pane.requestFullscreen = () => Promise.reject(new Error('denied'));
    app.enterLiveFullscreen(TASK);
    await sleep(0); // let the rejection reach .catch(enterCssFullscreen)
    assert.equal(app.liveInput.on, true);
    assert.equal(app.liveInput.fallback, true);
    assert.ok(pane.classes.has('live-fullscreen'));
    app.exitLiveFullscreen();
    assert.equal(doc.fullscreenElement, null);
  });
});

// --- gesture → command mapping --------------------------------------------------------

describe('gesture → command mapping', () => {
  // Pane fixture: img paints 400×200 CSS px at (0,0); the page is 800×400, so
  // displayed→page is a clean 2× scale in both axes.
  function armedFullscreen() {
    const h = loadApp();
    h.arm();
    h.app.enterLiveFullscreen(TASK);
    return h;
  }

  it('tap → POST {type:tap, x, y} in page pixels with the bearer header, after the double-tap delay', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    // v3: the tap waits out the ~280ms double-tap window before posting.
    assert.equal(calls.length, 0, 'the tap must not post before the disambiguation window closes');
    await sleep(app.LIVE_DBLTAP_MS + 30);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/v1/live/' + TASK + '/input');
    assert.equal(calls[0].opts.method, 'POST');
    assert.equal(calls[0].opts.headers?.['Authorization'], 'Bearer sess-tok');
    assert.deepEqual(bodies()[0], { type: 'tap', x: 200, y: 100 });
    app.exitLiveFullscreen();
  });

  it('mouse click under 10px is a tap too', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveMouseDown(ev({ clientX: 40, clientY: 40 }));
    app.onLiveMouseUp(ev({ clientX: 44, clientY: 43 }));
    await sleep(app.LIVE_DBLTAP_MS + 30);
    assert.equal(calls.length, 1);
    assert.deepEqual(bodies()[0], { type: 'tap', x: 88, y: 86 });
    app.exitLiveFullscreen();
  });

  it('swipe past 10px becomes a scroll carrying page-pixel deltas', () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    app.onLiveTouchMove(ev({ touches: [pt(100, 60)] })); // finger up 40 → content down 40
    assert.equal(calls.length, 1);
    assert.deepEqual(bodies()[0], {
      type: 'scroll',
      x: 200, // toPagePoint(100, 100): the gesture's start
      y: 200,
      deltaX: 0,
      deltaY: 80, // 40 displayed px × 2 page scale
    });
    app.exitLiveFullscreen();
  });

  it('rapid scrolls collapse into the <=20/s flush', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveWheel(ev({ clientX: 100, clientY: 100, deltaX: 0, deltaY: 120, deltaMode: 0 }));
    app.onLiveWheel(ev({ clientX: 100, clientY: 100, deltaX: 0, deltaY: 120, deltaMode: 0 }));
    assert.equal(calls.length, 1, 'the first of the burst sends immediately');
    await sleep(app.LIVE_SCROLL_FLUSH_MS + 30);
    assert.equal(calls.length, 2, 'the merged remainder flushes once');
    assert.deepEqual(bodies()[1], { type: 'scroll', x: 200, y: 200, deltaX: 0, deltaY: 240 });
    app.exitLiveFullscreen();
  });

  it('touch: press-and-hold ~400ms then move → dragstart, dragmove..., dragend (serialized)', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    // Wait for drag arm (400ms)
    await sleep(app.LIVE_DRAG_ARM_MS + 50);
    // Move — should send dragstart; the first dragmove rides the serializer
    // behind it (wp-fix-lp: drag-phase commands never leave in parallel).
    app.onLiveTouchMove(ev({ touches: [pt(120, 110)] }));
    assert.equal(calls.length, 1, 'dragstart posts first, dragmove queues behind it');
    assert.deepEqual(bodies()[0], { type: 'dragstart', x: 200, y: 200 });
    await sleep(0); // dragstart settled -> queued dragmove posts
    assert.equal(calls.length, 2);
    assert.equal(bodies()[1].type, 'dragmove');
    // Second move — should coalesce into one dragmove flush
    app.onLiveTouchMove(ev({ touches: [pt(140, 120)] }));
    await sleep(0);
    assert.equal(calls.length, 2, 'dragmove coalesced');
    // End — should send dragend
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(140, 120)] }));
    await sleep(app.LIVE_DRAG_FLUSH_MS + 40); // queued coalesced move, then dragend
    assert.equal(bodies().length, 4);
    assert.equal(bodies()[2].type, 'dragmove');
    assert.equal(bodies()[3].type, 'dragend');
    assert.deepEqual(bodies()[3], { type: 'dragend', x: 280, y: 240 });
    app.exitLiveFullscreen();
  });

  it('touch: press-and-hold, no movement, lift → longpress posted at lift (not at the timer, not drag)', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    // Hold past both thresholds: drag arms at 400ms, longpress becomes READY at
    // 600ms — wp-fix-lp: the longpress POST waits for the lift, so a finger
    // that holds then drags never emits a spurious longpress.
    await sleep(app.LIVE_LONGPRESS_MS + 80);
    assert.equal(calls.length, 0, 'nothing posts while the finger is still down');
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 100)] }));
    assert.equal(calls.length, 1, 'exactly one command leaves at lift');
    assert.equal(bodies()[0].type, 'longpress');
    assert.equal(bodies()[0].x, 200);
    assert.equal(bodies()[0].y, 200);
    assert.ok((bodies()[0].durationMs as number) >= app.LIVE_LONGPRESS_MS);
    app.exitLiveFullscreen();
  });

  it('touch: hold 700ms then move → dragstart/dragmove, NO longpress', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    await sleep(700); // past the 600ms longpress threshold AND the 400ms arm
    assert.equal(calls.length, 0, 'the hold itself posts nothing');
    app.onLiveTouchMove(ev({ touches: [pt(130, 115)] }));
    assert.equal(calls.length, 1);
    assert.equal(bodies()[0].type, 'dragstart', 'movement after the hold is a drag, not a longpress');
    await sleep(0); // queued first dragmove posts once dragstart settles
    assert.equal(calls.length, 2);
    assert.equal(bodies()[1].type, 'dragmove');
    assert.ok(!bodies().some((b) => b.type === 'longpress'), 'no longpress ever posted');
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(130, 115)] }));
    await sleep(app.LIVE_DRAG_FLUSH_MS + 40);
    assert.equal(bodies().filter((b) => b.type === 'longpress').length, 0);
    assert.equal(bodies().at(-1)?.type, 'dragend');
    app.exitLiveFullscreen();
  });

  it('mouse: a plain left-button drag is a REAL drag immediately — no hold needed (replaces the old drag-scroll)', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveMouseDown(ev({ clientX: 100, clientY: 100 }));
    // wp-fix-lp defect 4: on a take-over frame at 1x, a mouse drag is page
    // input the moment it passes LIVE_TAP_MAX_PX — the old 400ms arm made a
    // plain drag scroll the page instead. Wheel still scrolls.
    app.onLiveMouseMove(ev({ clientX: 120, clientY: 110, buttons: 1 }));
    assert.equal(calls.length, 1, 'dragstart posts on the first move past 10px');
    assert.deepEqual(bodies()[0], { type: 'dragstart', x: 200, y: 200 });
    await sleep(0); // queued first dragmove posts once dragstart settles
    assert.equal(calls.length, 2);
    assert.equal(bodies()[1].type, 'dragmove');
    // More moves coalesce while armed; mouseup drains them then sends dragend.
    app.onLiveMouseMove(ev({ clientX: 130, clientY: 115, buttons: 1 }));
    app.onLiveMouseMove(ev({ clientX: 140, clientY: 120, buttons: 1 }));
    app.onLiveMouseUp(ev({ clientX: 140, clientY: 120, buttons: 0 }));
    await sleep(0);
    assert.equal(bodies().length, 4, 'coalesced move + dragend ride the lane');
    assert.equal(bodies()[3].type, 'dragend');
    assert.deepEqual(bodies()[3], { type: 'dragend', x: 280, y: 240 });
    assert.equal(app.liveInput.mouse, null, 'mouseup leaves no gesture state');
    app.exitLiveFullscreen();
  });

  it('mouse: while zoomed a drag pans the LOCAL view (no POSTs); a click still taps; wheel still scrolls', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.liveView.s = 2;
    app.liveView.tx = -50;
    app.liveView.ty = -50;
    app.onLiveMouseDown(ev({ clientX: 100, clientY: 100 }));
    app.onLiveMouseMove(ev({ clientX: 120, clientY: 110, buttons: 1 }));
    app.onLiveMouseUp(ev({ clientX: 120, clientY: 110, buttons: 0 }));
    assert.equal(app.liveView.tx, -30);
    assert.equal(app.liveView.ty, -40);
    assert.equal(calls.length, 0, 'a zoomed mouse drag is a local pan — nothing POSTs');
    // Back at 1x a sub-10px click is the (delayed) tap.
    app.liveView.s = 1;
    app.liveView.tx = 0;
    app.liveView.ty = 0;
    app.onLiveMouseDown(ev({ clientX: 40, clientY: 40 }));
    app.onLiveMouseUp(ev({ clientX: 44, clientY: 43 }));
    await sleep(app.LIVE_DBLTAP_MS + 30);
    assert.equal(calls.length, 1);
    assert.deepEqual(bodies()[0], { type: 'tap', x: 88, y: 86 });
    // And a plain wheel tick still maps to remote scroll.
    app.onLiveWheel(ev({ clientX: 100, clientY: 100, deltaX: 0, deltaY: 120, deltaMode: 0 }));
    assert.equal(calls.length, 2);
    assert.equal(bodies()[1].type, 'scroll');
    app.exitLiveFullscreen();
  });

  it('mouse: buttons released off-frame mid-drag still sends dragend (remote button never sticks)', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveMouseDown(ev({ clientX: 100, clientY: 100 }));
    app.onLiveMouseMove(ev({ clientX: 120, clientY: 110, buttons: 1 }));
    assert.equal(calls.length, 1);
    // The button comes up while the cursor is off the img: the next move event
    // reports buttons:0 with no mouseup on the element.
    app.onLiveMouseMove(ev({ clientX: 130, clientY: 115, buttons: 0 }));
    await sleep(app.LIVE_DRAG_FLUSH_MS + 40);
    const types = bodies().map((b) => b.type);
    assert.ok(types.includes('dragend'), 'dragend posted even without an on-frame mouseup');
    assert.equal(app.liveInput.mouse, null);
    app.exitLiveFullscreen();
  });

  it('dragmove coalesces like scroll (<=20/s)', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    await sleep(app.LIVE_DRAG_ARM_MS + 50);
    app.onLiveTouchMove(ev({ touches: [pt(110, 105)] }));
    app.onLiveTouchMove(ev({ touches: [pt(115, 108)] }));
    app.onLiveTouchMove(ev({ touches: [pt(118, 110)] }));
    // Should only have dragstart + one dragmove (coalesced); the move queues
    // behind the serialized start for one microtask hop.
    assert.equal(calls.length, 1);
    await sleep(0);
    assert.equal(calls.length, 2);
    await sleep(app.LIVE_DRAG_FLUSH_MS + 40);
    // Flushed dragmove
    assert.equal(calls.length, 3);
    assert.equal(bodies()[2].type, 'dragmove');
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(118, 110)] }));
    await sleep(0);
    assert.equal(calls.length, 4);
    assert.equal(bodies()[3].type, 'dragend');
    app.exitLiveFullscreen();
  });

  it('two-finger spread zooms the LOCAL view — the img transform tracks live and no remote pinch leaves', () => {
    const { app, calls, arm } = loadApp();
    const { img } = arm();
    app.enterLiveFullscreen(TASK);
    app.onLiveTouchStart(ev({ touches: [pt(100, 100), pt(200, 100)] })); // dist0 100, mid (150,100)
    app.onLiveTouchMove(ev({ touches: [pt(100, 100), pt(200, 100)] }));
    app.onLiveTouchMove(ev({ touches: [pt(90, 100), pt(210, 100)] })); // decides: a zoom, from dist 120, mid (150,100)
    assert.equal(app.liveView.s, 1, 'nothing jumps at the decision');
    app.onLiveTouchMove(ev({ touches: [pt(100, 100), pt(340, 100)] })); // dist 240, mid (220,100)
    assert.equal(calls.length, 0, 'pinch is a view gesture — no remote pinch command');
    // s' = s0 * dist/dist0 = 2; anchored on the current midpoint:
    // tx' = f.x - (fPrev.x - tx) * s'/s = 220 - 150*2 = -80
    assert.equal(app.liveView.s, 2);
    assert.equal(app.liveView.tx, -80);
    assert.equal(app.liveView.ty, -100);
    assert.match(img.style.transform, /translate3d\(-80px,-100px,0\) scale\(2\)/);
    app.onLiveTouchEnd(ev({ touches: [pt(100, 100)], changedTouches: [pt(340, 100)] }));
    assert.equal(calls.length, 0);
    app.exitLiveFullscreen();
  });

  it('double-click toggles LOCAL zoom instead of a remote doubletap', () => {
    const { app, calls, arm } = loadApp();
    const { img } = arm();
    app.enterLiveFullscreen(TASK);
    app.onLiveDblClick(ev({ clientX: 50, clientY: 25 }));
    assert.equal(calls.length, 0, 'no remote doubletap leaves the client');
    assert.equal(app.liveView.s, app.LIVE_DBLTAP_ZOOM);
    assert.match(img.style.transform, /scale\(2\.5\)/);
    app.exitLiveFullscreen();
  });

  it('typing in the field sends only the inserted delta as {type:type}', async () => {
    const { app, calls, bodies, arm: _arm } = armedFullscreen();
    void _arm;
    app.liveInput.typeInput.value = 'he';
    app.onLiveTypeInput();
    app.liveInput.typeInput.value = 'hello';
    app.onLiveTypeInput();
    await sleep(0);
    assert.deepEqual(bodies(), [
      { type: 'type', text: 'he' },
      { type: 'type', text: 'llo' },
    ]);
    assert.equal(calls.length, 2);
    app.exitLiveFullscreen();
  });

  it('a non-printable keydown forwards a {type:key} command with modifiers', () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveKeyDown(
      ev({ key: 'Enter', code: 'Enter', target: app.liveInput.typeInput, ctrlKey: true })
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(bodies()[0], {
      type: 'key',
      key: 'Enter',
      code: 'Enter',
      modifiers: ['Control'],
    });
    app.exitLiveFullscreen();
  });

  it('Enter in the address field navigates; its other keys stay local', () => {
    const { app, calls, bodies } = armedFullscreen();
    app.liveInput.urlInput.value = 'https://example.com/';
    app.onLiveKeyDown(ev({ key: 'a', target: app.liveInput.urlInput }));
    assert.equal(calls.length, 0, 'address-field typing must not reach the page');
    app.onLiveKeyDown(ev({ key: 'Enter', target: app.liveInput.urlInput }));
    assert.equal(calls.length, 1);
    assert.deepEqual(bodies()[0], { type: 'navigate', url: 'https://example.com/' });
    app.exitLiveFullscreen();
  });
});

// --- drag send-path: cap bypass + serialization (wp-fix-lp defects 1-2) -------
//
// The in-flight cap may never drop dragstart/dragend — a lost dragend leaves
// the remote mouse button pressed. And all drag-phase commands of one gesture
// ride ONE serialized lane: a POST starts only after the previous drag-phase
// POST settled, so the bridge can never see mouseMoved before mousePressed.

describe('drag send-path (wp-fix-lp)', () => {
  function armedFullscreen() {
    const h = loadApp();
    h.arm();
    h.app.enterLiveFullscreen(TASK);
    return h;
  }

  it('defect 1: nothing discrete is dropped behind slow posts, a dragend and a tap least of all', async () => {
    const { app, calls, bodies } = armedFullscreen();
    const d = deferredFetch(app, calls);
    for (let i = 0; i < 9; i++) app.postInput({ type: 'key', key: 'x', code: 'x', modifiers: [] });
    app.postInput({ type: 'tap', x: 1, y: 1 });
    app.postInput({ type: 'dragend', x: 5, y: 6 });
    app.postInput({ type: 'dragstart', x: 1, y: 2 });
    app.postInput({ type: 'dragmove', x: 3, y: 4 });
    assert.equal(calls.length, 1, 'one POST at a time');
    d.releaseAt(0);
    await sleep(0);
    assert.equal(calls.length, 2);
    assert.equal(bodies().at(-1)?.type, 'dragend', 'nothing shares a POST behind a release');
    d.releaseAt(1);
    await sleep(0);
    d.releaseAll();
    await sleep(0);
    assert.deepEqual(bodies().map((b) => b.type),
      [...Array(9).fill('key'), 'tap', 'dragend', 'dragstart', 'dragmove']);
    app.exitLiveFullscreen();
  });

  it('defect 2: the dragmove body is not requested until the dragstart POST settled', async () => {
    const { app, calls, bodies } = armedFullscreen();
    const d = deferredFetch(app, calls);
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    await sleep(app.LIVE_DRAG_ARM_MS + 50);
    app.onLiveTouchMove(ev({ touches: [pt(120, 110)] }));
    assert.equal(calls.length, 1, 'only dragstart is in flight');
    assert.equal(bodies()[0].type, 'dragstart');
    await sleep(20); // well past any naive parallel send
    assert.equal(calls.length, 1, 'the dragmove was NOT requested while dragstart was pending');
    d.releaseAt(0); // the dragstart settles
    await sleep(0);
    assert.equal(calls.length, 2, 'the queued dragmove posts right after dragstart settles');
    assert.equal(bodies()[1].type, 'dragmove');
    d.releaseAll();
    await sleep(0);
    app.exitLiveFullscreen();
  });

  it('defect 2: a dragend queued behind a slow dragmove is requested only after it settles', async () => {
    const { app, calls, bodies } = armedFullscreen();
    const d = deferredFetch(app, calls);
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    await sleep(app.LIVE_DRAG_ARM_MS + 50);
    app.onLiveTouchMove(ev({ touches: [pt(120, 110)] }));
    assert.equal(calls.length, 1); // dragstart in flight
    d.releaseAt(0);
    await sleep(0);
    assert.equal(calls.length, 2); // first dragmove in flight now
    assert.equal(bodies()[1].type, 'dragmove');
    // Lift while the dragmove is still in flight: dragend must wait its turn.
    // (dragend posts the gesture's last tracked point, here the 120,110 move.)
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(120, 110)] }));
    assert.equal(calls.length, 2, 'dragend queues behind the in-flight dragmove');
    d.releaseAll();
    await sleep(0);
    assert.equal(calls.length, 3, 'dragend posts after the dragmove settled');
    assert.equal(bodies()[2].type, 'dragend');
    assert.deepEqual(bodies()[2], { type: 'dragend', x: 240, y: 220 });
    app.exitLiveFullscreen();
  });

  it('defect 2: a newer dragmove replaces the queued one (latest wins), dragend drains the coalesced move first', async () => {
    const { app, calls, bodies } = armedFullscreen();
    const d = deferredFetch(app, calls);
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    await sleep(app.LIVE_DRAG_ARM_MS + 50);
    app.onLiveTouchMove(ev({ touches: [pt(120, 110)] })); // dragstart in flight, move-1 queued
    await sleep(0);
    // Three more moves inside the 50ms window coalesce into pendingDrag...
    app.onLiveTouchMove(ev({ touches: [pt(130, 115)] }));
    app.onLiveTouchMove(ev({ touches: [pt(135, 118)] }));
    app.onLiveTouchMove(ev({ touches: [pt(140, 120)] }));
    assert.equal(calls.length, 1, 'everything waits on the in-flight dragstart');
    // ...and lift drains the coalesced move BEFORE the dragend, in order —
    // the stale queued move-1 is superseded by the newer coalesced point
    // (the dragend carries the final point anyway, so dropping move-1 is
    // the brief's allowed stale-drop).
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(140, 120)] }));
    assert.equal(calls.length, 1);
    d.releaseAt(0); // dragstart settles -> the drained coalesced move goes next
    await sleep(0);
    assert.equal(calls.length, 2);
    assert.equal(bodies()[1].type, 'dragmove');
    assert.equal(bodies()[1].x, 280, 'latest wins: the coalesced newest point, not move-1');
    assert.equal(bodies().length, 3, 'the dragend leaves in the same POST, last');
    d.releaseAll();
    await sleep(0);
    const types = bodies().map((b) => b.type);
    assert.deepEqual(types, ['dragstart', 'dragmove', 'dragend']);
    assert.deepEqual(bodies()[2], { type: 'dragend', x: 280, y: 240 });
    app.exitLiveFullscreen();
  });
});

// --- a drag that is given up still releases the remote button ------------------

describe('abandoned drag (AI-506/507/508)', () => {
  /** A drag in progress: dragstart and one dragmove sent, one more move still coalescing. */
  async function midDrag(h: Harness) {
    h.arm();
    h.app.enterLiveFullscreen(TASK);
    h.app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    await sleep(h.app.LIVE_DRAG_ARM_MS + 50);
    h.app.onLiveTouchMove(ev({ touches: [pt(120, 110)] }));
    await sleep(0);
    h.app.onLiveTouchMove(ev({ touches: [pt(130, 115)] }));
    assert.deepEqual(h.bodies().map((b) => b.type), ['dragstart', 'dragmove']);
  }

  async function assertReleasedOnce(h: Harness) {
    await sleep(h.app.LIVE_DRAG_FLUSH_MS + 40);
    assert.deepEqual(h.bodies().map((b) => b.type), ['dragstart', 'dragmove', 'dragend']);
    assert.deepEqual(h.bodies()[2], { type: 'dragend', x: 260, y: 230 });
  }

  it('touchcancel mid-drag releases at the last point', async () => {
    const h = loadApp();
    await midDrag(h);
    h.app.onLiveTouchCancel();
    await assertReleasedOnce(h);
    h.app.exitLiveFullscreen();
  });

  it('a second finger mid-drag releases at the last point', async () => {
    const h = loadApp();
    await midDrag(h);
    h.app.onLiveTouchStart(ev({ touches: [pt(130, 115), pt(200, 100)] }));
    await assertReleasedOnce(h);
    h.app.exitLiveFullscreen();
  });

  it('a layout change mid-drag releases at the last point', async () => {
    const h = loadApp();
    await midDrag(h);
    (h.win as any).innerWidth = 800;
    h.win.fire('resize');
    await assertReleasedOnce(h);
    h.app.exitLiveFullscreen();
  });

  it('leaving fullscreen with a dragmove in flight still releases, on the same task', async () => {
    const h = loadApp();
    h.arm();
    const d = deferredFetch(h.app, h.calls);
    h.app.enterLiveFullscreen(TASK);
    h.app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    await sleep(h.app.LIVE_DRAG_ARM_MS + 50);
    h.app.onLiveTouchMove(ev({ touches: [pt(120, 110)] }));
    d.releaseAt(0);
    await sleep(0);
    h.app.teardownLiveInput();
    d.releaseAll();
    await sleep(h.app.LIVE_DRAG_FLUSH_MS + 40);
    assert.deepEqual(h.bodies().map((b) => b.type), ['dragstart', 'dragmove', 'dragend']);
    assert.deepEqual(h.bodies()[2], { type: 'dragend', x: 240, y: 220 });
    assert.equal(h.calls[2]!.url, h.calls[0]!.url);
  });

  it('a POST that never settles is given up, and the next drag is sent', async () => {
    const h = loadApp({ postMs: 60 });
    h.arm();
    let hung = false;
    h.app.stubFetch((url: string, opts: any) => {
      h.calls.push({ url, opts });
      if (!hung) {
        hung = true;
        return new Promise((_res, rej) => {
          opts.signal?.addEventListener('abort', () => rej(new Error('timed out')));
        });
      }
      return Promise.resolve({ status: 200, ok: true, json: () => Promise.resolve({ ok: true }) });
    });
    h.app.enterLiveFullscreen(TASK);
    h.app.onLiveMouseDown(ev({ clientX: 100, clientY: 100 }));
    h.app.onLiveMouseMove(ev({ clientX: 130, clientY: 115, buttons: 1 }));
    h.app.onLiveMouseUp(ev({ clientX: 130, clientY: 115 }));
    await sleep(200);
    h.app.onLiveMouseDown(ev({ clientX: 100, clientY: 100 }));
    h.app.onLiveMouseMove(ev({ clientX: 140, clientY: 120, buttons: 1 }));
    await sleep(h.app.LIVE_DRAG_FLUSH_MS + 40);
    assert.equal(h.bodies().filter((b) => b.type === 'dragstart').length, 2, 'the second drag left the client');
    h.app.exitLiveFullscreen();
  });
});

// --- escape → exit ---------------------------------------------------------------------

describe('Escape key', () => {
  it('sends the key to the page AND exits fullscreen, detaching listeners', () => {
    const { app, calls, bodies, arm } = loadApp();
    const { img, pane, typeInput } = arm();
    app.enterLiveFullscreen(TASK);
    app.onLiveKeyDown(ev({ key: 'Escape', code: 'Escape', target: typeInput }));
    assert.equal(calls.length, 1);
    assert.deepEqual(bodies()[0], {
      type: 'key',
      key: 'Escape',
      code: 'Escape',
      modifiers: [],
    });
    assert.equal(app.liveInput.on, false, 'Escape left fullscreen');
    // The img's view-gesture listeners are mount-attached — only the
    // fullscreen-scoped remote listeners (pane keydown, type-field input)
    // detach on exit.
    assert.equal(pane.listenerCount() + typeInput.listenerCount(), 0);
    assert.equal(img.listenerCount(), 10, 'view listeners (9 gesture + spinner load) persist — they are not input capture');
    // And the gate holds again: a tap after the exit sends nothing.
    app.onLiveTouchStart(ev({ touches: [pt(10, 10)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(10, 10)] }));
    assert.equal(calls.length, 1);
  });
});

// --- coordinate mapping ------------------------------------------------------------------

describe('toPagePoint coordinate mapping', () => {
  it('maps through the DISPLAYED frame size, not a stale status dims report', () => {
    const { app, arm } = loadApp();
    // The status poll lags a frame-size change by up to ~2 s: it still says
    // 1600x800 while the frame on screen (natural 800x400) is the new size.
    // Mapping through the stale report put every tap off by the size ratio.
    arm({ dims: { w: 1600, h: 800 } });
    assert.deepEqual(app.toPagePoint(200, 100), { x: 400, y: 200 });
  });

  it('uses the status dims only while the image has no decoded size yet', () => {
    const { app, arm } = loadApp();
    const { img } = arm({ dims: { w: 1600, h: 800 } });
    img.naturalWidth = 0;
    img.naturalHeight = 0;
    assert.deepEqual(app.toPagePoint(200, 100), { x: 800, y: 400 });
  });

  it('falls back to the img natural size when no dims were reported', () => {
    const { app, arm } = loadApp();
    const { img } = arm({ dims: null });
    app.liveWatch.dims.delete(TASK);
    img.naturalWidth = 1000;
    img.naturalHeight = 500;
    assert.deepEqual(app.toPagePoint(200, 100), { x: 500, y: 250 });
  });

  it('object-fit:contain letterboxing: the painted rect, not the element box, maps', () => {
    const { app, arm } = loadApp();
    const { img } = arm({ dims: null });
    app.liveWatch.dims.delete(TASK);
    // v3: the painted rect comes from transform-immune layout values — the
    // img is 400×200 offset in the viewport, the square frame letterboxes to
    // 200×200 centered inside it.
    img.naturalWidth = 800;
    img.naturalHeight = 800;
    assert.deepEqual(app.toPagePoint(200, 100), { x: 400, y: 400 });
  });

  it('a tap in the letterbox clamps onto the page edge, never a 400', () => {
    const { app, arm } = loadApp();
    const { img } = arm({ dims: null });
    app.liveWatch.dims.delete(TASK);
    img.naturalWidth = 800;
    img.naturalHeight = 800; // painted 200×200 at left=100: x<100 is outside the frame
    assert.deepEqual(app.toPagePoint(50, 100), { x: 0, y: 400 });
    assert.deepEqual(app.toPagePoint(350, 100), { x: 800, y: 400 });
  });

  it('returns null before any frame paints (zero-size layout box)', () => {
    const { app, arm } = loadApp();
    const { img } = arm({ dims: null });
    app.liveWatch.dims.delete(TASK);
    img.offsetWidth = 0;
    img.offsetHeight = 0;
    assert.equal(app.toPagePoint(10, 10), null);
  });
});

// --- local view-zoom (AI-246 v3) ------------------------------------------------
//
// The frame image owns pinch/pan/double-tap/ctrl-wheel — they move the LOCAL
// view transform and must never become remote commands. The pane fixture:
// viewport/img 400×200 CSS px at (0,0), page 800×400 — 2× at scale 1.

describe('local view-zoom (AI-246 v3)', () => {
  it('double-tap toggles zoom and swallows the pending tap — zero POSTs', async () => {
    const { app, calls, arm } = loadApp();
    const { img } = arm();
    app.enterLiveFullscreen(TASK);
    app.onLiveTouchStart(ev({ touches: [pt(150, 100)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(150, 100)] }));
    app.onLiveTouchStart(ev({ touches: [pt(150, 100)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(150, 100)] }));
    assert.equal(app.liveView.s, app.LIVE_DBLTAP_ZOOM, 'the second tap in the window zooms to 2.5x');
    assert.match(img.style.transform, /scale\(2\.5\)/);
    await sleep(app.LIVE_DBLTAP_MS + 40);
    assert.equal(calls.length, 0, 'the first tap\'s delayed send was cancelled — neither tap reached the page');
    app.exitLiveFullscreen();
  });

  it('a tap while zoomed maps to page coords through the inverse transform', async () => {
    const { app, calls, bodies, arm } = loadApp();
    arm();
    app.enterLiveFullscreen(TASK);
    // A known view: s=2, tx=-200, ty=-100 — client (200,100) inverts to
    // layout ((200+200)/2, (100+100)/2) = (200,100); painted 400×200 at (0,0)
    // over an 800×400 page → (400,200) page px.
    app.liveView.s = 2;
    app.liveView.tx = -200;
    app.liveView.ty = -100;
    app.onLiveTouchStart(ev({ touches: [pt(200, 100)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(200, 100)] }));
    await sleep(app.LIVE_DBLTAP_MS + 30);
    assert.equal(calls.length, 1);
    assert.deepEqual(bodies()[0], { type: 'tap', x: 400, y: 200 });
    app.exitLiveFullscreen();
  });

  it('one-finger drag pans while zoomed (zero POSTs) and remote-scrolls at 1x', () => {
    const { app, calls, bodies, arm } = loadApp();
    arm();
    app.enterLiveFullscreen(TASK);
    // At 1x the drag is the unchanged v2 remote scroll.
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    app.onLiveTouchMove(ev({ touches: [pt(100, 60)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 60)] }));
    assert.equal(calls.length, 1);
    assert.equal(bodies()[0].type, 'scroll');
    // Zoomed, the same drag is a local pan: finger +20/+10 moves the view.
    app.liveView.s = 2;
    app.liveView.tx = -50;
    app.liveView.ty = -50;
    calls.length = 0;
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    app.onLiveTouchMove(ev({ touches: [pt(120, 110)] }));
    assert.equal(app.liveView.tx, -30);
    assert.equal(app.liveView.ty, -40);
    assert.equal(calls.length, 0, 'a pan is a view gesture — nothing POSTs');
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(120, 110)] }));
    assert.equal(calls.length, 0);
    app.exitLiveFullscreen();
  });

  it('watch-only: pinch and double-tap zoom locally, zero input POSTs of any kind', async () => {
    const { app, calls, arm } = loadApp();
    arm(); // never enters fullscreen — liveInput.on stays false
    app.onLiveTouchStart(ev({ touches: [pt(100, 100), pt(200, 100)] }));
    app.onLiveTouchMove(ev({ touches: [pt(100, 100), pt(300, 100)] }));
    app.onLiveTouchEnd(ev({ touches: [pt(100, 100)], changedTouches: [pt(300, 100)] }));
    assert.equal(app.liveView.s, 2, 'pinch zooms the local view in watch-only');
    app.onLiveTouchStart(ev({ touches: [pt(150, 100)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(150, 100)] }));
    app.onLiveTouchStart(ev({ touches: [pt(150, 100)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(150, 100)] }));
    assert.equal(app.liveView.s, 1, 'double-tap toggles a zoomed view back to 1x');
    await sleep(app.LIVE_DBLTAP_MS + 40);
    assert.equal(calls.length, 0, 'watch-only produced no input POSTs of any kind');
  });

  it('ctrl+wheel zooms locally at the cursor — the desktop trackpad-pinch path', () => {
    const { app, calls, arm } = loadApp();
    arm();
    app.enterLiveFullscreen(TASK);
    app.onLiveWheel(ev({ clientX: 200, clientY: 100, deltaX: 0, deltaY: -120, deltaMode: 0, ctrlKey: true }));
    assert.ok(app.liveView.s > 1, 'ctrl+wheel zoomed the local view');
    assert.equal(calls.length, 0, 'ctrl+wheel is a view gesture — no remote scroll');
    app.exitLiveFullscreen();
  });

  it('a plain wheel still remote-scrolls while zoomed', () => {
    const { app, calls, bodies, arm } = loadApp();
    arm();
    app.enterLiveFullscreen(TASK);
    app.liveView.s = 2;
    app.onLiveWheel(ev({ clientX: 100, clientY: 100, deltaX: 0, deltaY: 120, deltaMode: 0 }));
    assert.equal(calls.length, 1);
    assert.equal(bodies()[0].type, 'scroll');
    app.exitLiveFullscreen();
  });

  it('zoom resets on a reported dims change, a task switch, and window resize', () => {
    const { app, arm, doc, win } = loadApp();
    arm();
    app.liveView.s = 3;
    app.liveView.tx = -50;
    app.noteLiveDims(TASK, 800, 400); // identical dims — no reset
    assert.equal(app.liveView.s, 3);
    app.noteLiveDims(TASK, 1024, 768); // the remote page navigated/resized
    assert.equal(app.liveView.s, 1);
    assert.equal(app.liveView.tx, 0);
    // Task switch: mounting a different task's pane drops the saved view.
    app.liveView.s = 4;
    doc.byId.set('live-slot-vi-other', makeElement('div', doc, false));
    app.mountLivePane('vi-other');
    assert.equal(app.liveView.s, 1);
    assert.equal(app.liveView.taskId, 'vi-other');
    // Window resize while zoomed: the listener arms only while s > 1.
    app.onLiveDblClick(ev({ clientX: 100, clientY: 50 }));
    assert.equal(app.liveView.s, app.LIVE_DBLTAP_ZOOM);
    win.fire('resize');
    assert.equal(app.liveView.s, 1, 'a window resize while zoomed resets the view');
  });

  it('the zoom is view state, not input state — it survives fullscreen enter/exit', () => {
    const { app, arm } = loadApp();
    arm();
    app.liveView.s = 2;
    app.enterLiveFullscreen(TASK);
    app.exitLiveFullscreen();
    assert.equal(app.liveView.s, 2, 'exitLiveFullscreen must not reset liveView');
  });
});

// --- tap marker + gesture safety (2026-10-14) -----------------------------------------
// Pinned end to end by scratch/tapfix/gest.mjs (real Chrome, Android-like
// emulation, 412x915 and 915x412); these cover the same contracts against the
// mock DOM so a regression fails in the unit gate too.

describe('tap marker + gesture safety', () => {
  function armedFullscreen() {
    const h = loadApp();
    const els = h.arm();
    h.app.enterLiveFullscreen(TASK);
    return { ...h, ...els };
  }
  const marks = (viewport: MockElement): MockElement[] => {
    const layer = (viewport as unknown as { __liveMarks?: MockElement }).__liveMarks;
    return layer ? (layer.children as MockElement[]) : [];
  };

  it('a SENT tap draws a marker at the posted page point mapped back to layout space', async () => {
    const { app, calls, bodies, viewport } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    assert.equal(marks(viewport).length, 0, 'no marker until the tap actually posts');
    await sleep(app.LIVE_DBLTAP_MS + 30);
    assert.equal(calls.length, 1);
    const m = marks(viewport);
    assert.equal(m.length, 1);
    // page (200,100) on an 800x400 page painted 400x200 at (0,0) -> layout (100,50)
    assert.deepEqual(bodies()[0], { type: 'tap', x: 200, y: 100 });
    assert.equal(m[0].style.left, '100px');
    assert.equal(m[0].style.top, '50px');
    assert.equal(m[0].className, 'live-mark');
    app.exitLiveFullscreen();
  });

  it('a longpress marker is the filled variant drawn at lift, replacing the arm marker; a swallowed double-tap draws none', async () => {
    const { app, calls, viewport } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    // 400ms: the drag-arm marker appears (the filled longpress marker waits for lift).
    await sleep(app.LIVE_DRAG_ARM_MS + 60);
    assert.equal(marks(viewport).length, 1);
    assert.equal(marks(viewport)[0].className, 'live-mark', 'the arm marker is the plain ring');
    const armMark = marks(viewport)[0];
    await sleep(app.LIVE_LONGPRESS_MS - app.LIVE_DRAG_ARM_MS + 40);
    assert.equal(calls.length, 0, 'wp-fix-lp: no longpress POST while the finger is down');
    assert.equal(marks(viewport).length, 1, 'still just the arm marker before lift');
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    assert.equal(calls.length, 1);
    // defect 5: the SPECIFIC arm-mark element is removed through the DOM —
    // Array.isArray(HTMLCollection) is false on a real DOM, so the old
    // children-clear never ran there; only a real removal passes on both.
    assert.equal(armMark.removed, true, 'the arm-mark element itself was removed');
    assert.equal(armMark.parent, null);
    assert.equal(marks(viewport).length, 1, 'only the longpress marker remains');
    assert.equal(marks(viewport)[0].className, 'live-mark live-mark-long');
    app.exitLiveFullscreen();
    // double-tap: both taps swallowed into local zoom
    const h = armedFullscreen();
    for (let i = 0; i < 2; i++) {
      h.app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
      h.app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    }
    await sleep(h.app.LIVE_DBLTAP_MS + 30);
    assert.equal(h.calls.length, 0);
    assert.equal(marks(h.viewport).length, 0);
    assert.equal(h.app.liveView.s, h.app.LIVE_DBLTAP_ZOOM);
    h.app.exitLiveFullscreen();
  });

  it('a second finger landing inside the double-tap window cancels the queued tap', async () => {
    const { app, calls } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    assert.ok(app.liveInput.pendingTap, 'the tap is queued');
    app.onLiveTouchStart(ev({ touches: [pt(60, 50), pt(160, 50)] })); // pinch begins
    assert.equal(app.liveInput.pendingTap, null, 'multi-touch voids the pending tap');
    app.onLiveTouchEnd(ev({ touches: [pt(60, 50)], changedTouches: [pt(160, 50)] })); // 2nd finger lifts first
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(60, 50)] }));
    await sleep(app.LIVE_DBLTAP_MS + 40);
    assert.equal(calls.length, 0, 'a pinch never posts a tap');
    app.exitLiveFullscreen();
  });

  it('a layout change voids the in-flight gesture, the queued tap, and taps right after it', async () => {
    const { app, calls, win } = armedFullscreen();
    (win as any).innerWidth = 400;
    (win as any).innerHeight = 800;
    // 1) queued tap, then rotation
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    (win as any).innerWidth = 800;
    (win as any).innerHeight = 400;
    win.fire('resize');
    assert.equal(app.liveInput.pendingTap, null, 'resize cancels the queued tap');
    // 2) finger down across a rotation
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    (win as any).innerWidth = 400;
    (win as any).innerHeight = 800;
    win.fire('resize');
    assert.equal(app.liveInput.touch, null, 'resize cancels the in-flight gesture');
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    // 3) a fresh tap inside the quiet window is ignored
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    assert.equal(app.liveInput.pendingTap, null, 'taps ~immediately after a resize are ignored');
    await sleep(app.LIVE_DBLTAP_MS + 40);
    assert.equal(calls.length, 0);
    // 4) once the quiet window passes, taps work again
    await sleep(320);
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    await sleep(app.LIVE_DBLTAP_MS + 40);
    assert.equal(calls.length, 1);
    app.exitLiveFullscreen();
  });

  it('a layout change the resize event has not reported yet still voids the tap (signature check)', async () => {
    const { app, calls, win } = armedFullscreen();
    (win as any).innerWidth = 400;
    (win as any).innerHeight = 800;
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    (win as any).innerWidth = 800; // rotated; no resize event delivered
    (win as any).innerHeight = 400;
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    await sleep(app.LIVE_DBLTAP_MS + 40);
    assert.equal(calls.length, 0);
    app.exitLiveFullscreen();
  });
});

// --- loading indicator (connecting / reconnecting) --------------------------------
//
// Drives the REAL mountLivePane and the real img 'load' listener it registers
// (the producer of the first-frame signal), then asserts what the operator
// would see: the status overlay's text/visibility and the viewport floor class.

describe('loading indicator', () => {
  const spinnerOf = (viewport: MockElement) =>
    (viewport.children as MockElement[]).find((c) => String(c.className).includes('live-spinner'))!;
  const textOf = (sp: MockElement) => (sp.querySelector('.live-spinner-text') as any).textContent;

  it('mounts as an accessible status overlay inside the viewport, "Connecting to the screen…" until a frame loads', () => {
    const h = loadApp();
    const { viewport } = h.arm();
    h.app.syncLiveSpinner();
    const sp = spinnerOf(viewport);
    assert.ok(sp, 'spinner is a child of .live-viewport');
    assert.equal(sp.attrs.role, 'status');
    assert.equal(sp.attrs['aria-live'], 'polite');
    assert.equal((sp as any).hidden, false);
    assert.equal(textOf(sp), 'Connecting to the screen…');
    assert.ok(viewport.classList.contains('live-loading'), 'viewport holds a floor height with no frame yet');
  });

  it('the img load event (first decoded frame) hides it and drops the floor', () => {
    const h = loadApp();
    const { img, viewport } = h.arm();
    h.app.syncLiveSpinner();
    assert.equal(h.app.liveWatch.hasFrame, false);
    img.dispatch('load', {});
    assert.equal(h.app.liveWatch.hasFrame, true);
    const sp = spinnerOf(viewport);
    assert.equal((sp as any).hidden, true);
    assert.equal(viewport.classList.contains('live-loading'), false);
  });

  it('no new frame for LIVE_STALL_MS shows the lighter "Reconnecting…" overlay; the next frame clears it', () => {
    const h = loadApp();
    const { img, viewport } = h.arm();
    img.dispatch('load', {});
    const sp = spinnerOf(viewport);
    h.app.liveWatch.lastFrameAt = Date.now() - (h.app.LIVE_STALL_MS - 2000);
    h.app.syncLiveSpinner();
    assert.equal((sp as any).hidden, true, 'not stalled yet');
    h.app.liveWatch.lastFrameAt = Date.now() - (h.app.LIVE_STALL_MS + 500);
    h.app.syncLiveSpinner();
    assert.equal((sp as any).hidden, false);
    assert.equal(textOf(sp), 'Reconnecting…');
    assert.ok(sp.classList.contains('live-spinner-lite'));
    assert.equal(viewport.classList.contains('live-loading'), false, 'last frame stays; no floor');
    img.dispatch('load', {});
    assert.equal((sp as any).hidden, true);
    assert.equal(sp.classList.contains('live-spinner-lite'), false);
  });

  it('deactivating the pane resets the first-frame state, so the next pane connects afresh', () => {
    const h = loadApp();
    const { img } = h.arm();
    img.dispatch('load', {});
    h.app.deactivateLive(TASK);
    assert.equal(h.app.liveWatch.hasFrame, false);
    assert.equal(h.app.liveWatch.spinner, null);
    assert.equal(h.app.liveWatch.spinnerMode, null);
  });

  it('CSS: overlay never takes a tap, honours reduced motion', () => {
    const css = readFileSync(join(PKG_ROOT, 'public', 'styles.css'), 'utf8');
    const rule = css.match(/\.live-spinner \{[^}]*\}/);
    assert.ok(rule && /pointer-events:\s*none/.test(rule[0]), '.live-spinner is pointer-events:none');
    assert.match(css, /@media \(prefers-reduced-motion: no-preference\)\s*\{\s*\.live-spinner-ring \{[^}]*animation/);
  });
});

// --- a computer with several screens ------------------------------------------------

/** What the live view shows; none: a browser tab of an older bridge. */
type Kind = 'mac' | 'other' | 'chrome-mac' | 'chrome-other';

/** The server as the pane sees it: the status, the frame pull and the input post. */
function screens(h: Harness) {
  const server = {
    displays: { count: 2, current: 1 } as { count: number; current: number } | null,
    computer: null as Kind | null,
    frameTs: '111',
    failPost: false,
    frameUrls: [] as string[],
  };
  h.app.stubFetch((url: string, opts: Harness['calls'][number]['opts']) => {
    if (url.includes('/frame')) {
      server.frameUrls.push(url);
      return Promise.resolve({
        status: 200,
        ok: true,
        headers: { get: (k: string) => (k === 'x-frame-ts' ? server.frameTs : null) },
        blob: () => Promise.resolve(new Blob(['frame'])),
      });
    }
    if (opts.method === 'POST') {
      h.calls.push({ url, opts });
      if (server.failPost) return Promise.reject(new Error('down'));
    }
    const body = opts.method === 'POST'
      ? { ok: true, seq: 1 }
      : { ok: true, live: true, width: 800, height: 400, ...(server.displays ? { displays: server.displays } : {}), ...(server.computer ? { computer: server.computer } : {}) };
    return Promise.resolve({ status: 200, ok: true, json: () => Promise.resolve(body) });
  });
  const pane = h.arm();
  h.doc.hidden = true; // no interval timers: the test drives each beat
  h.app.state.view = 'conversation';
  h.app.liveWatch.tasks = [TASK];
  const row = () => {
    const r = pane.pane.querySelector('.live-displays') as (MockElement & { hidden: boolean }) | null;
    assert.ok(r, 'the pane has a row for the screen buttons');
    return r;
  };
  const buttons = () => row().children as MockElement[];
  const labels = () => buttons().map((b) => (b.children[0] as { textContent: string }).textContent);
  const pressed = () => buttons().map((b) => b.attrs['aria-pressed']);
  const press = (i: number) => buttons()[i].dispatch('click', {});
  return { ...pane, server, row, buttons, labels, pressed, press, tick: () => h.app.liveStatusTick() as Promise<void> };
}

describe('screen buttons', () => {
  it('appear in the inline card with the shown screen pressed, and follow the status', async () => {
    const h = loadApp();
    const s = screens(h);
    assert.equal(s.row().hidden, true, 'hidden before anything is known');
    await s.tick();
    assert.equal(h.app.liveInput.on, false);
    assert.equal(s.row().hidden, false);
    assert.equal(s.row().attrs['aria-label'], 'Screens');
    assert.deepEqual(s.labels(), ['Screen 1', 'Screen 2', 'Both']);
    assert.deepEqual(s.pressed(), ['true', 'false', 'false']);
    assert.ok(s.pane.classes.has('live-computer'));
    for (const label of ['Back', 'Forward', 'Reload']) {
      const b = (s.pane.querySelector('.live-toolbar')!.children as MockElement[]).find(
        (c) => (c.children[0] as { textContent?: string })?.textContent === label);
      assert.match(b!.className, /\blive-page-only\b/, label);
    }
    assert.match(s.urlInput.className, /\blive-page-only\b/);

    const first = s.buttons()[0];
    s.server.displays = { count: 2, current: 0 };
    await s.tick();
    assert.equal(s.buttons()[0], first, 'the same buttons, only pressed state changes');
    assert.deepEqual(s.pressed(), ['false', 'false', 'true']);
    h.app.mountLivePane(TASK); // the already-mounted path
    assert.deepEqual(s.pressed(), ['false', 'false', 'true']);
    s.server.displays = { count: 3, current: 3 };
    await s.tick();
    assert.deepEqual(s.labels(), ['Screen 1', 'Screen 2', 'Screen 3', 'All']);
    assert.deepEqual(s.pressed(), ['false', 'false', 'true', 'false']);
    s.server.displays = null;
    await s.tick();
    assert.equal(s.row().hidden, true);
    assert.equal(s.pane.classes.has('live-computer'), false);
  });

  it('a press posts the choice outside fullscreen, while a tap there still sends nothing', async () => {
    const h = loadApp();
    const s = screens(h);
    await s.tick();
    h.app.liveView.s = 3;
    s.press(1);
    assert.deepEqual(s.pressed(), ['false', 'true', 'false'], 'pressed at once');
    assert.equal(h.app.liveView.s, 1, 'the zoom resets');
    h.app.onLiveMouseDown(ev(pt(100, 50)));
    h.app.onLiveMouseUp(ev(pt(100, 50)));
    await sleep(h.app.LIVE_DBLTAP_MS + 60);
    assert.deepEqual(h.bodies(), [{ type: 'display', index: 2 }]);
    assert.equal(h.calls[0].url.endsWith(`/live/${TASK}/input`), true);
  });

  it('ignores a status that still names the old choice, for 4 seconds', async () => {
    const h = loadApp();
    const s = screens(h);
    await s.tick();
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      s.press(1);
      await s.tick();
      assert.deepEqual(s.pressed(), ['false', 'true', 'false']);
      s.server.displays = { count: 2, current: 0 }; // neither the old nor the new choice
      await s.tick();
      assert.deepEqual(s.pressed(), ['false', 'false', 'true']);
      s.server.displays = { count: 2, current: 1 };
      s.press(0);
      s.press(1); // pressed over at once: a status naming screen 1 or Both is now behind
      await s.tick();
      s.server.displays = { count: 2, current: 0 };
      await s.tick();
      assert.deepEqual(s.pressed(), ['false', 'true', 'false']);
      s.server.displays = { count: 2, current: 1 };
      await s.tick();
      assert.deepEqual(s.pressed(), ['false', 'true', 'false']);
      now += 4_001;
      await s.tick();
      assert.deepEqual(s.pressed(), ['true', 'false', 'false']);
    } finally {
      Date.now = realNow;
    }
  });

  it('a failed post returns the pressed state to what the status says', async () => {
    const h = loadApp();
    const s = screens(h);
    await s.tick();
    s.server.failPost = true;
    s.press(1);
    await sleep(0);
    assert.deepEqual(s.pressed(), ['true', 'false', 'false']);
  });

  it('a press in fullscreen cancels a pending tap and releases a held drag', async () => {
    const h = loadApp();
    const s = screens(h);
    await s.tick();
    h.app.enterLiveFullscreen(TASK);
    h.app.onLiveMouseDown(ev(pt(100, 50)));
    h.app.onLiveMouseUp(ev(pt(100, 50))); // a tap waiting out the double-tap window
    s.press(1);
    await sleep(h.app.LIVE_DBLTAP_MS + 60);
    assert.deepEqual(h.bodies().map((b) => b.type), ['display']);
    h.calls.length = 0;
    h.app.onLiveMouseDown(ev(pt(100, 50)));
    h.app.onLiveMouseMove(ev({ ...pt(140, 80), buttons: 1 }));
    await sleep(0);
    s.press(0);
    h.app.onLiveMouseMove(ev({ ...pt(180, 90), buttons: 1 }));
    await sleep(h.app.LIVE_DRAG_FLUSH_MS + 60);
    const types = h.bodies().map((b) => b.type);
    assert.deepEqual(types.filter((x) => x !== 'dragmove').sort(), ['display', 'dragend', 'dragstart']);
    assert.ok(types.lastIndexOf('dragmove') < types.indexOf('dragend'), 'no move after the release');
    h.app.exitLiveFullscreen();
  });
});

describe('unchanged pictures', () => {
  it('asks only for a newer frame, and for any frame again after a remount without a picture', async () => {
    const h = loadApp();
    const s = screens(h);
    await h.app.liveFrameTick();
    await h.app.liveFrameTick();
    assert.ok(s.server.frameUrls[0].endsWith('/frame'));
    assert.ok(s.server.frameUrls[1].endsWith('/frame?since=111'));
    h.app.deactivateLive(TASK);
    h.arm();
    await h.app.liveFrameTick();
    assert.ok(s.server.frameUrls[2].endsWith('/frame'), s.server.frameUrls[2]);
  });
});

// --- the page holds still while the operator controls the screen (vi-c3a3c7b73d7c) -

/** An open conversation served to the real refreshConversation; every accepted
 *  input adds an event to the task, which changes the page signature. */
async function openPage(opts: { fullscreenApi?: boolean } = {}) {
  const h = loadApp();
  const server = { events: 1 };
  h.app.stubFetch((url: string, o: Harness['calls'][number]['opts']) => {
    if (url.endsWith('/input')) h.calls.push({ url, opts: o });
    const body = url.endsWith('/input') ? { ok: true, seq: 1 } : {
      ok: true,
      conversation: {
        conversation_id: 'c1', state: 'running', status: 'working', updated_at: '2026-01-01T00:00:00Z', task_count: 1,
        tasks: [{
          task_id: TASK, state: 'running', updated_at: '2026-01-01T00:00:00Z',
          events: Array.from({ length: server.events }, () => ({ kind: 'task.progress', payload: {} })),
        }],
      },
    };
    return Promise.resolve({ status: 200, ok: true, headers: { get: () => null }, json: () => Promise.resolve(body) });
  });
  h.arm();
  h.doc.hidden = true; // no interval timers
  Object.assign(h.app.state, { view: 'conversation', conversationId: 'c1', openScrolled: true });
  const renders: number[] = []; // the event count each rebuild was drawn from
  h.app.stubRenderConversationBody((conv: { tasks: Array<{ events: unknown[] }> }) => {
    renders.push(conv.tasks[0].events.length);
    if (h.app.liveInput.pane) h.app.liveInput.pane.isConnected = false;
    h.doc.byId.set('live-slot-' + TASK, h.doc.createElement('div'));
  });
  await h.app.refreshConversation();
  renders.length = 0;
  const pane = h.app.liveInput.pane as MockElement;
  const field = h.app.liveInput.typeInput as MockElement;
  if (opts.fullscreenApi !== false) {
    pane.requestFullscreen = () => {
      h.doc.fullscreenElement = pane;
      h.doc.fire('fullscreenchange');
      return Promise.resolve();
    };
  }
  const type = (value: string, into: MockElement = field) => {
    into.value = value;
    into.dispatch('input', {});
  };
  const typed = () => h.bodies().map((b) => b.text);
  const nextEvent = () => {
    server.events += 1;
    return h.app.refreshConversation() as Promise<boolean>;
  };
  return { ...h, pane, field, type, typed, renders, nextEvent };
}

/** Take over, Keyboard on, two letters, then a push carrying one more event. */
async function typingWhileAnEventLands() {
  const p = await openPage();
  p.app.enterLiveFullscreen(TASK);
  p.app.setLiveKeyboard(true);
  p.type('a');
  p.type('ab');
  await p.nextEvent();
  return p;
}

describe('the page holds still during take-over', () => {
  it('a: a new event keeps the same pane and focused type field, and typing goes on', async () => {
    const p = await typingWhileAnEventLands();
    assert.equal(p.renders.length, 0, 'no rebuild under the take-over');
    assert.equal(p.app.liveInput.pane, p.pane);
    assert.equal(p.app.liveInput.typeInput, p.field);
    assert.equal(p.field.focused, true);
    p.type('abc');
    await sleep(10);
    assert.equal(p.typed().join(''), 'abc');
    p.app.exitLiveFullscreen();
    await sleep(10);
  });

  it('b: leaving take-over rebuilds the page once with the newest payload', async () => {
    const p = await typingWhileAnEventLands();
    await p.nextEvent();
    assert.deepEqual(p.renders, [], 'held');
    p.app.exitLiveFullscreen();
    await sleep(10);
    assert.deepEqual(p.renders, [3]);
  });

  it('c: the same event while not taking over rebuilds at once', async () => {
    const p = await openPage();
    await p.nextEvent();
    assert.deepEqual(p.renders, [2]);
  });

  it('d: a held render happens after the stream ends', async () => {
    const p = await typingWhileAnEventLands();
    assert.deepEqual(p.renders, [], 'held');
    p.app.deactivateLive(TASK);
    await sleep(10);
    assert.deepEqual(p.renders, [2]);
  });

  it('e: a pane remounted under take-over posts the same first letter again', async () => {
    const p = await openPage({ fullscreenApi: false });
    p.app.enterLiveFullscreen(TASK);
    p.type('a');
    p.doc.byId.set('live-slot-' + TASK, p.doc.createElement('div'));
    p.app.mountLivePane(TASK);
    const fresh = p.app.liveInput.typeInput as MockElement;
    assert.notEqual(fresh, p.field);
    p.type('a', fresh);
    await sleep(10);
    assert.equal(p.typed().join(''), 'aa');
    p.app.exitLiveFullscreen();
  });
});

// --- a computer's whole trackpad and keyboard from the phone (vi-9de186bd1afc) --------

describe('a computer from the phone', () => {
  /** A live pane whose status names what it shows, in take-over unless told otherwise. */
  async function computer(kind: Kind | null = 'mac', takeOver = true) {
    const h = loadApp();
    const s = screens(h);
    s.server.displays = null;
    s.server.computer = kind;
    await s.tick();
    if (takeOver) h.app.enterLiveFullscreen(TASK);
    const { app } = h;
    type P = ReturnType<typeof pt>;
    const down = (...touches: P[]) => s.img.dispatch('touchstart', ev({ touches }));
    const move = (...touches: P[]) => s.img.dispatch('touchmove', ev({ touches }));
    const up = (left: P[] = [], at?: P) => s.img.dispatch('touchend', ev({ touches: left, changedTouches: at ? [at] : [] }));
    const tap = (x: number, y: number) => { down(pt(x, y)); up([], pt(x, y)); };
    /** Two fingers apart around (150,100): the view ends at the given scale. */
    const zoom = (scale: number) => {
      const half = 40 * scale / app.liveView.s;
      down(pt(120, 100), pt(180, 100));
      move(pt(110, 100), pt(190, 100)); // decides, distance 80
      move(pt(150 - half, 100), pt(150 + half, 100));
      up([pt(100, 100)]);
      assert.equal(app.liveView.s, scale);
    };
    const view = () => ({ s: app.liveView.s, tx: app.liveView.tx, ty: app.liveView.ty });
    const all = (el: MockElement): MockElement[] =>
      (el.children as MockElement[]).filter((c) => c.tagName).flatMap((c) => [c, ...all(c)]);
    const button = (label: string) => {
      const b = all(s.pane).find((c) => c.tagName === 'BUTTON' &&
        ((c.children[0] as { textContent?: string })?.textContent === label || c.attrs['aria-label'] === label));
      assert.ok(b, 'a button ' + label);
      return b;
    };
    const press = (label: string) => button(label).dispatch('click', ev());
    const type = (value: string) => { s.typeInput.value = value; s.typeInput.dispatch('input', {}); };
    const keyRow = () => s.pane.querySelector('.live-keys') as MockElement & { hidden: boolean };
    const settle = () => sleep(app.LIVE_DBLTAP_MS + 60);
    return { ...h, ...s, down, move, up, tap, zoom, view, button, press, type, keyRow, settle };
  }

  it('two fingers up scroll the screen from their start midpoint, zoomed or not, and never in watch-only', async () => {
    const c = await computer();
    const swipe = async (at: { x: number; y: number }, scale: number) => {
      c.calls.length = 0;
      const before = c.view();
      c.down(pt(100, 120), pt(200, 120));
      c.move(pt(100, 90), pt(200, 90));
      c.move(pt(100, 80), pt(200, 80));
      c.up([pt(100, 80)]);
      await sleep(2 * c.app.LIVE_SCROLL_FLUSH_MS + 40);
      assert.deepEqual(c.bodies(), [
        { type: 'scroll', ...at, deltaX: 0, deltaY: 30 * scale },
        { type: 'scroll', ...at, deltaX: 0, deltaY: 10 * scale },
      ]);
      assert.deepEqual(c.view(), before);
    };
    await swipe({ x: 300, y: 240 }, 2);
    c.zoom(2); // tx -150, ty -100
    await swipe({ x: 300, y: 220 }, 1);
    c.app.exitLiveFullscreen();

    const w = await computer('mac', false);
    w.down(pt(100, 120), pt(200, 120));
    w.move(pt(100, 90), pt(200, 90));
    w.up([pt(100, 90)]);
    assert.equal(w.calls.length, 0);
  });

  it('two fingers apart zoom without a post, and a decided gesture never becomes the other one', async () => {
    const c = await computer();
    c.down(pt(100, 100), pt(200, 100));
    c.move(pt(80, 100), pt(220, 100)); // zoom
    c.move(pt(80, 40), pt(220, 40)); // now only drifting
    c.up([pt(80, 40)]);
    assert.equal(c.calls.length, 0);
    c.zoom(2);
    assert.equal(c.calls.length, 0);
    const before = c.view();
    c.down(pt(100, 100), pt(200, 100));
    c.move(pt(100, 80), pt(200, 80)); // scroll
    c.move(pt(20, 80), pt(280, 80)); // now apart
    c.up([pt(20, 80)]);
    assert.deepEqual(c.view(), before);
    assert.equal(c.bodies()[0].type, 'scroll');
    c.app.exitLiveFullscreen();
  });

  it('a two-finger tap is a right click on a computer and nothing in a browser tab', async () => {
    const c = await computer();
    c.down(pt(100, 50), pt(200, 70));
    c.up([pt(100, 50)]);
    c.up();
    assert.deepEqual(c.bodies(), [{ type: 'rightclick', x: 300, y: 120 }]);
    assert.equal(c.viewport.querySelector('.live-mark-long')!.style.left, '150px');
    c.app.exitLiveFullscreen();

    const t = await computer(null);
    t.down(pt(100, 50), pt(200, 70));
    t.up([pt(100, 50)]);
    t.up();
    await t.settle();
    assert.equal(t.calls.length, 0);
    t.app.exitLiveFullscreen();
  });

  it('zoomed: hold then move drags on the screen, a quick move pans the picture', async () => {
    const c = await computer();
    c.zoom(2); // tx -150, ty -100
    c.down(pt(100, 100));
    await sleep(c.app.LIVE_DRAG_ARM_MS + 50);
    c.move(pt(120, 110));
    await sleep(0); // the press left, so the queued move does too
    c.up([], pt(120, 110));
    await sleep(c.app.LIVE_DRAG_FLUSH_MS + 40);
    assert.deepEqual(c.bodies().map((b) => [b.type, b.x, b.y]),
      [['dragstart', 250, 200], ['dragmove', 270, 210], ['dragend', 270, 210]]);
    assert.equal(c.app.liveView.tx, -150);
    c.calls.length = 0;
    c.down(pt(100, 100));
    c.move(pt(120, 110));
    c.up([], pt(120, 110));
    await c.settle();
    assert.equal(c.calls.length, 0);
    assert.deepEqual(c.view(), { s: 2, tx: -130, ty: -90 });
    c.app.exitLiveFullscreen();
  });

  it('a double tap is one doubletap at the first point on a computer, and a local zoom in a browser tab', async () => {
    const c = await computer();
    c.tap(100, 50);
    c.tap(110, 55);
    c.img.dispatch('dblclick', ev(pt(110, 55)));
    await c.settle();
    assert.deepEqual(c.bodies(), [{ type: 'doubletap', x: 200, y: 100 }]);
    assert.equal(c.app.liveView.s, 1);
    c.app.exitLiveFullscreen();

    const t = await computer(null);
    t.tap(100, 50);
    t.tap(110, 55);
    await t.settle();
    assert.equal(t.calls.length, 0);
    assert.equal(t.app.liveView.s, t.app.LIVE_DBLTAP_ZOOM);
    t.app.exitLiveFullscreen();
  });

  it('a one-finger scroll stays on the point it started at', async () => {
    const c = await computer(null);
    c.down(pt(100, 150));
    c.move(pt(100, 120));
    c.move(pt(110, 60));
    await sleep(c.app.LIVE_SCROLL_FLUSH_MS + 30);
    c.move(pt(110, 40));
    await sleep(c.app.LIVE_SCROLL_FLUSH_MS + 30);
    c.up([], pt(110, 40));
    assert.deepEqual(c.bodies().map((b) => [b.type, b.x, b.y, b.deltaY]),
      [['scroll', 200, 300, 60], ['scroll', 200, 300, 120], ['scroll', 200, 300, 40]]);
    c.app.exitLiveFullscreen();
  });

  it('trackpad: one finger moves the arrow and everything acts at the arrow', async () => {
    const c = await computer();
    const posts = () => c.bodies().map((b) => [b.type, b.x, b.y]);
    const arrow = () => c.viewport.querySelector('.live-cursor') as (MockElement & { hidden: boolean }) | null;
    c.press('Trackpad');
    assert.equal(c.button('Trackpad').attrs['aria-pressed'], 'true');
    assert.equal(arrow()!.style.left, '200px', 'starts in the middle');
    c.down(pt(300, 150));
    c.move(pt(320, 160)); // 20,10 on the glass x 2 x 1.5
    assert.deepEqual(posts(), [['move', 460, 230]]);
    c.move(pt(322, 160));
    c.move(pt(330, 160));
    c.up([], pt(330, 160));
    await sleep(80);
    assert.deepEqual(posts(), [['move', 460, 230], ['move', 490, 230]], 'the last point always arrives');
    assert.equal(Math.round(parseFloat(arrow()!.style.left)), 245);

    c.calls.length = 0;
    c.tap(10, 10);
    await c.settle();
    c.tap(10, 10);
    c.tap(20, 20);
    c.down(pt(20, 20), pt(80, 20));
    c.up([pt(20, 20)]);
    c.down(pt(20, 90), pt(80, 90));
    c.move(pt(20, 60), pt(80, 60));
    c.up([pt(20, 60)]);
    await sleep(0);
    assert.deepEqual(posts(), ['tap', 'doubletap', 'rightclick', 'scroll'].map((t) => [t, 490, 230]));

    c.calls.length = 0;
    c.down(pt(20, 20));
    await sleep(c.app.LIVE_DRAG_ARM_MS + 50);
    c.move(pt(40, 20));
    await sleep(0);
    c.up([], pt(40, 20));
    await sleep(c.app.LIVE_DRAG_FLUSH_MS + 40);
    assert.deepEqual(posts(), [['dragstart', 490, 230], ['dragmove', 550, 230], ['dragend', 550, 230]]);

    c.zoom(2); // tx -150: the arrow is now on the right edge
    c.down(pt(100, 100));
    c.move(pt(120, 100)); // 20 x 1 x 1.5
    c.up([], pt(120, 100));
    assert.equal(c.app.liveView.tx, -220, 'the arrow at 580 sits 40 px inside the edge');
    c.app.exitLiveFullscreen();
    assert.equal(c.button('Trackpad').attrs['aria-pressed'], 'false');
    assert.equal(arrow()?.hidden ?? true, true);
  });

  it('keys: a modifier stays on for one key, letter or tap, and the shortcuts fit the computer', async () => {
    const c = await computer();
    c.press('Cmd');
    assert.equal(c.button('Cmd').attrs['aria-pressed'], 'true');
    c.type('c');
    c.type('cde');
    assert.equal(c.button('Cmd').attrs['aria-pressed'], 'false');
    c.press('Shift');
    c.tap(100, 50);
    await c.settle();
    c.tap(100, 50);
    await c.settle();
    c.press('Copy');
    c.press('Cmd');
    c.press('Shift');
    c.press('Copy');
    c.press('Left arrow');
    await sleep(0);
    assert.deepEqual(c.bodies(), [
      { type: 'key', key: 'c', modifiers: ['Meta'] },
      { type: 'type', text: 'de' },
      { type: 'tap', x: 200, y: 100, modifiers: ['Shift'] },
      { type: 'tap', x: 200, y: 100 },
      { type: 'key', key: 'c', modifiers: ['Meta'] },
      { type: 'key', key: 'c', modifiers: ['Meta', 'Shift'] },
      { type: 'key', key: 'ArrowLeft', modifiers: [] },
    ]);
    c.app.exitLiveFullscreen();

    const o = await computer('other');
    o.press('Copy');
    o.press('Search');
    o.press('Switch app');
    await sleep(0);
    assert.deepEqual(o.bodies(), [
      { type: 'key', key: 'c', modifiers: ['Control'] },
      { type: 'key', key: 'Meta', modifiers: [] },
      { type: 'key', key: 'Tab', modifiers: ['Alt'] },
    ]);
    o.app.exitLiveFullscreen();

    const t = await computer(null);
    assert.equal(t.keyRow().hidden, true);
    t.app.exitLiveFullscreen();
  });

  it('the phone keyboard keeps the magnification and shows the last point; closing it brings the scale back', async () => {
    const c = await computer();
    const height = (px: number) => {
      c.viewport.clientHeight = px;
      c.img.offsetHeight = px;
      c.win.fire('resize');
    };
    c.zoom(2); // one css pixel per picture point
    c.tap(100, 100); // picture point 250,200
    height(100); // the picture is painted 200x100 now
    assert.equal(c.app.liveView.s, 4);
    assert.deepEqual(c.app.toPagePoint(200, 50), { x: 250, y: 200 });
    height(200);
    assert.equal(c.app.liveView.s, 2);
    c.zoom(4);
    height(100);
    assert.equal(c.app.liveView.s, 6, 'would need 8');
    height(200);
    assert.equal(c.app.liveView.s, 4);
    c.app.exitLiveFullscreen();
  });

  /** A phone whose keyboard shrinks only the visual viewport: the window stays 780 high. */
  async function phone() {
    const c = await computer('mac', false);
    const vv = { offsetTop: 0, height: 780, scale: 1 };
    Object.assign(c.win, { innerHeight: 780, visualViewport: vv });
    const inset: Record<string, string> = {};
    const style = c.pane.style as unknown as { setProperty: (k: string, v: string) => void };
    style.setProperty = (k, v) => { inset[k] = v; };
    c.app.enterLiveFullscreen(TASK);
    // The mock's visualViewport has no events of its own; both resizes run the same handler.
    const height = (px: number) => { vv.height = px; c.win.fire('resize'); };
    return { ...c, vv, inset, style, height };
  }

  it('a keyboard that covers the window without resizing it insets the pane, until it closes or take-over ends', async () => {
    const c = await phone();
    c.height(480);
    assert.equal(c.inset['--live-inset-bottom'], '300px');
    c.height(780);
    assert.equal(c.inset['--live-inset-bottom'], '0px');
    c.vv.offsetTop = 40;
    c.height(480);
    assert.deepEqual(c.inset, { '--live-inset-top': '40px', '--live-inset-bottom': '260px' });
    c.app.exitLiveFullscreen();
    assert.deepEqual(c.inset, { '--live-inset-top': '0px', '--live-inset-bottom': '0px' });
  });

  it('a page the browser itself has magnified gets no keyboard inset', async () => {
    const c = await phone();
    c.height(480);
    assert.equal(c.inset['--live-inset-bottom'], '300px');
    c.vv.scale = 2;
    c.height(390);
    assert.equal(c.inset['--live-inset-bottom'], '0px');
    c.app.exitLiveFullscreen();
  });

  it('the keyboard inset keeps the magnification, as a window resize does', async () => {
    const c = await phone();
    c.style.setProperty = (k, v) => {
      if (k !== '--live-inset-bottom') return;
      c.viewport.clientHeight = c.img.offsetHeight = 200 - parseInt(v, 10); // the padding takes it from the picture
    };
    c.zoom(2); // one css pixel per picture point
    c.tap(100, 100); // picture point 250,200
    c.height(680);
    assert.equal(c.app.liveView.s, 4);
    assert.deepEqual(c.app.toPagePoint(200, 50), { x: 250, y: 200 });
    c.height(780);
    assert.equal(c.app.liveView.s, 2);
    c.app.exitLiveFullscreen();
  });

  it('a computer with one screen gets the class and the row of keys', async () => {
    const c = await computer('other', false);
    assert.ok(c.pane.classes.has('live-computer'));
    assert.equal(c.keyRow().hidden, false);
    assert.equal(c.row().hidden, true, 'no screen buttons');
    c.server.computer = null;
    await c.tick();
    assert.equal(c.pane.classes.has('live-computer'), false);
    assert.equal(c.keyRow().hidden, true);
  });

  it('holding and lifting right-clicks a whole computer and stays a held press in a Chrome tab; the mouse right button right-clicks both', async () => {
    for (const kind of ['mac', 'chrome-other'] as const) {
      const c = await computer(kind);
      c.down(pt(100, 50));
      await sleep(c.app.LIVE_LONGPRESS_MS + 60);
      c.up([], pt(100, 50));
      const [held] = c.bodies();
      if (kind === 'mac') assert.deepEqual(held, { type: 'rightclick', x: 200, y: 100 });
      else {
        assert.equal(held.type, 'longpress');
        assert.ok((held.durationMs as number) >= c.app.LIVE_LONGPRESS_MS);
      }
      c.calls.length = 0;
      c.img.dispatch('mousedown', ev({ ...pt(100, 50), button: 2 }));
      c.img.dispatch('mouseup', ev({ ...pt(100, 50), button: 2 }));
      await c.settle();
      assert.deepEqual(c.bodies(), [{ type: 'rightclick', x: 200, y: 100 }]);
      c.app.exitLiveFullscreen();
    }
  });

  it('a Chrome tab gets the gestures and keys, keeps its page buttons, and offers no key that never reaches a tab', async () => {
    const c = await computer('chrome-mac');
    assert.ok(c.pane.classes.has('live-computer') && c.pane.classes.has('live-tab'));
    c.press('Back');
    c.urlInput.value = 'https://example.com/';
    c.pane.dispatch('keydown', ev({ key: 'Enter', target: c.urlInput }));
    c.down(pt(100, 50), pt(200, 70));
    c.up([pt(100, 50)]);
    c.up();
    c.tap(100, 50);
    c.tap(100, 50);
    for (const label of ['Cut', 'Redo', 'Save']) c.press(label);
    await sleep(0);
    assert.deepEqual(c.bodies(), [
      { type: 'back' },
      { type: 'navigate', url: 'https://example.com/' },
      { type: 'rightclick', x: 300, y: 120 },
      { type: 'doubletap', x: 200, y: 100 },
      { type: 'key', key: 'x', modifiers: ['Meta'] },
      { type: 'key', key: 'z', modifiers: ['Meta', 'Shift'] },
      { type: 'key', key: 's', modifiers: ['Meta'] },
    ]);
    const labels = (k: typeof c) => k.keyRow().children.map((b) => ((b as MockElement).children[0] as { textContent: string }).textContent);
    for (const gone of ['Search', 'Switch app', 'Find']) assert.ok(!labels(c).includes(gone), gone);
    assert.ok(labels(c).includes('Cmd'));
    assert.equal(c.pane.querySelector('.live-help')!.children.length > 0, true);
    c.press('Trackpad');
    assert.equal(c.button('Trackpad').attrs['aria-pressed'], 'true');
    c.app.exitLiveFullscreen();

    const o = await computer('chrome-other');
    assert.ok(labels(o).includes('Ctrl'));
    o.press('Redo');
    assert.deepEqual(o.bodies(), [{ type: 'key', key: 'y', modifiers: ['Control'] }]);
    o.app.exitLiveFullscreen();

    const m = await computer('mac');
    assert.equal(m.pane.classes.has('live-tab'), false);
    m.press('Find');
    assert.deepEqual(m.bodies(), [{ type: 'key', key: 'f', modifiers: ['Meta'] }]);
    m.app.exitLiveFullscreen();
  });

  it('several modifiers make one combination, then all go off, and the closed keyboard stays closed', async () => {
    const c = await computer('chrome-mac');
    c.press('Cmd');
    c.press('Shift');
    assert.equal(c.typeInput.focused, false);
    c.type('4');
    assert.deepEqual(c.bodies(), [{ type: 'key', key: '4', modifiers: ['Meta', 'Shift'] }]);
    assert.equal(c.button('Cmd').attrs['aria-pressed'], 'false');
    assert.equal(c.button('Shift').attrs['aria-pressed'], 'false');
    c.app.exitLiveFullscreen();
  });

  it('a modifier tapped twice stays on for every key and click until tapped again, the screen changes or take-over ends', async () => {
    const c = await computer();
    const shift = c.button('Shift');
    const shows = () => [shift.attrs['aria-pressed'], shift.attrs['aria-label'], !(shift.children[1] as { hidden: boolean }).hidden];
    c.press('Shift');
    assert.deepEqual(shows(), ['true', 'Shift', false]);
    c.press('Shift');
    assert.deepEqual(shows(), ['true', 'Shift, stays on', true]);
    c.press('Cmd'); // only for the first arrow
    for (let i = 0; i < 3; i++) c.press('Right arrow');
    c.type('ab');
    c.tap(100, 50);
    await c.settle();
    const held = c.bodies().map((b) => [b.type, b.key, [...(b.modifiers as string[])].sort()]);
    assert.deepEqual(held, [
      ['key', 'ArrowRight', ['Meta', 'Shift']],
      ['key', 'ArrowRight', ['Shift']], ['key', 'ArrowRight', ['Shift']],
      ['key', 'a', ['Shift']], ['key', 'b', ['Shift']],
      ['tap', undefined, ['Shift']],
    ]);
    c.press('Shift');
    assert.deepEqual(shows(), ['false', 'Shift', false]);

    c.server.displays = { count: 2, current: 1 };
    await c.tick();
    c.press('Shift');
    c.press('Shift');
    c.press('Screen 2');
    assert.deepEqual(shows(), ['false', 'Shift', false]);
    c.press('Shift');
    c.press('Shift');
    c.app.exitLiveFullscreen();
    assert.deepEqual(shows(), ['false', 'Shift', false]);
  });

  it('Enter and Backspace of a phone keyboard take the modifiers, also when Backspace arrives only as a shorter field', async () => {
    const c = await computer();
    c.press('Cmd');
    c.pane.dispatch('keydown', ev({ key: 'Enter', code: '', target: c.typeInput }));
    c.type('ab');
    c.press('Option');
    c.pane.dispatch('keydown', ev({ key: 'Unidentified', target: c.typeInput }));
    c.typeInput.value = 'a';
    c.typeInput.dispatch('input', { inputType: 'insertCompositionText' });
    await sleep(0);
    assert.deepEqual(c.bodies(), [
      { type: 'key', key: 'Enter', code: 'Enter', modifiers: ['Meta'] },
      { type: 'type', text: 'ab' },
      { type: 'key', key: 'Backspace', modifiers: ['Alt'] },
    ]);
    c.app.exitLiveFullscreen();
  });

  describe('the phone clipboard box', () => {
    type Box = MockElement & { hidden: boolean };
    async function box(kind: Kind = 'mac', clipboard?: unknown) {
      const c = await computer(kind);
      if (clipboard) c.nav.clipboard = clipboard;
      c.press('Phone clipboard');
      const panel = c.pane.querySelector('.live-clip') as Box;
      const area = c.pane.querySelector('.live-clip-text') as MockElement;
      const note = () => {
        const n = c.pane.querySelector('.live-clip-note') as MockElement & { textContent: string; hidden: boolean };
        return n.hidden ? '' : n.textContent;
      };
      const key = (k: string, target: MockElement = area) => {
        let prevented = false;
        c.pane.dispatch('keydown', { key: k, target, preventDefault: () => { prevented = true; } });
        return prevented;
      };
      return { ...c, panel, area, note, key };
    }

    it('sends the text, closes, keeps nothing and leaves the modifiers on, even with every other post still under way', async () => {
      const c = await box('chrome-other');
      assert.equal(c.panel.hidden, false);
      assert.equal(c.area.focused, true);
      c.press('Cancel');
      assert.equal(c.panel.hidden, true);
      c.press('Phone clipboard');
      c.press('Ctrl');
      for (let i = 0; i < c.app.LIVE_INPUT_INFLIGHT_MAX; i++) c.app.liveInput.loose.add({ at: 0 });
      c.area.value = 'one\ntwo';
      c.press('Paste in the page');
      assert.equal(c.panel.hidden, false, 'open until the post is accepted');
      c.press('Paste in the page'); // an impatient second press
      await sleep(0);
      assert.deepEqual(c.bodies(), [{ type: 'clipboard', text: 'one\ntwo' }]);
      assert.equal(c.panel.hidden, true);
      assert.equal(c.area.value, '');
      assert.equal(c.button('Ctrl').attrs['aria-pressed'], 'true');
      c.app.liveInput.loose.clear();
      c.app.exitLiveFullscreen();
    });

    it('an answer that never came may hide a paste that did: no plain invitation to send again', async () => {
      const c = await lab('mac', { postMs: 40 });
      const note = c.pane.querySelector('.live-clip-note') as MockElement & { textContent: string };
      const area = c.pane.querySelector('.live-clip-text') as MockElement;
      for (const [answer, want] of [
        ['hang', 'It may not have arrived. Check the laptop before sending again.'],
        ['lost', 'The text did not arrive. It is still here, so you can try again.'],
      ] as Array<[Answer, string]>) {
        c.net.answer = () => answer;
        c.press('Phone clipboard');
        area.value = 'hello';
        c.press('Paste on the laptop');
        await c.quiet(60);
        assert.equal(note.textContent, want);
        assert.equal(area.value, 'hello');
        c.press('Cancel');
      }
      c.app.exitLiveFullscreen();
    });

    it('keeps the text after a refused post, and refuses an empty or too long one before sending', async () => {
      const c = await box();
      c.press('Paste on the laptop');
      assert.notEqual(c.note(), '');
      c.area.value = 'x'.repeat(100_001);
      c.press('Paste on the laptop');
      assert.match(c.note(), /100,000/);
      assert.equal(c.calls.length, 0);
      c.server.failPost = true;
      c.area.value = 'hello';
      c.press('Paste on the laptop');
      await sleep(0);
      assert.equal(c.calls.length, 1);
      assert.equal(c.panel.hidden, false);
      assert.equal(c.area.value, 'hello');
      assert.match(c.note(), /still here/);
      c.server.failPost = false;
      c.press('Paste on the laptop');
      await sleep(0);
      assert.equal(c.panel.hidden, true);
      c.app.exitLiveFullscreen();
    });

    it('its keys never reach the remote; Escape closes only the box; picture taps work and leave the focus there', async () => {
      const c = await box();
      c.app.liveInput.kbd = true;
      for (const k of ['Enter', 'Backspace', 'ArrowLeft', 'v']) assert.equal(c.key(k), false, k + ' stays the text area\'s own');
      c.typeInput.focused = false;
      c.tap(100, 50);
      await c.settle();
      assert.deepEqual(c.bodies(), [{ type: 'tap', x: 200, y: 100 }]);
      assert.equal(c.typeInput.focused, false);
      assert.equal(c.key('Escape'), true);
      assert.equal(c.panel.hidden, true);
      assert.equal(c.app.liveInput.on, true);
      c.press('Phone clipboard');
      assert.equal(c.key('Escape', c.button('Cancel')), true);
      assert.equal(c.panel.hidden, true);
      assert.equal(c.calls.length, 1);
      assert.equal(c.typeInput.focused, true, 'typing goes on with the keyboard');
      c.app.exitLiveFullscreen();
    });

    it('fills itself from the phone clipboard only while still empty; a refusal or a silent browser changes nothing', async () => {
      let give!: (text: string) => void;
      const slow = { readText: () => new Promise<string>((r) => { give = r; }) };
      const c = await box('mac', slow);
      give('copied');
      await sleep(0);
      assert.equal(c.area.value, 'copied');
      c.press('Cancel');
      c.press('Phone clipboard');
      c.area.value = 'typed';
      give('copied');
      await sleep(0);
      assert.equal(c.area.value, 'typed');
      c.press('Cancel');
      c.press('Phone clipboard');
      const late = give;
      c.press('Cancel');
      late('copied');
      await sleep(0);
      assert.equal(c.area.value, '', 'nothing is kept in a closed box');
      c.app.exitLiveFullscreen();

      for (const readText of [() => Promise.reject(new Error('no')), () => { throw new Error('no'); }, () => new Promise(() => {})]) {
        const b = await box('mac', { readText });
        await sleep(0);
        assert.deepEqual([b.panel.hidden, b.area.value, b.note()], [false, '', '']);
        b.app.exitLiveFullscreen();
      }
    });

    it('closes with take-over and with a screen change', async () => {
      const c = await box();
      c.area.value = 'secret';
      c.app.exitLiveFullscreen();
      assert.deepEqual([c.panel.hidden, c.area.value], [true, '']);
      c.app.enterLiveFullscreen(TASK);
      c.server.displays = { count: 2, current: 1 };
      await c.tick();
      c.press('Phone clipboard');
      c.press('Screen 2');
      assert.equal(c.panel.hidden, true);
      c.app.exitLiveFullscreen();
    });
  });
});

// --- order, corrections and finger counting (2026-12-28) -------------------------------
//
// The real handlers run against a stand-in server that answers late, refuses,
// loses a POST or never answers.

type Answer = number | 'lost' | 'hang' | undefined;
type Cmd = Record<string, any>;

async function lab(kind: Kind | null = 'mac', opts: { postMs?: number; takeOver?: boolean } = {}) {
  const h = loadApp(opts);
  const s = screens(h);
  s.server.displays = null;
  s.server.computer = kind;
  await s.tick();
  if (opts.takeOver !== false) h.app.enterLiveFullscreen(TASK);
  const { app } = h;
  const net = { delay: 0, answer: (_body: Cmd): Answer => 200, under: 0, most: 0, posts: [] as Array<{ body: Cmd; sent: number; settled: number; taken: boolean }> };
  app.stubFetch((url: string, o: any) => {
    if (o.method !== 'POST') return Promise.resolve({ status: 404, ok: false, json: () => Promise.resolve({}) });
    h.calls.push({ url, opts: o });
    const body = JSON.parse(o.body) as Cmd;
    const answer = net.answer(body);
    const post = { body, sent: performance.now(), settled: 0, taken: (answer ?? 200) === 200 };
    net.posts.push(post);
    const loose = ['scroll', 'move'].includes(body.type);
    if (!loose) net.most = Math.max(net.most, ++net.under);
    const done = () => { post.settled = performance.now(); if (!loose) net.under--; };
    return new Promise((res, rej) => {
      if (answer === 'hang') { o.signal.addEventListener('abort', () => { done(); rej(new Error('timed out')); }); return; }
      setTimeout(() => {
        done();
        if (answer === 'lost') { rej(new Error('network')); return; }
        res({ status: answer ?? 200, ok: (answer ?? 200) < 400, headers: { get: () => null }, json: () => Promise.resolve({ ok: (answer ?? 200) < 400 }) });
      }, net.delay);
    });
  });
  type P = { clientX: number; clientY: number };
  const touch = (type: string, fingers: P[], extra: Record<string, unknown> = {}) =>
    s.img.dispatch(type, ev({ touches: fingers, targetTouches: fingers, ...extra }));
  const down = (...f: P[]) => touch('touchstart', f);
  const move = (...f: P[]) => touch('touchmove', f);
  const up = (left: P[] = [], at?: P) => touch('touchend', left, { changedTouches: at ? [at] : [] });
  const tap = (x: number, y: number) => { down(pt(x, y)); up([], pt(x, y)); };
  const all = (el: MockElement): MockElement[] =>
    (el.children as MockElement[]).filter((c) => c.tagName).flatMap((c) => [c, ...all(c)]);
  const button = (label: string) => {
    const b = all(s.pane).find((c) => c.tagName === 'BUTTON' &&
      ((c.children[0] as { textContent?: string })?.textContent === label || c.attrs['aria-label'] === label));
    assert.ok(b, 'a button ' + label);
    return b;
  };
  const press = (label: string) => button(label).dispatch('click', ev());
  const key = (k: string) => app.postInput({ type: 'key', key: k, modifiers: [] });
  const field = (value: string, e: Cmd = {}) => { s.typeInput.value = value; s.typeInput.dispatch('input', e); };
  const types = () => h.bodies().map((b) => b.type);
  const notice = () => s.pane.querySelector('.live-refused') as MockElement & { hidden: boolean };
  /** What a text field on the computer holds after the commands the server took. */
  const remote = () => {
    const seg = new Intl.Segmenter();
    // As measured in Chrome: an emoji goes whole, a letter with marks loses one code point.
    const units = (s: string) => Array.from(seg.segment(s), (x) => x.segment)
      .flatMap((x) => (/\p{M}/u.test(x) && /^\p{L}/u.test(x) ? [...x] : [x]));
    let text = '';
    for (const c of net.posts.filter((p) => p.taken).flatMap((p) => (p.body.cmds ?? [p.body]) as Cmd[])) {
      if (c.type === 'type') text += c.text;
      else if (c.type === 'key' && c.key === 'Backspace' && !(c.modifiers as string[]).length) {
        text = units(text).slice(0, -1).join('');
      }
    }
    return text;
  };
  const drag = async () => { // press, hold, move, lift
    down(pt(100, 100));
    await sleep(app.LIVE_DRAG_ARM_MS + 50);
    move(pt(130, 110));
    up([], pt(130, 110));
  };
  const quiet = async (ms = 30) => {
    for (let same = 0, n = -1; same < 2;) {
      await sleep(ms);
      same = h.calls.length === n && !net.under ? same + 1 : 0;
      n = h.calls.length;
    }
  };
  return { ...h, ...s, net, touch, down, move, up, tap, button, press, key, field, types, notice, remote, drag, quiet };
}

describe('one ordered lane', () => {
  it('30 keys, a tap and a drag arrive whole and in order over slow answers, one POST at a time', async () => {
    const c = await lab();
    c.net.delay = 25;
    const want: string[] = [];
    for (let i = 0; i < 30; i++) {
      c.key('k' + i);
      want.push('k' + i);
      if (i % 5 === 0) await sleep(8);
    }
    c.tap(100, 50);
    c.key('after');
    await c.drag();
    c.key('last');
    await c.quiet(60);
    assert.deepEqual(c.bodies().map((b) => b.key ?? b.type),
      [...want, 'tap', 'after', 'dragstart', 'dragmove', 'dragend', 'last']);
    assert.equal(c.net.most, 1, 'never two under way');
    assert.ok(c.net.posts.length < 15, 'what waits leaves together');
    c.app.exitLiveFullscreen();
  });

  it('a POST carries at most 32 commands, joins neighbouring text up to 4096 characters, and clipboard text goes alone', async () => {
    const c = await lab();
    c.net.delay = 15;
    c.key('first');
    for (let i = 0; i < 40; i++) c.key('x');
    await c.quiet(40);
    assert.deepEqual(c.net.posts.map((p) => p.body.cmds?.length ?? 1), [1, 32, 8]);

    c.net.posts.length = 0;
    c.key('first');
    const settled: boolean[] = [];
    c.app.postInput({ type: 'type', text: 'ab' });
    c.app.postInput({ type: 'type', text: 'cd' });
    c.app.postInput({ type: 'clipboard', text: 'clip' }, (ok: boolean) => settled.push(ok));
    c.app.postInput({ type: 'type', text: 'x'.repeat(4095) + '😀' + 'y' });
    await c.quiet(40);
    const [, text, clip, ...rest] = c.net.posts.map((p) => p.body);
    assert.deepEqual(text, { type: 'type', text: 'abcd' });
    assert.deepEqual(clip, { type: 'clipboard', text: 'clip' });
    const tail = rest.flatMap((b) => b.cmds ?? [b]) as Cmd[];
    assert.deepEqual(tail.map((b) => b.text.length), [4095, 3], 'an emoji is never cut in two');
    assert.deepEqual(settled, [true]);
    c.app.exitLiveFullscreen();
  });

  it('a key waits until the scrolls sent before it have settled, and takes the merged rest with it', async () => {
    const c = await lab();
    c.net.delay = 120;
    const wheel = (deltaY: number) => c.app.onLiveWheel(ev({ clientX: 100, clientY: 100, deltaX: 0, deltaY, deltaMode: 0 }));
    wheel(10);
    wheel(5); // waits for the timer
    c.key('a');
    assert.equal(c.net.posts.length, 1);
    await c.quiet(140);
    const [scroll, batch] = c.net.posts;
    assert.deepEqual(batch.body.cmds.map((b: Cmd) => [b.type, b.deltaY ?? b.key]), [['scroll', 10], ['key', 'a']]);
    assert.ok(batch.sent >= scroll.settled);
    c.app.exitLiveFullscreen();
  });

  it('scrolls go in parallel, wait while the lane is busy, and none of their travel is lost', async () => {
    const c = await lab();
    c.net.delay = 150;
    const wheel = (deltaY: number) => c.app.onLiveWheel(ev({ clientX: 100, clientY: 100, deltaX: 0, deltaY, deltaMode: 0 }));
    for (let i = 0; i < 4; i++) { wheel(1); await sleep(60); }
    const open = c.net.posts.filter((p) => !p.settled).length;
    assert.ok(open >= 2, 'several under way: ' + open);
    await c.quiet(170);
    c.net.posts.length = 0;
    c.calls.length = 0;
    c.key('a');
    for (let i = 0; i < 4; i++) { wheel(1); await sleep(10); }
    assert.equal(c.net.posts.length, 1, 'only the key');
    await c.quiet(170);
    assert.deepEqual(c.types(), ['key', 'scroll']);
    assert.equal(c.bodies()[1].deltaY, 8);
    assert.ok(c.net.posts[1].sent >= c.net.posts[0].settled);
    c.app.exitLiveFullscreen();
  });

  it('a scroll that never settles holds the lane for one second only', async () => {
    const c = await lab();
    c.net.answer = (b) => (b.type === 'scroll' ? 'hang' : 200);
    c.app.onLiveWheel(ev({ clientX: 100, clientY: 100, deltaX: 0, deltaY: 5, deltaMode: 0 }));
    c.key('a');
    await sleep(900);
    assert.equal(c.net.posts.length, 1);
    await sleep(250);
    c.key('b');
    await sleep(20);
    assert.deepEqual(c.bodies().map((b) => b.key ?? b.type), ['scroll', 'a', 'b']);
    c.app.exitLiveFullscreen();
  });

  it('a POST that never settles is given up and the rest goes on', async () => {
    const c = await lab('mac', { postMs: 60 });
    c.net.answer = (b) => (b.key === 'a' ? 'hang' : 200);
    c.key('a');
    c.key('b');
    c.key('c');
    await c.quiet(80);
    assert.deepEqual(c.bodies().map((b) => b.key), ['a', 'b', 'c']);
    c.app.exitLiveFullscreen();
  });

  for (const failure of ['lost', 503, 413, 429] as const) {
    it('a dragend answered by ' + failure + ' is sent again before anything later, alone, 3 times at most', async () => {
      const c = await lab();
      c.net.delay = 10;
      let fails = 2;
      const hasEnd = (b: Cmd) => (b.cmds ?? [b]).some((x: Cmd) => x.type === 'dragend');
      c.net.answer = (b) => (hasEnd(b) && fails-- > 0 ? failure : 200);
      await c.drag();
      c.key('later');
      await sleep(1200);
      const sent = c.net.posts.map((p) => (p.body.cmds ?? [p.body]).map((b: Cmd) => b.key ?? b.type).join('+'));
      assert.deepEqual(sent, ['dragstart', 'dragmove+dragend', 'dragend', 'dragend', 'later']);
      assert.equal(c.notice().hidden, true, 'it arrived in the end');

      c.net.posts.length = 0;
      fails = 99;
      await c.drag();
      c.key('later');
      await sleep(2200);
      assert.equal(c.net.posts.filter((p) => hasEnd(p.body)).length, 4);
      assert.equal(c.net.posts.at(-1)!.body.key, 'later');
      assert.equal(c.notice().hidden, false);
      c.app.exitLiveFullscreen();
    });
  }

  it('a dragend refused for good is not repeated', async () => {
    for (const refusal of [400, 404]) {
      const c = await lab();
      c.net.answer = (b) => (b.type === 'dragend' ? refusal : 200);
      c.app.postInput({ type: 'dragend', x: 1, y: 1 });
      await sleep(400);
      assert.deepEqual(c.types(), ['dragend']);
      c.app.exitLiveFullscreen();
    }
  });

  it('scrolls at two points stay two, in order, over a busy lane and a free one; at one point they still merge', async () => {
    const c = await lab();
    c.net.delay = 80;
    const wheel = (clientX: number, deltaY: number) => c.app.onLiveWheel(ev({ clientX, clientY: 100, deltaX: 0, deltaY, deltaMode: 0 }));
    const scrolls = () => c.bodies().filter((b) => b.type === 'scroll').map((b) => [b.x, b.deltaY]);
    c.key('a');
    wheel(20, 1); wheel(20, 2); wheel(280, 3); wheel(280, 4); wheel(20, 5);
    await c.quiet(100);
    assert.deepEqual(scrolls(), [[40, 6], [560, 14], [40, 10]]);
    c.calls.length = 0;
    wheel(20, 1); // leaves at once
    wheel(20, 2); wheel(280, 3); wheel(280, 4);
    c.key('b');
    await c.quiet(100);
    assert.deepEqual(scrolls(), [[40, 2], [40, 4], [560, 14]]);
    assert.equal(c.bodies().at(-1)!.key, 'b');
    c.app.exitLiveFullscreen();
  });

  it('what was done before leaving take-over still arrives, in order, and nothing after it', async () => {
    const c = await lab();
    c.net.delay = 30;
    c.key('a');
    c.app.onLiveWheel(ev({ clientX: 100, clientY: 100, deltaX: 0, deltaY: 5, deltaMode: 0 }));
    c.key('b');
    c.tap(100, 50); // still waiting for a second tap
    c.app.exitLiveFullscreen();
    c.key('c');
    await c.quiet(50);
    assert.deepEqual(c.bodies().map((b) => b.key ?? b.type), ['a', 'scroll', 'b', 'tap']);
  });

  it('a click on the old screen arrives before the choice of another one', async () => {
    const c = await lab();
    c.net.delay = 30;
    c.server.displays = { count: 2, current: 1 };
    c.app.liveWatch.displays.set(TASK, { count: 2, current: 1 });
    c.app.mountLivePane(TASK);
    c.key('a');
    c.app.postInput({ type: 'rightclick', x: 1, y: 1 });
    c.press('Screen 2');
    await c.quiet(50);
    assert.deepEqual(c.types(), ['key', 'rightclick', 'display']);
    c.app.exitLiveFullscreen();
  });

  it('says once per 5 seconds, inside the pane, that a discrete command was refused', async () => {
    const c = await lab();
    assert.equal(c.notice().hidden, true);
    c.net.answer = () => 413;
    c.app.onLiveWheel(ev({ clientX: 100, clientY: 100, deltaX: 0, deltaY: 5, deltaMode: 0 }));
    c.app.postInput({ type: 'dragmove', x: 1, y: 1 });
    c.app.postInput({ type: 'clipboard', text: 'x' }, () => {}); // has its own message
    await c.quiet(70);
    assert.equal(c.notice().hidden, true);
    c.app.postInput({ type: 'rightclick', x: 1, y: 1 });
    await c.quiet();
    assert.equal(c.notice().hidden, false);
    const box = c.notice().children[0] as MockElement;
    assert.equal((box as unknown as { textContent: string }).textContent, 'That did not reach the computer.');
    c.notice().hidden = true;
    c.key('a');
    await c.quiet();
    assert.equal(c.notice().hidden, true, 'not again so soon');
    c.app.liveInput.refusedAt -= 5_001;
    c.key('a');
    await c.quiet();
    assert.equal(c.notice().hidden, false);
    c.app.exitLiveFullscreen();
  });
});

describe('an older server', () => {
  const old = (known: (b: Cmd) => boolean) => (b: Cmd): Answer => (known(b) ? 200 : 400);

  it('that refuses a batch gets the commands one by one, once and in order, and no further batch', async () => {
    const c = await lab();
    c.net.delay = 5;
    c.net.answer = old((b) => b.type !== 'batch');
    for (const k of ['a', 'b', 'c']) c.key(k);
    await c.quiet();
    for (const k of ['d', 'e', 'f']) c.key(k);
    await c.quiet();
    assert.equal(c.net.posts.filter((p) => p.body.type === 'batch').length, 1);
    assert.deepEqual(c.net.posts.filter((p) => p.body.type !== 'batch').map((p) => p.body.key), ['a', 'b', 'c', 'd', 'e', 'f']);
    assert.equal(c.notice().hidden, true);
    c.app.exitLiveFullscreen();
  });

  it('that refuses only one bad command of a batch keeps getting batches', async () => {
    const c = await lab();
    c.net.delay = 5;
    const bad = (b: Cmd) => b.key === 'bad' || (b.cmds ?? []).some(bad);
    c.net.answer = old((b) => !bad(b));
    for (const k of ['a', 'bad', 'c']) c.key(k);
    await c.quiet();
    for (const k of ['d', 'e', 'f']) c.key(k);
    await c.quiet();
    assert.deepEqual(c.net.posts.at(-1)!.body.cmds.map((b: Cmd) => b.key), ['e', 'f']);
    assert.equal(c.notice().hidden, false);
    c.app.exitLiveFullscreen();
  });

  it('that refuses a right click gets a long press for a whole computer, and nothing more for a tab', async () => {
    for (const kind of ['mac', 'chrome-mac'] as const) {
      const c = await lab(kind);
      c.net.answer = old((b) => b.type !== 'rightclick');
      c.press('Shift');
      c.down(pt(100, 50), pt(200, 70));
      c.up([pt(100, 50)]);
      c.up();
      await c.quiet();
      const long = { type: 'longpress', x: 300, y: 120, modifiers: ['Shift'], durationMs: c.app.LIVE_LONGPRESS_MS };
      assert.deepEqual(c.bodies().slice(1), kind === 'mac' ? [long] : []);
      assert.equal(c.notice().hidden, kind === 'mac');
      c.app.exitLiveFullscreen();
    }
  });
});

describe('the remote text follows the phone keyboard', () => {
  const family = '👨‍👩‍👧';
  const table: Array<[string, string[]]> = [
    ['autocorrect at a space', ['helllo', 'hello ']],
    ['swapped letters', ['teh', 'the ']],
    ['an apostrophe put in', ['dont', "don't "]],
    ['an earlier word fixed', ['helllo world', 'hello world']],
    ['a family emoji deleted', ['hi ' + family, 'hi ']],
    ['one family member less', ['hi ' + family, 'hi 👨‍👩']],
    ['a word of 13 letters deleted at once', ['say extraordinary', 'say ']],
    ['swiped words', ['quarter', 'quarter past', 'quarter part ']],
    ['an accent added to the last letter', ['cafe', 'cafe\u0301']],
    ['everything replaced', ['one', 'two']],
  ];
  for (const [name, steps] of table) {
    it(name, async () => {
      const c = await lab();
      for (const step of steps) {
        c.field(step);
        await c.quiet(5);
        assert.equal(c.remote(), step);
      }
      c.app.exitLiveFullscreen();
    });
  }

  it('Hindi and Kannada: one Backspace takes one mark, and a corrected mark leaves its letter', async () => {
    const c = await lab();
    for (const step of ['का', 'क', 'कि', 'कि ನಮಸ್ಕಾರ', 'कि ನಮಸ್ಕಾ', 'कि ನಮಸ್ಕ', 'कि ನಮಸ್ತೆ ', '']) {
      c.field(step);
      await c.quiet(5);
      assert.equal(c.remote(), step);
    }
    c.calls.length = 0;
    c.field('का');
    c.field('क');
    await c.quiet(5);
    assert.deepEqual(c.bodies(), [{ type: 'type', text: 'का' }, { type: 'key', key: 'Backspace', modifiers: [] }]);
    c.app.exitLiveFullscreen();
  });

  it('text that is only added to is sent as just the addition', async () => {
    const c = await lab();
    c.field('ab');
    await c.quiet(5);
    c.field('abc d');
    await c.quiet(5);
    assert.deepEqual(c.bodies(), [{ type: 'type', text: 'ab' }, { type: 'type', text: 'c d' }]);
    c.app.exitLiveFullscreen();
  });

  it('a named Backspace deletes once, in the field or in an empty one, and both stay equal', async () => {
    const c = await lab();
    const back = () => {
      let kept = true;
      c.pane.dispatch('keydown', { key: 'Backspace', target: c.typeInput, preventDefault: () => { kept = false; } });
      if (kept) c.field(c.typeInput.value.slice(0, -1), { inputType: 'deleteContentBackward' }); // as the browser does
      return kept;
    };
    c.field('helo');
    assert.equal(back(), true);
    await c.quiet(5);
    assert.equal(c.remote(), 'hel');
    c.field('hello');
    await c.quiet(5);
    assert.equal(c.remote(), 'hello');
    c.field('');
    await c.quiet(5);
    c.calls.length = 0;
    assert.equal(back(), false, 'an empty field cannot get shorter');
    await c.quiet(5);
    assert.deepEqual(c.bodies().map((b) => b.key), ['Backspace']);
    let stopped = false;
    c.typeInput.dispatch('beforeinput', { inputType: 'deleteContentBackward', preventDefault: () => { stopped = true; } });
    await c.quiet(5);
    assert.equal(stopped, true);
    assert.deepEqual(c.bodies().map((b) => b.key), ['Backspace', 'Backspace'], 'an unnamed one too');
    c.app.exitLiveFullscreen();
  });

  it('after a tap, Enter or a key of the row a correction cannot reach the text before it', async () => {
    const acts: Array<(c: Awaited<ReturnType<typeof lab>>) => void> = [
      (c) => c.tap(100, 50),
      (c) => c.pane.dispatch('keydown', ev({ key: 'Enter', target: c.typeInput })),
      (c) => c.press('Left arrow'),
    ];
    for (const act of acts) {
      const c = await lab();
      const backs = () => c.bodies().filter((b) => b.key === 'Backspace').length;
      c.field('hel');
      act(c);
      // A phone keyboard goes on with the word it holds, so the field keeps it.
      assert.equal(c.typeInput.value, 'hel');
      c.field('hell');
      await c.quiet(5);
      assert.deepEqual(c.bodies().map((b) => b.type === 'type' ? b.text : b.type), ['hel', c.bodies()[1].type, 'l']);
      assert.equal(backs(), 0);
      c.field('hel');
      c.field('he'); // now before the point: still one Backspace each
      await c.quiet(5);
      assert.equal(backs(), 2);
      c.field('Ha '); // corrected before the point: only the space is new
      await c.quiet(5);
      assert.equal(backs(), 2);
      assert.deepEqual(c.bodies().at(-1), { type: 'type', text: ' ' });
      c.app.exitLiveFullscreen();
    }
  });

  for (const [was, more, now, there] of [
    // typed, typed after Tab, what the keyboard makes of it, what stands after the Tab then
    ['teh', '', 'the ', ' '], ['dont', '', "don't ", ' '], ['helllo', '', 'hello ', ' '], ['cafes', '', 'cafe ', ' '],
    ['alot', '', 'a lot ', ' '], ['helllo world', '', 'hello world', ''], ['helllo', '', 'hello', ''],
    ['one', '', 'two', ''], ['teh ', '', 'the ', ''], ['teh', ' x', 'the x', ' x'], ['hel', 'l', "he'll ", 'l '],
    ['hel', 'lp', 'hello ', 'lo '], ['ab 😀', '', 'ac 😃', ''],
  ]) {
    it('a word begun before Tab: ' + JSON.stringify(was + '|' + more) + ' to ' + JSON.stringify(now), async () => {
      const c = await lab();
      c.field(was);
      c.press('Tab');
      if (more) c.field(was + more);
      c.field(now);
      await c.quiet(5);
      assert.equal(c.remote(), was + there);
      c.app.exitLiveFullscreen();
    });
  }

  it('a word begun in place of the one still composed at Enter is new text; one Backspace there is a Backspace', async () => {
    const compose = (c: Awaited<ReturnType<typeof lab>>, value: string, data: string) =>
      c.field(value, { inputType: 'insertCompositionText', data });
    for (const next of ['teh', 'world']) {
      const c = await lab();
      compose(c, 'a teh', 'teh');
      c.pane.dispatch('keydown', ev({ key: 'Enter', target: c.typeInput }));
      for (let i = 1; i <= next.length; i++) compose(c, 'a ' + next.slice(0, i), next.slice(0, i));
      c.field('a the ');
      await c.quiet(5);
      assert.equal(c.remote(), 'a tehthe ', next); // remote() knows no line breaks
      c.app.exitLiveFullscreen();
    }
    const c = await lab();
    compose(c, 'te', 'te');
    c.pane.dispatch('keydown', ev({ key: 'Enter', target: c.typeInput }));
    compose(c, 't', 't');
    await c.quiet(5);
    assert.equal(c.bodies().at(-1)!.key, 'Backspace');
    c.app.exitLiveFullscreen();
  });

  describe('text the computer never got', () => {
    /** "Hello " arrived; the next POSTs get `answer` until `c.net.answer` changes. */
    const hello = async (answer: Answer, delay = 0) => {
      const c = await lab();
      c.field('Hello ');
      await c.quiet(5);
      c.net.delay = delay;
      c.net.answer = () => answer;
      return c;
    };
    for (const answer of [503, 413, 'lost'] as const) {
      it('answered ' + answer + ': neither a correction nor the own Backspaces delete what stands before it', async () => {
        const c = await hello(answer);
        c.field('Hello teh');
        await c.quiet(5);
        c.net.answer = () => 200;
        c.field('Hello the ');
        await c.quiet(5);
        assert.equal(c.remote(), 'Hello  ');
        for (const f of ['Hello the', 'Hello th', 'Hello t', 'Hello ']) c.field(f);
        await c.quiet(5);
        assert.equal(c.remote(), 'Hello ');
        c.field('Hello');
        await c.quiet(5);
        assert.equal(c.remote(), 'Hello', 'before the lost text a Backspace is sent');
        c.app.exitLiveFullscreen();
      });
    }

    it('the refusal comes after the correction, the Backspaces or more text were made', async () => {
      const edits: Array<[string[], string]> = [
        [['Hello the '], 'Hello he '], // t is lost, its two Backspaces stay here
        [['Hello te', 'Hello t', 'Hello '], 'Hello '],
        [['Hello teh now', 'Hello teh n'], 'Hello  n'],
        [['Hello teh now', 'Hello '], 'Hello '],
        [['Hello the ', 'Hello '], 'Hello '],
      ];
      for (const [steps, want] of edits) {
        const c = await hello(503, 60);
        c.field('Hello teh');
        c.net.answer = () => 200; // the POST under way is refused, the ones behind it are not
        for (const step of steps) c.field(step);
        await c.quiet(80);
        assert.equal(c.remote(), want, steps.join(' > '));
        c.app.exitLiveFullscreen();
      }
    });

    it('stays known when a word before it is corrected later', async () => {
      const c = await lab();
      c.field('helllo ');
      await c.quiet(5);
      c.net.answer = () => 503;
      c.field('helllo wrld');
      await c.quiet(5);
      c.net.answer = () => 200;
      c.field('hello wrld');
      for (const f of ['hello wrl', 'hello wr', 'hello w', 'hello ']) c.field(f);
      await c.quiet(5);
      assert.equal(c.remote(), 'helllo ');
      c.app.exitLiveFullscreen();
    });

    it('a batch the server does not know: the refused text of it takes its Backspace along', async () => {
      const c = await lab();
      c.net.delay = 20;
      c.net.answer = (b) => (b.type === 'batch' || b.text === 'x' ? 400 : 200);
      c.field('Hello ');
      c.field('Hello x');
      c.field('Hello ');
      await c.quiet(40);
      assert.equal(c.remote(), 'Hello ');
      c.app.exitLiveFullscreen();
    });

    it('a Backspace after a tap that arrived is meant for the text there; after a lost one it is not', async () => {
      for (const [arrives, together] of [[true, false], [true, true], [false, false]]) {
        const c = await hello(503);
        c.field('Hello ok');
        await c.quiet(5);
        const backs = () => c.net.posts.filter((p) => p.taken).flatMap((p) => p.body.cmds ?? [p.body]).filter((b) => b.key === 'Backspace').length;
        if (arrives) c.net.answer = () => 200;
        if (together) { c.net.delay = 30; c.key('first'); } // the tap and the Backspace share a POST
        c.tap(100, 50);
        if (!together) await sleep(c.app.LIVE_DBLTAP_MS + 60);
        c.net.answer = () => 200;
        c.field('Hello o');
        await c.quiet(40);
        assert.equal(backs(), arrives ? 1 : 0, arrives + ' ' + together);
        c.app.exitLiveFullscreen();
      }
    });
  });

  it('a long text is let go only between words and never while a word is composed', async () => {
    const c = await lab();
    const long = 'word '.repeat(110);
    c.typeInput.dispatch('compositionstart', {});
    c.field(long);
    c.press('Tab');
    assert.equal(c.typeInput.value, long, 'composing');
    c.typeInput.dispatch('compositionend', {});
    assert.equal(c.typeInput.value, '');
    c.field(long + 'x');
    c.typeInput.dispatch('compositionstart', {});
    c.typeInput.dispatch('compositionend', {});
    assert.equal(c.typeInput.value, long + 'x', 'in a word');
    c.field(long + 'x ');
    assert.equal(c.typeInput.value, '');
    await c.quiet(5);
    assert.equal(c.bodies().filter((b) => b.key === 'Backspace').length, 0);
    c.app.exitLiveFullscreen();
  });

  it('a long text does not make the field grow for ever', async () => {
    const c = await lab();
    let sent = '';
    for (let i = 0; i < 200; i++) {
      c.field(c.typeInput.value + 'word ');
      sent += 'word ';
    }
    await c.quiet(5);
    assert.equal(c.remote(), sent);
    assert.ok(c.typeInput.value.length <= 505, String(c.typeInput.value.length));
    c.app.exitLiveFullscreen();
  });

  it('modifiers: the first added letter, or all while they stay; a correction deletes without them, the own Backspace with them', async () => {
    const c = await lab();
    c.field('teh');
    c.press('Shift');
    c.field('the ');
    await c.quiet(5);
    assert.deepEqual(c.bodies().slice(1), [
      { type: 'key', key: 'Backspace', modifiers: [] }, { type: 'key', key: 'Backspace', modifiers: [] },
      { type: 'key', key: 'h', modifiers: ['Shift'] }, { type: 'type', text: 'e ' },
    ]);
    c.calls.length = 0;
    c.press('Shift');
    c.press('Shift'); // stays on
    c.field('the ab');
    c.field('the a');
    await c.quiet(5);
    assert.deepEqual(c.bodies(), [
      { type: 'key', key: 'a', modifiers: ['Shift'] }, { type: 'key', key: 'b', modifiers: ['Shift'] },
      { type: 'key', key: 'Backspace', modifiers: ['Shift'] },
    ]);
    c.app.exitLiveFullscreen();
  });

  it('a letter that went out as a combination is not deleted by a later correction', async () => {
    const c = await lab();
    c.press('Cmd');
    c.field('v'); // pasted there; no v to delete
    c.field('vteh');
    c.field('Vthe ');
    await c.quiet(5);
    assert.deepEqual(c.bodies()[0], { type: 'key', key: 'v', modifiers: ['Meta'] });
    assert.equal(c.remote(), 'the ');
    c.app.exitLiveFullscreen();
  });
});

describe('which fingers and taps belong together', () => {
  it('two quick taps far apart are two taps, on a computer and where a pair zooms', async () => {
    for (const kind of ['mac', null] as const) {
      const c = await lab(kind);
      c.tap(60, 40);
      await sleep(70);
      c.tap(300, 160);
      assert.deepEqual(c.bodies(), [{ type: 'tap', x: 120, y: 80 }], 'the first leaves at once');
      await sleep(c.app.LIVE_DBLTAP_MS + 60);
      assert.deepEqual(c.bodies(), [{ type: 'tap', x: 120, y: 80 }, { type: 'tap', x: 600, y: 320 }]);
      assert.equal(c.app.liveView.s, 1);
      c.calls.length = 0;
      c.tap(100, 50);
      c.tap(120, 72); // 29.7 px away
      await sleep(c.app.LIVE_DBLTAP_MS + 60);
      assert.deepEqual(c.types(), kind ? ['doubletap'] : []);
      c.app.exitLiveFullscreen();
    }
  });

  it('a thumb on the keys or beside the picture changes nothing for a tap, a scroll or a two-finger tap', async () => {
    const c = await lab();
    const thumb = pt(10, 700);
    /** The event of a phone with the thumb down elsewhere. */
    const on = (type: string, f: ReturnType<typeof pt>[], at?: ReturnType<typeof pt>) =>
      c.img.dispatch(type, ev({ touches: [thumb, ...f], targetTouches: f, changedTouches: at ? [at] : f }));
    on('touchstart', [pt(100, 50)]);
    on('touchend', [], pt(100, 50));
    await sleep(c.app.LIVE_DBLTAP_MS + 60);
    assert.deepEqual(c.bodies(), [{ type: 'tap', x: 200, y: 100 }]);
    c.calls.length = 0;
    on('touchstart', [pt(100, 150)]);
    on('touchmove', [pt(100, 120)]);
    on('touchend', [], pt(100, 120));
    await sleep(80);
    assert.deepEqual(c.types(), ['scroll']);
    c.calls.length = 0;
    on('touchstart', [pt(100, 50)]);
    on('touchstart', [pt(100, 50), pt(200, 70)]);
    on('touchend', [pt(100, 50)]);
    on('touchend', []);
    await c.quiet();
    assert.deepEqual(c.bodies(), [{ type: 'rightclick', x: 300, y: 120 }]);
    c.app.exitLiveFullscreen();
  });

  it('a finger still down on a replaced picture does not end or bend the gesture on the new one', async () => {
    const c = await lab();
    const gone = {};
    c.down(pt(100, 150));
    c.touch('touchmove', [pt(300, 20)], { target: gone });
    c.touch('touchend', [], { target: gone });
    c.touch('touchcancel', [], { target: gone });
    c.up([], pt(100, 150));
    await sleep(c.app.LIVE_DBLTAP_MS + 60);
    assert.deepEqual(c.bodies(), [{ type: 'tap', x: 200, y: 300 }]);
    c.app.exitLiveFullscreen();
  });

  it('a right click needs the second finger within 150 ms, both still, and the distance kept; a third finger voids it', async () => {
    const c = await lab();
    const pair = async (gap: number, moves: Array<ReturnType<typeof pt>[]> = [], first = pt(100, 100)) => {
      c.calls.length = 0;
      c.down(pt(100, 100));
      if (first.clientX !== 100) c.move(first);
      if (gap) await sleep(gap);
      c.down(first, pt(200, 100));
      for (const m of moves) c.move(...m);
      c.up([first]);
      c.up();
      await sleep(c.app.LIVE_DBLTAP_MS + 60);
      return c.types();
    };
    assert.deepEqual(await pair(60), ['rightclick']);
    assert.deepEqual(await pair(60, [[pt(103, 102), pt(205, 101)]]), ['rightclick'], 'small tremble');
    assert.deepEqual(await pair(190), [], 'a resting finger and a tap beside it');
    assert.deepEqual(await pair(20, [], pt(109, 100)), [], 'the first had moved');
    assert.deepEqual(await pair(20, [[pt(100, 100), pt(200, 109)], [pt(100, 100), pt(200, 100)]]), [], 'one moved and came back');
    assert.deepEqual(await pair(20, [[pt(96, 100), pt(204, 100)], [pt(100, 100), pt(200, 100)]]), [], 'the distance changed');
    c.calls.length = 0;
    c.down(pt(100, 100), pt(200, 100));
    c.down(pt(100, 100), pt(200, 100), pt(150, 150));
    c.up([pt(100, 100), pt(200, 100)]);
    c.up([pt(100, 100)]);
    c.up();
    await sleep(c.app.LIVE_DBLTAP_MS + 60);
    assert.deepEqual(c.types(), [], 'a third finger');
    c.down(pt(100, 100), pt(200, 100));
    c.down(pt(100, 100), pt(200, 100), pt(150, 150));
    c.up();
    await sleep(c.app.LIVE_DBLTAP_MS + 60);
    assert.deepEqual(c.types(), [], 'all three lifted at once');
    c.app.exitLiveFullscreen();
  });
});

describe('a waiting tap', () => {
  it('still leaves when the pane is rebuilt', async () => {
    const c = await lab();
    c.tap(100, 50);
    // The app has put an empty slot on the page; the old pane has no size any more.
    const old = c.app.liveWatch.viewport as MockElement;
    Object.assign(old, { isConnected: false, clientWidth: 0, clientHeight: 0 });
    c.doc.byId.get('live-slot-' + TASK)!.children.length = 0;
    c.app.mountLivePane(TASK);
    assert.notEqual(c.app.liveWatch.viewport, old);
    await c.quiet();
    assert.deepEqual(c.bodies(), [{ type: 'tap', x: 200, y: 100 }]);
    c.app.exitLiveFullscreen();
  });

  it('has the modifiers of the moment the finger lifted', async () => {
    const c = await lab();
    c.press('Shift');
    c.tap(100, 50);
    assert.equal(c.button('Shift').attrs['aria-pressed'], 'false', 'taken at once');
    c.press('Cmd'); // for the next key
    await sleep(c.app.LIVE_DBLTAP_MS + 60);
    assert.deepEqual(c.bodies(), [{ type: 'tap', x: 200, y: 100, modifiers: ['Shift'] }]);
    assert.equal(c.button('Cmd').attrs['aria-pressed'], 'true');
    c.app.exitLiveFullscreen();
  });

  it('leaves before a key, text, right click, drag or scroll that follows it', async () => {
    const c = await lab();
    const after: Array<[string, () => void | Promise<void>]> = [
      ['key', () => c.press('Copy')],
      ['type', () => c.field('x')],
      ['rightclick', () => { c.img.dispatch('mousedown', ev({ ...pt(100, 50), button: 2 })); }],
      ['scroll', () => { c.down(pt(100, 150)); c.move(pt(100, 100)); c.up(); }],
      ['scroll', async () => { // two fingers, 90 ms later
        await sleep(90);
        c.down(pt(100, 150), pt(200, 150));
        c.move(pt(100, 120), pt(200, 120));
        c.up([pt(100, 120)]);
        c.up();
      }],
      ['dragstart', () => {
        c.img.dispatch('mousedown', ev(pt(100, 50)));
        c.img.dispatch('mousemove', ev({ ...pt(150, 80), buttons: 1 }));
        c.img.dispatch('mouseup', ev(pt(150, 80)));
      }],
    ];
    for (const [type, act] of after) {
      c.calls.length = 0;
      c.tap(100, 50);
      await act();
      await sleep(c.app.LIVE_DBLTAP_MS + 60);
      assert.deepEqual(c.types().slice(0, 2), ['tap', type]);
      assert.equal(c.types().filter((t) => t === 'tap').length, 1);
    }
    c.app.exitLiveFullscreen();
  });

  it('is cancelled by a pinch or a two-finger tap, which gives its modifier back', async () => {
    const c = await lab();
    c.press('Shift');
    c.tap(100, 50);
    c.down(pt(100, 100), pt(200, 100));
    c.move(pt(60, 100), pt(240, 100));
    c.up([pt(60, 100)]);
    c.up();
    await sleep(c.app.LIVE_DBLTAP_MS + 60);
    assert.deepEqual(c.types(), []);
    assert.equal(c.button('Shift').attrs['aria-pressed'], 'true');
    c.tap(100, 50);
    c.down(pt(100, 50), pt(200, 70));
    c.up([pt(100, 50)]);
    c.up();
    await sleep(c.app.LIVE_DBLTAP_MS + 60);
    assert.deepEqual(c.bodies(), [{ type: 'rightclick', x: 300, y: 120, modifiers: ['Shift'] }]);
    c.app.exitLiveFullscreen();
  });
});

describe('two fingers: scroll or zoom', () => {
  /** Drives both fingers event by event; `path(i)` gives them after i steps. */
  async function run(path: (i: number) => [ReturnType<typeof pt>, ReturnType<typeof pt>], steps: number) {
    const c = await lab();
    c.down(...path(0));
    let decidedAt: number | null = null;
    for (let i = 1; i <= steps; i++) {
      c.move(...path(i));
      if (c.app.liveInput.pinch.mode && decidedAt === null) decidedAt = i;
    }
    const mode = c.app.liveInput.pinch.mode;
    c.up([path(steps)[0]]);
    c.up();
    c.app.exitLiveFullscreen();
    return { mode, decidedAt };
  }
  const lag = (i: number, by: number) => Math.max(0, i - by);

  it('stacked fingers of which one lags 15 to 25 px scroll, whichever leads', async () => {
    for (const by of [15, 17, 21, 25]) {
      for (const lead of [0, 1]) {
        const r = await run((i) => {
          const a = 4 * i;
          const b = lag(4 * i, by);
          return [pt(150, 180 - (lead ? b : a)), pt(152, 120 - (lead ? a : b))];
        }, 20);
        assert.equal(r.mode, 'scroll', `lag ${by}, leader ${lead}`);
      }
    }
    // the lag stays 15 while the pair also drifts sideways
    const r = await run((i) => [pt(150 - i, 180 - 4 * i), pt(152 + i, 120 - lag(4 * i, 15))], 20);
    assert.equal(r.mode, 'scroll');
  });

  it('a real pinch zooms from its first 20 to 30 px, also with one finger still', async () => {
    const both = await run((i) => [pt(150 - i, 100), pt(200 + i, 100)], 15);
    assert.equal(both.mode, 'zoom');
    assert.ok(both.decidedAt! * 2 <= 20, 'after ' + both.decidedAt! * 2 + ' px');
    const one = await run((i) => [pt(100, 100), pt(160 + 2 * i, 100)], 20);
    assert.equal(one.mode, 'zoom');
    assert.ok(one.decidedAt! * 2 <= 30, 'after ' + one.decidedAt! * 2 + ' px');
    const shut = await run((i) => [pt(100 + 2 * i, 100), pt(300 - 2 * i, 104)], 20);
    assert.equal(shut.mode, 'zoom');
  });
});

describe('guards nobody tested', () => {
  it('modifiers do not survive a switch to another task', async () => {
    const c = await lab();
    c.press('Shift');
    c.press('Shift');
    c.press('Cmd');
    assert.equal(c.app.liveInput.sticky.size, 2);
    c.doc.byId.set('live-slot-vi-other', c.doc.createElement('div'));
    c.app.mountLivePane('vi-other');
    assert.equal(c.app.liveInput.sticky.size, 0);
  });

  it('a press on the pane buttons never takes the focus from the type field', async () => {
    const c = await lab();
    const blocked = (el: MockElement) => {
      let n = 0;
      el.dispatch('mousedown', { preventDefault: () => { n++; } });
      return n > 0;
    };
    for (const cls of ['.live-pad', '.live-help-btn', '.live-keys', '.live-displays']) {
      assert.equal(blocked(c.pane.querySelector(cls)!), true, cls);
    }
    c.app.exitLiveFullscreen();
  });

  it('a layout change voids a two-finger tap, a held press and a waiting pair', async () => {
    const c = await lab();
    const turn = () => { c.viewport.clientHeight += 50; }; // no resize event has come yet
    c.down(pt(100, 50), pt(200, 70));
    turn();
    c.up([pt(100, 50)]);
    c.up();
    c.down(pt(100, 50));
    await sleep(c.app.LIVE_LONGPRESS_MS + 40);
    turn();
    c.up([], pt(100, 50));
    c.tap(100, 50);
    turn();
    c.down(pt(150, 100), pt(250, 100));
    c.move(pt(150, 60), pt(250, 60));
    c.up([pt(150, 60)]);
    c.up();
    await sleep(c.app.LIVE_DBLTAP_MS + 60);
    assert.deepEqual(c.types(), ['scroll'], 'the tap before the change is void');
    c.app.exitLiveFullscreen();
  });
});
