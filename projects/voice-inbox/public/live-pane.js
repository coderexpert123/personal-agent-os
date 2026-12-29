'use strict';

/**
 * Live-view pane (AI-246): watch polling, frame pump, pane mount,
 * fullscreen take-over, gesture layer, local view-zoom, coordinate math and
 * input posting. A classic script like app.js — globals, not imports:
 * consumes h/api/state/isTerminal/expandIcon/crossIcon/notesLockIcon/openComposer/
 * replySteerMode from app.js as globals at call time; index.html loads this file BEFORE app.js (both
 * defer) because app.js's top-level boot() can reach stopLiveWatch()
 * synchronously. Evaluated by src/tests/screencast-live-pane.test.ts
 * against its DOM mock.
 */

// ---------------------------------------------------------------------------
// The live-view pane (AI-246) — while a worker streams the screen its browser
// is on, the open conversation shows it. Liveness comes from the cheap status
// route (GET /live/:taskId, ~2 s) rather than the conversation payload: `live`
// exists on taskDetail only, never on the detail's embedded tasks. A live
// task's pane then pulls the newest frame at ~5 fps.
// ---------------------------------------------------------------------------

const LIVE_FRAME_MS = 200;
const LIVE_STATUS_MS = 2000;
const LIVE_MISS_STOP = 2;
const LIVE_STALL_MS = 15000; // no new frame this long while live -> the lighter "Reconnecting…" overlay (a still picture repeats every 7-12 s)
const LIVE_PICK_MS = 4000;   // how long a status still naming the old screen is ignored after a press

/** What a live view can show: a whole computer, or a Chrome tab on one. */
const LIVE_COMPUTERS = new Set(['mac', 'other', 'chrome-mac', 'chrome-other']);

const liveWatch = {
  tasks: [],              // task_ids the status poll asks about
  misses: new Map(),      // task_id -> consecutive not-live answers
  dismissed: new Set(),   // task_ids whose pane the operator closed this view
  active: null,           // the task_id streaming into the pane right now
  img: null,              // the pane's <img> — re-found after every re-render
  viewport: null,         // the .live-viewport wrapper — the transform-immune
                          // screen-space anchor for the v3 view math
  blobUrl: null,          // exactly one live object URL — revoked on replace/stop
  statusTimer: null,
  frameTimer: null,
  statusBusy: false,      // a status round in flight — overlapping beats drop
  frameBusy: false,       // a frame fetch in flight — the interval drops, never queues
  hasFrame: false,        // the pane's <img> has loaded (decoded) at least one frame
  lastFrameAt: 0,         // Date.now() of the newest img 'load' — the stall clock
  spinner: null,          // the .live-spinner status overlay inside the viewport
  spinnerMode: null,      // null | 'connecting' | 'reconnecting' — what it shows now
  dims: new Map(),        // task_id -> { w, h } — the page dims the status
                          // route reports; the take-over mapper scales
                          // displayed pixels up to these (v2)
  displays: new Map(),    // task_id -> { count, current } — a computer with several screens
  computers: new Map(),   // task_id -> one of LIVE_COMPUTERS — what the bridge says it shows
  pick: null,             // { taskId, index, stale, until } — the screen just pressed
  frameTs: null,          // x-frame-ts of the active task's newest picture, sent back as since
};

/**
 * The frame pull is a raw fetch for the same reason as fetchAudioUrl: it
 * needs the bearer header api() adds, but the response is binary and the
 * 200/204/404 distinction matters — none of which api() exposes.
 */
async function fetchLiveFrame(taskId) {
  const headers = {};
  const token = getToken();
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const since = liveWatch.frameTs ? '?since=' + encodeURIComponent(liveWatch.frameTs) : '';
  let res;
  try {
    res = await fetch(API + '/live/' + encodeURIComponent(taskId) + '/frame' + since, { headers });
  } catch (e) {
    throw new ApiError(0, 'Could not reach the server.');
  }
  if (res.status === 401) {
    clearSession();
    showLogin('Your session expired. Sign in again.');
    throw new ApiError(401, 'unauthorized');
  }
  return res;
}

/**
 * Candidates for the status poll: the conversation's unfinished turns, plus
 * the active task — it can go terminal while its frames still stream, so only
 * the status answer itself may declare the stream over.
 */
function liveCandidates(conv) {
  const ids = [];
  for (const t of (conv && conv.tasks) || []) {
    if (!isTerminal(t.state) && !liveWatch.dismissed.has(t.task_id)) ids.push(t.task_id);
  }
  if (liveWatch.active && !ids.includes(liveWatch.active) && !liveWatch.dismissed.has(liveWatch.active)) {
    ids.push(liveWatch.active);
  }
  return ids;
}

/**
 * Runs after every conversation-body render — the signature guard means the
 * payload actually changed — to re-derive the watch set and re-hang the pane
 * the re-render just tore down.
 */
function syncLiveWatch(conv) {
  liveWatch.tasks = liveCandidates(conv);
  for (const id of liveWatch.misses.keys()) {
    if (!liveWatch.tasks.includes(id)) liveWatch.misses.delete(id);
  }
  for (const id of liveWatch.dims.keys()) {
    if (!liveWatch.tasks.includes(id)) liveWatch.dims.delete(id);
  }
  for (const id of liveWatch.displays.keys()) {
    if (!liveWatch.tasks.includes(id)) liveWatch.displays.delete(id);
  }
  for (const id of liveWatch.computers.keys()) {
    if (!liveWatch.tasks.includes(id)) liveWatch.computers.delete(id);
  }
  if (!liveWatch.tasks.length) { stopLiveWatch(); return; }
  if (liveWatch.active) {
    mountLivePane(liveWatch.active);
    mountLiveBadge();
  }
  if (!liveWatch.statusTimer && !document.hidden) {
    liveWatch.statusTimer = setInterval(liveStatusTick, LIVE_STATUS_MS);
    liveStatusTick();
  }
}

async function liveStatusTick() {
  if (liveWatch.statusBusy) return;
  liveWatch.statusBusy = true;
  try {
    for (const taskId of liveWatch.tasks.slice()) {
      if (!liveWatch.tasks.length) return;
      let body = null;
      try {
        body = await api('/live/' + encodeURIComponent(taskId));
      } catch (e) {
        if (e && e.status === 401) { stopLiveWatch(); return; }
        if (e && e.status === 404) registerLiveMiss(taskId);
        continue; // transient (0/other): neither live nor a strike
      }
      if (body && typeof body.width === 'number' && body.width > 0 &&
          typeof body.height === 'number' && body.height > 0) {
        noteLiveDims(taskId, body.width, body.height);
      }
      if (body && body.displays) liveWatch.displays.set(taskId, body.displays);
      else liveWatch.displays.delete(taskId);
      if (body && LIVE_COMPUTERS.has(body.computer)) liveWatch.computers.set(taskId, body.computer);
      else liveWatch.computers.delete(taskId);
      syncLiveDisplays();
      if (body && body.live === true) {
        liveWatch.misses.delete(taskId);
        activateLive(taskId);
      } else {
        registerLiveMiss(taskId);
      }
    }
  } catch { /* a bad beat skips; the interval keeps its cadence */ }
  finally { liveWatch.statusBusy = false; }
}

/** Two consecutive not-live answers retire the task's watch and pane. */
function registerLiveMiss(taskId) {
  const n = (liveWatch.misses.get(taskId) || 0) + 1;
  if (n < LIVE_MISS_STOP) { liveWatch.misses.set(taskId, n); return; }
  liveWatch.misses.delete(taskId);
  liveWatch.tasks = liveWatch.tasks.filter((id) => id !== taskId);
  deactivateLive(taskId);
  if (!liveWatch.tasks.length) stopLiveWatch();
}

function activateLive(taskId) {
  if (state.view !== 'conversation' || liveWatch.dismissed.has(taskId)) return;
  if (!liveWatch.tasks.includes(taskId)) return; // torn down / re-synced mid-check
  if (liveWatch.active && liveWatch.active !== taskId) deactivateLive(liveWatch.active);
  liveWatch.active = taskId;
  mountLivePane(taskId);
  mountLiveBadge();
  if (!liveWatch.frameTimer && !document.hidden) {
    liveWatch.frameTimer = setInterval(liveFrameTick, LIVE_FRAME_MS);
    liveFrameTick(); // the first frame now, not a beat late
  }
}

/** Where a task's pane goes. Messages answered together are drawn as one turn
 *  with one slot, so a stream sent to another of them uses the newest slot. */
function liveSlotOf(taskId) {
  const own = document.getElementById('live-slot-' + taskId);
  if (own || !document.querySelectorAll) return own;
  const all = document.querySelectorAll('[id^="live-slot-"]');
  return all[all.length - 1] || null;
}

function mountLivePane(taskId) {
  const slot = liveSlotOf(taskId);
  if (!slot) return;
  // View state is per-task: mounting a DIFFERENT task's pane drops any zoom
  // left over from the last one (v3).
  if (liveView.taskId !== taskId) { resetLiveView(); clearLiveCursor(); dropLiveHands(); liveView.taskId = taskId; }
  if (slot.firstChild) {
    liveWatch.img = slot.querySelector('.live-frame');
    liveWatch.viewport = slot.querySelector('.live-viewport');
    liveInput.pane = slot.querySelector('.live-pane');
    liveInput.typeInput = slot.querySelector('.live-type');
    liveInput.urlInput = slot.querySelector('.live-url');
    liveWatch.spinner = slot.querySelector('.live-spinner');
    liveWatch.spinnerMode = null;
    syncLiveSpinner();
    syncLiveDisplays();
    return;
  }
  sendLivePendingTap(); // made on the pane that goes now
  const img = h('img', { class: 'live-frame', alt: '' });
  // The first decoded frame (and every later one) clears / re-arms the spinner.
  img.addEventListener('load', onLiveImgLoad);
  if (liveWatch.blobUrl) img.src = liveWatch.blobUrl;
  else liveWatch.frameTs = null; // an empty <img> must be sent a picture
  liveWatch.img = img;
  // View gestures (pinch/pan/double-tap/ctrl+wheel) are NOT page input — they
  // attach at mount and live until the pane is rebuilt, so they work in
  // watch-only. Remote-input listeners stay fullscreen-gated
  // (attachLiveInput).
  attachLiveView(img);
  // The loading indicator (role=status, polite): absolutely positioned,
  // pointer-events:none, so it never intercepts a tap and never moves the
  // viewport's coordinate anchor. Text carries the meaning — never colour alone.
  const spinner = h('div', { class: 'live-spinner', role: 'status', 'aria-live': 'polite' },
    h('span', { class: 'live-spinner-box' },
      h('span', { class: 'live-spinner-ring', 'aria-hidden': 'true' }),
      h('span', { class: 'live-spinner-dots', 'aria-hidden': 'true' }, '• • •'),
      h('span', { class: 'live-spinner-text' }, '')));
  spinner.hidden = true;
  const help = h('ul', { class: 'live-help', 'aria-label': 'Help', onclick: () => setLiveHelp(false) });
  help.hidden = true;
  const refused = h('div', { class: 'live-spinner live-spinner-lite live-refused', role: 'status' },
    h('span', { class: 'live-spinner-box' }, ''));
  refused.style.paddingTop = '44px'; // below "Reconnecting…", which may show at the same time
  refused.hidden = true;
  const viewport = h('div', { class: 'live-viewport' }, img, spinner, refused, help);
  liveWatch.viewport = viewport;
  liveWatch.spinner = spinner;
  liveWatch.spinnerMode = null;
  // The take-over furniture (v2): the nav toolbar and the type field are in
  // the DOM always but render only in fullscreen — the CSS keeps them
  // display:none while the pane is an inline card. Their input listeners
  // attach/detach with the fullscreen state itself (attachLiveInput).
  const urlInput = h('input', {
    class: 'live-url live-page-only', type: 'url', placeholder: 'Address',
    'aria-label': 'Address', autocomplete: 'off', spellcheck: 'false',
    enterkeyhint: 'go',
  });
  const typeInput = h('input', {
    class: 'live-type', type: 'text', placeholder: 'Type into the page — not a message to the agent',
    'aria-label': 'Type into the page — not a message to the agent', autocomplete: 'off',
    autocapitalize: 'none', spellcheck: 'false',
  });
  const clip = liveClipBox();
  liveInput.clip = null; // an open box went with the old pane
  const pane = h('div', { class: 'live-pane' },
    h('div', { class: 'live-pane-head' },
      h('span', { class: 'live-dot', 'aria-hidden': 'true' }),
      h('span', { class: 'live-label' }, 'Remote control — this drives the page, not the agent'),
      h('button', {
        class: 'linkish live-expand with-icon', type: 'button',
        'aria-label': 'Take over', title: 'Take over',
        onclick: () => enterLiveFullscreen(taskId),
      }, expandIcon(16, 'currentColor'), 'Take over'),
      // The chat path beside the takeover affordance (WP-4, 2026-09-22): the
      // pane says what it IS — page control, not conversation — and hands the
      // operator who wants to TALK to the worker the reply sheet instead.
      h('button', {
        class: 'linkish with-icon', type: 'button',
        'aria-label': 'Message the agent', title: 'Message the agent',
        onclick: () => {
          const conv = state.conversation;
          if (conv) openComposer({ continuesTaskId: conv.latest_task_id, steer: replySteerMode(conv), conv });
        },
      }, 'Message the agent'),
      h('button', {
        class: 'linkish icon-btn', type: 'button',
        'aria-label': 'Stop watching', title: 'Stop watching',
        onclick: () => dismissLive(taskId),
      }, crossIcon(16, 'currentColor'))),
    h('div', { class: 'live-controls' }, h('div', { class: 'live-toolbar' },
      h('button', {
        class: 'live-nav live-page-only', type: 'button',
        onclick: () => postInput({ type: 'back' }),
      }, 'Back'),
      h('button', {
        class: 'live-nav live-page-only', type: 'button',
        onclick: () => postInput({ type: 'forward' }),
      }, 'Forward'),
      h('button', {
        class: 'live-nav live-page-only', type: 'button',
        onclick: () => postInput({ type: 'reload' }),
      }, 'Reload'),
      h('button', {
        class: 'live-nav live-kbd', type: 'button',
        'aria-label': 'Keyboard', 'aria-pressed': 'false',
        onclick: () => setLiveKeyboard(!liveInput.kbd),
      }, 'Keyboard'),
      h('button', {
        class: 'live-nav live-pad', type: 'button', 'aria-pressed': liveInput.pad ? 'true' : 'false',
        onmousedown: keepLiveFocus, onclick: () => setLivePad(!liveInput.pad),
      }, 'Trackpad'),
      h('button', {
        class: 'live-nav live-help-btn', type: 'button', 'aria-expanded': 'false',
        onmousedown: keepLiveFocus, onclick: () => setLiveHelp(help.hidden),
      }, 'Help'),
      urlInput,
      h('button', {
        class: 'live-exit', type: 'button', 'aria-label': 'Stop taking over',
        onclick: () => exitLiveFullscreen(),
      }, 'Stop taking over')),
    h('div', { class: 'live-displays', role: 'group', 'aria-label': 'Screens', onmousedown: keepLiveFocus })),
    viewport,
    h('div', { class: 'live-keys', role: 'group', 'aria-label': 'Keys', onmousedown: keepLiveFocus }),
    clip,
    typeInput);
  liveInput.pane = pane;
  liveInput.typeInput = typeInput;
  liveInput.urlInput = urlInput;
  slot.replaceChildren(pane);
  slot.hidden = false;
  // Re-apply a persisted zoom onto the freshly built img — a same-task
  // remount (re-render) keeps liveView, and the new element needs it. At 1×
  // this just writes the identity transform.
  applyLiveView();
  syncLiveSpinner();
  syncLiveDisplays();
  // A conversation re-render rebuilds this slot under the take-over: the
  // fresh nodes carry neither the fallback class nor any listener, so the
  // still-active state re-arms onto them (native fullscreen cannot survive
  // the DOM swap at all — the browser exits it and fullscreenchange does
  // the teardown; this branch is the CSS-fallback path only).
  if (liveInput.on && liveInput.taskId === taskId) {
    if (liveInput.fallback) pane.classList.add('live-fullscreen');
    syncLiveKeyboardInset(); // the new pane has no inset yet; the zoom is the old one's and stays
    dropLiveTyped(); // the new field is empty
    attachLiveInput();
  }
}

/** What the active task shows (LIVE_COMPUTERS), null for a browser tab whose
 *  older bridge does not say. */
function liveComputer() {
  return liveWatch.computers.get(liveWatch.active) || null;
}

/** A Chrome tab, not a whole computer. */
function liveIsTab(kind) {
  return !!kind && kind.startsWith('chrome-');
}

/** A Mac's names for the modifiers and its shortcuts, also for a tab on one. */
function liveOnMac(kind) {
  return kind.endsWith('mac');
}

/** Take-over with everything a laptop has: right click, double click, keys,
 *  trackpad. On a whole computer and in a Chrome tab. */
function liveDrivesComputer() {
  return liveInput.on && !!liveComputer();
}

/** A press on the pane's own buttons must not take the focus from the type
 *  field: that would close the phone keyboard. The click still follows. */
function keepLiveFocus(e) {
  e.preventDefault();
}

/** Everything on the pane that depends on what is shown. An older bridge names
 *  no kind; two or more screens still mean a computer for the layout, but the
 *  extra gestures and keys need the kind. A tab keeps its page buttons. */
function syncLiveComputer() {
  const pane = liveInput.pane;
  if (!pane || !pane.querySelector) return;
  const kind = liveComputer();
  const info = liveWatch.displays.get(liveWatch.active);
  const whole = !!kind || !!(info && info.count >= 2);
  if (whole) pane.classList.add('live-computer');
  else pane.classList.remove('live-computer');
  if (liveIsTab(kind)) pane.classList.add('live-tab');
  else pane.classList.remove('live-tab');
  const word = pane.querySelector('.live-exit').firstChild;
  const text = whole ? 'Stop' : 'Stop taking over';
  if (word.textContent !== text) word.textContent = text;
  pane.querySelector('.live-pad').hidden = !kind;
  pane.querySelector('.live-help-btn').hidden = !kind;
  const row = pane.querySelector('.live-keys');
  row.hidden = !kind;
  if (!kind) setLiveHelp(false);
  else if (row.__liveKind !== kind) {
    if (row.__liveKind) dropLiveHands(); // another screen: a tab became a computer, or back
    row.__liveKind = kind;
    row.replaceChildren(...liveKeyButtons(kind));
    syncLiveSticky();
    pane.querySelector('.live-clip-send').firstChild.textContent = liveIsTab(kind) ? 'Paste in the page' : 'Paste on the laptop';
    pane.querySelector('.live-help').replaceChildren(...liveHelpLines(kind).map((line) => h('li', null, line)));
  }
}

/** The row of screen buttons for the active task, hidden while there are
 *  fewer than 2 screens. Buttons are rebuilt only when the count changes. */
function syncLiveDisplays() {
  syncLiveComputer();
  const taskId = liveWatch.active;
  const pane = liveInput.pane;
  const row = pane && pane.querySelector && pane.querySelector('.live-displays');
  if (!row) return;
  const info = liveWatch.displays.get(taskId);
  const count = info && info.count >= 2 ? info.count : 0;
  row.hidden = !count;
  // Button order: screens 1..count, then all of them together (index 0).
  if (row.__liveCount !== count) {
    row.__liveCount = count;
    const buttons = [];
    for (let i = 0; count && i <= count; i++) {
      const index = i < count ? i + 1 : 0;
      buttons.push(h('button', {
        class: 'live-nav', type: 'button',
        onclick: () => chooseLiveDisplay(taskId, index),
      }, index ? 'Screen ' + index : count === 2 ? 'Both' : 'All'));
    }
    row.replaceChildren(...buttons);
  }
  if (!count) return;
  const pick = liveWatch.pick;
  const stale = pick && pick.taskId === taskId && Date.now() < pick.until && pick.stale.has(info.current);
  const current = stale ? pick.index : info.current;
  for (let i = 0; i <= count; i++) {
    row.children[i].setAttribute('aria-pressed', current === (i < count ? i + 1 : 0) ? 'true' : 'false');
  }
}

/** Choosing what to watch is not page input, so it posts in the inline card
 *  too, past postInput's fullscreen gate. A gesture still under way belongs
 *  to the old picture and is dropped. */
function chooseLiveDisplay(taskId, index) {
  // The choices a late status may still name: the one shown now, and any pressed over just before.
  const last = liveWatch.pick;
  const held = last && last.taskId === taskId && Date.now() < last.until;
  const stale = new Set(held ? [...last.stale, last.index] : []);
  const info = liveWatch.displays.get(taskId);
  if (info) stale.add(info.current);
  stale.delete(index);
  const pick = { taskId, index, stale, until: Date.now() + LIVE_PICK_MS };
  liveWatch.pick = pick;
  syncLiveDisplays();
  resetLiveView();
  clearLiveCursor(); // the point belonged to the other screen
  dropLiveHands();
  cancelLivePendingTap();
  abandonLiveDrag();
  if (liveInput.touch) {
    clearTimeout(liveInput.touch.longTimer);
    clearTimeout(liveInput.touch.dragTimer);
  }
  liveInput.touch = null;
  liveInput.pinch = null;
  liveInput.mouse = null;
  // In the lane: a click made on the old screen must not arrive on the new one.
  queueLiveLane(taskId, { type: 'display', index }, (ok) => {
    if (ok || liveWatch.pick !== pick) return; // a later press owns the buttons now
    liveWatch.pick = null;
    syncLiveDisplays();
  });
}

/** Which loading overlay the pane needs right now: 'connecting' until the
 *  first frame has decoded, 'reconnecting' when the stream is live but no new
 *  frame has loaded for LIVE_STALL_MS, else none. Idempotent — only touches
 *  the DOM when the mode changes. */
function syncLiveSpinner() {
  const el = liveWatch.spinner;
  if (!el) return;
  let mode = null;
  if (!liveWatch.hasFrame) mode = 'connecting';
  else if (Date.now() - liveWatch.lastFrameAt > LIVE_STALL_MS) mode = 'reconnecting';
  if (mode === liveWatch.spinnerMode) return;
  liveWatch.spinnerMode = mode;
  const text = el.querySelector && el.querySelector('.live-spinner-text');
  if (text && mode) text.textContent = mode === 'connecting' ? 'Connecting to the screen…' : 'Reconnecting…';
  if (mode === 'reconnecting') el.classList.add('live-spinner-lite');
  else el.classList.remove('live-spinner-lite');
  el.hidden = !mode;
  const vp = liveWatch.viewport;
  if (vp) {
    if (mode === 'connecting') vp.classList.add('live-loading');
    else vp.classList.remove('live-loading');
  }
}

function onLiveImgLoad() {
  liveWatch.hasFrame = true;
  liveWatch.lastFrameAt = Date.now();
  syncLiveSpinner();
  const img = liveWatch.img;
  const size = img ? img.naturalWidth + 'x' + img.naturalHeight : null;
  if (liveInput.pictureSize && liveInput.pictureSize !== size) clearLiveCursor();
  liveInput.pictureSize = size;
  if (liveTrackpad()) {
    if (!liveInput.cursor) centreLiveCursor();
    syncLiveCursor();
  }
}

function mountLiveBadge() {
  const slot = document.getElementById('live-badge-slot');
  if (!slot) return;
  if (!slot.firstChild) slot.replaceChildren(h('span', { class: 'live-badge' }, 'Live'));
  slot.hidden = false;
}

async function liveFrameTick() {
  const taskId = liveWatch.active;
  if (!taskId || liveWatch.frameBusy) return;
  const img = liveWatch.img;
  if (!img || !img.isConnected || img.closest('[hidden]')) return; // not on screen — hold, don't fetch
  syncLiveSpinner(); // the stall clock rides the frame beat
  liveWatch.frameBusy = true;
  try {
    const res = await fetchLiveFrame(taskId);
    if (liveWatch.active !== taskId) return;
    if (res.status === 200) {
      const blob = await res.blob();
      if (liveWatch.active !== taskId) return;
      if (liveWatch.blobUrl) URL.revokeObjectURL(liveWatch.blobUrl);
      liveWatch.blobUrl = URL.createObjectURL(blob);
      if (liveWatch.img) liveWatch.img.src = liveWatch.blobUrl;
      liveWatch.frameTs = (res.headers && res.headers.get && res.headers.get('x-frame-ts')) || null;
    } else if (res.status === 404) {
      liveWatch.tasks = liveWatch.tasks.filter((id) => id !== taskId);
      deactivateLive(taskId);
      if (!liveWatch.tasks.length) stopLiveWatch();
    }
    // 204 (no or stale frame) and anything else: keep the last frame, keep polling.
  } catch (e) {
    if (e && e.status === 401) stopLiveWatch();
    // a network miss holds the last frame; the next beat retries
  } finally {
    liveWatch.frameBusy = false;
  }
}

function dismissLive(taskId) {
  liveWatch.dismissed.add(taskId);
  liveWatch.tasks = liveWatch.tasks.filter((id) => id !== taskId);
  liveWatch.misses.delete(taskId);
  deactivateLive(taskId);
  if (!liveWatch.tasks.length) stopLiveWatch();
}

function deactivateLive(taskId) {
  if (liveWatch.active !== taskId) return;
  if (liveInput.taskId === taskId) teardownLiveInput();
  detachLiveInput(); // drop any in-flight gesture state the dead pane held
  liveWatch.active = null;
  liveWatch.img = null;
  liveWatch.viewport = null;
  liveWatch.hasFrame = false;
  liveWatch.lastFrameAt = 0;
  liveWatch.spinner = null;
  liveWatch.spinnerMode = null;
  liveWatch.frameTs = null;
  liveWatch.pick = null;
  if (liveWatch.frameTimer) { clearInterval(liveWatch.frameTimer); liveWatch.frameTimer = null; }
  if (liveWatch.blobUrl) { URL.revokeObjectURL(liveWatch.blobUrl); liveWatch.blobUrl = null; }
  const slot = liveSlotOf(taskId);
  if (slot) { slot.replaceChildren(); slot.hidden = true; }
  const badge = document.getElementById('live-badge-slot');
  if (badge) { badge.replaceChildren(); badge.hidden = true; }
}

function pauseLiveWatch() {
  if (liveWatch.statusTimer) { clearInterval(liveWatch.statusTimer); liveWatch.statusTimer = null; }
  if (liveWatch.frameTimer) { clearInterval(liveWatch.frameTimer); liveWatch.frameTimer = null; }
}

function resumeLiveWatch() {
  if (state.view !== 'conversation' || document.hidden) return;
  if (liveWatch.tasks.length && !liveWatch.statusTimer) {
    liveWatch.statusTimer = setInterval(liveStatusTick, LIVE_STATUS_MS);
    liveStatusTick();
  }
  if (liveWatch.active && !liveWatch.frameTimer) {
    // The tab slept: the stall clock restarts so a hidden-tab gap is not read as a stalled stream.
    if (liveWatch.hasFrame) liveWatch.lastFrameAt = Date.now();
    liveWatch.frameTimer = setInterval(liveFrameTick, LIVE_FRAME_MS);
    liveFrameTick();
  }
}

function stopLiveWatch() {
  if (liveWatch.statusTimer) { clearInterval(liveWatch.statusTimer); liveWatch.statusTimer = null; }
  liveWatch.tasks = [];
  liveWatch.misses.clear();
  liveWatch.dims.clear();
  liveWatch.displays.clear();
  liveWatch.computers.clear();
  if (liveWatch.active) deactivateLive(liveWatch.active);
}

/** A fresh conversation view may re-show a pane the operator closed —
 *  app.js calls this instead of reaching into liveWatch.dismissed. */
function resetLiveWatchDismissals() {
  liveWatch.dismissed.clear();
}

// ---------------------------------------------------------------------------
// Take-over (AI-246 v2) + local view-zoom (v3): the pane's expand button
// turns watch-only into remote control, and fullscreen is the gate for
// INPUT — remote commands leave only while the pane fills the screen
// (native Fullscreen API, or the .live-fullscreen CSS fallback where the API
// is missing or denied). View manipulation (v3) is not input: the img's
// gesture listeners attach at pane mount and serve local zoom/pan in both
// modes. Two independent checks still enforce the input invariant: the
// strictly-remote listeners (pane keydown, type-field input) attach only on
// entry and detach on exit, and postInput — the single funnel every send
// goes through — refuses to fire while liveInput.on is false. NO page input
// is taken unless the operator is looking at a fullscreen pane; what was made
// there still leaves afterwards, the release of a held button included. Choosing
// a screen (chooseLiveDisplay) is not page input and posts in both modes.
// ---------------------------------------------------------------------------

const LIVE_TAP_MAX_PX = 10;       // beyond this a press reads as a scroll
const LIVE_TAP_MAX_MS = 300;      // beyond this a held press is no tap
const LIVE_PINCH_MIN_PX = 18;     // two fingers this much further apart or closer, their middle nearly still = a zoom
const LIVE_PINCH_SURE_PX = 26;    // one finger still and one moving looks like a scroll whose second finger lags, up to here
const LIVE_TWO_TAP_MS = 150;      // a second finger this soon after the first can make a two-finger tap
const LIVE_TWO_TAP_PX = 8;        // how still both must be for it
const LIVE_LONGPRESS_MS = 600;    // a no-movement hold this long is a longpress
const LIVE_DRAG_ARM_MS = 400;     // press-and-hold to arm drag mode (between tap/longpress)
const LIVE_SCROLL_FLUSH_MS = 50;  // scroll sends collapse to <= 20/s
const LIVE_DRAG_FLUSH_MS = 50;    // dragmove sends collapse to <= 20/s
const LIVE_MOVE_FLUSH_MS = 50;    // pointer moves collapse to <= 20/s
const LIVE_PAD_GAIN = 1.5;        // trackpad mode: the arrow runs ahead of the finger, as on a laptop
const LIVE_PAD_EDGE_PX = 40;      // trackpad mode: how far inside the edge the arrow is kept while zoomed
const LIVE_POST_MS = 8000;        // an input POST that never settles is given up, or it would block every later one
const LIVE_LATE = 1;              // stands for the status of a POST given up that way (0: no connection)
const LIVE_INPUT_INFLIGHT_MAX = 8; // scrolls and moves under way at once
const LIVE_SETTLE_MS = 1000;      // how long the lane waits for scrolls and moves sent before it
const LIVE_BATCH_MAX = 32;        // commands the server takes in one POST
const LIVE_TYPE_MAX = 4096;       // characters the server takes in one `type`
const LIVE_RELEASE_RETRIES = 3;   // how often a lost dragend is sent again
const LIVE_RELEASE_WAIT_MS = 250; // pause before the first of them; each later one waits longer
const LIVE_REFUSED_EVERY_MS = 5000;
const LIVE_REFUSED_SHOW_MS = 4000;
const LIVE_TYPED_MAX = 500;       // the hidden type field is emptied after a word beyond this
const LIVE_VIEW_MIN_S = 1;        // local view-zoom scale bounds (v3)
const LIVE_VIEW_MAX_S = 6;
const LIVE_DBLTAP_MS = 280;       // double-tap window — also the tap POST delay
const LIVE_DBLTAP_PX = 30;        // two taps further apart are two taps
const LIVE_RESIZE_QUIET_MS = 300; // taps this soon after a resize/rotation are ignored (layout mid-reflow)
const LIVE_MARK_MS = 600;         // tap-marker lifetime — matches the live-mark CSS animation
const LIVE_DRAG_MARK_MS = 400;    // drag-marker lifetime
const LIVE_DBLTAP_ZOOM = 2.5;     // a double-tap at 1x zooms to this on the point

/**
 * The LOCAL view transform (AI-246 v3): pinch, a one-finger drag while
 * zoomed, double-tap (unless it is sent as a double click) and ctrl/cmd+wheel scale and translate the frame
 * IMAGE — the Chrome Remote Desktop / VNC mobile model. The remote page is
 * never touched by a view gesture (a remote `pinch` used to leave the page
 * stuck at visualViewport.scale=4). `s` is the zoom scale, `tx`/`ty` the
 * translation, all in CSS px of the .live-viewport's coordinate space
 * (transform-origin 0 0 on the img). View state, not input state: it
 * persists across fullscreen enter/exit and resets only on a task switch, a
 * switched screen, a reported dims change, or a window resize while zoomed
 * outside take-over. `keep` is what a resize under take-over restores: css
 * pixels per picture point, the picture point in the middle, and the part of
 * the picture in sight.
 */
const liveView = { s: 1, tx: 0, ty: 0, taskId: null, keep: null };

/** Non-printable keys forwarded as `key` commands; printables reach the
 *  page through the type field's `input` event instead. */
const LIVE_KEYS = new Set([
  'Enter', 'Tab', 'Backspace', 'Escape', 'Delete',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown',
]);

const liveInput = {
  on: false,           // the fullscreen gate — the one bit everything keys on
  heldRender: false,   // a page rebuild was skipped under take-over; done on the way out
  fallback: false,     // .live-fullscreen CSS mode (API absent or denied)
  taskId: null,        // the task being driven
  pane: null,          // the live .live-pane root — rebuilt per render, refs refresh in mountLivePane
  typeInput: null,     // the hidden field focused to raise the mobile keyboard
  urlInput: null,      // the toolbar's address field — its keys stay local
  detach: [],          // [target, type, fn, opts] rows removed on exit
  // The lane (queueLiveLane): everything but scrolls and moves, in order, one POST at a time.
  lane: [],            // waiting { task, cmd, settled, whole }
  laneBusy: false,     // a lane POST (or its repeat) is under way
  laneTimer: null,     // the lane waits for scrolls and moves already sent
  singles: false,      // this server does not know `batch`
  loose: new Set(),    // scroll and move POSTs under way: { at }
  refusedAt: 0,        // when "did not reach" was last shown
  pendingScroll: null, // scroll deltas coalesced between flushes
  scrollTimer: null,
  pendingDrag: null,   // dragmove deltas coalesced between flushes
  dragTimer: null,
  pendingMove: null,   // the newest pointer move waiting for the next flush
  moveTimer: null,
  pad: false,          // trackpad mode: one finger moves the arrow
  cursor: null,        // { x, y } in picture points — where the last gesture acted; the arrow in trackpad mode
  pictureSize: null,   // the shown picture's size — a change voids the cursor
  sticky: new Map(),   // modifiers switched on in the row of keys: name -> 'once' (next key or tap) | 'stay'
  clip: null,          // { box, area, note, sending } while the phone clipboard box is open
  dragAt: null,        // last page point of the drag whose dragstart was queued, else null
  touch: null,         // the one-finger gesture in progress
  pinch: null,         // the two-finger gesture in progress (local zoom, or a scroll in take-over)
  mouse: null,         // the mouse drag in progress
  pendingTap: null,    // { at, timer, cx, cy, cmd, once, mark, sig } — a tap held for double-tap disambiguation
  sig: null,           // layout signature last seen by a gesture start or resize event
  resizeAt: 0,         // last resize/rotation — gestures and taps are void while the layout settles
  dblTapAt: 0,         // last manual double-tap — dedupe a synthesized dblclick
  kbd: false,          // keyboard OPT-IN: only the Keyboard button turns it on; gates every focus of typeInput
  typeValue: '',       // the type field's last value — the difference is sent
  typeFrom: 0,         // the field's text before here is fixed: a correction of it is not sent (stopLiveCorrections)
  typeRuns: [],        // per code unit of typeValue, the send it left in: { lost, past } (liveLostDelete)
  composing: false,    // the phone keyboard is in the middle of a word
};

/**
 * Entering is a request, not a flag: the native path resolves through the
 * fullscreenchange event; a missing API or a denied promise lands on the
 * CSS fallback instead. Either way setLiveInputActive(true) is what turns
 * capture on.
 */
function enterLiveFullscreen(taskId) {
  if (liveWatch.active !== taskId || !liveInput.pane) return;
  liveInput.taskId = taskId;
  const pane = liveInput.pane;
  const req = pane.requestFullscreen || pane.webkitRequestFullscreen;
  if (!req) { enterCssFullscreen(); return; }
  try {
    Promise.resolve(req.call(pane)).catch(() => enterCssFullscreen());
  } catch {
    enterCssFullscreen();
  }
}

/** iOS Safari and denied requests land here: the pane goes fixed-viewport. */
function enterCssFullscreen() {
  const pane = liveInput.pane; // the page may have been redrawn since the press
  if (liveInput.on || !pane || pane.isConnected === false) return; // the native path already won, or no pane is left
  liveInput.fallback = true;
  pane.classList.add('live-fullscreen');
  setLiveInputActive(true);
}

function exitLiveFullscreen() {
  if (!liveInput.on) return;
  sendLivePendingTap(); // now: the exit changes the layout, which voids it
  if (liveInput.fallback) {
    liveInput.fallback = false;
    if (liveInput.pane) liveInput.pane.classList.remove('live-fullscreen');
    setLiveInputActive(false);
    return;
  }
  const exit = document.exitFullscreen || document.webkitExitFullscreen;
  if (document.fullscreenElement && exit) {
    try {
      Promise.resolve(exit.call(document))
        .catch(() => setLiveInputActive(false));
    } catch {
      setLiveInputActive(false);
    }
    // the normal way out is the fullscreenchange event on success
  } else {
    setLiveInputActive(false);
  }
}

function onLiveFullscreenChange() {
  const el = document.fullscreenElement || document.webkitFullscreenElement;
  if (el && el === liveInput.pane) setLiveInputActive(true);
  else if (!el && liveInput.on && !liveInput.fallback) setLiveInputActive(false);
}

// The native half of the gate reports through this listener; the CSS
// fallback never fires it (it toggles setLiveInputActive directly). Always
// armed — entering fullscreen is how capture turns on.
document.addEventListener('fullscreenchange', onLiveFullscreenChange);
document.addEventListener('webkitfullscreenchange', onLiveFullscreenChange);

function setLiveInputActive(on) {
  if (on === liveInput.on) return;
  if (!on) { // what was done before still leaves
    sendLivePendingTap();
    abandonLiveDrag();
  }
  liveInput.on = on;
  if (on) {
    liveInput.singles = false; // the server may have been updated
    attachLiveInput();
    followLiveKeyboard();
    dropLiveTyped();
    // No focus here: the soft keyboard is opt-in (the Keyboard button), so
    // entering take-over never covers the page it is about to drive.
  } else {
    liveInput.kbd = false;
    syncLiveKbdButton();
    setLivePad(false);
    dropLiveHands();
    setLiveHelp(false);
    detachLiveInput();
    liveInput.fallback = false;
    if (liveInput.pane) liveInput.pane.classList.remove('live-fullscreen');
    syncLiveKeyboardInset();
    // The way out resizes the pane under a kept zoom: bring its edges back into the card.
    if (liveView.s > LIVE_VIEW_MIN_S) { clampLiveView(); applyLiveView(); }
    const field = liveInput.typeInput;
    if (field) {
      try { field.blur(); } catch { /* nothing to blur */ }
    }
    dropLiveTyped();
    if (liveInput.heldRender) {
      liveInput.heldRender = false;
      // Deferred: this exit can be reached from inside refreshConversation.
      setTimeout(() => {
        if (typeof refreshConversation === 'function') refreshConversation().catch(() => {});
      }, 0);
    }
  }
}

/** True while the operator controls a pane that is on the page: rebuilding the
 *  conversation then would replace the focused type field (closing the phone
 *  keyboard) and throw a native take-over out of full screen. */
function liveTakeoverHoldsPage() {
  return !!(liveInput.on && liveInput.pane && liveInput.pane.isConnected !== false);
}

/** The stream going away while the operator holds it: full reset. */
function teardownLiveInput() {
  setLiveInputActive(false);
  liveInput.taskId = null;
  const el = document.fullscreenElement || document.webkitFullscreenElement;
  const exit = document.exitFullscreen || document.webkitExitFullscreen;
  if (el && el === liveInput.pane && exit) {
    try { exit.call(document); } catch { /* the pane is leaving anyway */ }
  }
}

function listen(target, type, fn, opts) {
  target.addEventListener(type, fn, opts);
  liveInput.detach.push([target, type, fn, opts]);
}

/**
 * View-gesture listeners — attached at pane mount, living until the pane is
 * rebuilt. View manipulation is not page interaction: pinch, drags-while-
 * zoomed, double-tap and ctrl/cmd+wheel must work in watch-only, so these
 * are never gated on liveInput.on. The handlers themselves decide what is
 * the browser's (single-finger at 1x watch-only = conversation scroll) and
 * what is ours.
 */
function attachLiveView(img) {
  img.addEventListener('touchstart', onLiveTouchStart, { passive: false });
  img.addEventListener('touchmove', onLiveTouchMove, { passive: false });
  img.addEventListener('touchend', onLiveTouchEnd, { passive: false });
  img.addEventListener('touchcancel', onLiveTouchCancel, { passive: false });
  img.addEventListener('mousedown', onLiveMouseDown);
  img.addEventListener('mousemove', onLiveMouseMove);
  img.addEventListener('mouseup', onLiveMouseUp);
  img.addEventListener('wheel', onLiveWheel, { passive: false });
  img.addEventListener('dblclick', onLiveDblClick);
  armLiveViewportGuard();
}

function attachLiveInput() {
  detachLiveInput(); // re-arm onto a rebuilt pane without stacking listeners
  const pane = liveInput.pane;
  if (!pane) return;
  // The fullscreen-only half of the split: keys on the pane and the type
  // field are remote input — everything on the img attached at mount.
  listen(pane, 'keydown', onLiveKeyDown);
  if (liveInput.typeInput) {
    listen(liveInput.typeInput, 'input', onLiveTypeInput);
    listen(liveInput.typeInput, 'beforeinput', onLiveTypeBeforeInput);
    listen(liveInput.typeInput, 'compositionstart', () => { liveInput.composing = true; });
    listen(liveInput.typeInput, 'compositionend', () => { liveInput.composing = false; trimLiveTyped(); });
  }
  if (liveWatch.viewport) listen(liveWatch.viewport, 'contextmenu', onLiveContextMenu);
}

function detachLiveInput() {
  abandonLiveDrag();
  for (const [target, type, fn, opts] of liveInput.detach) {
    target.removeEventListener(type, fn, opts);
  }
  liveInput.detach = [];
  laneLiveMerged();
  pumpLiveLane();
  liveInput.touch = null;
  liveInput.pinch = null;
  liveInput.mouse = null;
  cancelLivePendingTap();
}

/** Commands after which the remote caret may be somewhere else. So may a `key`
 *  that is not part of the typed text. */
const LIVE_MOVES_CARET = new Set(['tap', 'doubletap', 'rightclick', 'longpress', 'dragstart', 'navigate', 'back', 'forward', 'reload', 'clipboard']);

/**
 * Every page-input command exits through here — the second half of the
 * fullscreen-only invariant: past this gate a command is sent even if
 * take-over ends meanwhile. Scrolls and moves merge and go in parallel
 * (postLiveLoose), dragmoves merge into the lane, the rest joins the lane at
 * once. True means the command will be sent, not that it arrived: a caller
 * that must know passes `settled(ok, status)`. 401 lands in api() itself.
 * Typed text comes with its place in the type field: `typed.runs` for what is
 * added, `typed.over` for what a Backspace deletes.
 */
function postInput(cmd, settled, typed) {
  if (!liveInput.on || liveInput.taskId !== liveWatch.active) return false;
  sendLivePendingTap(); // it was made before this command
  if (LIVE_MOVES_CARET.has(cmd.type) || (cmd.type === 'key' && !typed)) typed = { past: stopLiveCorrections() };
  if (cmd.type === 'scroll') {
    mergeLiveScroll(cmd);
    if (!liveInput.scrollTimer) liveScrollFlush();
  } else if (cmd.type === 'move') {
    liveInput.pendingMove = cmd; // the newest point wins
    if (!liveInput.moveTimer) liveMoveFlush();
  } else if (cmd.type === 'dragmove') {
    mergeLiveDrag(cmd);
    if (!liveInput.dragTimer) liveDragFlush();
  } else {
    queueLiveLane(liveInput.taskId, cmd, settled, typed);
  }
  return true;
}

/** One POST. Resolves to null when the server took it, else to its status (0: no
 *  connection, LIVE_LATE: no answer in time, so it may have arrived). */
function postLive(task, cmd) {
  const signal = AbortSignal.timeout(LIVE_POST_MS);
  return api('/live/' + encodeURIComponent(task) + '/input', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
    signal,
  }).then(() => null, (e) => (e && e.status) || (signal.aborted ? LIVE_LATE : 0));
}

// --- the lane ----------------------------------------------------------------
// Two POSTs under way at once can overtake each other, so everything that must
// arrive in order leaves in one lane: the next POST starts when the last one
// has settled and takes all that waits. Each entry keeps the task it was made for.

function queueLiveLane(task, cmd, settled, typed) {
  laneLiveMerged(); // scrolls and moves made before this command stay before it
  pushLiveLane(task, cmd, settled, typed);
  pumpLiveLane();
}

function pushLiveLane(task, cmd, settled, typed) {
  const lane = liveInput.lane;
  const last = lane[lane.length - 1];
  const joins = last && last.task === task && last.cmd.type === cmd.type;
  if (cmd.type === 'dragmove' && joins) { last.cmd = cmd; return; } // the page needs the newest point, not the trail
  if (cmd.type === 'type') {
    let text = cmd.text;
    if (joins && last.cmd.text.length + text.length <= LIVE_TYPE_MAX) {
      last.cmd = { type: 'type', text: last.cmd.text + text };
      last.runs = [...(last.runs || []), ...((typed && typed.runs) || [])];
      return;
    }
    while (text.length > LIVE_TYPE_MAX) {
      const half = /[\uD800-\uDBFF]/.test(text[LIVE_TYPE_MAX - 1]); // never cut an emoji in two
      const at = LIVE_TYPE_MAX - (half ? 1 : 0);
      lane.push({ task, cmd: { type: 'type', text: text.slice(0, at) }, ...typed });
      text = text.slice(at);
    }
    cmd = { type: 'type', text };
  }
  const kind = liveComputer();
  lane.push({ task, cmd, settled, whole: !!kind && !liveIsTab(kind), ...typed });
}

/** Merged commands still waiting for their timer take their place in the lane. */
function laneLiveMerged() {
  for (const name of ['pendingMove', 'pendingScroll', 'pendingDrag']) {
    const cmd = liveInput[name];
    liveInput[name] = null;
    if (cmd) pushLiveLane(liveInput.taskId, cmd);
  }
}

function pumpLiveLane() {
  if (liveInput.laneBusy) return;
  if (liveInput.laneTimer) { clearTimeout(liveInput.laneTimer); liveInput.laneTimer = null; }
  if (!liveInput.lane.length) {
    // The lane is clear: scrolls and moves that waited for it go on.
    if (!liveInput.moveTimer) liveMoveFlush();
    if (!liveInput.scrollTimer) liveScrollFlush();
    return;
  }
  // Scrolls and moves already sent came first; a slow one is not waited for for ever.
  let wait = 0;
  for (const sent of liveInput.loose) wait = Math.max(wait, LIVE_SETTLE_MS - (Date.now() - sent.at));
  if (wait > 0) {
    liveInput.laneTimer = setTimeout(pumpLiveLane, Math.min(wait, LIVE_SETTLE_MS));
    return;
  }
  const entries = takeLiveEntries();
  if (!entries.length) { pumpLiveLane(); return; } // only deletions of lost text waited
  liveInput.laneBusy = true;
  sendLiveEntries(entries).finally(() => {
    liveInput.laneBusy = false;
    pumpLiveLane();
  });
}

/** The next POST: all that waits for one task, up to a full batch. Clipboard text
 *  goes alone, and nothing shares a POST behind a dragend: it must not leave
 *  before the button is let go. */
function takeLiveEntries() {
  const lane = liveInput.lane;
  const out = [];
  const past = new Set(); // what the caret has left by then, if this POST arrives
  while (lane.length) {
    if (liveLostDelete(lane[0], past)) { lane.shift(); continue; }
    if (out.length) {
      if (liveInput.singles || out.length >= LIVE_BATCH_MAX || lane[0].task !== out[0].task) break;
      const before = out[out.length - 1].cmd.type;
      if (before === 'clipboard' || before === 'dragend' || lane[0].cmd.type === 'clipboard') break;
    }
    for (const run of lane[0].past || []) past.add(run);
    out.push(lane.shift());
  }
  return out;
}

/** A Backspace over text that never reached the computer would delete what
 *  stands before it there. Decided when it leaves, because the refusal can come
 *  after the Backspace was made. Once a tap or a named key has arrived, the
 *  caret is elsewhere and the Backspace is meant for the text there. */
function liveLostDelete(entry, past) {
  return !!entry.over && entry.over.every((run) => run && run.lost && !run.past && !(past && past.has(run)));
}

async function sendLiveEntries(entries) {
  if (entries.length === 1) { await sendLiveEntry(entries[0]); return; }
  const status = await postLive(entries[0].task, { type: 'batch', cmds: entries.map((e) => e.cmd) });
  if (status === 400) {
    // Nothing of it was taken: an older server does not know `batch`, or one
    // command is bad. Each goes alone and has its own answer.
    let allTaken = true;
    for (const entry of entries) {
      if (!liveLostDelete(entry) && !await sendLiveEntry(entry)) allTaken = false;
    }
    if (allTaken) liveInput.singles = true;
    return;
  }
  const last = entries.pop();
  for (const entry of entries) settleLiveEntry(entry, status);
  settleLiveEntry(last, await repeatLiveRelease(last, status));
}

async function sendLiveEntry(entry) {
  const { task, cmd } = entry;
  let status = await postLive(task, cmd);
  if (status === 400 && cmd.type === 'rightclick' && entry.whole) {
    // An older server: there a whole computer right-clicks on a long press.
    status = await postLive(task, { ...cmd, type: 'longpress', durationMs: LIVE_LONGPRESS_MS });
  }
  status = await repeatLiveRelease(entry, status);
  settleLiveEntry(entry, status);
  return status === null;
}

/** A lost dragend would leave the remote button held. So would one the server had
 *  no room for (413, 429); any other refusal (4xx) is final. */
async function repeatLiveRelease(entry, status) {
  if (entry.cmd.type !== 'dragend') return status;
  for (let n = 1; n <= LIVE_RELEASE_RETRIES && status !== null &&
      (status < 400 || status >= 500 || status === 413 || status === 429); n++) {
    await new Promise((done) => setTimeout(done, LIVE_RELEASE_WAIT_MS * n));
    status = await postLive(entry.task, entry.cmd);
  }
  return status;
}

function settleLiveEntry(entry, status) {
  noteLiveTyped(entry, status === null);
  if (entry.settled) { entry.settled(status === null, status); return; }
  if (status === null || status === 401 || entry.task !== liveWatch.active) return;
  if (!['dragmove', 'scroll', 'move'].includes(entry.cmd.type)) sayLiveRefused();
}

/** Inside the pane, so it also shows in native full screen. */
function sayLiveRefused() {
  const el = liveWatch.viewport && liveWatch.viewport.querySelector('.live-refused');
  if (!el || Date.now() - liveInput.refusedAt < LIVE_REFUSED_EVERY_MS) return;
  liveInput.refusedAt = Date.now();
  el.firstChild.textContent = 'That did not reach the computer.';
  el.hidden = false;
  setTimeout(() => { el.hidden = true; }, LIVE_REFUSED_SHOW_MS);
}

/** Scrolls and moves wait behind the lane; else they go in parallel, or a slow link would make them jerk. */
function liveLooseMayGo() {
  return !liveInput.laneBusy && !liveInput.lane.length && liveInput.loose.size < LIVE_INPUT_INFLIGHT_MAX;
}

function postLiveLoose(cmd) {
  const sent = { at: Date.now() };
  liveInput.loose.add(sent);
  postLive(liveInput.taskId, cmd).then(() => {
    liveInput.loose.delete(sent);
    pumpLiveLane();
  });
}

/**
 * A drag given up without a lift (second finger, touchcancel, layout change,
 * leaving fullscreen) still owes the remote page its release: the bridge lets
 * go of the mouse only on dragend. A dragstart that has not left yet is simply
 * withdrawn.
 */
function abandonLiveDrag() {
  if (liveInput.dragTimer) { clearTimeout(liveInput.dragTimer); liveInput.dragTimer = null; }
  liveInput.pendingDrag = null;
  const lane = liveInput.lane;
  while (lane.length && lane[lane.length - 1].cmd.type === 'dragmove') lane.pop();
  const at = liveInput.dragAt;
  if (!at) return;
  liveInput.dragAt = null;
  if (lane.length && lane[lane.length - 1].cmd.type === 'dragstart') {
    lane.pop();
    return;
  }
  queueLiveLane(liveInput.taskId, { type: 'dragend', x: at.x, y: at.y });
}

/**
 * Scrolls merge into <= 20/s sends: the first of a burst goes out
 * immediately, the rest accumulate into one flush per window. `pt` is the
 * picture point to scroll at, the deltas are screen pixels. Scrolls at two
 * points may belong to two boxes on the page, so they never merge.
 */
function sendLiveScroll(pt, deltaX, deltaY) {
  if (!pt) return;
  noteLiveCursor(pt);
  const scale = liveDeltaScale();
  postInput({
    type: 'scroll', x: pt.x, y: pt.y,
    deltaX: deltaX * scale.x, deltaY: deltaY * scale.y,
  });
}

function mergeLiveScroll(cmd) {
  const p = liveInput.pendingScroll;
  if (p && p.x === cmd.x && p.y === cmd.y) {
    p.deltaX += cmd.deltaX;
    p.deltaY += cmd.deltaY;
  } else {
    if (p) { // through the lane: there many of them share one POST
      laneLiveMerged();
      pumpLiveLane();
    }
    liveInput.pendingScroll = cmd;
  }
}

function liveScrollFlush() {
  liveInput.scrollTimer = null;
  const cmd = liveInput.pendingScroll;
  if (!cmd || !liveLooseMayGo()) return; // kept; it goes as soon as it may (pumpLiveLane)
  liveInput.pendingScroll = null;
  postLiveLoose(cmd);
  liveInput.scrollTimer = setTimeout(liveScrollFlush, LIVE_SCROLL_FLUSH_MS);
}

/**
 * Drag: dragstart fires once, dragmove coalesces like scroll (<= 20/s),
 * dragend fires once. All take picture points; the deltas are screen pixels.
 */
function sendLiveDragStart(pt) {
  if (!pt) return;
  noteLiveCursor(pt);
  if (postInput({ type: 'dragstart', x: pt.x, y: pt.y })) liveInput.dragAt = pt;
}

function sendLiveDragMove(pt, deltaX, deltaY) {
  if (!pt) return;
  noteLiveCursor(pt);
  if (liveInput.dragAt) liveInput.dragAt = pt;
  const scale = liveDeltaScale();
  postInput({
    type: 'dragmove', x: pt.x, y: pt.y,
    deltaX: deltaX * scale.x, deltaY: deltaY * scale.y,
  });
}

function mergeLiveDrag(cmd) {
  const p = liveInput.pendingDrag;
  if (p) {
    p.deltaX += cmd.deltaX;
    p.deltaY += cmd.deltaY;
    p.x = cmd.x;
    p.y = cmd.y;
  } else {
    liveInput.pendingDrag = cmd;
  }
}

function liveDragFlush() {
  liveInput.dragTimer = null;
  const cmd = liveInput.pendingDrag;
  if (!cmd) return;
  liveInput.pendingDrag = null;
  queueLiveLane(liveInput.taskId, cmd);
  liveInput.dragTimer = setTimeout(liveDragFlush, LIVE_DRAG_FLUSH_MS);
}

function sendLiveDragEnd(at) {
  // A lift the layout can no longer map still releases at the last known point.
  const pt = at || liveInput.dragAt;
  if (!pt) return;
  noteLiveCursor(pt);
  liveInput.dragAt = null;
  // The lane takes the coalesced move ahead of the dragend itself
  // (laneLiveMerged), so the end always goes out — and in order.
  postInput({ type: 'dragend', x: pt.x, y: pt.y });
}

// --- the cursor and trackpad mode -------------------------------------------
// The computer's own pointer is not in the picture, so in trackpad mode the
// pane draws an arrow where the next click will land.

function liveTrackpad() {
  return liveInput.pad && liveDrivesComputer();
}

/** The picture point a finger gesture acts at: the arrow in trackpad mode,
 *  wherever the finger is, else the point under the finger. A mouse has its
 *  own pointer and always acts under it. */
function liveFingerPoint(clientX, clientY) {
  return liveTrackpad() ? liveCursorPoint() : toPagePoint(clientX, clientY);
}

/** The cursor as it is posted. The stored one keeps its fraction, or slow
 *  finger moves on a zoomed picture would round to nothing. */
function liveCursorPoint() {
  const c = liveInput.cursor;
  return c && { x: Math.round(c.x), y: Math.round(c.y) };
}

/** Remember where a gesture acted. */
function noteLiveCursor(pt) {
  if (!liveInput.on) return;
  const c = liveCursorPoint();
  if (c && c.x === pt.x && c.y === pt.y) return; // the arrow itself, fraction kept
  liveInput.cursor = pt;
  syncLiveCursor();
}

function clearLiveCursor() {
  liveInput.cursor = null;
  liveInput.pendingMove = null;
  syncLiveCursor();
}

/** The cursor in the middle of what is in sight. Without a decoded picture
 *  it waits for the next one (onLiveImgLoad). */
function centreLiveCursor() {
  const vp = liveWatch.viewport;
  if (!vp || !liveWatch.img || !liveWatch.img.naturalWidth) return;
  const v = vp.getBoundingClientRect();
  liveInput.cursor = toPagePoint(v.left + vp.clientWidth / 2, v.top + vp.clientHeight / 2);
}

/** Put the arrow at the cursor, or hide it outside trackpad mode. */
function syncLiveCursor() {
  const vp = liveWatch.viewport;
  if (!vp) return;
  const at = liveTrackpad() && liveInput.cursor && liveMarkLayout(liveInput.cursor);
  let arrow = vp.__liveCursor;
  if (!at) { if (arrow) arrow.hidden = true; return; }
  if (!arrow) {
    arrow = h('span', { class: 'live-cursor', 'aria-hidden': 'true' },
      svgEl('svg', { viewBox: '0 0 22 22' },
        svgEl('path', { d: 'M0 0V18L4.6 14L7.8 21L11 19.6L7.9 12.7H14Z' })));
    vp.__liveCursor = arrow;
    liveMarksLayer(vp).append(arrow);
  }
  arrow.hidden = false;
  arrow.style.left = at.left + 'px';
  arrow.style.top = at.top + 'px';
}

/** While zoomed the picture follows the arrow, as far as its edges allow. */
function followLiveCursor() {
  const vp = liveWatch.viewport;
  const at = liveInput.cursor && liveMarkLayout(liveInput.cursor);
  if (!vp || !at || liveView.s <= LIVE_VIEW_MIN_S) return;
  const pull = (pos, size) => Math.max(LIVE_PAD_EDGE_PX - pos, 0) + Math.min(size - LIVE_PAD_EDGE_PX - pos, 0);
  liveView.tx += pull(at.left * liveView.s + liveView.tx, vp.clientWidth);
  liveView.ty += pull(at.top * liveView.s + liveView.ty, vp.clientHeight);
  clampLiveView();
  applyLiveView();
}

/** Finger travel in screen pixels moves the arrow, inside the picture. */
function steerLiveCursor(dx, dy) {
  if (!liveInput.cursor) centreLiveCursor();
  const c = liveInput.cursor;
  if (!c) return;
  const page = livePageDims();
  const scale = liveDeltaScale();
  liveInput.cursor = {
    x: Math.min(Math.max(c.x + dx * scale.x * LIVE_PAD_GAIN, 0), page.w),
    y: Math.min(Math.max(c.y + dy * scale.y * LIVE_PAD_GAIN, 0), page.h),
  };
  syncLiveCursor();
  followLiveCursor();
}

/** The computer's pointer goes where the arrow is; the newest point wins and
 *  the last one is always sent. */
function sendLiveMove() {
  const pt = liveCursorPoint();
  if (!pt) return;
  postInput({ type: 'move', x: pt.x, y: pt.y });
}

function liveMoveFlush() {
  liveInput.moveTimer = null;
  const cmd = liveInput.pendingMove;
  if (!cmd || !liveLooseMayGo()) return; // kept; it goes as soon as it may (pumpLiveLane)
  liveInput.pendingMove = null;
  postLiveLoose(cmd);
  liveInput.moveTimer = setTimeout(liveMoveFlush, LIVE_MOVE_FLUSH_MS);
}

function setLivePad(on) {
  liveInput.pad = !!on && liveDrivesComputer();
  const b = liveInput.pane && liveInput.pane.querySelector && liveInput.pane.querySelector('.live-pad');
  if (b) b.setAttribute('aria-pressed', liveInput.pad ? 'true' : 'false');
  if (liveInput.pad && !liveInput.cursor) centreLiveCursor();
  syncLiveCursor();
  if (liveInput.pad) followLiveCursor(); // the last point may be out of sight
}

// --- the row of keys and the help panel --------------------------------------

const LIVE_MODIFIERS = {
  mac: [['Cmd', 'Meta'], ['Option', 'Alt'], ['Control', 'Control'], ['Shift', 'Shift']],
  other: [['Ctrl', 'Control'], ['Alt', 'Alt'], ['Win', 'Meta'], ['Shift', 'Shift']],
};

/** Search and Switch app belong to the system and never reach a tab; Find would
 *  open Chrome's own bar, which is not in a tab's picture. */
function liveKeyButtons(kind) {
  const mac = liveOnMac(kind);
  const tab = liveIsTab(kind);
  const main = mac ? 'Meta' : 'Control';
  const keys = [
    // label, key, modifiers, spoken name
    ['Esc', 'Escape'], ['Tab', 'Tab'],
    ['←', 'ArrowLeft', [], 'Left arrow'], ['↑', 'ArrowUp', [], 'Up arrow'],
    ['↓', 'ArrowDown', [], 'Down arrow'], ['→', 'ArrowRight', [], 'Right arrow'],
    ['Copy', 'c', [main]], ['Cut', 'x', [main]], ['Paste', 'v', [main]],
    ['Undo', 'z', [main]], mac ? ['Redo', 'z', ['Meta', 'Shift']] : ['Redo', 'y', ['Control']],
    ['Select all', 'a', [main]], ['Save', 's', [main]],
    ...(tab ? [] : [
      ['Find', 'f', [main]],
      mac ? ['Search', ' ', ['Meta']] : ['Search', 'Meta'],
      ['Switch app', 'Tab', [mac ? 'Meta' : 'Alt']],
    ]),
    ['Del', 'Delete', [], 'Delete'], ['Home', 'Home'], ['End', 'End'],
    ['Page up', 'PageUp'], ['Page down', 'PageDown'],
  ];
  for (let n = 1; n <= 12; n++) keys.push(['F' + n, 'F' + n]);
  return [
    ...LIVE_MODIFIERS[mac ? 'mac' : 'other'].map(([label, name]) => {
      const lock = h('span', { class: 'live-lock' }, notesLockIcon(12, 'currentColor'));
      const b = h('button', {
        class: 'live-nav', type: 'button', onclick: () => toggleLiveSticky(name),
      }, label, lock);
      b.__liveModifier = { name, label, lock };
      return b;
    }),
    h('button', { class: 'live-nav live-clip-open', type: 'button', onclick: openLiveClip }, 'Phone clipboard'),
    ...keys.map(([label, key, modifiers, spoken]) => h('button', {
      class: 'live-nav', type: 'button', 'aria-label': spoken,
      onclick: () => postWithSticky({ type: 'key', key, modifiers: modifiers || [] }),
    }, label)),
  ];
}

/** Off, on for the next key or tap, on until tapped again, off. */
function toggleLiveSticky(name) {
  if (!liveDrivesComputer()) return;
  const now = liveInput.sticky.get(name);
  if (now === 'stay') liveInput.sticky.delete(name);
  else liveInput.sticky.set(name, now ? 'stay' : 'once');
  syncLiveSticky();
}

function syncLiveSticky() {
  const row = liveInput.pane && liveInput.pane.querySelector && liveInput.pane.querySelector('.live-keys');
  if (!row) return;
  for (const b of row.children) {
    if (!b.__liveModifier) continue;
    const { name, label, lock } = b.__liveModifier;
    const now = liveInput.sticky.get(name);
    b.setAttribute('aria-pressed', now ? 'true' : 'false');
    b.setAttribute('aria-label', now === 'stay' ? label + ', stays on' : label);
    lock.hidden = now !== 'stay';
  }
}

/** Take-over ended, or another task or screen is shown: no modifier stays
 *  pressed and no clipboard text stays open. */
function dropLiveHands() {
  liveInput.sticky.clear();
  syncLiveSticky();
  closeLiveClip();
}

/** The command with the switched-on modifiers added; the ones that are on for
 *  one key only go off. */
function withLiveSticky(cmd) {
  const names = liveDrivesComputer() ? [...liveInput.sticky.keys()] : [];
  if (!names.length) return cmd;
  for (const [name, how] of liveInput.sticky) if (how === 'once') liveInput.sticky.delete(name);
  syncLiveSticky();
  return { ...cmd, modifiers: [...new Set([...(cmd.modifiers || []), ...names])] };
}

function postWithSticky(cmd, typed) {
  return postInput(withLiveSticky(cmd), undefined, typed);
}

function liveHelpLines(kind) {
  const names = LIVE_MODIFIERS[liveOnMac(kind) ? 'mac' : 'other'].map(([label]) => label);
  return [
    'Tap: click.',
    'Double tap: double click.',
    ...(liveIsTab(kind)
      ? ['Tap with two fingers: right click.', 'Hold and lift: press and hold.']
      : ['Tap with two fingers, or hold and lift: right click.']),
    'Hold, then move: drag or select text.',
    'Two fingers up or down: scroll.',
    'Pinch: zoom. When zoomed in, one finger moves the picture.',
    'Trackpad: one finger moves the arrow, as on a laptop; tap anywhere to click.',
    names.slice(0, 3).join(', ') + ' and ' + names[3] + ' work on the next key or tap.',
    'Tap ' + names[0] + ', then Shift, then a key: a combination. Tap a key twice to keep it on.',
    'Phone clipboard: paste there what you copied on the phone.',
  ];
}

function setLiveHelp(open) {
  const pane = liveInput.pane;
  const panel = pane && pane.querySelector && pane.querySelector('.live-help');
  if (!panel) return;
  panel.hidden = !(open && liveDrivesComputer());
  pane.querySelector('.live-help-btn').setAttribute('aria-expanded', panel.hidden ? 'false' : 'true');
}

// --- the phone clipboard box --------------------------------------------------
// Text copied on the phone is pasted into a small box and sent from there. The
// box is a child of the pane, so it also shows in native full screen, but not
// of the viewport, whose context menu is off: a long press must offer Paste.

const LIVE_CLIP_MAX = 100000; // characters the server takes in one clipboard command

function liveClipBox() {
  const box = h('div', { class: 'live-clip', role: 'group', 'aria-label': 'Phone clipboard' },
    h('label', { class: 'live-clip-label' }, 'Paste here what you copied on the phone',
      h('textarea', {
        class: 'live-clip-text', rows: '3', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false',
      })),
    h('div', { class: 'live-clip-note', role: 'status' }),
    h('div', { class: 'live-clip-row' },
      h('button', { class: 'live-nav live-clip-send', type: 'button', onclick: sendLiveClip }, 'Paste on the laptop'),
      h('button', { class: 'live-nav', type: 'button', onclick: closeLiveClip }, 'Cancel')));
  box.hidden = true;
  return box;
}

function openLiveClip() {
  if (!liveDrivesComputer()) return;
  const box = liveInput.pane.querySelector('.live-clip');
  const area = box.querySelector('.live-clip-text');
  if (!liveInput.clip) {
    liveInput.clip = { box, area, note: box.querySelector('.live-clip-note'), sending: false };
    liveInput.clip.note.textContent = '';
    box.hidden = false;
    setLiveHelp(false);
  }
  area.focus({ preventScroll: true });
  // A browser may refuse, ask the operator first, or never answer: the box works without it.
  const clip = liveInput.clip;
  try {
    navigator.clipboard.readText().then((text) => {
      if (liveInput.clip === clip && !area.value) area.value = text;
    }).catch(() => {});
  } catch { /* no such function here */ }
}

function closeLiveClip() {
  const clip = liveInput.clip;
  if (!clip) return;
  liveInput.clip = null;
  clip.area.value = '';
  clip.area.blur();
  clip.box.hidden = true;
  if (!liveInput.on) return;
  if (liveInput.kbd) refocusLiveType();
  else liveInput.pane.querySelector('.live-clip-open').focus({ preventScroll: true });
}

/** The box closes only once the server took the text. Modifiers are left out
 *  and stay as they are: this is no key press. */
function sendLiveClip() {
  const clip = liveInput.clip;
  if (!clip || clip.sending) return;
  const say = (line) => { clip.note.textContent = line; };
  const text = clip.area.value;
  if (!text) { say('There is no text to paste yet.'); return; }
  if (text.length > LIVE_CLIP_MAX) {
    say('This text is too long: it has ' + text.length.toLocaleString('en-US') + ' characters, and at most ' +
      LIVE_CLIP_MAX.toLocaleString('en-US') + ' can be sent at once.');
    return;
  }
  const failed = 'The text did not arrive. It is still here, so you can try again.';
  const unsure = 'It may not have arrived. Check the laptop before sending again.'; // a second paste would double it
  clip.sending = true;
  say('Sending…');
  const left = postInput({ type: 'clipboard', text }, (ok, status) => {
    clip.sending = false;
    if (liveInput.clip !== clip) return; // closed in the meantime
    if (ok) closeLiveClip();
    else say(status === LIVE_LATE ? unsure : failed);
  });
  if (!left) { clip.sending = false; say(failed); }
}

/**
 * Displayed → page coordinates. object-fit:contain can letterbox the frame
 * INSIDE the img element (a fullscreen aspect mismatch), so the mapping
 * runs over the painted rect, not the element box — identical to the plain
 * element mapping when the image fills it edge to edge. Coords clamp into
 * the page so a tap in the letterbox lands on the page edge, never a 400.
 */
function livePageDims() {
  // The DISPLAYED frame's own pixel size wins: the painted rect is computed
  // from it, so the tap's page-space coordinates must be in the same space.
  // The status poll's dims lag a frame-size change by up to LIVE_STATUS_MS —
  // using them first mapped taps through a stale size (a 1024x768 report over
  // a 1267x655 frame put every tap ~170px off). They are only the fallback
  // for an image that has not decoded yet.
  const dims = liveWatch.dims.get(liveInput.taskId) || {};
  const img = liveWatch.img;
  return {
    w: (img && img.naturalWidth) || dims.w || 0,
    h: (img && img.naturalHeight) || dims.h || 0,
  };
}

/**
 * The painted rect in VIEWPORT space, computed from layout values — the
 * img's getBoundingClientRect would carry the live view transform, but
 * offsetLeft/offsetTop/offsetWidth/offsetHeight are transform-immune (the
 * .live-viewport is the img's offsetParent, and the viewport itself never
 * transforms, so its own client rect is the stable screen-space anchor).
 * object-fit:contain can still letterbox the frame INSIDE the img element,
 * so the mapping runs over the painted rect, not the element box.
 */
function livePaintedRect() {
  const img = liveWatch.img;
  if (!img) return null;
  const ix = img.offsetLeft, iy = img.offsetTop;
  const iw = img.offsetWidth, ih = img.offsetHeight;
  if (!iw || !ih) return null;
  const nw = img.naturalWidth;
  const nh = img.naturalHeight;
  if (!nw || !nh) return { left: ix, top: iy, width: iw, height: ih };
  const s2 = Math.min(iw / nw, ih / nh); // contain fit
  const pw = nw * s2, ph = nh * s2;
  return {
    left: ix + (iw - pw) / 2,
    top: iy + (ih - ph) / 2,
    width: pw, height: ph,
  };
}

function toPagePoint(clientX, clientY) {
  const r = livePaintedRect();
  const vp = liveWatch.viewport;
  const page = livePageDims();
  if (!r || !vp || !page.w || !page.h) return null;
  // Invert the view transform first: client space → layout (viewport) space.
  const v = vp.getBoundingClientRect();
  const ex = (clientX - v.left - liveView.tx) / liveView.s;
  const ey = (clientY - v.top - liveView.ty) / liveView.s;
  const x = Math.round((ex - r.left) / r.width * page.w);
  const y = Math.round((ey - r.top) / r.height * page.h);
  // Coords clamp into the page so a tap in the letterbox lands on the page
  // edge, never a 400.
  return {
    x: Math.min(Math.max(x, 0), page.w),
    y: Math.min(Math.max(y, 0), page.h),
  };
}

/** Gesture deltas arrive in screen pixels; the page needs page pixels. The
 *  view scale divides in too — at s=1 this is the plain painted-rect ratio. */
function liveDeltaScale() {
  const r = livePaintedRect();
  const page = livePageDims();
  if (!r || !page.w || !page.h) return { x: 1, y: 1 };
  return { x: page.w / (r.width * liveView.s), y: page.h / (r.height * liveView.s) };
}

// --- the local view transform (AI-246 v3) -----------------------------------
// The remote `pinch` command stays in the input contract (bridge and server
// still accept it) but no gesture emits it anymore. `doubletap` is sent when
// the bridge names what it shows; else a double tap owns the local view.

/** Client px → the viewport's coordinate space (its never-transformed box). */
function liveViewPoint(clientX, clientY) {
  const vp = liveWatch.viewport;
  if (!vp) return { x: clientX, y: clientY };
  const v = vp.getBoundingClientRect();
  return { x: clientX - v.left, y: clientY - v.top };
}

/**
 * Clamp tx/ty so the painted image never leaves a container edge showing a
 * gap: when the scaled image covers the axis (pw*s >= cw) the leading edge
 * must stay <= 0 and the trailing edge >= cw; when it is narrower than the
 * container it centers. At s===1 the transform is identity by fiat.
 */
function clampLiveAxis(t, off, len, s, container) {
  if (len * s >= container) {
    const tMin = container - (off + len) * s;
    const tMax = -off * s;
    return Math.min(Math.max(t, tMin), tMax);
  }
  return (container - len * s) / 2 - off * s;
}

function clampLiveView() {
  if (liveView.s <= LIVE_VIEW_MIN_S) {
    liveView.s = LIVE_VIEW_MIN_S;
    liveView.tx = 0;
    liveView.ty = 0;
    return;
  }
  const vp = liveWatch.viewport;
  const r = livePaintedRect();
  if (!vp || !r) { liveView.tx = 0; liveView.ty = 0; return; }
  liveView.tx = clampLiveAxis(liveView.tx, r.left, r.width, liveView.s, vp.clientWidth || 0);
  liveView.ty = clampLiveAxis(liveView.ty, r.top, r.height, liveView.s, vp.clientHeight || 0);
}

let liveViewResizeArmed = false;

/** A window resize invalidates the geometry the clamps were computed
 *  against, so outside take-over the zoom resets. Under take-over it is
 *  mostly the phone keyboard opening or closing: what is on screen keeps its
 *  size, with the last point acted on (if it was in sight) in the middle. The
 *  listener exists only for the zoomed interval. */
function onLiveWindowResize() {
  const keep = liveView.keep;
  const vp = liveWatch.viewport;
  const r = livePaintedRect();
  const page = livePageDims();
  // A native full screen that has already ended is no take-over, even if its event is still to come.
  const held = liveInput.on && (liveInput.fallback ||
    (document.fullscreenElement || document.webkitFullscreenElement) === liveInput.pane);
  if (!held || !keep || !vp || !r || !page.w) { resetLiveView(); return; }
  if (keep.sig === liveGeomSig()) return; // engines also fire resize with nothing changed
  const want = keep.px * page.w / r.width;
  if (want <= LIVE_VIEW_MIN_S) { resetLiveView(); return; }
  const c = liveInput.cursor;
  const seen = keep.seen;
  const mid = c && c.x >= seen.x0 && c.x <= seen.x1 && c.y >= seen.y0 && c.y <= seen.y1 ? c : keep.mid;
  const at = liveMarkLayout(mid);
  liveView.s = Math.min(want, LIVE_VIEW_MAX_S);
  liveView.tx = vp.clientWidth / 2 - at.left * liveView.s;
  liveView.ty = vp.clientHeight / 2 - at.top * liveView.s;
  clampLiveView();
  applyLiveView(want > LIVE_VIEW_MAX_S);
}

/** What onLiveWindowResize restores. A resize that had to limit the scale
 *  keeps the old magnification and middle, so the next one can bring them back. */
function keepLiveView(limited) {
  if (liveView.s <= LIVE_VIEW_MIN_S) { liveView.keep = null; return; }
  const vp = liveWatch.viewport;
  const r = livePaintedRect();
  const page = livePageDims();
  if (!vp || !r || !page.w || !page.h) return;
  const x = (px) => ((px - liveView.tx) / liveView.s - r.left) / r.width * page.w;
  const y = (px) => ((px - liveView.ty) / liveView.s - r.top) / r.height * page.h;
  const seen = { x0: x(0), x1: x(vp.clientWidth), y0: y(0), y1: y(vp.clientHeight) };
  const old = limited && liveView.keep;
  liveView.keep = {
    px: old ? old.px : r.width * liveView.s / page.w,
    mid: old ? old.mid : { x: (seen.x0 + seen.x1) / 2, y: (seen.y0 + seen.y1) / 2 },
    seen, sig: liveGeomSig(),
  };
}

function armLiveViewResize(on) {
  if (on === liveViewResizeArmed) return;
  liveViewResizeArmed = on;
  if (on) window.addEventListener('resize', onLiveWindowResize);
  else window.removeEventListener('resize', onLiveWindowResize);
}

function applyLiveView(limited) {
  const img = liveWatch.img;
  if (img) {
    img.style.transform =
      'translate3d(' + liveView.tx + 'px,' + liveView.ty + 'px,0) scale(' + liveView.s + ')';
  }
  const vp = liveWatch.viewport;
  syncLiveMarksLayer();
  if (vp) {
    if (liveView.s > LIVE_VIEW_MIN_S) vp.classList.add('live-zoomed');
    else vp.classList.remove('live-zoomed');
  }
  armLiveViewResize(liveView.s > LIVE_VIEW_MIN_S);
  keepLiveView(limited);
}

function resetLiveView() {
  liveView.s = LIVE_VIEW_MIN_S;
  liveView.tx = 0;
  liveView.ty = 0;
  applyLiveView();
}

/**
 * Scale to `sNew` anchored at viewport-space point (fx,fy): the content
 * under the anchor stays under it across the scale change
 * (tx' = f - (f - tx) * s'/s — the spec's focal-anchor formula).
 */
function liveZoomAt(fx, fy, sNew) {
  const s0 = liveView.s;
  const s1 = Math.min(Math.max(sNew, LIVE_VIEW_MIN_S), LIVE_VIEW_MAX_S);
  if (s1 === s0) return;
  liveView.tx = fx - (fx - liveView.tx) * s1 / s0;
  liveView.ty = fy - (fy - liveView.ty) * s1 / s0;
  liveView.s = s1;
  clampLiveView();
  applyLiveView();
}

/** Double-tap (touch pairing or native dblclick) where it is not sent as a
 *  double click (liveDrivesComputer): 1x → zoom on the tapped
 *  point, zoomed → back to 1x. Local view only — nothing reaches the page. */
function toggleLiveZoom(clientX, clientY) {
  if (liveView.s > LIVE_VIEW_MIN_S) {
    resetLiveView();
    return;
  }
  const f = liveViewPoint(clientX, clientY);
  liveZoomAt(f.x, f.y, LIVE_DBLTAP_ZOOM);
}

/** The status route's dims double as the frame's natural-size signal: a
 *  change means the remote page navigated or resized, so a saved view no
 *  longer maps onto the new frame — drop it. */
function noteLiveDims(taskId, w, h) {
  const prev = liveWatch.dims.get(taskId);
  liveWatch.dims.set(taskId, { w, h });
  if (taskId === liveView.taskId && prev && (prev.w !== w || prev.h !== h)) {
    resetLiveView();
  }
}

function cancelLivePendingTap() {
  const p = liveInput.pendingTap;
  if (!p) return null;
  clearTimeout(p.timer);
  liveInput.pendingTap = null;
  return p;
}

/** The waiting tap leaves now: its window closed, or something else follows it. */
function sendLivePendingTap() {
  const p = cancelLivePendingTap();
  if (p) sendLiveTap(p);
}

function sendLiveTap(p) {
  // The layout moved under the queued point. A pane taken off the page has no
  // layout to compare (mountLivePane).
  const gone = liveWatch.viewport && liveWatch.viewport.isConnected === false;
  if ((!gone && p.sig !== liveGeomSig()) || liveResizeSettling()) return;
  if (postInput(p.cmd)) showLiveMark(p.mark, false);
}

/** A tap that a pinch or a two-finger tap cancelled gives back the modifiers it took. */
function returnLiveSticky(p) {
  if (!p || !p.once.length) return;
  for (const name of p.once) if (!liveInput.sticky.has(name)) liveInput.sticky.set(name, 'once');
  syncLiveSticky();
}

/**
 * A tap does not POST immediately — it waits out the ~280ms double-tap
 * window first. The delay is the disambiguation price: without it the first
 * half of a zoom double-tap would already be a remote tap — a stray click
 * on whatever sits under the finger (a Pay button, a CAPTCHA checkbox).
 * Single taps still land, just delayed, or at once when another command or a
 * tap elsewhere follows. The send rides postInput, so the fullscreen gate still
 * applies at fire time. Under liveDrivesComputer the pair is a real double click
 * at the first tap's point. `pt` is the picture point the tap acts at. The
 * modifiers are the ones on when the finger lifts.
 */
function queueLiveTap(clientX, clientY, pt) {
  const now = Date.now();
  if (liveResizeSettling(now)) return; // layout is mid-reflow: the point is unreliable
  const pending = liveInput.pendingTap;
  if (pending && now - pending.at <= LIVE_DBLTAP_MS &&
      Math.hypot(clientX - pending.cx, clientY - pending.cy) <= LIVE_DBLTAP_PX) {
    // Second tap inside the window = a double-tap: cancel the first tap's
    // delayed send. It leaves as one double click, or toggles the LOCAL zoom
    // and the page sees neither tap.
    cancelLivePendingTap();
    if (liveDrivesComputer()) {
      sendLiveTap({ ...pending, cmd: { ...pending.cmd, type: 'doubletap' } });
      return;
    }
    liveInput.dblTapAt = now; // dedupe a browser-synthesized dblclick
    toggleLiveZoom(clientX, clientY);
    return;
  }
  sendLivePendingTap(); // too far apart or too late for a pair
  if (!pt) return;
  noteLiveCursor(pt);
  const once = [...liveInput.sticky].filter(([, how]) => how === 'once').map(([name]) => name);
  liveInput.pendingTap = {
    at: now, cx: clientX, cy: clientY, once,
    cmd: withLiveSticky({ type: 'tap', x: pt.x, y: pt.y }),
    // The marker position is derived NOW, from the same geometry that produced
    // pt, so it shows exactly what the POST carries even if the layout shifts
    // during the double-tap delay.
    mark: liveMarkLayout(pt), sig: liveGeomSig(),
    timer: setTimeout(sendLivePendingTap, LIVE_DBLTAP_MS),
  };
}

/** A right click or a held press. The marker comes from the SAME page point that
 *  is POSTed, and only when the POST will leave — a gated one never shows it. */
function sendLivePress(cmd, at) {
  if (!postWithSticky(cmd)) return false;
  showLiveMark(at, true);
  return true;
}

/** A right click. `sig` is the layout the point was taken in. */
function sendLiveRightClick(pt, sig) {
  return sendLiveHeld({ type: 'rightclick' }, pt, sig);
}

/** Hold and lift: a right click on a whole computer; in a browser tab the left
 *  button held that long, which "press and hold" checks ask for. */
function sendLiveLongPress(pt, durationMs, sig) {
  if (liveDrivesComputer() && !liveIsTab(liveComputer())) return sendLiveRightClick(pt, sig);
  return sendLiveHeld({ type: 'longpress', durationMs: Math.max(durationMs, 1) }, pt, sig);
}

function sendLiveHeld(cmd, pt, sig) {
  if (!pt || liveResizeSettling() || sig !== liveGeomSig()) return false;
  noteLiveCursor(pt);
  return sendLivePress({ ...cmd, x: pt.x, y: pt.y }, liveMarkLayout(pt));
}

function liveTouchDist(a, b) {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}
function liveTouchMid(a, b) {
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
}

/** The fingers that went down on the picture: a thumb on the row of keys or
 *  beside the picture is not part of a gesture. The listeners sit on the img, a
 *  leaf, so the event's target is the img itself. */
function liveFingers(e) {
  return e.targetTouches || e.touches || [];
}

/** After the picture element was replaced, fingers still down on the old one keep
 *  sending events there; they belong to no gesture on the new one. */
function liveOldPicture(e) {
  return !!e.target && !!liveWatch.img && e.target !== liveWatch.img;
}

/** `tap`: a quick lift may still make it a right click. `held`: a tap that was
 *  waiting when the fingers landed; a scroll sends it, all else cancels it. */
function beginLivePinch(ts, tap, held) {
  const mid = liveTouchMid(ts[0], ts[1]);
  liveInput.sig = liveGeomSig();
  liveInput.pinch = {
    mode: liveInput.on ? null : 'zoom', // null: not decided yet
    dist0: liveTouchDist(ts[0], ts[1]) || 1,
    s0: liveView.s,
    mid: liveViewPoint(mid.x, mid.y),
    from: [ts[0], ts[1]].map((t) => ({ clientX: t.clientX, clientY: t.clientY })),
    x0: mid.x, y0: mid.y, lastX: mid.x, lastY: mid.y,
    at: liveInput.on ? liveFingerPoint(mid.x, mid.y) : null, // where a scroll or right click acts
    tap, held, t0: Date.now(), sig: liveInput.sig,
  };
}

/** Zoom, scroll, or null for not yet. Zoom needs a change of distance clearly
 *  larger than the travel of the middle: 3 times, or 1.5 times once it is past
 *  LIVE_PINCH_SURE_PX. The gap between the two is a pinch with one finger still,
 *  which starts exactly like a scroll whose second finger lags behind. */
function decideLivePinch(spread, travel) {
  if (spread > LIVE_PINCH_MIN_PX && spread > 3 * travel) return 'zoom';
  if (spread > LIVE_PINCH_SURE_PX && spread > 1.5 * travel) return 'zoom';
  if (travel > LIVE_TAP_MAX_PX && spread <= 1.5 * travel) return 'scroll';
  return null;
}

/**
 * One finger: a sub-10px press under 300 ms is a tap (held ~280ms against a
 * possible double-tap), a 400ms hold arms drag mode so the following movement
 * drags at any zoom, and a no-movement hold past 600 ms posts a longpress at
 * LIFT (movement after the hold is a drag, never a longpress). Crossing 10px
 * without the hold moves the arrow in trackpad mode, else pans the picture
 * while zoomed, else scrolls remotely (take-over only).
 * Two fingers: in take-over a change of distance zooms the local view and a
 * parallel move scrolls the page (decideLivePinch); a two-finger tap is
 * a right click (liveDrivesComputer). In watch-only they always zoom and pan the
 * local view.
 *
 * preventDefault discipline: two-finger gestures are always ours — always
 * prevented (pan-x/pan-y leaves pinch to us and the browser must not
 * page-zoom the PWA). Single-finger gestures are prevented only in
 * take-over: watch-only at 1x is the browser's conversation scroll, and
 * zoomed watch-only is already ours via the live-zoomed touch-action:none.
 */
function onLiveTouchStart(e) {
  if (liveOldPicture(e)) return;
  const ts = liveFingers(e);
  if (ts.length >= 2) {
    e.preventDefault();
    if (ts.length > 2 && liveInput.pinch) { liveInput.pinch.tap = false; return; } // a third finger changes nothing
    const first = liveInput.touch;
    if (first) {
      clearTimeout(first.longTimer);
      clearTimeout(first.dragTimer);
      removeLiveMark(first.armMark);
    }
    liveInput.touch = null;
    abandonLiveDrag();
    // A tap still waiting out its double-tap window must not fire under a
    // pinch: the gesture keeps it until it is decided.
    const held = cancelLivePendingTap();
    // A second finger brushing the glass during a move, or landing beside a
    // resting thumb, is no right click.
    const together = first ? Date.now() - first.t0 <= LIVE_TWO_TAP_MS && first.far <= LIVE_TWO_TAP_PX
      : !e.changedTouches || e.changedTouches.length >= 2;
    beginLivePinch(ts, together, held);
    return;
  }
  if (liveInput.pinch) { e.preventDefault(); return; } // pinch winding down: ignore the leftover finger
  const t = ts[0];
  if (!t) return;
  if (liveInput.on) e.preventDefault();
  liveInput.sig = liveGeomSig();
  liveInput.touch = {
    x0: t.clientX, y0: t.clientY, lastX: t.clientX, lastY: t.clientY,
    t0: Date.now(), far: 0, moved: false, panning: false, scrolling: false, dragging: false, dragArmed: false,
    browser: false, longReady: false, armMark: null, sig: liveGeomSig(),
    // The longpress is remote input — it only arms in take-over. The timer
    // only READIES the longpress (wp-fix-lp defect 3): it posts on lift, so a
    // finger that holds past 600ms and then drags never emits a spurious one.
    longTimer: liveInput.on ? setTimeout(onLiveLongPress, LIVE_LONGPRESS_MS) : null,
    // Drag arms after a shorter hold than longpress; movement after arm = drag.
    dragTimer: liveInput.on ? setTimeout(() => {
      const g = liveInput.touch;
      if (g && !g.moved) {
        g.dragArmed = true;
        // Short haptic where available
        if (navigator.vibrate) navigator.vibrate(15);
        // Visible marker where the drag would start — kept on the gesture so the lift path
        // can remove the same element (a real DOM children-clear was dead code).
        const pt = liveFingerPoint(g.x0, g.y0);
        if (pt) {
          const at = liveMarkLayout(pt);
          g.armMark = showLiveMark(at, false); // uses live-mark (not long) for drag arm
        }
      }
    }, LIVE_DRAG_ARM_MS) : null,
  };
}

function onLiveTouchMove(e) {
  if (liveOldPicture(e)) return;
  const ts = liveFingers(e);
  const p = liveInput.pinch;
  if (p) {
    if (ts.length < 2) return;
    e.preventDefault();
    const mid = liveTouchMid(ts[0], ts[1]);
    const f = liveViewPoint(mid.x, mid.y);
    const d = liveTouchDist(ts[0], ts[1]);
    if (!p.mode) {
      const spread = Math.abs(d - p.dist0);
      if (spread >= LIVE_TWO_TAP_PX || p.from.some((t, i) => liveTouchDist(t, ts[i]) > LIVE_TWO_TAP_PX)) p.tap = false;
      p.mode = decideLivePinch(spread, Math.hypot(mid.x - p.x0, mid.y - p.y0));
      if (!p.mode) return;
      if (p.mode === 'zoom') {
        // The pinch starts from here, so the decision itself moves nothing.
        p.dist0 = d || 1;
        p.mid = f;
        return;
      }
      if (p.held) sendLiveTap(p.held);
      p.held = null;
    }
    if (p.mode === 'scroll') {
      // Fingers up = the page scrolls down; the first send carries the travel so far.
      sendLiveScroll(p.at, p.lastX - mid.x, p.lastY - mid.y);
      p.lastX = mid.x;
      p.lastY = mid.y;
      return;
    }
    const s1 = Math.min(Math.max(p.s0 * d / p.dist0, LIVE_VIEW_MIN_S), LIVE_VIEW_MAX_S);
    // One update covers both two-finger gestures: the distance ratio zooms
    // (focal-anchored on the CURRENT midpoint), and the midpoint's own drift
    // is the two-finger drag — the content point under the last midpoint
    // lands under this one at the new scale. Pure drift reduces to a pan.
    liveView.tx = f.x - (p.mid.x - liveView.tx) * s1 / liveView.s;
    liveView.ty = f.y - (p.mid.y - liveView.ty) * s1 / liveView.s;
    liveView.s = s1;
    p.mid = f;
    clampLiveView();
    applyLiveView();
    return;
  }
  const g = liveInput.touch;
  if (!g || ts.length !== 1) return;
  const t = ts[0];
  const dx = t.clientX - g.x0;
  const dy = t.clientY - g.y0;
  if (!g.moved) {
    g.far = Math.max(g.far, Math.hypot(dx, dy));
    if (g.far <= LIVE_TAP_MAX_PX) return;
    g.moved = true;
    if (g.longTimer) clearTimeout(g.longTimer);
    if (g.dragTimer) clearTimeout(g.dragTimer);
    if (g.dragArmed) { // only ever armed in take-over
      g.dragging = true;
      e.preventDefault();
      // Arm was already set — start dragging from the original press point
      sendLiveDragStart(liveFingerPoint(g.x0, g.y0));
      // Then send the first dragmove with accumulated displacement
      dragLiveFinger(t, dx, dy);
    } else if (liveTrackpad()) {
      g.steering = true;
      e.preventDefault();
      steerLiveCursor(dx, dy);
      sendLiveMove();
    } else if (liveView.s > LIVE_VIEW_MIN_S) {
      g.panning = true;
      if (liveInput.on) e.preventDefault();
      // carry the accumulated sub-threshold travel, same as the scroll path
      liveView.tx += dx;
      liveView.ty += dy;
      clampLiveView();
      applyLiveView();
    } else if (liveInput.on) {
      g.scrolling = true;
      e.preventDefault();
      // The whole gesture scrolls where it started, or the pointer would
      // wander onto another part of the screen.
      g.at = toPagePoint(g.x0, g.y0);
      // Finger up = content up = the page scrolling down — the send carries
      // the accumulated displacement, not just this move's slice.
      sendLiveScroll(g.at, -dx, -dy);
    } else {
      // Watch-only at 1x: the browser's conversation scroll — never ours.
      g.browser = true;
      return;
    }
  } else if (g.panning) {
    if (liveInput.on) e.preventDefault();
    liveView.tx += t.clientX - g.lastX;
    liveView.ty += t.clientY - g.lastY;
    clampLiveView();
    applyLiveView();
  } else if (g.scrolling) {
    e.preventDefault();
    sendLiveScroll(g.at, g.lastX - t.clientX, g.lastY - t.clientY);
  } else if (g.steering) {
    e.preventDefault();
    steerLiveCursor(t.clientX - g.lastX, t.clientY - g.lastY);
    sendLiveMove();
  } else if (g.dragging) {
    e.preventDefault();
    dragLiveFinger(t, t.clientX - g.lastX, t.clientY - g.lastY);
  } else {
    return; // g.browser — the browser owns this drag; do not preventDefault
  }
  g.lastX = t.clientX;
  g.lastY = t.clientY;
}

/** One step of a drag: under the finger, or with the arrow in trackpad mode. */
function dragLiveFinger(t, dx, dy) {
  const gain = liveTrackpad() ? LIVE_PAD_GAIN : 1;
  if (liveTrackpad()) steerLiveCursor(dx, dy);
  sendLiveDragMove(liveFingerPoint(t.clientX, t.clientY), dx * gain, dy * gain);
}

function onLiveTouchEnd(e) {
  if (liveOldPicture(e)) return;
  const ts = liveFingers(e);
  const p = liveInput.pinch;
  if (p) {
    if (ts.length >= 2) {
      if (liveInput.on) beginLivePinch(ts, false, p.held); // one of three lifted: the pair left starts afresh
      return;
    }
    e.preventDefault();
    liveInput.pinch = null;
    returnLiveSticky(p.held);
    refocusLiveType();
    const heldMs = Date.now() - p.t0;
    if (p.tap && !p.mode && heldMs < LIVE_TAP_MAX_MS && liveDrivesComputer()) {
      sendLiveRightClick(p.at, p.sig);
    }
    return;
  }
  const g = liveInput.touch;
  if (!g) return;
  if (g.longTimer) clearTimeout(g.longTimer);
  if (g.dragTimer) clearTimeout(g.dragTimer);
  if (liveInput.on) e.preventDefault();
  refocusLiveType();
  if (g.dragging) {
    sendLiveDragEnd(liveFingerPoint(g.lastX, g.lastY));
    liveInput.touch = null;
    return;
  }
  if (g.moved) {
    liveInput.touch = null;
    return;
  }
  if (g.longReady) {
    // The finger held >= LIVE_LONGPRESS_MS without moving: the longpress posts
    // NOW, at lift (wp-fix-lp defect 3) — same geometry guards as before, the
    // filled longpress marker replacing the drag-arm mark.
    if (sendLiveLongPress(liveFingerPoint(g.x0, g.y0), Date.now() - g.t0, g.sig)) removeLiveMark(g.armMark);
    liveInput.touch = null;
    return;
  }
  if (Date.now() - g.t0 >= LIVE_TAP_MAX_MS) {
    liveInput.touch = null;
    return;
  }
  if (liveResizeSettling() || g.sig !== liveGeomSig()) {
    liveInput.touch = null;
    return;
  }
  const t = (e.changedTouches && e.changedTouches[0]) || { clientX: g.lastX, clientY: g.lastY };
  queueLiveTap(t.clientX, t.clientY, liveFingerPoint(t.clientX, t.clientY));
  liveInput.touch = null;
}

function onLiveTouchCancel(e) {
  if (e && liveOldPicture(e)) return;
  if (liveInput.pinch) returnLiveSticky(liveInput.pinch.held);
  if (liveInput.touch) {
    clearTimeout(liveInput.touch.longTimer);
    clearTimeout(liveInput.touch.dragTimer);
  }
  liveInput.touch = null;
  liveInput.pinch = null;
  abandonLiveDrag();
}

/**
 * The 600ms timer marks the gesture longpress-READY — nothing posts while the
 * finger is down (wp-fix-lp defect 3). A longpress is sent only when the
 * finger lifts without having moved (onLiveTouchEnd); moving after the hold
 * is a drag, exactly as after the 400ms arm.
 */
function onLiveLongPress() {
  const g = liveInput.touch;
  if (!g || g.moved) return;
  g.longReady = true;
}

// --- viewport-change guard + tap marker -------------------------------------

/** Layout signature: window + viewport box. A gesture or queued tap whose
 *  signature changed between press and send lived through a layout change
 *  the resize event has not reported yet (it can lag the reflow, or never
 *  arrive when the OS drops the touch sequence) — it is void either way. */
function liveGeomSig() {
  const vp = liveWatch.viewport;
  return (typeof window !== 'undefined' ? window.innerWidth + 'x' + window.innerHeight : '') +
    '/' + (vp ? vp.clientWidth + 'x' + vp.clientHeight : '');
}

/** True while a resize/rotation is still settling (layout mid-reflow). */
function liveResizeSettling(now) {
  return !!liveInput.resizeAt && (now || Date.now()) - liveInput.resizeAt < LIVE_RESIZE_QUIET_MS;
}

/** Android may open the phone keyboard over the window: only the visual
 *  viewport shrinks, and the row of keys and the lower part of the picture
 *  would sit behind it. In take-over the pane is padded by what is covered.
 *  Where the window itself shrinks both numbers stay 0, and a page the browser
 *  has magnified is no keyboard. True when the inset changed. */
function syncLiveKeyboardInset() {
  const pane = liveInput.pane;
  if (!pane || !pane.style || !pane.style.setProperty) return false;
  const vv = liveInput.on && window.visualViewport;
  let top = 0, bottom = 0;
  if (vv && vv.scale < 1.01) {
    top = Math.max(0, Math.round(vv.offsetTop));
    bottom = Math.max(0, Math.round(window.innerHeight - vv.offsetTop - vv.height));
  }
  const inset = top + '/' + bottom;
  if (inset === (pane.__liveInset || '0/0')) return false;
  pane.__liveInset = inset;
  pane.style.setProperty('--live-inset-top', top + 'px');
  pane.style.setProperty('--live-inset-bottom', bottom + 'px');
  return true;
}

/** The inset resizes the picture without a window resize event, so a zoomed
 *  view is restored here the way that event would do it. */
function followLiveKeyboard() {
  if (!syncLiveKeyboardInset()) return false;
  if (liveInput.on && liveView.s > LIVE_VIEW_MIN_S) onLiveWindowResize();
  return true;
}

/** A resize / orientationchange / visualViewport resize voids every gesture
 *  in flight and any tap waiting out its double-tap window: the coordinates
 *  they were taken in no longer map. Taps in the next LIVE_RESIZE_QUIET_MS
 *  are ignored too (queueLiveTap / touchend / longpress check the stamp). */
function onLiveViewportChange() {
  followLiveKeyboard(); // first: the rest reads the layout it leaves
  // Only a REAL layout change counts: engines fire resize with unchanged
  // geometry (and may defer the event past the reflow) — liveInput.sig is
  // the geometry the last gesture/event already saw.
  syncLiveCursor(); // the picture is painted at another size now
  const sig = liveGeomSig();
  if (sig === liveInput.sig) return;
  liveInput.sig = sig;
  liveInput.resizeAt = Date.now();
  abandonLiveDrag();
  if (liveInput.touch) {
    clearTimeout(liveInput.touch.longTimer);
    clearTimeout(liveInput.touch.dragTimer);
  }
  liveInput.touch = null;
  liveInput.pinch = null;
  liveInput.mouse = null;
  cancelLivePendingTap();
}

let liveViewportGuardArmed = false;
function armLiveViewportGuard() {
  if (liveViewportGuardArmed || typeof window === 'undefined' || !window.addEventListener) return;
  liveViewportGuardArmed = true;
  window.addEventListener('resize', onLiveViewportChange);
  window.addEventListener('orientationchange', onLiveViewportChange);
  if (window.visualViewport && window.visualViewport.addEventListener) {
    window.visualViewport.addEventListener('resize', onLiveViewportChange);
    // Panning moves the offset without a resize.
    window.visualViewport.addEventListener('scroll', () => { if (followLiveKeyboard()) onLiveViewportChange(); });
  }
}

/** The marker layer rides the img's exact view transform (same layout space,
 *  same translate/scale), so a marker stays glued to the page point it
 *  targets even if the operator zooms/pans while it fades. --live-s lets the
 *  CSS keep the ring a constant on-screen size under the scale. */
function syncLiveMarksLayer() {
  const vp = liveWatch.viewport;
  const layer = vp && vp.__liveMarks;
  if (!layer || !layer.style) return;
  layer.style.transform =
    'translate3d(' + liveView.tx + 'px,' + liveView.ty + 'px,0) scale(' + liveView.s + ')';
  if (layer.style.setProperty) layer.style.setProperty('--live-s', String(liveView.s));
}

/** Page point → layout (viewport) space: the inverse of toPagePoint's
 *  painted-rect step, so the marker sits where the POSTed point maps. */
function liveMarkLayout(pt) {
  const r = livePaintedRect();
  const page = livePageDims();
  if (!r || !page.w || !page.h) return null;
  return { left: r.left + pt.x / page.w * r.width, top: r.top + pt.y / page.h * r.height };
}

function liveMarksLayer(vp) {
  if (!vp.__liveMarks) {
    vp.__liveMarks = h('div', { class: 'live-marks', 'aria-hidden': 'true' });
    vp.append(vp.__liveMarks);
    syncLiveMarksLayer();
  }
  return vp.__liveMarks;
}

function showLiveMark(at, long) {
  try {
    const vp = liveWatch.viewport;
    if (!vp || !at) return null;
    const layer = liveMarksLayer(vp);
    const mark = h('span', { class: long ? 'live-mark live-mark-long' : 'live-mark' });
    mark.style.left = at.left + 'px';
    mark.style.top = at.top + 'px';
    layer.append(mark);
    setTimeout(() => { if (mark.remove) mark.remove(); }, LIVE_MARK_MS);
    return mark; // callers that must remove THIS mark later keep the reference
  } catch { /* cosmetic — never let the marker break input */ }
  return null;
}

/** Remove a specific mark element through the DOM — works on a real
 *  HTMLCollection-backed parent and on the test mock (wp-fix-lp defect 5:
 *  `Array.isArray(layer.children)` is false on a real DOM, so the old
 *  children-clear was dead code and the arm marker never cleared). */
function removeLiveMark(mark) {
  if (!mark) return;
  try {
    if (mark.remove) mark.remove();
    else if (mark.parentNode) mark.parentNode.removeChild(mark);
  } catch { /* already gone or mock without remove — cosmetic only */ }
}

/** Keyboard opt-in: on focuses the type field (raises the soft keyboard), off
 *  blurs it and stops the re-focus after gestures. */
function setLiveKeyboard(on) {
  if (!liveInput.on) return;
  liveInput.kbd = !!on;
  const field = liveInput.typeInput;
  if (field) {
    try {
      if (liveInput.kbd) field.focus({ preventScroll: true });
      else field.blur();
    } catch { /* unfocusable */ }
  }
  syncLiveKbdButton();
}

function syncLiveKbdButton() {
  const b = liveInput.pane && liveInput.pane.querySelector && liveInput.pane.querySelector('.live-kbd');
  if (b && b.setAttribute) b.setAttribute('aria-pressed', liveInput.kbd ? 'true' : 'false');
}

/** While the Keyboard toggle is ON the soft keyboard drops when focus jumps
 *  to the frame; re-raise it after each completed gesture so typing keeps
 *  working. With the toggle off this never focuses anything, nor while the
 *  clipboard box is open: the operator is typing there. */
function refocusLiveType() {
  const field = liveInput.typeInput;
  if (field && liveInput.on && liveInput.kbd && !liveInput.clip) {
    try { field.focus({ preventScroll: true }); } catch { /* unfocusable */ }
  }
}

/** Mouse mirrors touch where it makes sense on a desktop: click under 10px
 *  is a (delayed) tap, a drag on a take-over frame at 1x is a REAL page drag
 *  immediately (no hold — wp-fix-lp defect 4; the wheel owns scrolling),
 *  a drag while zoomed pans the local view, wheel scrolls, ctrl/cmd+wheel
 *  zooms locally, double-click toggles the local zoom; under liveDrivesComputer
 *  the double-click and the right button are sent. No arm timer exists
 *  for the mouse, so mouseup/detach can never leak one. */
function onLiveMouseDown(e) {
  if (!liveInput.on && liveView.s <= LIVE_VIEW_MIN_S) return;
  e.preventDefault();
  if (e.button === 2 && liveDrivesComputer()) {
    if (!liveInput.mouse) sendLiveRightClick(toPagePoint(e.clientX, e.clientY), liveGeomSig());
    return;
  }
  liveInput.mouse = {
    x0: e.clientX, y0: e.clientY, lastX: e.clientX, lastY: e.clientY,
    moved: false, panning: false, dragging: false,
  };
}

/** The right button is sent (liveDrivesComputer): no browser menu over the picture. */
function onLiveContextMenu(e) {
  if (liveDrivesComputer()) e.preventDefault();
}

function onLiveMouseMove(e) {
  const g = liveInput.mouse;
  if (!g) return;
  if (!e.buttons) {
    // Released off-frame — no mouseup lands on the element. If a drag was in
    // flight the remote button is still down: end it at the last known point
    // instead of dropping the gesture silently (wp-fix-lp defect 4).
    if (g.dragging) sendLiveDragEnd(toPagePoint(g.lastX, g.lastY));
    liveInput.mouse = null;
    return;
  }
  const dx = e.clientX - g.x0;
  const dy = e.clientY - g.y0;
  if (!g.moved) {
    if (Math.hypot(dx, dy) <= LIVE_TAP_MAX_PX) {
      g.lastX = e.clientX;
      g.lastY = e.clientY;
      return;
    }
    g.moved = true;
    if (liveView.s > LIVE_VIEW_MIN_S) {
      g.panning = true;
      liveView.tx += dx;
      liveView.ty += dy;
      clampLiveView();
      applyLiveView();
    } else if (liveInput.on) {
      // Immediate real drag from the press point — never a remote scroll.
      g.dragging = true;
      sendLiveDragStart(toPagePoint(g.x0, g.y0));
      sendLiveDragMove(toPagePoint(e.clientX, e.clientY), dx, dy);
    }
  } else if (g.panning) {
    liveView.tx += e.clientX - g.lastX;
    liveView.ty += e.clientY - g.lastY;
    clampLiveView();
    applyLiveView();
  } else if (g.dragging) {
    sendLiveDragMove(toPagePoint(e.clientX, e.clientY), e.clientX - g.lastX, e.clientY - g.lastY);
  }
  g.lastX = e.clientX;
  g.lastY = e.clientY;
}

function onLiveMouseUp(e) {
  if (e.button === 2 && liveDrivesComputer()) return; // sent when it went down
  const g = liveInput.mouse;
  liveInput.mouse = null;
  if (!g) return;
  if (liveInput.on) e.preventDefault();
  refocusLiveType();
  if (g.dragging) {
    sendLiveDragEnd(toPagePoint(e.clientX, e.clientY));
    return;
  }
  if (g.moved) return;
  if (Math.hypot(e.clientX - g.x0, e.clientY - g.y0) > LIVE_TAP_MAX_PX) return;
  queueLiveTap(e.clientX, e.clientY, toPagePoint(e.clientX, e.clientY));
}

function onLiveWheel(e) {
  // ctrl/cmd+wheel — the browser's own pinch-zoom gesture, which is how
  // desktop trackpads report pinch — is a LOCAL view zoom at the cursor.
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
    const f = liveViewPoint(e.clientX, e.clientY);
    liveZoomAt(f.x, f.y, liveView.s * Math.exp(-e.deltaY * unit * 0.002));
    return;
  }
  if (!liveInput.on) return;
  e.preventDefault();
  // deltaMode: 0 pixels, 1 lines (~33px), 2 pages — normalize to pixels.
  const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
  sendLiveScroll(toPagePoint(e.clientX, e.clientY), e.deltaX * unit, e.deltaY * unit);
}

/** Native dblclick = the desktop double-tap: local zoom toggle. A dblclick
 *  synthesized from a touch pair we already toggled on is dropped via the
 *  dblTapAt window so the same gesture never double-toggles. Under
 *  liveDrivesComputer the two clicks have already been sent (queueLiveTap). */
function onLiveDblClick(e) {
  e.preventDefault();
  if (liveDrivesComputer()) return;
  if (Date.now() - liveInput.dblTapAt <= LIVE_DBLTAP_MS * 2) return;
  cancelLivePendingTap();
  liveInput.dblTapAt = Date.now();
  toggleLiveZoom(e.clientX, e.clientY);
}

/** Split into what one Backspace deletes: a family emoji whole, but a letter with
 *  its combining marks mark by mark (Hindi, Kannada), as Chrome does. */
const liveSegmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter() : null;
function liveDeleteUnits(text) {
  if (!liveSegmenter) return [...text];
  return Array.from(liveSegmenter.segment(text), (s) => s.segment)
    .flatMap((c) => (/^\p{L}[\p{L}\p{M}\u200c\u200d]*$/u.test(c) ? [...c] : [c]));
}

/** Code units at the start of `was` that stay in `now`, never cutting one of liveDeleteUnits. */
function liveKeptLength(was, now) {
  if (now.startsWith(was)) return was.length; // only added to
  const a = liveDeleteUnits(was);
  const b = liveDeleteUnits(now);
  let kept = 0;
  for (let i = 0; i < a.length && a[i] === b[i]; i++) kept += a[i].length;
  return kept;
}

/** Only where the phone keyboard holds no word: it would put the whole word it is
 *  composing into the emptied field again. */
function dropLiveTyped() {
  if (liveInput.typeInput) liveInput.typeInput.value = '';
  liveInput.typeValue = '';
  liveInput.typeFrom = 0;
  liveInput.typeRuns = [];
  liveInput.composing = false; // a replaced field never says that its word ended
}

/** The field must not grow for ever. Between words, so that no word the keyboard
 *  may still correct is lost. */
function trimLiveTyped() {
  const text = liveInput.typeValue;
  if (text.length > LIVE_TYPED_MAX && /\s$/.test(text) && !liveInput.composing) dropLiveTyped();
}

/** The remote caret may no longer be behind the typed text, so a later correction
 *  must not delete there. The text stays in the field (dropLiveTyped says why).
 *  Returns the sends it left in. */
function stopLiveCorrections() {
  liveInput.typeFrom = liveInput.typeValue.length;
  return [...new Set(liveInput.typeRuns)].filter(Boolean);
}

/** What became of a POST, for the text in the type field. After a loss the field
 *  and the computer differ, so nothing before this point is corrected any more. */
function noteLiveTyped(entry, ok) {
  if (ok) {
    for (const run of entry.past || []) run.past = true;
    return;
  }
  for (const run of entry.runs || []) run.lost = true;
  if (['type', 'key'].includes(entry.cmd.type) && entry.task === liveInput.taskId) {
    liveInput.typeFrom = liveInput.typeValue.length;
  }
}

/** The end of `text` that a keyboard adds behind a word it has just corrected. */
function liveWordBreak(text) {
  return text.length - text.search(/[\s.,!?;:]*$/);
}

/** Where typeFrom lies in `now`, after a rewrite of the text before it. That
 *  text may have become longer or shorter, and only what follows it is new. */
function liveFixedEnd(was, now, kept) {
  const from = liveInput.typeFrom;
  const most = Math.min(was.length, now.length) - kept;
  let same = 0; // unchanged at the end
  while (same < most && was[was.length - 1 - same] === now[now.length - 1 - same]) same++;
  if (same && was.length - same <= from) return now.length - (was.length - from);
  // The rewrite reaches the point: what was typed after it is still at the end,
  // before the space or full stop that came with the correction.
  const after = was.slice(from);
  const word = after.length - liveWordBreak(after);
  const breaks = liveWordBreak(now);
  const end = now.length - breaks - word + (word ? 0 : Math.min(breaks, liveWordBreak(was.slice(0, from))));
  return Math.max(0, end - (/^[\uDC00-\uDFFF]/.test(now.slice(end)) ? 1 : 0));
}

/** Where a new word begins in `now`, or -1. After Enter a keyboard can start its
 *  next word in place of the one it was still composing in the field: "teh"
 *  becomes "t". A single Backspace ("te" to "t") looks the same and wins. */
function liveNewWordAt(was, now, e) {
  const word = (e && e.inputType === 'insertCompositionText' && e.data) || '';
  const at = now.length - word.length;
  if (!was || liveInput.typeFrom !== was.length || liveDeleteUnits(word).length !== 1) return -1;
  if (!now.endsWith(word) || !was.startsWith(now.slice(0, at))) return -1;
  const before = was.slice(at);
  const units = liveDeleteUnits(before).length;
  return units > 2 || (units === 2 && !before.startsWith(word)) ? at : -1;
}

/**
 * A phone keyboard does not only add: it corrects, completes and deletes whole
 * words, and names its keys 'Unidentified'. Only the field tells. The remote
 * text follows it: back to the common start with Backspace, then the rest.
 */
function onLiveTypeInput(e) {
  const field = liveInput.typeInput;
  if (!liveInput.on || !field) return;
  const now = field.value;
  if (now === liveInput.typeValue) return;
  sendLivePendingTap(); // made before this text, and it ends the corrections of what is there
  const was = liveInput.typeValue;
  const runs = liveInput.typeRuns;
  let kept = liveKeptLength(was, now); // in `was`
  let same = kept;                     // the same place in `now`
  let rewritten = kept < now.length;
  const begun = liveNewWordAt(was, now, e);
  if (begun >= 0) { // all of it is new, and nothing on the computer goes
    kept = was.length;
    same = begun;
    rewritten = true;
    liveInput.typeFrom = begun;
  }
  let left = runs.slice(0, same);
  if (rewritten && kept < liveInput.typeFrom) {
    const from = liveInput.typeFrom;
    const end = liveFixedEnd(was, now, kept);
    const more = liveKeptLength(was.slice(from), now.slice(end));
    left = [];
    for (let i = 0; i < end; i++) left.push(runs[i < kept ? i : Math.max(kept, i - end + from)]);
    left.push(...runs.slice(from, from + more));
    liveInput.typeFrom = end;
    kept = from + more;
    same = end + more;
  }
  const gone = []; // per Backspace, the sends that what it deletes left in
  let at = kept;
  for (const unit of liveDeleteUnits(was.slice(kept))) gone.unshift(runs.slice(at, at += unit.length));
  liveInput.typeValue = now;
  liveInput.typeFrom = Math.min(liveInput.typeFrom, now.length);
  liveInput.typeRuns = left;
  // One deletion alone is the operator's own Backspace and takes the modifiers;
  // the deletions of a correction must not (Option + Backspace takes a word).
  if (gone.length === 1 && !rewritten) {
    if (liveDrivesComputer() && liveInput.sticky.size) liveInput.typeFrom = now.length;
    postWithSticky({ type: 'key', key: 'Backspace', modifiers: [] }, { over: gone[0] });
    return;
  }
  for (const over of gone) postInput({ type: 'key', key: 'Backspace', modifiers: [] }, undefined, { over });
  const run = (text) => { // a send of its own, which can be lost alone
    const sent = {};
    for (let i = 0; i < text.length; i++) left.push(sent);
    return { runs: [sent] };
  };
  // A modifier takes the first letter only (Cmd, then c) and the rest is plain
  // typing; one that stays on takes every letter.
  const letters = [...now.slice(same)];
  while (letters.length && liveDrivesComputer() && liveInput.sticky.size) {
    const key = letters.shift();
    postWithSticky({ type: 'key', key, modifiers: [] }, run(key));
    liveInput.typeFrom = now.length - letters.join('').length;
  }
  const text = letters.join('');
  if (text) postInput({ type: 'type', text }, undefined, run(text));
  trimLiveTyped();
}

/** A Backspace that no keydown named, with nothing in the field to delete: no
 *  `input` event follows, only this one. */
function onLiveTypeBeforeInput(e) {
  if (!liveInput.on || liveInput.typeInput.value || !/^delete\w*Backward$/.test(e.inputType || '')) return;
  e.preventDefault();
  postWithSticky({ type: 'key', key: 'Backspace', modifiers: [] });
}

/** A plain named Backspace with text before the field's caret is left to the
 *  field: it gets shorter, and onLiveTypeInput sends the deletion. Exactly one of
 *  the two sends it. */
function liveFieldDeletes(e) {
  const field = liveInput.typeInput;
  return e.key === 'Backspace' && e.target === field && !!field.value && field.selectionEnd !== 0 &&
    !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !liveInput.sticky.size;
}

/**
 * One keydown listener on the pane root catches keys from the type field,
 * the address field, and the toolbar buttons through bubbling. The address
 * field's typing stays in its box (only Enter navigates, Escape exits);
 * a button's Enter/Space stays local; everything else non-printable
 * forwards as a `key` command. Escape also leaves fullscreen — both the
 * page and the operator see the same exit. The clipboard box keeps all its
 * keys, and while it is open Escape only closes it.
 */
function onLiveKeyDown(e) {
  if (!liveInput.on) return;
  const target = e.target;
  if (liveInput.clip) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeLiveClip();
      return;
    }
    if (target === liveInput.clip.area) return;
  }
  if (target === liveInput.urlInput) {
    if (e.key === 'Enter') {
      e.preventDefault();
      const url = liveInput.urlInput.value.trim();
      if (url) postInput({ type: 'navigate', url });
    } else if (e.key === 'Escape') {
      e.preventDefault();
      exitLiveFullscreen();
    }
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    sendLiveKey(e);
    exitLiveFullscreen();
    return;
  }
  if (target && target.tagName === 'BUTTON') return;
  if (!LIVE_KEYS.has(e.key) || liveFieldDeletes(e)) return;
  e.preventDefault();
  sendLiveKey(e);
}

function sendLiveKey(e) {
  const modifiers = [];
  if (e.altKey) modifiers.push('Alt');
  if (e.ctrlKey) modifiers.push('Control');
  if (e.metaKey) modifiers.push('Meta');
  if (e.shiftKey) modifiers.push('Shift');
  postWithSticky({ type: 'key', key: e.key, code: e.code || e.key, modifiers });
}
