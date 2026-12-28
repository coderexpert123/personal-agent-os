/**
 * Fork + Rename — the PWA side (2026-12-07). Real slices of public/app.js
 * against a stub DOM (the pinned-conversations harness style):
 *   - both conversation sheets carry Fork conversation + Rename, in order;
 *   - Fork conversation opens the composer in Fork mode directly (2026-12-14:
 *     no title sheet), placeholder "What should the fork do?";
 *   - the composer's Fork mode: state, pill, target line; a plain reply is
 *     unchanged; sending follows the new conversation, never the feedback path;
 *   - createTask still carries fork_of (+ fork_title when a caller passes it) on
 *     both body shapes; the composer sends fork_of only;
 *   - the list row's Fork chip (FU9);
 *   - rename: optimistic write everywhere, settle/revert/401, the sheet's
 *     prefill and blank refusal;
 *   - the fork origin banner and its place before the feedback banner;
 *   - listSignature moves when only title moves.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

const AsyncFunction = Object.getPrototypeOf(async function () { /* noop */ }).constructor as FunctionConstructor;

/** A top-level (async) function of app.js, up to the next top-level function. */
function sliceFn(name: string): string {
  const startM = new RegExp(`\\n(?:async\\s+)?function ${name}\\(`).exec(src);
  assert.ok(startM, `${name} not found in public/app.js`);
  const rest = src.slice(startM.index + 1);
  const endM = /\n(?:async\s+)?function \w+\(/.exec(rest.slice(1));
  const end = endM ? 1 + endM.index : rest.length;
  return rest.slice(0, end);
}

interface FakeEl {
  tag: string;
  attrsMap: Map<string, string>;
  handlers: Record<string, Array<(e?: unknown) => void>>;
  children: unknown[];
  value: string;
  style: Record<string, string>;
  addEventListener: (type: string, fn: (e?: unknown) => void) => void;
  setAttribute: (name: string, v: string) => void;
  focus: () => void;
  select: () => void;
  append: (...kids: unknown[]) => void;
  replaceChildren: (...kids: unknown[]) => void;
}

function makeH() {
  return (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl => {
    const node: FakeEl = {
      tag, attrsMap: new Map(), handlers: {}, children: [], value: '', style: {},
      addEventListener: (type, fn) => { (node.handlers[type] ??= []).push(fn); },
      setAttribute: (name, v) => { node.attrsMap.set(name, String(v)); },
      focus: () => {}, select: () => {},
      append: (...kids) => { node.children.push(...kids.flat(Infinity)); },
      replaceChildren: (...kids) => { node.children = kids.flat(Infinity); },
    };
    for (const [k, v] of Object.entries(attrs ?? {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') (node.handlers[k.slice(2)] ??= []).push(v as (e?: unknown) => void);
      else node.attrsMap.set(k, v === true ? '' : String(v));
    }
    if (attrs && attrs.value !== undefined && attrs.value !== null) node.value = String(attrs.value);
    node.children = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
    return node;
  };
}

function textOf(node: unknown): string {
  if (node === null || typeof node !== 'object') return String(node ?? '');
  const el = node as FakeEl;
  return Array.isArray(el.children) ? el.children.map(textOf).join('') : '';
}

function findByClass(nodes: unknown[], cls: string): FakeEl | undefined {
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    const el = n as FakeEl;
    if (el.attrsMap && (el.attrsMap.get('class') ?? '').split(' ').includes(cls)) return el;
    const inner = Array.isArray(el.children) ? findByClass(el.children, cls) : undefined;
    if (inner) return inner;
  }
  return undefined;
}

function findByAria(nodes: unknown[], label: string): FakeEl | undefined {
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    const el = n as FakeEl;
    if (el.attrsMap && el.attrsMap.get('aria-label') === label) return el;
    const inner = Array.isArray(el.children) ? findByAria(el.children, label) : undefined;
    if (inner) return inner;
  }
  return undefined;
}

function findByText(nodes: unknown[], text: string): FakeEl | undefined {
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    const el = n as FakeEl;
    if (!Array.isArray(el.children)) continue;
    // Clickable nodes only — a container's whole text can equal the label of
    // one button inside it (an .act-row around its primary button).
    if (textOf(el) === text && el.handlers.click) return el;
    const inner = findByText(el.children, text);
    if (inner) return inner;
  }
  return undefined;
}

const iconStub = (name: string) => () => ({ tag: 'svg', attrsMap: new Map(), handlers: {}, children: [] }) as unknown;
void iconStub;

function docStub(appended: unknown[]) {
  return {
    activeElement: null,
    body: { append: (...els: unknown[]) => { appended.push(...els); } },
    getElementById: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

const FIXTURE_CONV = {
  conversation_id: 'vi-x', title: 'Parent conversation', pinned_at: null, next_action: '',
  state: 'done', status: 'viewed', band: 'history',
};

describe('fork + rename — the menu entries (FU1)', () => {
  it('FU1: the row sheet offers Give feedback, Fork conversation, Rename, Pin IN THAT ORDER; the conversation sheet carries Fork, Rename, Pin and Give feedback', () => {
    const events: string[] = [];
    const h = makeH();
    const appended: unknown[] = [];
    const sandbox: Record<string, unknown> = {
      h,
      state: { view: 'list', selected: null, conversations: [FIXTURE_CONV] },
      sheetEl: null, scrimEl: null, sheetTrigger: null,
      document: docStub(appended),
      armSheetKeyboard: () => {},
      closeSheet: () => { events.push('close'); },
      openFeedbackSheet: (o: unknown) => { events.push('feedback:' + JSON.stringify(o)); },
      openRenameSheet: (c: unknown) => { events.push('rename:' + (c as { conversation_id: string }).conversation_id); },
      openComposer: (o: unknown) => { events.push('composer:' + JSON.stringify(o)); },
      openStopConfirmSheet: () => {},
      retryConversations: () => {},
      openCancelThreadsSheet: () => {},
      acknowledgeConversation: () => {},
      openShareSheet: () => {},
      openNotesSheet: () => {},
      conversationLines: (c: { title: string }) => ({ title: c.title }),
      conversationPinnedAt: (c: { pinned_at: string | null }) => c.pinned_at || null,
      toggleConversationPin: () => {},
      steerableConversation: () => false,
      selectingLabel: () => 'Select',
      notesFeatureOn: () => false,
      replySteerMode: () => undefined,
      sheetTargetQuote: () => '“Parent conversation”',
      notesGlyph: iconStub('pin'),
      ACTIVE_STATUSES: [] as string[],
      flagIcon: iconStub('flag'), ackIcon: iconStub('ack'), planeIcon: iconStub('plane'),
      stopIcon: iconStub('stop'), playIcon: iconStub('play'), trashIcon: iconStub('trash'),
      checkIcon: iconStub('check'), crossIcon: iconStub('cross'), imageIcon: iconStub('image'),
      docIcon: iconStub('doc'), shareIcon: iconStub('share'), notesIcon: iconStub('notes'),
      strokeIcon: iconStub('stroke'), notesPencilIcon: iconStub('pencil'),
      isSplitViewport: () => false,
      renderListBody: () => {},
      renderArchiveBody: () => {},
    };
    const slices = `${sliceFn('pinMenuRow')}\n${sliceFn('forkIcon')}\n${sliceFn('forkMenuRow')}\n${sliceFn('renameMenuRow')}\n${sliceFn('deleteMenuRow')}`;
    const rowSheet = new Function(...Object.keys(sandbox),
      `${slices}\n${sliceFn('openRowActionsSheet')}\nopenRowActionsSheet(state.conversations[0]);\nreturn sheetEl;`)(
      ...Object.values(sandbox)) as FakeEl;
    const menuRows = findByClass([rowSheet], 'menu-rows') as FakeEl;
    const labels = (menuRows.children as FakeEl[]).map(textOf);
    const wanted = ['Give feedback', 'Fork conversation', 'Rename', 'Pin'];
    assert.deepEqual(wanted.map((w) => labels.findIndex((l) => l === w)), [0, 1, 2, 3],
      `row-sheet order must be ${wanted.join(', ')}; got ${labels.join(' | ')}`);
    // A row that waits on the operator leads with the to-do list.
    const parkable = { ...sandbox, document: docStub([]), canMakeTodo: () => true, todoMenuRow: () => h('button', {}, 'Make it a to-do') };
    const parkSheet = new Function(...Object.keys(parkable),
      `${slices}\n${sliceFn('openRowActionsSheet')}\nopenRowActionsSheet(state.conversations[0]);\nreturn sheetEl;`)(
      ...Object.values(parkable)) as FakeEl;
    assert.equal(textOf((findByClass([parkSheet], 'menu-rows') as FakeEl).children[0] as FakeEl), 'Make it a to-do');
    // Fork hands the conversation id + title straight to the composer; Rename to the rename sheet.
    (findByText([rowSheet], 'Fork conversation') as FakeEl).handlers.click[0]();
    (findByText([rowSheet], 'Rename') as FakeEl).handlers.click[0]();
    assert.deepEqual(events, [
      'close', 'composer:{"fork":{"about":"vi-x","title":"Parent conversation"}}',
      'close', 'rename:vi-x',
    ]);

    const convAppended: unknown[] = [];
    const convSandbox = { ...sandbox, document: docStub(convAppended) };
    const convSheet = new Function(...Object.keys(convSandbox),
      `${slices}\n${sliceFn('openConversationActionsSheet')}\nopenConversationActionsSheet(state.conversations[0]);\nreturn sheetEl;`)(
      ...Object.values(convSandbox)) as FakeEl;
    const convLabels = ((findByClass([convSheet], 'menu-rows') as FakeEl).children as FakeEl[]).map(textOf);
    for (const w of ['Fork conversation', 'Rename', 'Pin', 'Give feedback']) {
      assert.ok(convLabels.includes(w), `the conversation sheet must carry "${w}"`);
    }
  });
});

describe('fork + rename — no title sheet (FU2)', () => {
  it('FU2: Fork conversation opens the composer in Fork mode directly; no title sheet exists; the field asks "What should the fork do?"', () => {
    assert.equal(src.includes('openForkSheet'), false, 'the fork title sheet is gone');
    assert.equal(src.includes('Title for the new conversation'), false);
    assert.equal(src.includes('Give the new conversation a title'), false);
    const out = runComposer({ fork: { about: 'vi-x', title: 'Parent conversation' } });
    assert.equal(out.ui.field.attrsMap.get('placeholder'), 'What should the fork do?');
    assert.equal(textOf(findByClass([out.sheet], 'cap-bar-target') as FakeEl), 'Fork of: Parent conversation');
    const plain = runComposer({});
    assert.equal(plain.ui.field.attrsMap.get('placeholder'), 'Type a message…', 'a plain composer keeps its placeholder');
  });
});

// --- the composer sandbox (FU3, FU4) ---------------------------------------

interface ComposerOut {
  ui: { field: FakeEl; updateSendState: () => void; sendNow: () => Promise<void> };
  composer: Record<string, unknown>;
  sheet: FakeEl;
  notices: string[];
  created: Array<Record<string, unknown>>;
  polled: number[];
  state: Record<string, unknown>;
}

interface AppErrors { ApiError: new (status: number, message: string) => Error; plainError: (e: unknown) => string }

let errorsCache: AppErrors | undefined;
/** The real ApiError + plainError, one instance for the sandbox and the test. */
function appErrors(): AppErrors {
  const m = /\nclass ApiError extends Error \{[\s\S]*?\nfunction plainError\([\s\S]*?\n\}\n/.exec(src);
  assert.ok(m, 'ApiError + plainError not found in public/app.js');
  errorsCache ??= new Function(`${m[0]}return { ApiError, plainError };`)() as AppErrors;
  return errorsCache;
}

/** Runs the REAL openComposer slice against the sandbox and returns the
 *  composer state, the live composerUi (field, updateSendState, sendNow), the
 *  rendered bar and the capture channels. */
function runComposer(opts: Record<string, unknown>, extra: Record<string, unknown> = {}): ComposerOut {
  const notices: string[] = [];
  const created: Array<Record<string, unknown>> = [];
  const polled: number[] = [];
  const h = makeH();
  const appended: unknown[] = [];
  const state: Record<string, unknown> = {
    view: 'list', conversationId: '', conversation: null, capture: null,
    composer: null, selected: null, conversations: [], awaitRoute: null,
  };
  const sandbox: Record<string, unknown> = {
    h, state,
    sheetEl: null, scrimEl: null, sheetTrigger: null, composerUi: null,
    notices, created, polled,
    document: docStub(appended), armSheetKeyboard: () => {},
    closeSheet: () => {}, closeComposer: () => { notices.push('__closed'); },
    showNotice: (t: string) => { notices.push(t); },
    createTask: (o: Record<string, unknown>) => { created.push(o); return Promise.resolve({ task_id: 'vi-new', conversation_id: 'vi-new' }); },
    pollRoute: () => { polled.push(1); },
    navigate: () => {},
    steerableConversation: () => false,
    followupsOn: () => false,
    followupBusy: () => false,
    canChangeAnswers: () => false,
    replySteerMode: () => undefined,
    conversationLines: (c: { title: string }) => ({ title: c.title }),
    notesFeatureOn: () => false,
    makeAttachmentStaging: () => ({
      row: h('div', {}),
      files: () => [],
      openMediaPicker: () => {},
      openFilePicker: () => {},
    }),
    composerModelChip: () => h('span', { class: 'composer-model-chip' }),
    // The Mac's one-shot model pick (merged 2026-12-09): nothing armed in these sends.
    composerHeldPick: () => undefined,
    clearComposerHeldPick: () => {},
    awaitModelSelectClear: () => Promise.resolve(null),
    composerPartsText: (_items: unknown, fieldText: string) => fieldText,
    sendButtonLabel: () => 'Send',
    recordingStopLabels: () => ({ stop: 'Stop' }),
    intentButtonLabel: () => 'Send',
    micMark: iconStub('mic'), crossIcon: iconStub('cross'), playIcon: iconStub('play'),
    notesIcon: iconStub('notes'), textLinesIcon: iconStub('text'), docIcon: iconStub('doc'),
    imageIcon: iconStub('image'), stopIcon: iconStub('stop'), keyboardIcon: iconStub('kb'),
    openTextPreview: () => {}, openIntentMenu: () => {}, openModelSelectSheet: () => {},
    composerSteerChip: () => h('span', {}),
    composerPasteIsInline: () => true, composerPasteSpans: () => [], composerMendPastes: () => null,
    composerExpandPastes: (v: string) => String(v || '').trim(),
    stopTakePreview: () => {},
    trackSteer: () => {},
    refreshConversation: () => Promise.resolve({}),
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
  };
  Object.assign(sandbox, appErrors(), extra);
  if (extra.realRoute) delete sandbox.pollRoute;
  // `realRoute` swaps the pollRoute stub for the real one, over the stubbed api/navigate.
  const route = extra.realRoute ? `${sliceFn('pollRoute').split('\n// ---')[0]}\n` : '';
  return new Function('optsRef', ...Object.keys(sandbox),
    `${sliceFn('followSentTask')}\n${route}${sliceFn('openComposer')}\nopenComposer(optsRef);\nreturn { ui: composerUi, composer: state.composer, sheet: sheetEl, notices, created, polled, state };`)(
    opts, ...Object.values(sandbox)) as ComposerOut;
}

describe('fork + rename — the composer in Fork mode (FU3)', () => {
  it('FU3: fork state, pill and target line; a plain reply is unchanged', () => {
    const fork = runComposer({ fork: { about: 'vi-x', title: 'The child thread' } });
    const composer = fork.composer;
    assert.equal((composer.fork as { title: string } | null)?.title, 'The child thread', 'fork is set');
    assert.equal(composer.feedback, null, 'a fork is not a feedback capture');
    assert.equal(composer.continuesTaskId, undefined, 'a fork continues nothing');
    assert.equal(composer.steer, undefined);
    assert.equal(composer.intent, undefined);
    const pill = findByClass([fork.sheet], 'pill') as FakeEl;
    assert.equal(textOf(pill), 'Fork', 'the pill reads Fork');
    const target = findByClass([fork.sheet], 'cap-bar-target') as FakeEl;
    assert.equal(textOf(target), 'Fork of: The child thread');

    const reply = runComposer({ continuesTaskId: 'vi-t9', conv: { conversation_id: 'vi-x', title: 'Parent', latest_task_id: 'vi-t9' } });
    assert.equal(reply.composer.fork, null, 'a plain reply carries no fork');
    assert.equal(reply.composer.feedback, null);
    assert.equal(textOf(findByClass([reply.sheet], 'pill') as FakeEl), 'Reply');
  });
});

describe('fork + rename — sending in Fork mode (FU4)', () => {
  it('FU4: sending in Fork mode creates the fork task, follows the new conversation and never says Feedback sent', async () => {
    const out = runComposer({ fork: { about: 'vi-x', title: 'The child thread' } });
    out.ui.field.value = 'Please pick up from here';
    out.ui.updateSendState();
    await out.ui.sendNow();
    assert.equal(out.created.length, 1, 'exactly one createTask');
    const args = out.created[0];
    assert.equal(args.forkOf, 'vi-x');
    assert.equal('forkTitle' in args && args.forkTitle !== undefined, false, 'the composer never names the fork');
    assert.equal(args.continuesTaskId, undefined);
    assert.equal(args.feedbackAbout, undefined);
    assert.ok(out.notices.includes('Fork started.'), 'the send says Fork started.');
    assert.equal(out.notices.some((n) => n.includes('Feedback sent')), false, 'never the feedback notice');
    const route = out.state.awaitRoute as { taskId: string };
    assert.equal(route.taskId, 'vi-new', 'the send follows the NEW conversation');
    assert.deepEqual(out.polled, [1]);
  });
});

describe('no raw error text in a notice (AI-552)', () => {
  async function failSend(createTask: () => Promise<unknown>) {
    const out = runComposer({}, { createTask });
    out.ui.field.value = 'Book the cab';
    out.ui.updateSendState();
    await out.ui.sendNow();
    return out.notices;
  }

  it('a crash inside the app is said in plain words', async () => {
    assert.deepEqual(await failSend(() => Promise.reject(new TypeError('x is not a function'))),
      ['Could not send: Something went wrong. Try again in a moment.']);
  });

  it('the server\'s own sentence is kept', async () => {
    const { ApiError } = appErrors();
    assert.deepEqual(await failSend(() => Promise.reject(new ApiError(503, 'The server is busy.'))),
      ['Could not send: The server is busy.']);
  });
});

describe('a sent message opens at once (AI-552)', () => {
  /** The real composer, followSentTask and pollRoute; navigate/renderView do what app.js's do to awaitRoute. */
  async function send() {
    const events: string[] = [];
    let answer: (v: unknown) => void = () => {};
    const state: Record<string, unknown> = {
      view: 'list', conversationId: '', conversation: null, capture: null,
      composer: null, selected: null, conversations: [], awaitRoute: null,
    };
    const open = (how: string, id: string) => { state.awaitRoute = null; events.push(how + ':' + id); };
    const extra: Record<string, unknown> = {
      realRoute: true, state,
      navigate: (_v: string, id: string) => open('navigate', id),
      renderView: (_v: string, id: string) => open('render', id),
      history: { replaceState: (s: { id: string }) => events.push('replace:' + s.id) },
      api: () => { events.push('poll'); return new Promise((r) => { answer = r; }); },
    };
    const out = runComposer({}, extra);
    out.ui.field.value = 'Book the cab';
    out.ui.updateSendState();
    await out.ui.sendNow();
    const settle = async (task: unknown) => { answer({ task }); await new Promise((r) => setImmediate(r)); };
    return { events, state, settle, open };
  }

  it('opens the conversation the send returned before placing has answered, then follows where it was placed', async () => {
    const s = await send();
    assert.deepEqual(s.events, ['navigate:vi-new', 'poll'], 'opened first, without waiting');
    await s.settle({ state: 'routed', conversation_id: 'vi-older' });
    assert.deepEqual(s.events.slice(2), ['replace:vi-older', 'render:vi-older']);
    assert.equal(s.state.awaitRoute, null);
  });

  it('never moves the operator once they have opened another conversation', async () => {
    const s = await send();
    s.open('navigate', 'vi-other');
    await s.settle({ state: 'routed', conversation_id: 'vi-older' });
    assert.deepEqual(s.events, ['navigate:vi-new', 'poll', 'navigate:vi-other']);
  });

  it('a page still on the first conversation after a reload or Back follows the message to its new one', async () => {
    const run = async (placed: string | null) => {
      const events: string[] = [];
      const state: Record<string, unknown> = { view: 'conversation', conversationId: 'vi-new', awaitRoute: null };
      const { ApiError, plainError } = appErrors();
      const sandbox: Record<string, unknown> = {
        state, ApiError, plainError,
        api: async (path: string) => {
          if (path === '/tasks/vi-new' && placed) return { task: { state: 'running', conversation_id: placed } };
          throw new ApiError(404, 'Could not find that.');
        },
        renderView: (_v: string, id: string) => { state.awaitRoute = null; state.conversationId = id; events.push('render:' + id); },
        history: { replaceState: (s: { id: string }) => events.push('replace:' + s.id) },
        document: { getElementById: () => null },
        showNotice: (t: string) => { events.push(t); },
      };
      await (new Function(...Object.keys(sandbox),
        `${sliceFn('pollRoute')}\n${sliceFn('refreshConversation')}\nreturn refreshConversation();`)(...Object.values(sandbox)) as Promise<void>);
      return { events, state };
    };
    assert.deepEqual((await run('vi-older')).events, ['replace:vi-older', 'render:vi-older']);
    const gone = await run(null); // no such message: the page says so and stops looking
    assert.deepEqual(gone.events, ['Could not load: Could not find that.']);
    assert.equal(gone.state.awaitRoute, null);
  });
});

describe('fork + rename — createTask carries the fork (FU5)', () => {
  async function createTaskHarness() {
    const calls: Array<{ path: string; opts: Record<string, unknown> }> = [];
    const parts: Array<[string, string]> = [];
    class FormDataStub {
      append(k: string, v: unknown, _name?: string) { parts.push([k, typeof v === 'string' ? v : String(v)]); }
    }
    class ApiError extends Error {
      status: number;
      constructor(status: number, message: string) { super(message); this.status = status; }
    }
    const sandbox: Record<string, unknown> = {
      FormData: FormDataStub,
      ApiError,
      SHELL_VERSION: 'v306',
      window: { innerWidth: 800, crypto: undefined },
      deviceMetaFields: () => ({ device_os: 'w', device_install: 'app', device_timezone: 'X', device_locale: 'en' }),
      newClientRequestId: () => 'crid-1',
      clientLog: () => {},
      setTimeout: (fn: () => void) => fn(),
      api: (path: string, opts: Record<string, unknown>) => { calls.push({ path, opts }); return Promise.resolve({ ok: true }); },
    };
    const make = new AsyncFunction(...Object.keys(sandbox),
      `${sliceFn('createTask')}\nreturn createTask;`);
    const createTask = await make(...Object.values(sandbox)) as
      (o: Record<string, unknown>) => Promise<unknown>;
    return { createTask, calls, parts };
  }

  it('FU5: createTask still sends fork_of (and fork_title for a caller that passes one) on both body shapes; a fork_of-only send carries no fork_title; neither when not a fork', async () => {
    const withFork = await createTaskHarness();
    await withFork.createTask({ text: 'pick this up', forkOf: 'vi-x', forkTitle: 'The child thread' });
    const jsonBody = JSON.parse(String(withFork.calls[0].opts.body)) as Record<string, unknown>;
    assert.equal(jsonBody.fork_of, 'vi-x');
    assert.equal(jsonBody.fork_title, 'The child thread');

    const formFork = await createTaskHarness();
    await formFork.createTask({ text: 'pick this up', blob: { size: 2 }, forkOf: 'vi-x', forkTitle: 'The child thread' });
    const keys = formFork.parts.map((p) => p[0]);
    assert.ok(keys.includes('fork_of') && keys.includes('fork_title'), 'the FormData body carries both');
    assert.equal(formFork.parts.find((p) => p[0] === 'fork_of')?.[1], 'vi-x');
    assert.equal(formFork.parts.find((p) => p[0] === 'fork_title')?.[1], 'The child thread');

    const bare = await createTaskHarness();
    await bare.createTask({ text: 'pick this up', forkOf: 'vi-x' });
    const bareBody = JSON.parse(String(bare.calls[0].opts.body)) as Record<string, unknown>;
    assert.equal(bareBody.fork_of, 'vi-x');
    assert.equal('fork_title' in bareBody, false, 'no fork_title when no caller names the fork');
    const bareForm = await createTaskHarness();
    await bareForm.createTask({ text: 'pick this up', blob: { size: 2 }, forkOf: 'vi-x' });
    assert.equal(bareForm.parts.some((p) => p[0] === 'fork_title'), false);
    assert.equal(bareForm.parts.find((p) => p[0] === 'fork_of')?.[1], 'vi-x');

    const plainJson = await createTaskHarness();
    await plainJson.createTask({ text: 'plain' });
    const plainBody = JSON.parse(String(plainJson.calls[0].opts.body)) as Record<string, unknown>;
    assert.equal('fork_of' in plainBody, false);
    assert.equal('fork_title' in plainBody, false);
    const plainForm = await createTaskHarness();
    await plainForm.createTask({ text: 'plain', blob: { size: 2 } });
    assert.equal(plainForm.parts.some((p) => p[0] === 'fork_of' || p[0] === 'fork_title'), false);
  });
});

describe('fork + rename — rename (FU6)', () => {
  async function renameHarness(state: Record<string, unknown>) {
    const slices = `${sliceFn('applyLocalTitle')}\n${sliceFn('saveConversationTitle')}`;
    const apiCalls: Array<{ path: string; opts: Record<string, unknown> }> = [];
    const notices: string[] = [];
    const refreshed: unknown[] = [];
    const reloaded: unknown[] = [];
    const renders = { list: 0, archive: 0 };
    let pending: { resolve: (v: unknown) => void; reject: (e: unknown) => void } | null = null;
    const api = (path: string, opts: Record<string, unknown>) => {
      apiCalls.push({ path, opts });
      return new Promise((resolve, reject) => { pending = { resolve, reject }; });
    };
    const factory = new AsyncFunction(
      'state', 'api', 'showNotice', 'isSplitViewport', 'renderListBody', 'renderArchiveBody',
      'refreshConversation', 'refreshConversations',
      `${slices}\nreturn { saveConversationTitle, applyLocalTitle };`,
    );
    const fns = await factory(
      state, api,
      (text: string) => { notices.push(text); },
      () => false,
      () => { renders.list += 1; },
      () => { renders.archive += 1; },
      async (id: unknown) => { reloaded.push(id); },
      async (force: unknown) => { refreshed.push(force); },
    ) as { saveConversationTitle: (c: unknown, before: string, title: string) => Promise<void> };
    return {
      fns, apiCalls, notices, refreshed, reloaded, renders,
      settle: (o: { value?: unknown; error?: unknown }) => {
        const p = pending;
        assert.ok(p, 'no api call is pending');
        pending = null;
        if ('error' in o) p.reject(o.error);
        else p.resolve(o.value);
      },
    };
  }

  function fullState(): Record<string, unknown> {
    return {
      view: 'list', conversationId: '',
      conversations: [{ conversation_id: 'vi-x', title: 'Old title' }],
      conversation: { conversation_id: 'vi-x', title: 'Old title' },
      archive: { rows: [{ conversation_id: 'vi-x', title: 'Old title' }] },
    };
  }

  it('FU6a: the new title lands in every client copy at once, the POST settles, Renamed.', async () => {
    const state = fullState();
    const t = await renameHarness(state);
    const p = t.fns.saveConversationTitle((state.conversations as unknown[])[0], 'Old title', 'New title');
    assert.equal((state.conversations as Array<{ title: string }>)[0].title, 'New title', 'the list row flips at once');
    assert.equal((state.conversation as { title: string }).title, 'New title', 'the open conversation flips at once');
    assert.equal((state.archive as { rows: Array<{ title: string }> }).rows[0].title, 'New title', 'the archive row flips at once');
    assert.equal(t.renders.list, 1);
    assert.equal(t.apiCalls[0].path, '/conversations/vi-x/title');
    assert.deepEqual(JSON.parse(String(t.apiCalls[0].opts.body)), { title: 'New title' });
    t.settle({ value: { ok: true, changed: true, title: 'New title' } });
    await p;
    assert.deepEqual(t.notices, ['Renamed.']);
    assert.deepEqual(t.refreshed, [true]);
    assert.deepEqual(t.reloaded, [], 'no conversation reload when it is not the open one');
  });

  it('FU6b: summary_refresh queued says the summary will update', async () => {
    const state = fullState();
    const t = await renameHarness(state);
    const p = t.fns.saveConversationTitle((state.conversations as unknown[])[0], 'Old title', 'New title');
    t.settle({ value: { ok: true, changed: true, title: 'New title', summary_refresh: 'queued' } });
    await p;
    assert.deepEqual(t.notices, ['Renamed. Its summary will update in a moment.']);
  });

  it('FU6c: a failed rename puts the old title back everywhere and says so', async () => {
    const state = fullState();
    const t = await renameHarness(state);
    const p = t.fns.saveConversationTitle((state.conversations as unknown[])[0], 'Old title', 'New title');
    t.settle({ error: Object.assign(new Error('boom'), { status: 500 }) });
    await p;
    assert.equal((state.conversations as Array<{ title: string }>)[0].title, 'Old title', 'reverted');
    assert.equal((state.conversation as { title: string }).title, 'Old title', 'reverted');
    assert.equal((state.archive as { rows: Array<{ title: string }> }).rows[0].title, 'Old title', 'reverted');
    assert.deepEqual(t.notices, ['Could not rename that.']);
    assert.deepEqual(t.refreshed, [], 'no refresh after a failure');
  });

  it('FU6d: a lost session (401) reverts silently', async () => {
    const state = fullState();
    const t = await renameHarness(state);
    const p = t.fns.saveConversationTitle((state.conversations as unknown[])[0], 'Old title', 'New title');
    t.settle({ error: Object.assign(new Error('expired'), { status: 401 }) });
    await p;
    assert.equal((state.conversations as Array<{ title: string }>)[0].title, 'Old title');
    assert.deepEqual(t.notices, [], 'no notice — the login sheet is already up');
  });

  it('FU6e: openRenameSheet prefills the current title and refuses a blank one', () => {
    const events: string[] = [];
    const notices: string[] = [];
    const h = makeH();
    const appended: unknown[] = [];
    const sandbox: Record<string, unknown> = {
      h, sheetEl: null, scrimEl: null, sheetTrigger: null,
      document: docStub(appended), armSheetKeyboard: () => {},
      closeSheet: () => { events.push('close'); },
      showNotice: (t: string) => { notices.push(t); },
      conversationLines: (c: { title: string }) => ({ title: c.title }),
      saveConversationTitle: (c: unknown, before: string, title: string) => {
        events.push(`save:${before}->${title}:${(c as { conversation_id: string }).conversation_id}`);
      },
      crossIcon: iconStub('cross'),
    };
    const openRenameSheet = new Function(...Object.keys(sandbox),
      `${sliceFn('openRenameSheet')}\nreturn openRenameSheet;`)(...Object.values(sandbox)) as (c: unknown) => void;
    const conv = { conversation_id: 'vi-x', title: 'Old title' };
    openRenameSheet(conv);
    const sheet = appended[appended.length - 1] as FakeEl;
    const input = findByAria([sheet], 'Conversation title') as FakeEl;
    assert.equal(input.value, 'Old title', 'the current title is prefilled');
    input.value = '   ';
    (findByText([sheet], 'Save') as FakeEl).handlers.click[0]();
    assert.deepEqual(notices, ['The title cannot be empty.']);
    assert.deepEqual(events, [], 'a blank title keeps the sheet open and saves nothing');
    input.value = 'New title';
    (findByText([sheet], 'Save') as FakeEl).handlers.click[0]();
    assert.deepEqual(events, ['close', 'save:Old title->New title:vi-x']);
  });
});

describe('fork + rename — the fork origin banner (FU7)', () => {
  function bannerHarness() {
    const navigated: Array<[string, string]> = [];
    const sandbox: Record<string, unknown> = {
      h: makeH(),
      navigate: (view: string, id: string) => { navigated.push([view, id]); },
    };
    const forkOriginBanner = new Function(...Object.keys(sandbox),
      `${sliceFn('forkOriginBanner')}\nreturn forkOriginBanner;`)(...Object.values(sandbox)) as
      (c: unknown) => FakeEl | null;
    return { forkOriginBanner, navigated };
  }

  it('FU7: null without conv.fork; with it, the text and the back-link; placed before the feedback banner in renderConversationBody', () => {
    const { forkOriginBanner, navigated } = bannerHarness();
    assert.equal(forkOriginBanner({}), null, 'no fork, no banner');
    assert.equal(forkOriginBanner({ fork: null }), null);
    const b = forkOriginBanner({ fork: { conversationId: 'vi-x', title: 'Parent conversation' } }) as FakeEl;
    assert.equal(textOf(b), 'Forked from “Parent conversation”›');
    assert.equal(b.attrsMap.get('class'), 'origin-banner');
    b.handlers.click[0]();
    assert.deepEqual(navigated, [['conversation', 'vi-x']], 'the banner links back to the parent');
    const anon = forkOriginBanner({ fork: { conversationId: 'vi-y', title: null } }) as FakeEl;
    assert.equal(textOf(anon), 'Forked from an earlier conversation›');
    const bodySrc = sliceFn('renderConversationBody');
    const forkAt = bodySrc.indexOf('forkBanner ? [forkBanner]');
    const feedbackAt = bodySrc.indexOf('banner ? [banner]');
    assert.ok(forkAt !== -1, 'renderConversationBody must spread the fork banner');
    assert.ok(forkAt < feedbackAt, 'the fork banner must come before the feedback banner');
  });
});

describe('fork + rename — the Fork chip on a list row (FU9)', () => {
  /** Runs the REAL conversationRow slice with every collaborator stubbed. */
  function renderRow(conv: Record<string, unknown>): FakeEl {
    const h = makeH();
    const sandbox: Record<string, unknown> = {
      h,
      state: { selected: null, conversationId: '', view: 'list' },
      statusToneClass: () => 'status-ok', queuedCountLabel: () => '', phaseFromStep: () => null,
      spineClass: () => '', compactAge: () => '1d', relativeTime: () => 'a day ago',
      notesGlyph: iconStub('pin'), ORCHESTRATION_TURN_LABEL: 'Background work',
      threadStatusWord: () => 'Done', statusDetailText: () => '',
      conversationLines: (c: { title: string }) => ({ title: c.title, recap: '' }),
      sourceMark: iconStub('source'), forkIcon: (size: number) => ({ tag: 'svg', attrsMap: new Map([['data-size', String(size)]]), handlers: {}, children: [] }),
      firstSentence: (t: string) => t, stripInternalLogLines: (t: string) => t,
      isSplitViewport: () => false, renderListBody: () => {}, renderView: () => {}, navigate: () => {},
      openRowActionsSheet: () => {}, wireFeedbackGestures: () => {}, flagIcon: iconStub('flag'),
      failedRowActions: () => null,
    };
    return new Function(...Object.keys(sandbox), 'conv',
      `let suppressClickOnce = false;\n${sliceFn('conversationRow')}\nreturn conversationRow(conv);`)(
      ...Object.values(sandbox), conv) as FakeEl;
  }
  const base = { conversation_id: 'vi-f', title: 'Fork: Redo the Gmail figure', status: 'done', task_count: 1,
    created_at: '2026-12-14T00:00:00Z', updated_at: '2026-12-14T00:00:00Z', pinned_at: null, queued_count: 0 };

  it('FU9: a forked row carries a .fork-chip reading Fork, BEFORE the title, titled with the curly-quoted parent; a non-fork row has none; a parentless fork says earlier conversation', () => {
    const forked = renderRow({ ...base, forked: true, fork_of_title: 'Manifest gap estimates' });
    const said = findByClass([forked], 'row-said') as FakeEl;
    const chip = findByClass([forked], 'fork-chip') as FakeEl;
    assert.ok(chip, 'the chip renders');
    assert.equal(textOf(chip), 'Fork');
    assert.equal(chip.attrsMap.get('title'), 'Forked from \u201cManifest gap estimates\u201d');
    const kids = said.children as FakeEl[];
    const chipAt = kids.indexOf(chip);
    const titleAt = kids.findIndex((k) => k && k.attrsMap && (k.attrsMap.get('class') ?? '').includes('row-title'));
    assert.ok(chipAt !== -1 && titleAt !== -1 && chipAt < titleAt, 'the chip sits immediately before the title');
    assert.equal(titleAt - chipAt, 1);
    const orphan = findByClass([renderRow({ ...base, forked: true, fork_of_title: null })], 'fork-chip') as FakeEl;
    assert.equal(orphan.attrsMap.get('title'), 'Forked from an earlier conversation');
    assert.equal(findByClass([renderRow({ ...base, forked: false, fork_of_title: null })], 'fork-chip'), undefined);
    assert.equal(findByClass([renderRow({ ...base })], 'fork-chip'), undefined, 'a row without the field has none');
  });

  it('FU9b: styles.css defines .fork-chip with no hard-coded colour', () => {
    const css = readFileSync(join(PKG_ROOT, 'public', 'styles.css'), 'utf8');
    const at = css.indexOf('.fork-chip {');
    assert.ok(at !== -1);
    const rule = css.slice(at, css.indexOf('}', at));
    assert.equal(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(rule), false, 'only CSS variables');
    assert.match(rule, /var\(--/);
  });
});

describe('fork + rename — the list re-renders on a rename (FU8)', () => {
  it('FU8: listSignature moves when only title moves', () => {
    const { listSignature } = new Function('Date', `${sliceFn('listSignature')}\n; return { listSignature };`)(
      { now: () => 0 }
    ) as { listSignature: (rows: unknown[]) => string };
    const base = { conversation_id: 'vi-a1b2c3d4e5f6', state: 'done', updated_at: '2026-12-07T10:00:00.000Z', task_count: 1, title: 'Old title' };
    const sig = listSignature([base]);
    assert.equal(listSignature([{ ...base }]), sig);
    assert.notEqual(listSignature([{ ...base, title: 'New title' }]), sig);
    // The fork mark rides the signature too (2026-12-14).
    assert.notEqual(listSignature([{ ...base, forked: true }]), sig);
    assert.notEqual(listSignature([{ ...base, forked: true, fork_of_title: 'A' }]), listSignature([{ ...base, forked: true, fork_of_title: 'B' }]));
  });
});
