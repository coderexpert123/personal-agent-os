/**
 * Settings → Extras: the family pack's features, switched per person.
 *
 *  - the real router over a fake command (`VOICE_INBOX_EXTRAS_CMD`) that keeps
 *    its state in a temp file;
 *  - one end-to-end run over the REAL run.sh and features.py in a temporary
 *    HOME and PA_HOME;
 *  - the real public/app.js pane and settings lists, fed by that router.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter, type RouteDeps } from '../routes.js';
import { openLedger, upsertTenant } from '../ledger.js';
import { createSession } from '../identity.js';
import type { VoiceInboxConfig } from '../config.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-settings-extras';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const PACK = join(PKG_ROOT, '..', 'family-features');

const STUB_SOURCE = `
const fs = require('node:fs');
const [stateFile, command, verb, arg] = process.argv.slice(2);
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { on: {}, calls: [] };
state.calls.push([command, verb, arg].filter((a) => a !== undefined));
// written whole, then renamed: the test reads this file while a call is running
const save = () => { fs.writeFileSync(stateFile + '.' + process.pid, JSON.stringify(state)); fs.renameSync(stateFile + '.' + process.pid, stateFile); };
save();
const row = (id, title, on, google) => ({ id, title, about: 'About ' + id + '.', when: 'Every day',
  on: state.on[id] ?? on, needs_google: google, stray: 'must not pass' });
if (command !== 'features') process.exit(2);
if (verb === 'list') {
  console.log(JSON.stringify({ google_connected: false, features: [
    row('mail-summary', 'Mail summary', true, true), row('fasting-days', 'Fasting reminders', false, false)] }));
} else if (verb === 'on' || verb === 'off') {
  state.on[arg] = verb === 'on';
  save();
} else process.exit(2);
`;

interface Fixture {
  dir: string;
  home: string;
  stateFile: string;
  handle: ReturnType<typeof createRouter>;
  auth: string;
  memberAuth: string;
  calls: () => string[][];
  cleanup: () => void;
}

const SAVED = ['PA_HOME', 'HOME', 'PA_PYTHON', 'VOICE_INBOX_EXTRAS_CMD'] as const;
let saved: Record<string, string | undefined> = {};
let fx: Fixture;

function makeFixture(installed = true): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-settings-extras-'));
  const home = join(dir, 'home', '.pa');
  mkdirSync(join(home, 'skills'), { recursive: true });
  if (installed) symlinkSync(join(PACK, 'skills', 'mail-summary'), join(home, 'skills', 'mail-summary'), 'junction');
  const stateFile = join(dir, 'state.json');
  const stub = join(dir, 'stub.cjs');
  writeFileSync(stub, STUB_SOURCE, 'utf8');
  process.env.PA_HOME = home;
  process.env.VOICE_INBOX_EXTRAS_CMD = JSON.stringify([process.execPath, stub, stateFile]);
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
  };
  const deps: RouteDeps = {
    db,
    config,
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
    pushStorageDir: join(dir, 'push-storage'),
    commandAuditPath: join(dir, 'command-audit.jsonl'),
  };
  const op = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
  const member = upsertTenant(db, { telegramUserId: 555, telegramChatId: -1001234567890, displayName: 'Member' });
  db.prepare("UPDATE tenants SET role = 'member' WHERE tenant_id = ?").run(member.tenant_id);
  return {
    dir,
    home,
    stateFile,
    handle: createRouter(deps),
    auth: `Bearer ${createSession(db, op.tenant_id, 168).token}`,
    memberAuth: `Bearer ${createSession(db, member.tenant_id, 168).token}`,
    calls: () => (existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, 'utf8')) as { calls: string[][] }).calls : []),
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function call(method: string, path: string, auth: string, json?: unknown) {
  return fx.handle({
    method,
    pathname: path,
    query: new URLSearchParams(),
    headers: { authorization: auth, ...(json === undefined ? {} : { 'content-type': 'application/json' }) },
    body: json === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(json), 'utf8'),
    remoteAddress: '203.0.113.9',
  });
}

const URL_PATH = '/api/v1/settings/extras';
type Body = { ok: boolean; google_connected: boolean; features: Array<Record<string, unknown>> };
const onOf = (body: unknown) => Object.fromEntries((body as Body).features.map((f) => [f['id'], f['on']]));

beforeEach(() => {
  saved = Object.fromEntries(SAVED.map((k) => [k, process.env[k]]));
});
afterEach(() => {
  for (const k of SAVED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fx.cleanup();
});

describe('Settings → Extras API', () => {
  it('GET, PATCH, GET: the switch is stored and only the known keys come back', async () => {
    fx = makeFixture();
    const first = await call('GET', URL_PATH, fx.auth);
    assert.equal(first.status, 200);
    assert.deepEqual((first.body as Body).features[1], {
      id: 'fasting-days', title: 'Fasting reminders', about: 'About fasting-days.', when: 'Every day',
      on: false, needs_google: false,
    });
    assert.equal((first.body as Body).google_connected, false);
    const patched = await call('PATCH', URL_PATH, fx.auth, { id: 'fasting-days', on: true });
    assert.equal(patched.status, 200);
    assert.deepEqual(onOf(patched.body), { 'mail-summary': true, 'fasting-days': true });
    assert.deepEqual(onOf((await call('GET', URL_PATH, fx.auth)).body), { 'mail-summary': true, 'fasting-days': true });
  });

  it('an unknown id or a non-boolean is 400 and switches nothing', async () => {
    fx = makeFixture();
    for (const body of [{ id: 'nope', on: true }, { id: '--help', on: true }, { on: true },
      { id: 'fasting-days', on: 'true' }, { id: 'fasting-days' }]) {
      const res = await call('PATCH', URL_PATH, fx.auth, body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.ok(fx.calls().every((c) => c[1] === 'list'), 'only the list was ever read');
  });

  it('other methods are 405; a member is 403; a failing command is 500', async () => {
    fx = makeFixture();
    assert.equal((await call('POST', URL_PATH, fx.auth, {})).status, 405);
    for (const res of [await call('GET', URL_PATH, fx.memberAuth),
      await call('PATCH', URL_PATH, fx.memberAuth, { id: 'fasting-days', on: true })]) {
      assert.equal(res.status, 403);
      assert.deepEqual(res.body, { ok: false, error: 'operator role required' });
    }
    assert.deepEqual(fx.calls(), []);
    process.env.VOICE_INBOX_EXTRAS_CMD = JSON.stringify([process.execPath, join(fx.dir, 'missing.cjs')]);
    const broken = await call('GET', URL_PATH, fx.auth);
    assert.equal(broken.status, 500);
    assert.deepEqual(broken.body, { ok: false, error: 'extras unavailable' });
  });

  it('/me says extras only to an operator with the pack', async () => {
    fx = makeFixture();
    assert.equal(((await call('GET', '/api/v1/me', fx.auth)).body as { extras?: boolean }).extras, true);
    assert.ok(!('extras' in ((await call('GET', '/api/v1/me', fx.memberAuth)).body as object)));
  });

  it('without the pack: 404, /me silent, nothing is run', async () => {
    fx = makeFixture(false);
    assert.equal((await call('GET', URL_PATH, fx.auth)).status, 404);
    assert.equal((await call('PATCH', URL_PATH, fx.auth, { id: 'fasting-days', on: true })).status, 404);
    assert.ok(!('extras' in ((await call('GET', '/api/v1/me', fx.auth)).body as object)));
    assert.deepEqual(fx.calls(), []);
  });

  it('end to end over the real run.sh and features.py', { skip: !existsSync('/bin/sh') }, async () => {
    fx = makeFixture();
    delete process.env.VOICE_INBOX_EXTRAS_CMD;
    // The interpreter is resolved before HOME moves: a python3 wrapper may look for itself under HOME.
    process.env.PA_PYTHON = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
    process.env.HOME = join(fx.dir, 'home');
    const first = await call('GET', URL_PATH, fx.auth);
    assert.equal(first.status, 200);
    assert.deepEqual(onOf(first.body), {
      'mail-summary': true, 'bill-reminders': true, 'fasting-days': false, 'travel-deals': false,
      'investment-summary': true,
    });
    assert.ok((first.body as Body).features.every((f) => f['title'] && f['about'] && f['when']));
    assert.equal((await call('PATCH', URL_PATH, fx.auth, { id: 'travel-deals', on: true })).status, 200);
    assert.equal((await call('PATCH', URL_PATH, fx.auth, { id: 'mail-summary', on: false })).status, 200);
    const after = onOf((await call('GET', URL_PATH, fx.auth)).body);
    assert.equal(after['travel-deals'], true);
    assert.equal(after['mail-summary'], false);
    const stored = JSON.parse(readFileSync(join(fx.home, 'family-features', 'settings.json'), 'utf8'));
    assert.deepEqual(stored, { 'mail-summary': { on: false }, 'travel-deals': { on: true } });
  });
});

// ---------------------------------------------------------------------------
// UI: the real code from public/app.js over the real router
// ---------------------------------------------------------------------------

interface FakeEl { tag: string; attrs: Record<string, unknown>; kids: unknown[]; replaceChildren: (...k: unknown[]) => void }

const clean = (kids: unknown[]) => kids.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
function makeEl(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl {
  const el: FakeEl = {
    tag, attrs: { ...(attrs ?? {}) }, kids: clean(children),
    replaceChildren(...kids: unknown[]) { el.kids = clean(kids); },
  };
  return el;
}
const isEl = (x: unknown): x is FakeEl => !!x && typeof x === 'object' && typeof (x as FakeEl).tag === 'string';
const walk = (el: FakeEl): FakeEl[] => [el, ...el.kids.filter(isEl).flatMap(walk)];
const textOf = (n: unknown): string => (typeof n === 'string' ? n : isEl(n) ? n.kids.map(textOf).join('|') : '');

const src = () => readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
function between(start: string, end: string): string {
  const all = src();
  const s = all.indexOf(start);
  const e = all.indexOf(end, s);
  assert.ok(s !== -1 && e !== -1, `anchors not found: ${start} .. ${end}`);
  return all.slice(s, e);
}

function loadPane(notices: string[], patch?: () => Promise<unknown>) {
  const slice = [
    between('// Settings → Extras: the family pack', '/** The newest Android build'),
    between('function settingsLine(name', '/** This app:'),
    between('function settingsSwitch(on', '/** Quota windows grouped'),
  ].join('\n');
  const api = async (path: string, opts: { method?: string; body?: string } = {}) => {
    const method = opts.method ?? 'GET';
    if (method === 'PATCH' && patch) return patch();
    const res = await call(method, '/api/v1' + path, fx.auth, opts.body ? JSON.parse(opts.body) : undefined);
    if (res.status !== 200) throw new Error('status ' + res.status);
    return res.body;
  };
  const factory = new Function('h', 'api', 'showNotice', `${slice}\n; return settingsExtrasPane;`);
  return factory(makeEl, api, (m: string) => notices.push(m)) as () => FakeEl;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await new Promise<void>((r) => setTimeout(r, 25));
  assert.ok(check(), 'timed out');
}
const switches = (pane: FakeEl) => walk(pane).filter((e) => e.attrs['role'] === 'switch');
const pressed = (pane: FakeEl) => switches(pane).map((s) => s.attrs['aria-pressed']);
const tap = (el: FakeEl) => (el.attrs['onclick'] as (ev: object) => void)({ stopPropagation() {} });

describe('Settings → Extras page', () => {
  it('shows one named switch per feature and saves a tap; a second tap in flight is ignored', async () => {
    fx = makeFixture();
    const pane = loadPane([])();
    await until(() => switches(pane).length === 2);
    const text = textOf(pane);
    assert.match(text, /Things your assistant can do on its own\. Turn on the ones you want\./);
    assert.match(text, /Mail summary\|About mail-summary\. Every day\. Starts once Google is connected\./);
    assert.match(text, /About fasting-days\. Every day\.(\||$)/);
    assert.equal(text.split('To connect Google, tell your assistant: Connect my Google.').length, 2);
    assert.deepEqual(switches(pane).map((s) => s.attrs['aria-label']), ['Mail summary', 'Fasting reminders']);
    assert.deepEqual(pressed(pane), ['true', 'false']);

    tap(switches(pane)[1]);
    assert.deepEqual(pressed(pane), ['true', 'true'], 'flips at once');
    tap(switches(pane)[1]);
    tap(switches(pane)[0]);
    assert.deepEqual(pressed(pane), ['true', 'true']);
    const changes = () => fx.calls().filter((c) => c[1] !== 'list');
    await until(() => fx.calls().filter((c) => c[1] === 'list').length === 3);
    assert.deepEqual(changes(), [['features', 'on', 'fasting-days']]);
    await new Promise<void>((r) => setTimeout(r, 200));
    assert.deepEqual(pressed(pane), ['true', 'true']);
  });

  it('a failed save flips the switch back and says so', async () => {
    fx = makeFixture();
    const notices: string[] = [];
    const pane = loadPane(notices, () => Promise.reject(new Error('down')))();
    await until(() => switches(pane).length === 2);
    tap(switches(pane)[1]);
    await until(() => notices.length === 1);
    assert.deepEqual(notices, ['Could not change this. Try again.']);
    assert.deepEqual(pressed(pane), ['true', 'false']);
  });

  it('a save that was stored but never answered shows what is stored, with no failure notice', async () => {
    fx = makeFixture();
    const notices: string[] = [];
    const pane = loadPane(notices, async () => {
      await call('PATCH', URL_PATH, fx.auth, { id: 'fasting-days', on: true });
      throw new Error('answer lost');
    })();
    await until(() => switches(pane).length === 2);
    tap(switches(pane)[1]);
    // The first load, two reads inside the PATCH, then the pane reading back what is stored.
    await until(() => fx.calls().filter((c) => c[1] === 'list').length === 4);
    await new Promise<void>((r) => setTimeout(r, 200));
    assert.deepEqual(notices, []);
    assert.deepEqual(pressed(pane), ['true', 'true']);
  });

  it('a save refused as signed out reads nothing more and says nothing', async () => {
    fx = makeFixture();
    const notices: string[] = [];
    const pane = loadPane(notices, () => Promise.reject(Object.assign(new Error('unauthorized'), { status: 401 })))();
    await until(() => switches(pane).length === 2);
    tap(switches(pane)[1]);
    await new Promise<void>((r) => setTimeout(r, 300));
    assert.deepEqual(notices, []);
    assert.equal(fx.calls().length, 1);
  });

  it('without the pack the page says it could not load', async () => {
    fx = makeFixture(false);
    const pane = loadPane([])();
    await until(() => textOf(pane).includes('Try again'));
    assert.match(textOf(pane), /Couldn't load your extras\./);
  });

  it('both settings lists show Extras only when /me says so', async () => {
    for (const installed of [false, true]) {
      if (installed) fx.cleanup();
      fx = makeFixture(installed);
      const me = (await call('GET', '/api/v1/me', fx.auth)).body;
      const adopt = /state\.meExtras = [^;]+;/.exec(between('async function boot() {', '\nboot();'));
      assert.ok(adopt, 'boot() adopts extras from /me');
      const state: Record<string, unknown> = {};
      new Function('state', 'me', adopt[0])(state, me);
      const source = [
        between('const SETTINGS_SECTIONS = [', 'function settingsSectionName('),
        between('function systemSettingsSection() {', '/** Scroll to (and flash)'),
        between('function settingsRail(section) {', '/** The count label shown next to Models'),
        "return [systemSettingsSection(), settingsRail('index')];",
      ].join('\n');
      const lists = new Function('state', 'h', 'settingsChevron', 'settingsCountLabel', source)(
        state, makeEl, () => null, () => '') as FakeEl[];
      for (const list of lists) {
        assert.equal(textOf(list).split('|').includes('Extras'), installed, textOf(list));
      }
    }
  });
});
