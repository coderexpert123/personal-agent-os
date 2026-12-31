/**
 * Follow-ups v2 — the PWA half (shell v231): the split-button menu, the one
 * status line per follow-up, and how a refused tap reads. Drives the REAL
 * app.js functions, sliced out of public/app.js, with a minimal fake `h`
 * (the steer-queue-ui.test.ts harness idiom).
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const APP_SRC = readFileSync(join(TEST_DIR, '..', '..', 'public', 'app.js'), 'utf8');

/** A top-level `function name(` (or `async function`) through its first column-0 `}`. */
function sliceFn(name: string): string {
  const plain = APP_SRC.indexOf(`\nfunction ${name}(`);
  const asyncAt = APP_SRC.indexOf(`\nasync function ${name}(`);
  const at = plain !== -1 ? plain : asyncAt;
  assert.notEqual(at, -1, `function ${name} not found in public/app.js`);
  const end = APP_SRC.indexOf('\n}', at + 1);
  return APP_SRC.slice(at + 1, end + 2);
}

interface FakeEl { tag: string; attrs: Record<string, unknown>; children: Array<FakeEl | string> }
const h = (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl => ({
  tag,
  attrs: attrs ?? {},
  children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) as Array<FakeEl | string>,
});
function text(n: FakeEl | string | null | undefined): string {
  if (n === null || n === undefined) return '';
  if (typeof n === 'string') return n;
  return n.children.map(text).join('');
}
function buttons(n: FakeEl | string): string[] {
  if (typeof n === 'string') return [];
  return [...(n.tag === 'button' ? [text(n)] : []), ...n.children.flatMap(buttons)];
}

const statusNodes = new Function(
  'h', 'fuLine', 'undoSecondsLeft', 'cliName', 'followupAction',
  `${sliceFn('followupStatusNodes')}; return followupStatusNodes;`,
);
const fuLine = new Function('h', `${sliceFn('fuLine')}; return fuLine;`)(h);
const undoLeft = new Function(`${sliceFn('undoSecondsLeft')}; return undoSecondsLeft;`)();
const cliName = (w: string) => ({ claude: 'Claude', codex: 'Codex' } as Record<string, string>)[w] ?? w;
const render = statusNodes(h, fuLine, undoLeft, cliName, () => {}) as (t: unknown) => FakeEl[];

const fu = (over: Record<string, unknown>) => ({ task_id: 'vi-0123456789ab', followup: { state: 'new', kind: null, decided_by: null, reason: null, undo_until: null, continued_on: null, answer: null, last_error: null, ...over } });

describe('follow-ups v2 UI — one status per follow-up', () => {
  it('queued: no status line (the Waiting tag on the message says it)', () => {
    assert.deepEqual(render(fu({ state: 'queued', kind: 'queue' })), []);
  });

  it('an automatic redirect counts down with Undo, Send now and the brain\'s reason; an operator pick shows no reason', () => {
    const until = new Date(Date.now() + 7_400).toISOString();
    const auto = render(fu({ state: 'redirect_waiting', kind: 'redirect', decided_by: 'brain', reason: 'sounds like a change', undo_until: until }));
    const all = auto.map(text).join(' | ');
    assert.match(all, /Redirecting in 8 s/);
    assert.match(all, /sounds like a change/);
    assert.deepEqual(auto.flatMap(buttons), ['Undo', 'Send now']);
    const mine = render(fu({ state: 'redirect_waiting', kind: 'redirect', decided_by: 'operator', reason: 'sounds like a change', undo_until: until }));
    assert.doesNotMatch(mine.map(text).join(' '), /sounds like a change/);
  });

  it('Undo and Send now: the first tap sends its own action and locks both; a refused tap unlocks them', async () => {
    const calls: string[] = [];
    let accept = false;
    const r2 = statusNodes(h, fuLine, undoLeft, cliName, (_t: unknown, a: string) => { calls.push(a); return Promise.resolve(accept); }) as (t: unknown) => FakeEl[];
    const nodes = r2(fu({ state: 'redirect_waiting', kind: 'redirect', decided_by: 'brain', undo_until: new Date(Date.now() + 7_400).toISOString() }));
    const row = nodes.find((n) => n.attrs.class === 'fu-choice')!;
    const pair = [{ disabled: false }, { disabled: false }];
    const tap = (i: number) => ((row.children[i] as FakeEl).attrs.onclick as (e: unknown) => void)({ stopPropagation() {}, currentTarget: { parentNode: { children: pair } } });
    tap(0);
    assert.deepEqual(pair.map((b) => b.disabled), [true, true]);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(pair.map((b) => b.disabled), [false, false], 'refused: both usable again');
    accept = true;
    tap(1);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(pair.map((b) => b.disabled), [true, true], 'accepted: both stay locked');
    assert.deepEqual(calls, ['undo', 'redirect_now']);
  });

  it('redirected on another CLI names both; a picked-up After this needs no line', () => {
    const cross = render(fu({ state: 'picked_up', kind: 'redirect', continued_on: { from: 'claude', to: 'codex' } }));
    assert.match(cross.map(text).join(''), /Redirected.*Codex continues from Claude's session/);
    assert.deepEqual(render(fu({ state: 'picked_up', kind: 'queue' })), []);
  });

  it('a message handed to the running helper says Sent, then Read, then Answered; without it the old words stay', () => {
    const live = { sent_at: '2026-12-31T10:00:00.000Z' };
    assert.equal(render(fu({ state: 'redirecting', kind: 'redirect', live })).map(text).join(''), '✓ Sent· the assistant reads it at its next step');
    assert.equal(render({ ...fu({ state: 'redirecting', kind: 'redirect', live }), state: 'running' }).map(text).join(''), '✓ Read', 'read, and not worked on yet');
    const read = fu({ state: 'picked_up', kind: 'redirect', live });
    assert.equal(render({ ...read, state: 'running' }).map(text).join(''), '✓ Read');
    assert.equal(render({ ...read, state: 'done' }).map(text).join(''), '✓ Answered');
    assert.match(render(fu({ state: 'redirecting', kind: 'redirect' })).map(text).join(''), /Redirecting….*stopping the current step/);
    assert.equal(render(fu({ state: 'redirecting', kind: 'redirect', finishing: true })).map(text).join(''), '✓ Next· the current work is finishing');
    assert.match(render(fu({ state: 'picked_up', kind: 'redirect' })).map(text).join(''), /Redirected/);
  });

  it('its options: a message the helper has cannot be edited, removed or made a question; the stop can be undone', () => {
    const rowsOf = (followup: Record<string, unknown>): string[] => {
      let sheet: FakeEl | undefined;
      const el = (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]) => {
        const n = Object.assign(h(tag, attrs, ...children), { addEventListener() {}, focus() {} });
        if (attrs?.role === 'dialog') sheet = n;
        return n;
      };
      const open = new Function('h', 'document', 'closeSheet', 'armSheetKeyboard', 'followupWhyText', 'flagIcon', 'openAskMissDialog', 'followupAction',
        `let sheetEl = null, sheetTrigger = null, scrimEl = null;\n${sliceFn('openFollowupSheet')}; return openFollowupSheet;`,
      )(el, { activeElement: null, body: { append() {} } }, () => {}, () => {}, () => '', () => null, () => {}, () => {}) as (t: unknown, c: unknown) => void;
      open(fu({ state: 'redirect_waiting', kind: 'redirect', ...followup }), null);
      return buttons(sheet!);
    };
    assert.deepEqual(rowsOf({ live: { sent_at: '2026-12-31T10:00:00.000Z' } }), ['Undo — let the current work go on', 'Redirect now', 'Give feedback']);
    assert.deepEqual(rowsOf({}), ['Undo — send after the current work instead', 'Redirect now', 'Ask instead — quick answer, work keeps going', 'Edit', 'Remove', 'Give feedback']);
  });

  it('failed: Retry only when there is something to retry; otherwise the reason', () => {
    const decided = render(fu({ state: 'failed', kind: 'ask', last_error: 'the answer could not be delivered' }));
    assert.deepEqual(decided.flatMap(buttons), ['Retry']);
    const unheard = render(fu({ state: 'failed', kind: null, last_error: "couldn't hear that" }));
    assert.deepEqual(unheard.flatMap(buttons), [], 'a message never understood has nothing to retry');
    assert.match(unheard.map(text).join(''), /couldn't hear that/);
  });

  it('answered as the worker\'s question', () => {
    assert.match(render(fu({ state: 'answered_input', kind: 'answer' })).map(text).join(''), /Sent as your answer/);
  });

  it('covered: one line — "Answered with the reply above" — and no button', () => {
    const nodes = render(fu({ state: 'covered', kind: 'queue' }));
    assert.equal(nodes.map(text).join(''), '✓ Answered with the reply above');
    assert.deepEqual(nodes.flatMap(buttons), []);
  });

  it('needs work: a queued Ask that needs new work says so, with a Do it now button that sends redirect_now', () => {
    const calls: string[] = [];
    const r2 = statusNodes(h, fuLine, undoLeft, cliName, (_t: unknown, a: string) => calls.push(a)) as (t: unknown) => FakeEl[];
    const nodes = r2(fu({ state: 'queued', kind: 'queue', decided_by: 'brain', reason: 'needs work' }));
    const all = nodes.map(text).join(' ');
    assert.ok(all.includes('Needs new work'), all);
    assert.ok(all.includes('· waits for the current work'), all);
    assert.deepEqual(nodes.flatMap(buttons), ['Do it now']);
    const find = (n: FakeEl | string): FakeEl | null => {
      if (typeof n === 'string') return null;
      if (n.tag === 'button') return n;
      for (const c of n.children) { const r = find(c); if (r) return r; }
      return null;
    };
    const btn = find(nodes[0])!;
    (btn.attrs.onclick as (e: unknown) => void)({ stopPropagation() {} });
    assert.deepEqual(calls, ['redirect_now']);
    const none = render(fu({ state: 'queued', kind: 'queue', decided_by: 'brain', reason: 'no quick answer' }));
    assert.match(none.map(text).join(' '), /No quick answer found/);
    assert.deepEqual(none.flatMap(buttons), ['Do it now']);
    assert.deepEqual(render(fu({ state: 'queued', kind: 'queue', decided_by: 'brain', reason: 'sounds like new work' })), []);
    assert.deepEqual(render(fu({ state: 'queued', kind: 'queue', decided_by: 'operator', reason: 'needs work' })), []);
  });
});

describe('follow-ups v2 UI — a waiting follow-up in the conversation', () => {
  it('renders only the message and its status — and a waiting VOICE message keeps its play button', () => {
    const fn = sliceFn('renderTurnContent');
    const early = /if \(task\.followup && \(isPendingFollowup\(task\)[\s\S]*?return nodes;\r?\n  \}/.exec(fn)?.[0];
    assert.ok(early, 'the pending follow-up branch exists');
    assert.match(fn.slice(0, fn.indexOf(early!)), /const voice = t\.source === 'voice';[\s\S]*audioPlayer\(t\.task_id, bar\)/, 'the message itself carries it, before the early return');
    assert.ok(fn.indexOf(early!) < fn.indexOf('workBlock(task, conv)'), 'no work log or answer region before it is picked up');
  });

  it('a covered message that cannot join its turn still returns before the work log', () => {
    const fn = sliceFn('renderTurnContent');
    const early = /if \(task\.followup && \(isPendingFollowup\(task\)[\s\S]*?return nodes;\r?\n  \}/.exec(fn)?.[0];
    assert.ok(early, 'the early branch exists');
    assert.match(early!, /task\.state === 'done' && coveredFollowupOf\(task\) !== null/,
      'the early branch also covers a done task whose newest completion says covered_while_parked');
    assert.ok(fn.indexOf(early!) < fn.indexOf('workBlock(task, conv)'), 'still before workBlock(task, conv)');
  });

  it('a voice request inside a joined turn keeps its play button (covered message or batch member)', () => {
    const fn = sliceFn('renderTurnContent');
    const multi = /if \(turnRequests\.length >= 2\) \{[\s\S]*?\r?\n    \} else \{/.exec(fn)?.[0];
    assert.ok(multi, 'the multi-request branch exists');
    assert.match(multi!, /for \(const reqTask of [\s\S]*?messageNode\(reqTask, /, 'every request is a message with its own play button');
  });
});

describe('follow-ups v2 UI — editing a correction that is counting down', () => {
  it('holds it first (undo), then Save — or Cancel — redirects with the words on screen; a queued message just saves', async () => {
    const calls: string[] = [];
    const fakeAction = async (_t: unknown, action: string, extra?: { text?: string }) => {
      calls.push(extra?.text ? `${action}:${extra.text}` : action);
      return true;
    };
    const mk = new Function('followupAction', 'closeSheet', 'refreshConversation', 'h', 'document', 'armSheetKeyboard',
      `let sheetEl = null, sheetTrigger = null, scrimEl = null;\n${sliceFn('openFollowupEditSheet')}; return openFollowupEditSheet;`);
    const buttonsByText: Record<string, () => void> = {};
    const hb = (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]) => {
      const el = { tag, attrs: attrs ?? {}, children, value: '', focus() {}, addEventListener(_e: string, fn: () => void) { buttonsByText.scrim = fn; } };
      const label = children.flat().find((c) => typeof c === 'string') as string | undefined;
      if (tag === 'button' && label && typeof attrs?.onclick === 'function') buttonsByText[label] = attrs.onclick as () => void;
      return el;
    };
    const doc = { activeElement: null, body: { append() {} } };
    const open = mk(fakeAction, () => {}, async () => {}, hb, doc, () => {}) as (t: unknown) => void;

    open({ task_id: 'vi-0123456789ab', request_text: 'use Postgres', followup: { state: 'redirect_waiting' } });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls, ['undo'], 'held the moment the editor opens');
    assert.ok(buttonsByText['Save and redirect'], 'the button says what happens');
    buttonsByText.Cancel();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls, ['undo', 'redirect_now'], 'Cancel keeps it a redirect');

    calls.length = 0;
    open({ task_id: 'vi-0123456789ab', request_text: 'and a README', followup: { state: 'queued' } });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls, [], 'a queued message is not touched by opening the editor');
    assert.ok(buttonsByText.Save);
  });
});

describe('follow-ups v2 UI — the send menu and refusals', () => {
  const menuItems = new Function(
    `${sliceFn('waitingOnTypedAnswer')}\n${sliceFn('followupMenuItems')}; return followupMenuItems;`,
  )() as (conv: unknown) => Array<{ intent: string; label: string }>;

  it('Answer replaces Send after only while a typed (free-text) question waits', () => {
    const running = { state: 'running', tasks: [{ input_requests: [] }] };
    assert.deepEqual(menuItems(running).map((i) => i.label), ['Send', 'Send after', 'Redirect now', 'Ask']);
    const typed = { state: 'awaiting_input', tasks: [{ input_requests: [{ status: 'pending', kind: 'text' }] }] };
    assert.deepEqual(menuItems(typed).map((i) => [i.label, i.intent]), [['Send', 'auto'], ['Answer', 'answer'], ['Redirect now', 'redirect'], ['Ask', 'ask']]);
    const card = { state: 'awaiting_input', tasks: [{ input_requests: [{ status: 'pending', kind: 'choice' }] }] };
    assert.ok(!menuItems(card).some((i) => i.intent === 'answer'), 'a choice card is answered on the card');
  });

  it('a refused tap reads in plain words: the server\'s error word rides the ApiError', () => {
    const cls = /class ApiError extends Error \{[\s\S]*?\n\}/.exec(APP_SRC)?.[0];
    assert.ok(cls);
    const ApiError = new Function(`${cls}; return ApiError;`)() as new (s: number, m: string, e?: string) => Error & { status: number; serverError?: string };
    const e = new ApiError(409, 'Something went wrong.', 'already redirected');
    assert.equal(e.serverError, 'already redirected');
    assert.equal(e.message, 'Something went wrong.', 'the shown message stays generic');
    assert.match(APP_SRC, /throw new ApiError\(res\.status, userMsg, body && body\.error(, body)?\)/);
    assert.match(sliceFn('followupAction'), /FU_ERRORS\[e\.serverError\]/);
  });
});
