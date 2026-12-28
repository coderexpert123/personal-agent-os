/**
 * A raw page frame cannot reach another host by navigating itself (AI-611).
 * A real headless Chrome loads sandboxed frames served with the route's own
 * headers and, as the control, the same headers without
 * `connection-allowlist`; its net log says which names it tried to resolve.
 * Skips where there is no Chrome 152 or newer.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { RAW_FRAME_SERVE_HEADERS } from '../frame-route.js';

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MIN_MAJOR = 152;

function skipReason(): string | false {
  if (!existsSync(CHROME)) return `no Chrome at ${CHROME}`;
  const version = execFileSync(CHROME, ['--version'], { encoding: 'utf8' });
  const major = Number(/(\d+)\./.exec(version)?.[1]);
  return major >= MIN_MAJOR ? false : `Chrome ${major} is older than ${MIN_MAJOR}`;
}

/** The exits a frame can take by itself, each towards its own host name. */
const EXITS: Record<string, (host: string) => string> = {
  href: (h) => `location.href='http://${h}/x'`,
  assign: (h) => `location.assign('http://${h}/x')`,
  replace: (h) => `location.replace('http://${h}/x')`,
  prefetch: (h) => `var l=document.createElement('link');l.rel='dns-prefetch';l.href='http://${h}/';document.head.append(l)`,
};
const LOCATION_EXITS = ['href', 'assign', 'replace'];

const SHELL = '<!doctype html><script src="/shell.js"></script>' +
  '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; connect-src \'self\' blob:">';

describe('raw frame exits in a real browser', () => {
  it('the served headers stop a frame from navigating to another host', { skip: skipReason(), timeout: 90_000 }, async () => {
    const tag = 'x' + Math.random().toString(36).slice(2, 8);
    const host = (kind: string, arm: string) => `${tag}-${kind}-${arm}.example.test`;
    const without: Record<string, string> = { ...RAW_FRAME_SERVE_HEADERS };
    delete without['connection-allowlist'];
    const ran = new Set<string>();
    const sentinel = `${tag}-end.example.test`;
    let goOn = false;
    let sentOn = false;

    const server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/shell') {
        response.writeHead(200, { 'content-type': 'text/html' });
        const frames = ['arm0', 'arm1'].flatMap((a) => Object.keys(EXITS).map(
          (k) => `<iframe sandbox="allow-scripts" src="/frame?k=${k}&a=${a}"></iframe>`));
        response.end(SHELL + frames.join(''));
      } else if (url.pathname === '/shell.js') {
        response.writeHead(200, { 'content-type': 'text/javascript' });
        response.end("addEventListener('message',e=>fetch('/ran?'+e.data));" +
          `setInterval(async()=>{if(await(await fetch('/go')).text()==='go')location.href='http://${sentinel}/'},200)`);
      } else if (url.pathname === '/frame') {
        const kind = url.searchParams.get('k')!;
        const arm = url.searchParams.get('a')!;
        response.writeHead(200, arm === 'arm1' ? { ...RAW_FRAME_SERVE_HEADERS } : without);
        response.end(`<!doctype html><head></head><body><script>parent.postMessage("${kind}-${arm}","*");` +
          `${EXITS[kind]!(host(kind, arm))}</script>ok`);
      } else if (url.pathname === '/go') {
        response.end(goOn ? 'go' : '');
        sentOn ||= goOn;
      } else {
        if (url.pathname === '/ran') ran.add(url.search.slice(1));
        response.end('x');
      }
    });
    const dir = mkdtempSync(join(tmpdir(), 'vi-frame-exit-'));
    const netLog = join(dir, 'net.json');
    let chrome: ChildProcess | undefined;
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      chrome = spawn(CHROME, [
        '--headless=new', `--user-data-dir=${join(dir, 'profile')}`, '--use-mock-keychain', '--no-first-run',
        '--disable-background-networking', '--disable-component-update', '--disable-sync',
        `--log-net-log=${netLog}`, '--net-log-capture-mode=Everything', '--remote-debugging-port=0',
        `http://127.0.0.1:${port}/shell`,
      ], { stdio: 'ignore' });
      const exited = once(chrome, 'exit');
      const total = 2 * Object.keys(EXITS).length;
      for (let waited = 0; ran.size < total && waited < 30_000; waited += 100) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(ran.size, total, `every frame ran: ${[...ran].join(' ')}`);
      await new Promise((r) => setTimeout(r, 2000));
      goOn = true;
      for (let waited = 0; !sentOn && waited < 10_000; waited += 100) await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 1000));
      chrome.kill('SIGTERM');
      await exited;

      // Chrome may cut the log's tail on the way out, so it is read by line, and the
      // sentinel (asked for after every frame had its time) proves nothing earlier is missing.
      let raw = '';
      for (let waited = 0; !raw.includes(sentinel); waited += 200) {
        assert.ok(waited < 15_000, 'the net log never reached the sentinel');
        await new Promise((r) => setTimeout(r, 200));
        raw = readFileSync(netLog, 'utf8');
      }
      const [head, ...lines] = raw.split('\n');
      const { constants } = JSON.parse(head!.replace(/,$/, '}')) as { constants: { logEventTypes: Record<string, number> } };
      const jobType = new RegExp(`"type":${constants.logEventTypes['HOST_RESOLVER_MANAGER_JOB']}[,}]`);
      const jobs = lines.filter((l) => jobType.test(l)).join('\n');
      for (const kind of LOCATION_EXITS) {
        assert.ok(jobs.includes(host(kind, 'arm0')),
          `control: without the header location.${kind} must be seen resolving, or this test sees nothing`);
      }
      for (const kind of Object.keys(EXITS)) {
        assert.ok(!raw.includes(host(kind, 'arm1')), `${kind}: the served headers let the name out`);
      }
    } finally {
      if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
        const gone = once(chrome, 'exit');
        chrome.kill('SIGKILL');
        await gone;
      }
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
