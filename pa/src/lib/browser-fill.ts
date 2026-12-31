/**
 * `pa browser fill`: types a saved login into a field of the caller's tab
 * without the value ever reaching the caller. No value, or part of one, goes to
 * stdout, stderr, a log or an error: every failure is a fixed sentence.
 */

import { execFile } from 'child_process';
import { rename, readFile, unlink, writeFile } from 'fs/promises';
import { join } from 'path';
import { promisify } from 'util';
import { blackboard, type LockEntry } from '../blackboard.js';
import { paHome } from '../paths.js';
import { loadConfig } from '../config.js';
import { DEFAULT_BROWSER_CDP_PORT } from './browser-launcher.js';
import { browserCaller, inForce, othersUsingBrowser, takeTurn, workerPid, TAB } from './browser-turns.js';
import { resolvePythonCommand } from './python.js';
import { frameworkRootSync } from './roots.js';

const NETWORK_MS = 10_000;
const TURN_WAIT_MS = 30_000;
const VAULT_MS = 30_000;

type Env = NodeJS.ProcessEnv | Record<string, string | undefined>;

export interface BrowserFillOptions {
  service: string;
  host: string;
  what: string;
  tab?: string;
  field?: string;
  newSite?: boolean;
}

/** Test seams, in the style of BrowserEnsureDeps. */
export interface BrowserFillDeps {
  env?: Env;
  loadConfigFn?: () => Promise<{ browser?: { cdp_port?: number } }>;
  readSecret?: (service: string, what: string) => Promise<string | undefined>;
}

export type BrowserFillResult =
  | { ok: true; filled: string; chars: number }
  | { ok: false; error: string };

/** Carries only a sentence written here. */
class FillError extends Error {}

export const savedLoginSitesPath = (): string => join(paHome(), 'saved-login-sites.json');

async function readSecret(service: string, what: string, env: Env): Promise<string | undefined> {
  const script = what === 'code' ? 'totp_code.py' : 'credential_vault.py';
  const args = what === 'code' ? ['--service', service] : ['get', '--service', service];
  try {
    const { stdout } = await promisify(execFile)(
      resolvePythonCommand(),
      [join(frameworkRootSync(), 'pa', 'scripts', script), ...args],
      { env: { ...env, PA_HOME: paHome() }, timeout: VAULT_MS, windowsHide: true },
    );
    if (what === 'code') {
      const code = stdout.trim();
      return /^\d{6,8}$/.test(code) ? code : undefined;
    }
    const entry = JSON.parse(stdout) as { username?: unknown; password?: unknown; fields?: Record<string, unknown> };
    const value = what === 'password' ? entry.password
      : what === 'username' ? entry.username
        : entry.fields && Object.prototype.hasOwnProperty.call(entry.fields, what) ? entry.fields[what] : undefined;
    return typeof value === 'string' && value !== '' ? value : undefined;
  } catch {
    // The child's output can hold the whole entry: nothing of it is passed on.
    return undefined;
  }
}

async function readSites(): Promise<Record<string, string[]>> {
  let text: string;
  try {
    text = await readFile(savedLoginSitesPath(), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new FillError('The list of sites for saved logins cannot be read, so nothing was typed.');
  }
  try {
    const parsed = JSON.parse(text) as Record<string, string[]>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* falls through */ }
  throw new FillError('The list of sites for saved logins cannot be read, so nothing was typed.');
}

const sitesFor = (sites: Record<string, string[]>, service: string): string[] =>
  Object.prototype.hasOwnProperty.call(sites, service) && Array.isArray(sites[service]) ? sites[service] : [];

async function rememberSite(service: string, host: string): Promise<void> {
  const sites = await readSites();
  const known = sitesFor(sites, service);
  if (known.includes(host)) return;
  const path = savedLoginSitesPath();
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify({ ...sites, [service]: [...known, host] }, null, 2), { mode: 0o600 });
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

async function pickTab(wanted: string | undefined, caller: string): Promise<string> {
  let tab = wanted;
  if (!tab) {
    let rows: LockEntry[] = [];
    try {
      rows = await blackboard.readRows();
    } catch { /* no tab known */ }
    const used = (r: LockEntry): number => Date.parse(r.used ?? r.heartbeat);
    const mine = rows
      .filter((r) => r.resource.startsWith(TAB) && r.agent === caller && inForce(r))
      .sort((a, b) => used(b) - used(a));
    tab = mine[0]?.resource.slice(TAB.length);
    if (!tab) throw new FillError('No tab of this conversation is open: open one with wingman_page, or pass --tab.');
  }
  let others: LockEntry[] = [];
  try {
    others = await othersUsingBrowser(caller);
  } catch { /* coordination errors never stop browser work */ }
  if (others.some((r) => r.resource === TAB + tab)) throw new FillError('That tab belongs to another conversation.');
  return tab;
}

const isLocal = (host: string): boolean => host === '127.0.0.1' || host === 'localhost';

async function findPage(port: number, tab: string, host: string): Promise<string> {
  let targets: Array<{ id?: string; type?: string; url?: string; webSocketDebuggerUrl?: string }>;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(NETWORK_MS) });
    targets = await res.json() as typeof targets;
  } catch {
    throw new FillError('The browser did not answer.');
  }
  const target = targets.find((t) => t.id === tab && t.type === 'page');
  if (!target || !target.webSocketDebuggerUrl) throw new FillError('That tab is not open in the browser.');
  let url: URL;
  try {
    url = new URL(target.url ?? '');
  } catch {
    throw new FillError(`The tab is not on ${host}.`);
  }
  if (url.hostname.toLowerCase() !== host) throw new FillError(`The tab is not on ${host}.`);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal(host))) {
    throw new FillError('The tab is not on a secure (https) address.');
  }
  return target.webSocketDebuggerUrl;
}

/**
 * Finds and focuses the field and selects its content. Returns codes only.
 * TYPE below then runs on a handle to that field: a handle dies with its page,
 * so a page that was redirected in between never receives the value. (The
 * browser's own insertText goes to whatever page has the focus by then.)
 */
const PREPARE = `function (a) {
  var host = location.hostname.toLowerCase();
  var no = function (reason) { return { found: false, reason: reason, host: host }; };
  var local = host === '127.0.0.1' || host === 'localhost';
  if (host !== a.host || !(location.protocol === 'https:' || (location.protocol === 'http:' && local))) return no('host');
  var textLike = ['text', 'email', 'tel', 'number', 'search'];
  var fits = function (e) {
    if (!e || e.tagName !== 'INPUT' || e.disabled || e.readOnly) return false;
    return a.what === 'password' ? e.type === 'password' : textLike.indexOf(e.type) !== -1;
  };
  var visible = function (e) {
    return e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  };
  var el = null;
  if (a.field) {
    try { el = document.querySelector(a.field); } catch (x) { return no('selector'); }
    if (!el) return no('missing');
    if (!fits(el)) return no('kind');
  } else if (fits(document.activeElement)) {
    el = document.activeElement;
  } else if (a.what === 'password') {
    var all = Array.prototype.filter.call(document.querySelectorAll('input'), function (e) { return fits(e) && visible(e); });
    if (all.length > 1) return no('several');
    el = all[0] || null;
    if (!el) return no('nopassword');
  } else {
    return no('nofocus');
  }
  el.focus();
  if (document.activeElement !== el) return no('unfocusable');
  if (!fits(el)) return no('kind');
  el.select();
  return { found: true, reason: '', host: host, kind: el.type };
}`;

const TYPE = `function (value, host, kind) {
  if (location.hostname.toLowerCase() !== host || document.activeElement !== this || this.type !== kind) return false;
  Document.prototype.execCommand.call(document, 'insertText', false, value);
  return this.value.length === value.length;
}`;

const REASONS: Record<string, string> = {
  host: 'The page moved to another address, so nothing was typed.',
  selector: 'The --field selector is not valid.',
  missing: 'No field on the page matches --field.',
  kind: 'The --field field is not the right kind of field for this value.',
  several: 'The page has more than one password field: pass --field.',
  nopassword: 'No password field is visible on the page.',
  nofocus: 'Click the field first, or pass --field.',
  unfocusable: 'The field cannot be focused.',
};

interface Cdp {
  send(method: string, params: Record<string, unknown>): Promise<any>;
  close(): void;
}

async function connect(url: string): Promise<Cdp> {
  const failed = (): FillError => new FillError('The connection to the tab failed.');
  const ws = new (globalThis as any).WebSocket(url);
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let next = 0;
  const dropAll = (): void => {
    for (const p of pending.values()) p.reject(failed());
    pending.clear();
  };
  ws.addEventListener('message', (event: { data: unknown }) => {
    let msg: { id?: number; result?: unknown; error?: unknown };
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }
    const waiting = msg.id === undefined ? undefined : pending.get(msg.id);
    if (!waiting) return;
    pending.delete(msg.id as number);
    if (msg.error) waiting.reject(failed());
    else waiting.resolve(msg.result);
  });
  ws.addEventListener('close', dropAll);
  const timed = <T>(work: (resolve: (v: T) => void, reject: (e: Error) => void) => void): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(failed()), NETWORK_MS);
      work(
        (v) => { clearTimeout(timer); resolve(v); },
        (e) => { clearTimeout(timer); reject(e); },
      );
    });
  try {
    await timed<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => reject(failed()));
    });
  } catch (err) {
    ws.close();
    throw err;
  }
  return {
    send: (method, params) => timed((resolve, reject) => {
      const id = ++next;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    }),
    close: () => { dropAll(); ws.close(); },
  };
}

async function evaluate(cdp: Cdp, expression: string): Promise<any> {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
  if (r?.exceptionDetails) throw new FillError('The page refused the step.');
  return r?.result?.value;
}

async function typeInto(wsUrl: string, host: string, what: string, field: string | undefined, value: string): Promise<void> {
  const cdp = await connect(wsUrl);
  try {
    const ready = await evaluate(cdp, `(${PREPARE})(${JSON.stringify({ host, what, field: field ?? '' })})`);
    if (!ready?.found || ready.host !== host) {
      throw new FillError(REASONS[ready?.reason as string] ?? 'No field to type into was found.');
    }
    const target = await cdp.send('Runtime.evaluate', { expression: 'document.activeElement' });
    const objectId = target?.result?.objectId;
    if (!objectId) throw new FillError(REASONS.host);
    const typed = await cdp.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: TYPE,
      arguments: [{ value }, { value: host }, { value: ready.kind }],
      returnByValue: true,
    });
    if (typed?.result?.value !== true) {
      throw new FillError('The value did not go into the field in full; check the page before going on.');
    }
  } finally {
    cdp.close();
  }
}

export async function browserFill(opts: BrowserFillOptions, deps: BrowserFillDeps = {}): Promise<BrowserFillResult> {
  const env = deps.env ?? process.env;
  const host = opts.host.toLowerCase();
  const { service, what } = opts;
  try {
    let configPort: number | undefined;
    try {
      configPort = (await (deps.loadConfigFn ?? loadConfig)()).browser?.cdp_port;
    } catch { /* default port */ }
    const port = configPort ?? DEFAULT_BROWSER_CDP_PORT;
    const caller = await browserCaller(env);
    const tab = await pickTab(opts.tab, caller);
    const wsUrl = await findPage(port, tab, host);
    const known = sitesFor(await readSites(), service);
    if (known.length > 0 && !known.includes(host) && !opts.newSite) {
      throw new FillError(`The login "${service}" has not been used on ${host} before. Check that the address really belongs to this login, ask the person if in doubt, then pass --new-site.`);
    }
    try {
      const turn = await takeTurn(host, { caller, pid: await workerPid(), waitMs: TURN_WAIT_MS, env });
      if (!turn.ok) throw new FillError(`Another conversation is working on ${host}.`);
    } catch (err) {
      if (err instanceof FillError) throw err;
    }
    const value = await (deps.readSecret ?? ((s, w) => readSecret(s, w, env)))(service, what);
    if (!value) throw new FillError(`No saved ${what} was found for "${service}".`);
    await typeInto(wsUrl, host, what, opts.field, value);
    try {
      await rememberSite(service, host);
    } catch {
      throw new FillError('The value was typed, but the site could not be noted for this login.');
    }
    return { ok: true, filled: what, chars: value.length };
  } catch (err) {
    return { ok: false, error: err instanceof FillError ? err.message : 'The field could not be filled.' };
  }
}
