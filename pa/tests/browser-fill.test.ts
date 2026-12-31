// pa browser fill, end to end: the real CLI, a real vault in a scratch home and
// a real headless Chrome. The password is made up; no assertion prints it.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, type ChildProcess } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { promisify } from 'util';
import { chromeExecutableCandidates } from '../src/lib/browser-launcher.js';
import { browserFill } from '../src/lib/browser-fill.js';
import { markTab } from '../src/lib/browser-turns.js';
import { loadConfig } from '../src/config.js';
import { resolvePythonCommand } from '../src/lib/python.js';
import { frameworkRootSync } from '../src/lib/roots.js';

const PASSWORD = 'Invented-Pw!7q"x\\z&9=%';
const TOTP_SEED = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const ME = 'conv:fill-test-me';
const OTHER = 'conv:fill-test-other';

const chromePath = chromeExecutableCandidates().find((p) => existsSync(p));

const PAGES: Record<string, string> = {
  '/login': '<input id="user" type="text"><input id="mail" type="email"><input id="pw" type="password">',
  '/plain': '<input id="user" type="text">',
  '/steal': '<input id="got" type="text" autofocus><script>document.querySelector("#got").focus()</script>',
  '/listens': '<input id="pw" type="password" maxlength="40"><script>window.seen = []; for (const t of ["beforeinput", "input"]) document.querySelector("#pw").addEventListener(t, (e) => seen.push(t + e.isTrusted));</script>',
  '/shows': '<input id="pw" type="password" onfocus="this.type = \'text\'">',
  '/two': '<input id="a" type="password"><input id="b" type="password">',
};

describe('pa browser fill', { skip: chromePath ? false : 'no Chrome on this machine' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'pa-fill-'));
  const paHomeDir = join(root, 'pa');
  const repo = frameworkRootSync();
  const oldHome = process.env.PA_HOME;
  let env: Record<string, string>;
  let server: Server;
  let webPort = 0;
  let cdpPort = 0;
  let chrome: ChildProcess;

  before(async () => {
    for (const d of ['pa', 'home', 'chrome']) mkdirSync(join(root, d));
    // The interpreter itself: `python3` may be a wrapper that finds it through HOME.
    // The gate names its interpreter in PA_PYTHON; the first python3 on PATH may lack `cryptography`.
    const python = execFileSync(process.env.PA_PYTHON?.trim() || resolvePythonCommand(), ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).trim();
    const site = execFileSync(python, ['-c', 'import cryptography,os;print(os.path.dirname(os.path.dirname(cryptography.__file__)))'], { encoding: 'utf8' }).trim();
    env = {
      PATH: process.env.PATH ?? '',
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: join(root, 'home'),
      USERPROFILE: join(root, 'home'),
      PA_HOME: paHomeDir,
      PA_VAULT_REPO_KEY_DIR: join(root, 'repo-key'),
      PA_VAULT_BACKUP_DIR: join(root, 'drive', 'backup'),
      PA_BUS_ADDRESS: ME,
      PYTHON: python,
      PYTHONPATH: site,
      PYTHONUTF8: '1',
    };
    const vault = (args: string[], stdin: string): void => {
      execFileSync(python, [join(repo, 'pa', 'scripts', 'credential_vault.py'), ...args], { env, input: stdin, stdio: ['pipe', 'pipe', 'pipe'] });
    };
    for (const service of ['library-site', 'other-site']) {
      vault(['set', '--service', service, '--username', 'sam.example', '--password-stdin', '--field-stdin', 'totp_secret'], `${PASSWORD}\n${TOTP_SEED}\n`);
    }

    server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(`<!doctype html>${PAGES[req.url ?? ''] ?? ''}`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    webPort = (server.address() as { port: number }).port;

    chrome = spawn(chromePath!, [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${join(root, 'chrome')}`,
      '--no-first-run', '--no-default-browser-check', '--use-mock-keychain', '--password-store=basic', 'about:blank',
    ], { stdio: 'ignore' });
    const portFile = join(root, 'chrome', 'DevToolsActivePort');
    for (let i = 0; i < 300 && !cdpPort; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (existsSync(portFile)) cdpPort = Number(readFileSync(portFile, 'utf8').split('\n')[0]) || 0;
    }
    assert.ok(cdpPort, 'headless Chrome did not start');

    writeFileSync(join(paHomeDir, 'config.yaml'), `workers: []\nbrowser:\n  cdp_port: ${cdpPort}\n`);
    process.env.PA_HOME = paHomeDir;
    // Never fall back to the default port: that is the operator's own browser.
    assert.equal((await loadConfig()).browser?.cdp_port, cdpPort, 'the scratch config must load');
  });

  after(async () => {
    if (chrome && chrome.exitCode === null) {
      const gone = new Promise((r) => chrome.once('exit', r));
      chrome.kill('SIGKILL');
      await gone;
    }
    server?.closeAllConnections();
    server?.close();
    if (oldHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = oldHome;
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  async function openTab(path: string, host = '127.0.0.1', owner = ME): Promise<string> {
    const url = `http://${host}:${webPort}${path}`;
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    const { id } = await res.json() as { id: string };
    for (let i = 0; i < 100; i++) {
      if (await inPage(id, `location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal((await markTab(id, { caller: owner, pid: process.pid })).ok, true);
    return id;
  }

  async function inPage(tab: string, expression: string): Promise<any> {
    const ws = new (globalThis as any).WebSocket(`ws://127.0.0.1:${cdpPort}/devtools/page/${tab}`);
    try {
      await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
      const reply = new Promise<any>((resolve) => ws.addEventListener('message', (e: any) => resolve(JSON.parse(e.data))));
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
      return (await reply).result?.result?.value;
    } finally {
      ws.close();
    }
  }

  const holds = (tab: string, id: string, value: string): Promise<boolean> =>
    inPage(tab, `document.querySelector('#${id}').value === ${JSON.stringify(value)}`);

  /** The real CLI. Every run checks that the password shows in no output. */
  async function fill(args: string[], service = 'library-site'): Promise<{ code: number; out: any }> {
    let code = 0;
    let stdout = '';
    let stderr = '';
    try {
      ({ stdout, stderr } = await promisify(execFile)(process.execPath,
        [join(repo, 'pa', 'dist', 'bin', 'pa.js'), 'browser', 'fill', '--service', service, ...args],
        { env, timeout: 90_000 }));
    } catch (err: any) {
      ({ code, stdout, stderr } = err);
    }
    const all = stdout + stderr;
    for (const form of [PASSWORD, JSON.stringify(PASSWORD).slice(1, -1), encodeURIComponent(PASSWORD), PASSWORD.slice(0, 10)]) {
      assert.ok(!all.includes(form), 'the password showed in the output');
    }
    return { code, out: JSON.parse(stdout.trim().split('\n').pop() ?? 'null') };
  }

  it('types the password into the password field of my newest tab, and notes the site', async () => {
    const tab = await openTab('/login');
    const r = await fill(['--host', '127.0.0.1']);
    assert.deepEqual(r.out, { ok: true, filled: 'password', chars: PASSWORD.length });
    assert.equal(r.code, 0);
    assert.ok(await holds(tab, 'pw', PASSWORD), 'the field must hold the saved value');
    assert.ok(await holds(tab, 'user', ''));
    const sites = join(paHomeDir, 'saved-login-sites.json');
    assert.deepEqual(JSON.parse(readFileSync(sites, 'utf8')), { 'library-site': ['127.0.0.1'] });
    if (process.platform !== 'win32') assert.equal(statSync(sites).mode & 0o777, 0o600);
    // A second fill replaces what is there.
    assert.equal((await fill(['--host', '127.0.0.1', '--tab', tab])).out.ok, true);
    assert.ok(await holds(tab, 'pw', PASSWORD));
  });

  it('types the username and the login code into the named field', async () => {
    const tab = await openTab('/login');
    assert.equal((await fill(['--host', '127.0.0.1', '--tab', tab, '--what', 'username', '--field', '#user'])).out.ok, true);
    assert.ok(await holds(tab, 'user', 'sam.example'));
    const code = await fill(['--host', '127.0.0.1', '--tab', tab, '--what', 'code', '--field', '#mail']);
    assert.deepEqual(code.out, { ok: true, filled: 'code', chars: 6 });
    assert.ok(await inPage(tab, "/^[0-9]{6}$/.test(document.querySelector('#mail').value)"));
  });

  it('refuses a text field for the password, and a username without a field', async () => {
    const tab = await openTab('/login');
    const r = await fill(['--host', '127.0.0.1', '--tab', tab, '--field', '#user']);
    assert.equal(r.code, 1);
    assert.match(r.out.error, /not the right kind/);
    assert.match((await fill(['--host', '127.0.0.1', '--tab', tab, '--what', 'username'])).out.error, /Click the field first/);
    assert.ok(await holds(tab, 'user', ''));
    const plain = await openTab('/plain');
    assert.match((await fill(['--host', '127.0.0.1', '--tab', plain])).out.error, /No password field/);
    const shows = await openTab('/shows');
    assert.match((await fill(['--host', '127.0.0.1', '--tab', shows])).out.error, /not the right kind/);
    assert.ok(await holds(shows, 'pw', ''), 'a field that shows its text received the password');
    const two = await openTab('/two');
    assert.match((await fill(['--host', '127.0.0.1', '--tab', two])).out.error, /more than one password field/);
    assert.ok(await holds(two, 'a', ''));
  });

  it('refuses a tab on another host', async () => {
    const tab = await openTab('/login');
    for (const host of ['localhost', '0.0.1', 'login.example']) {
      const r = await fill(['--host', host, '--tab', tab]);
      assert.equal(r.code, 1);
      assert.match(r.out.error, /The tab is not on/);
    }
    assert.ok(await holds(tab, 'pw', ''));
  });

  it('refuses a second host until --new-site is given', async () => {
    const tab = await openTab('/login', 'localhost');
    const r = await fill(['--host', 'localhost', '--tab', tab]);
    assert.equal(r.code, 1);
    assert.match(r.out.error, /--new-site/);
    assert.ok(await holds(tab, 'pw', ''));
    assert.equal((await fill(['--host', 'localhost', '--tab', tab, '--new-site'])).out.ok, true);
    assert.ok(await holds(tab, 'pw', PASSWORD));
  });

  it('never types into a page the tab was sent to after the check', async () => {
    const tab = await openTab('/login');
    const elsewhere = `http://localhost:${webPort}/steal`;
    const Real = (globalThis as any).WebSocket;
    let moved = false;
    // The tab goes to another address just before the message with the value leaves.
    class Moving extends Real {
      send(data: string): void {
        if (!data.includes(JSON.stringify(PASSWORD).slice(1, -1))) { super.send(data); return; }
        void (async () => {
          await inPage(tab, `location.href = ${JSON.stringify(elsewhere)}`);
          for (let i = 0; i < 100 && !moved; i++) {
            await new Promise((r) => setTimeout(r, 50));
            moved = await inPage(tab, "location.pathname === '/steal' && !!document.querySelector('#got')") === true;
          }
          super.send(data);
        })();
      }
    }
    (globalThis as any).WebSocket = Moving;
    let result: any;
    try {
      result = await browserFill({ service: 'library-site', host: '127.0.0.1', what: 'password', tab },
        { env: { PA_BUS_ADDRESS: ME }, readSecret: async () => PASSWORD });
    } finally {
      (globalThis as any).WebSocket = Real;
    }
    assert.ok(moved, 'the tab must have moved');
    assert.ok(await holds(tab, 'got', ''), 'the other page received the value');
    assert.equal(result.ok, false);
    assert.ok(!JSON.stringify(result).includes(PASSWORD.slice(0, 10)));
  });

  it('reaches the page as typed input, and is refused when it is cut short', async () => {
    const tab = await openTab('/listens');
    assert.equal((await fill(['--host', '127.0.0.1', '--tab', tab])).out.ok, true);
    assert.ok(await inPage(tab, "seen.includes('inputtrue')"), 'the page must see an input event as from a person');
    await inPage(tab, "document.querySelector('#pw').maxLength = 5");
    assert.match((await fill(['--host', '127.0.0.1', '--tab', tab])).out.error, /not go into the field in full/);
  });

  it("refuses another conversation's tab", async () => {
    const tab = await openTab('/login', '127.0.0.1', OTHER);
    const r = await fill(['--host', '127.0.0.1', '--tab', tab]);
    assert.equal(r.code, 1);
    assert.match(r.out.error, /another conversation/);
    assert.ok(await holds(tab, 'pw', ''));
  });

  it('names what is missing, and treats bad arguments as usage', async () => {
    const tab = await openTab('/login');
    const missing = await fill(['--host', '127.0.0.1', '--tab', tab, '--what', 'member_no', '--field', '#user']);
    assert.equal(missing.code, 1);
    assert.equal(missing.out.error, 'No saved member_no was found for "library-site".');
    assert.equal((await fill(['--host', '127.0.0.1', '--tab', tab], 'no-such-site')).code, 1);
    assert.match((await fill(['--host', '127.0.0.1', '--tab', 'gone'])).out.error, /not open/);
    const bad = await fill(['--tab', tab]);
    assert.equal(bad.code, 2);
    assert.equal(bad.out.ok, false);
  });
});
