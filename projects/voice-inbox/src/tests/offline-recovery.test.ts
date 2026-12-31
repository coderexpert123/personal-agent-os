/**
 * Offline recovery (vi-d3c66f9fa661, shell v387): the browser online/offline
 * events clear/set the offline flag and resume the same way applyVisibility
 * does. Slices the real applyOnlineChange() out of public/app.js and runs it
 * against a controllable fake state — no network, no DOM.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
const SW = readFileSync(join(PKG_ROOT, 'public', 'sw.js'), 'utf8');

function sliceFn(name: string): string {
  const m = new RegExp(`\\n(?:async\\s+)?function ${name}\\(`).exec(SRC);
  assert.ok(m, `${name} not found in public/app.js`);
  const rest = SRC.slice(m.index + 1);
  const end = /\n(?:async\s+)?function \w+\(/.exec(rest.slice(1));
  return rest.slice(0, end ? 1 + end.index : rest.length);
}

const AsyncFunction = Object.getPrototypeOf(async function () { /* noop */ }).constructor as FunctionConstructor;

function harness(opts: { offline?: boolean; token?: string | null; view?: string } = {}) {
  const calls: string[] = [];
  const notices: string[] = [];
  const clears: number[] = [];
  const state: any = { offline: !!opts.offline, view: opts.view || 'list', capture: null };
  const token = opts.token === undefined ? 'tok' : opts.token;
  const h: any = {
    state,
    getToken: () => token,
    showNotice: (msg: string) => { notices.push(msg); },
    clearNotice: () => { clears.push(1); },
    startPolling: () => { calls.push('startPolling'); },
    resumeLiveWatch: () => { calls.push('resumeLiveWatch'); },
    connectStream: () => { calls.push('connectStream'); },
    startSystemPolling: () => { calls.push('startSystemPolling'); },
    refreshConversation: () => { calls.push('refreshConversation'); return Promise.resolve(); },
    refreshConversations: () => { calls.push('refreshConversations'); return Promise.resolve(); },
    keepScreenAwake: () => { calls.push('keepScreenAwake'); },
    navigator: { serviceWorker: { getRegistration: () => Promise.resolve(null) } },
    pollBusyAt: 99,
  };
  const src = sliceFn('applyOnlineChange');
  // expose pollBusyAt as a global-like binding the function mutates
  const wrapped = new Function(
    'h',
    `const state=h.state,getToken=h.getToken,showNotice=h.showNotice,clearNotice=h.clearNotice,
     startPolling=h.startPolling,resumeLiveWatch=h.resumeLiveWatch,connectStream=h.connectStream,
     startSystemPolling=h.startSystemPolling,refreshConversation=h.refreshConversation,
     refreshConversations=h.refreshConversations,keepScreenAwake=h.keepScreenAwake,
     navigator=h.navigator; let pollBusyAt=h.pollBusyAt;
     ${src}
     return { applyOnlineChange, getPollBusyAt: () => pollBusyAt };`
  )(h);
  return { ...wrapped, state, calls, notices, clears, h };
}

describe('offline recovery (applyOnlineChange)', () => {
  it('online clears offline flag and resumes when flag was set', () => {
    const t = harness({ offline: true, view: 'list' });
    t.applyOnlineChange(true);
    assert.equal(t.state.offline, false);
    assert.deepEqual(t.notices, []);
    assert.equal(t.clears.length, 1);
    assert.ok(t.calls.includes('startPolling'));
    assert.ok(t.calls.includes('resumeLiveWatch'));
    assert.ok(t.calls.includes('connectStream'));
    assert.ok(t.calls.includes('refreshConversations'));
    assert.equal(t.getPollBusyAt(), 0);
  });

  it('online removes the offline toast and leaves other toasts', () => {
    const removed: string[] = [];
    const toasts = ['You appear to be offline — showing the last known state.', 'Sent.']
      .map((text) => ({ textContent: text, remove: () => { removed.push(text); } }));
    (globalThis as any).document = { querySelectorAll: () => toasts };
    try {
      harness({ offline: true }).applyOnlineChange(true);
    } finally {
      delete (globalThis as any).document;
    }
    assert.deepEqual(removed, ['You appear to be offline — showing the last known state.']);
  });

  it('online is a no-op when offline flag was already false', () => {
    const t = harness({ offline: false });
    t.applyOnlineChange(true);
    assert.equal(t.state.offline, false);
    assert.deepEqual(t.calls, []);
    assert.deepEqual(t.notices, []);
    assert.equal(t.clears.length, 0);
  });

  it('online is a no-op when there is no token', () => {
    const t = harness({ offline: true, token: null });
    t.applyOnlineChange(true);
    assert.equal(t.state.offline, true); // untouched
    assert.deepEqual(t.calls, []);
    assert.deepEqual(t.notices, []);
  });

  it('offline sets flag and shows the exact offline string', () => {
    const t = harness({ offline: false });
    t.applyOnlineChange(false);
    assert.equal(t.state.offline, true);
    assert.deepEqual(t.notices, ['You appear to be offline — showing the last known state.']);
    assert.deepEqual(t.calls, []); // must not tear down
    assert.equal(t.clears.length, 0);
  });

  it('offline is a no-op when there is no token', () => {
    const t = harness({ offline: false, token: null });
    t.applyOnlineChange(false);
    assert.equal(t.state.offline, false);
    assert.deepEqual(t.notices, []);
  });
});

describe('offline recovery wiring / version', () => {
  it('registers listeners for both online and offline events', () => {
    assert.match(SRC, /window\.addEventListener\('online'/);
    assert.match(SRC, /window\.addEventListener\('offline'/);
    assert.match(SRC, /applyOnlineChange\(true\)/);
    assert.match(SRC, /applyOnlineChange\(false\)/);
  });

  it('SHELL_VERSION and SHELL_CACHE agree on v438', () => {
    assert.match(SRC, /const SHELL_VERSION = 'v438';/);
    assert.match(SW, /const SHELL_CACHE = 'voice-inbox-shell-v438';/);
  });

  it('applyOnlineChange is placed next to applyVisibility', () => {
    const vis = SRC.indexOf('function applyVisibility(');
    const onl = SRC.indexOf('function applyOnlineChange(');
    assert.ok(vis !== -1 && onl !== -1);
    assert.ok(onl > vis);
    assert.ok(onl - vis < 4000, 'applyOnlineChange should be next to applyVisibility');
  });
});
