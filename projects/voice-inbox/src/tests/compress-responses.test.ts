/**
 * Response compression (2026-12-27): gzip for JSON API bodies, HTML, and
 * static text files when Accept-Encoding allows it.
 *
 * Unit tests cover the Accept-Encoding parser, sendJsonPayload/sendHtml with
 * the optional acceptEncoding argument (existing callers pass none and stay
 * plain), the 1024-byte threshold, 204/304 never compressing, and the static
 * gzip cache keyed by path + mtime + size. The E2E block boots the REAL
 * compiled server on a free port with a temp PA_HOME and drives real HTTP
 * (raw node:http so the test sees the wire bytes rather than fetch's automatic
 * decompression): gzip JSON, identity/no-header plain, small body plain,
 * app.js compressed with matching content, 304 unchanged, APK/image/small
 * static plain, and requests.log bytes_out recording compressed bytes.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer as createNetServer, request as httpRequest, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { acceptsGzip, GZIP_MIN_BYTES, gzipStaticFile } from '../compress.js';
import { sendHtml, sendJsonPayload } from '../server.js';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOPIC_KEY = '-1001234567890_1040';

/** Minimal ServerResponse stand-in (same shape as shell-version-header.test.ts). */
class MockResponse {
  statusCode = 0;
  headers: Record<string, string> = {};
  body: string | Buffer = '';
  writeHead(status: number, headers: Record<string, string>): this {
    this.statusCode = status;
    this.headers = { ...headers };
    return this;
  }
  end(data?: string | Buffer): void {
    if (data !== undefined) this.body = data;
  }
}

function mockRes(): MockResponse {
  return new MockResponse();
}

describe('compress: acceptsGzip parser', () => {
  it('is false for absent, blank, identity-only and unrelated codings', () => {
    assert.equal(acceptsGzip(undefined), false);
    assert.equal(acceptsGzip(''), false);
    assert.equal(acceptsGzip('   '), false);
    assert.equal(acceptsGzip('identity'), false);
    assert.equal(acceptsGzip('identity, deflate'), false);
    assert.equal(acceptsGzip('br'), false);
  });

  it('accepts gzip / x-gzip, case-insensitively, with other codings and q > 0', () => {
    assert.equal(acceptsGzip('gzip'), true);
    assert.equal(acceptsGzip('GZIP'), true);
    assert.equal(acceptsGzip('gzip, deflate'), true);
    assert.equal(acceptsGzip('identity, gzip;q=0.5'), true);
    assert.equal(acceptsGzip('x-gzip'), true);
    assert.equal(acceptsGzip('gzip;q=0.001'), true);
    assert.equal(acceptsGzip('*'), true);
    assert.equal(acceptsGzip('*;q=0.5'), true);
    assert.equal(acceptsGzip('deflate, *;q=0.5'), true);
    assert.equal(acceptsGzip(['identity', 'gzip']), true);
  });

  it('honours q=0 as refused, including when wildcard is present', () => {
    assert.equal(acceptsGzip('gzip;q=0'), false);
    assert.equal(acceptsGzip('gzip;q=0.0'), false);
    assert.equal(acceptsGzip('gzip;q=0, *'), false);
    assert.equal(acceptsGzip('gzip;q=0, gzip;q=0.5'), true);
    assert.equal(acceptsGzip('*;q=0'), false);
    assert.equal(acceptsGzip('gzip;q=abc'), false);
  });
});

describe('compress: sendJsonPayload', () => {
  it('gzips when gzip is accepted and body >= 1024 bytes, with matching headers and bytes_out', () => {
    const body = {
      ok: true,
      conversations: Array.from({ length: 20 }, (_, i) => ({ id: `vi-${i}`, text: 'context '.repeat(20) })),
    };
    const payload = JSON.stringify(body);
    assert.ok(Buffer.byteLength(payload) >= GZIP_MIN_BYTES);
    const res = mockRes();
    const record = { status: 0, bytesOut: 0 };

    sendJsonPayload(res as unknown as ServerResponse, 200, payload, record, {}, 'gzip, deflate');

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.equal(res.headers['vary'], 'accept-encoding');
    assert.ok(res.body instanceof Buffer, 'compressed body is sent as bytes');
    const gz = res.body as Buffer;
    assert.equal(res.headers['content-length'], String(gz.length));
    assert.equal(record.status, 200);
    assert.equal(record.bytesOut, gz.length);
    assert.ok(gz.length < Buffer.byteLength(payload), 'compressed body is smaller');
    assert.deepEqual(JSON.parse(gunzipSync(gz).toString('utf8')), body);
  });

  it('keeps extraHeaders (etag) when compressing', () => {
    const payload = JSON.stringify({ ok: true, data: 'z'.repeat(1500) });
    const res = mockRes();
    sendJsonPayload(res as unknown as ServerResponse, 200, payload, undefined, { etag: 'W/"abc"' }, 'gzip');
    assert.equal(res.headers['etag'], 'W/"abc"');
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.equal(gunzipSync(res.body as Buffer).toString('utf8'), payload);
  });

  it('stays plain when no Accept-Encoding was sent or identity only', () => {
    const payload = JSON.stringify({ ok: true, data: 'q'.repeat(2000) });
    for (const accept of [undefined, 'identity', 'identity;q=1', 'gzip;q=0, *']) {
      const res = mockRes();
      const record = { status: 0, bytesOut: 0 };
      sendJsonPayload(res as unknown as ServerResponse, 200, payload, record, {}, accept);
      assert.equal(res.headers['content-encoding'], undefined, `plain for ${String(accept)}`);
      assert.equal(res.headers['vary'], undefined);
      assert.equal(res.headers['content-length'], undefined);
      assert.equal(res.body, payload);
      assert.equal(record.bytesOut, Buffer.byteLength(payload));
    }
  });

  it('stays plain below the 1024-byte threshold and gzips at exactly 1024 bytes', () => {
    const small = `"${'a'.repeat(1021)}"`; // 1023 bytes
    assert.equal(Buffer.byteLength(small), 1023);
    const smallRes = mockRes();
    sendJsonPayload(smallRes as unknown as ServerResponse, 200, small, undefined, {}, 'gzip');
    assert.equal(smallRes.headers['content-encoding'], undefined);
    assert.equal(smallRes.body, small);

    const exact = `"${'a'.repeat(1022)}"`; // 1024 bytes
    assert.equal(Buffer.byteLength(exact), 1024);
    const exactRes = mockRes();
    sendJsonPayload(exactRes as unknown as ServerResponse, 200, exact, undefined, {}, 'gzip');
    assert.equal(exactRes.headers['content-encoding'], 'gzip');
    assert.equal(gunzipSync(exactRes.body as Buffer).toString('utf8'), exact);
  });

  it('never compresses 204 or 304 even with a large payload and gzip accepted', () => {
    const payload = JSON.stringify({ ok: true, data: 'w'.repeat(2000) });
    for (const status of [204, 304]) {
      const res = mockRes();
      sendJsonPayload(res as unknown as ServerResponse, status, payload, undefined, {}, 'gzip');
      assert.equal(res.headers['content-encoding'], undefined, `status ${status}`);
      assert.equal(res.headers['vary'], undefined);
      assert.equal(res.headers['content-length'], undefined);
      assert.equal(res.body, payload);
    }
  });
});

describe('compress: sendHtml', () => {
  it('gzips large HTML when accepted; verifies content and headers', () => {
    const html = `<!doctype html><html><body>${'<p>share page</p>'.repeat(100)}</body></html>`;
    assert.ok(Buffer.byteLength(html) >= GZIP_MIN_BYTES);
    const res = mockRes();
    const record = { status: 0, bytesOut: 0 };
    sendHtml(res as unknown as ServerResponse, 200, html, record, 'gzip');
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.equal(res.headers['vary'], 'accept-encoding');
    const gz = res.body as Buffer;
    assert.equal(res.headers['content-length'], String(gz.length));
    assert.equal(record.bytesOut, gz.length);
    assert.equal(gunzipSync(gz).toString('utf8'), html);
  });

  it('stays plain for small HTML or when gzip is not accepted', () => {
    const big = `<html>${'<div>x</div>'.repeat(200)}</html>`;
    for (const accept of [undefined, 'identity', 'gzip;q=0']) {
      const res = mockRes();
      sendHtml(res as unknown as ServerResponse, 200, big, undefined, accept);
      assert.equal(res.headers['content-encoding'], undefined);
      assert.equal(res.body, big);
    }
    const small = '<html></html>';
    const res = mockRes();
    sendHtml(res as unknown as ServerResponse, 200, small, undefined, 'gzip');
    assert.equal(res.headers['content-encoding'], undefined);
    assert.equal(res.body, small);
  });
});

describe('compress: static gzip cache', () => {
  it('caches by path + mtime + size and recompresses when the key changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-compress-cache-'));
    try {
      const file = join(dir, 'asset.txt');
      const first = 'alpha'.repeat(400);
      writeFileSync(file, first, 'utf8');
      const st1 = statSync(file);
      const g1 = gzipStaticFile(file, st1.mtimeMs, st1.size);
      assert.equal(gunzipSync(g1).toString('utf8'), first);
      const g1b = gzipStaticFile(file, st1.mtimeMs, st1.size);
      assert.equal(g1b, g1, 'same path + mtime + size returns the cached Buffer');

      const second = 'beta'.repeat(900);
      writeFileSync(file, second, 'utf8');
      const st2 = statSync(file);
      const g2 = gzipStaticFile(file, st2.mtimeMs, st2.size);
      assert.notEqual(g2, g1);
      assert.equal(gunzipSync(g2).toString('utf8'), second);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- E2E harness (same boot pattern as conditional-get-e2e.test.ts) ----------

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const probe = createNetServer();
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      probe.close(() => res(port));
    });
    probe.on('error', rej);
  });
}

async function waitForHealth(base: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/v1/health`);
      if (res.status === 200) {
        const body = await res.json() as { ok?: unknown; service?: unknown };
        if (body.ok === true && body.service === 'voice-inbox') return;
      }
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server never became healthy on /api/v1/health');
}

interface ServerHandle {
  base: string;
  token: string;
  auth: Record<string, string>;
  paHome: string;
  stop: () => Promise<void>;
}

async function bootServer(): Promise<ServerHandle> {
  const dir = mkdtempSync(join(tmpdir(), 'vi-compress-e2e-'));
  const paHome = join(dir, 'pa-home');
  mkdirSync(join(paHome, 'voice-inbox'), { recursive: true });
  writeFileSync(join(paHome, 'config.yaml'), `voice_inbox:\n  inbox_topic: "${TOPIC_KEY}"\n`, 'utf8');
  writeFileSync(
    join(paHome, 'telegram-topic-names.json'),
    JSON.stringify({ '-1001234567890': { 0: { name: 'General', description: '' }, 1040: { name: 'Inbox', description: '' } } }),
    'utf8'
  );
  const port = await freePort();
  const serverJs = fileURLToPath(new URL('../server.js', import.meta.url));
  const mintJs = join(PKG_ROOT, 'scripts', 'mint_pairing.mjs');
  const server = spawn(process.execPath, [serverJs], {
    cwd: PKG_ROOT,
    env: {
      ...process.env,
      PA_HOME: paHome,
      VOICE_INBOX_PORT: String(port),
      PA_VOICE_INBOX_ENGINE: '0',
      VOICE_INBOX_JWT_SECRET: 'test-jwt-compress',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let serverErr = '';
  server.stdout.on('data', () => {});
  server.stderr.on('data', (c) => { serverErr += c.toString(); });
  const serverExit = new Promise<void>((resolveP) => { server.on('exit', () => resolveP()); });
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    server.kill();
    await Promise.race([serverExit, new Promise((r) => setTimeout(r, 5_000))]);
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    await waitForHealth(`http://127.0.0.1:${port}`);
    const code = await new Promise<string>((resolveP, reject) => {
      const child = spawn(process.execPath, [mintJs, '--user-id', '424242', '--chat-id', TOPIC_KEY.split('_')[0]], {
        cwd: PKG_ROOT,
        env: { ...process.env, PA_HOME: paHome, VOICE_INBOX_JWT_SECRET: 'test-jwt-compress' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => { stdout += c.toString(); });
      child.stderr.on('data', (c) => { stderr += c.toString(); });
      child.on('exit', (exitCode) => {
        if (exitCode !== 0) {
          reject(new Error(`mint_pairing exited ${exitCode}: ${stderr.slice(-300)} (${serverErr.slice(-200)})`));
          return;
        }
        const match = /PAIRING CODE: ([A-Z0-9]{8})/.exec(stdout);
        if (!match) reject(new Error(`could not parse code: ${stdout.slice(-200)}`));
        else resolveP(match[1]);
      });
      child.on('error', reject);
    });
    const exchangeRes = await fetch(`http://127.0.0.1:${port}/api/v1/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (exchangeRes.status !== 200) {
      throw new Error(`exchange returned ${exchangeRes.status}: ${await exchangeRes.text()}`);
    }
    const exchange = await exchangeRes.json() as { ok?: boolean; session_token?: string };
    if (exchange.ok !== true || !exchange.session_token) {
      throw new Error(`unexpected exchange body: ${JSON.stringify(exchange)}`);
    }
    return {
      base: `http://127.0.0.1:${port}`,
      token: exchange.session_token,
      auth: { authorization: `Bearer ${exchange.session_token}` },
      paHome,
      stop,
    };
  } catch (e) {
    await stop();
    throw e;
  }
}

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** Raw node:http GET: sends exactly the headers given (no implicit Accept-Encoding). */
function rawGet(base: string, path: string, headers: Record<string, string> = {}): Promise<RawResponse> {
  const target = new URL(path, base);
  return new Promise((resolveP, rejectP) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => resolveP({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      }
    );
    req.on('error', rejectP);
    req.end();
  });
}

describe('compress: real server E2E', () => {
  let server: ServerHandle;
  let longText: string;
  const RECENT = '/api/v1/conversations?view=recent';

  before(async () => {
    server = await bootServer();
    longText = 'compress-e2e-request ' + 'x'.repeat(2000);
    const createRes = await fetch(`${server.base}/api/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...server.auth },
      body: JSON.stringify({ text: longText }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json() as { ok?: boolean };
    assert.equal(created.ok, true);
  });

  after(async () => {
    await server.stop();
  });

  it('gzips a JSON response when gzip is accepted; decompressed body is the same JSON', async () => {
    const res = await rawGet(server.base, RECENT, { ...server.auth, 'accept-encoding': 'gzip' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.equal(res.headers['vary'], 'accept-encoding');
    assert.equal(res.headers['content-length'], String(res.body.length));
    assert.ok(res.headers['etag'] !== undefined, 'etag still attached');
    const text = gunzipSync(res.body).toString('utf8');
    assert.ok(text.includes(longText), 'JSON carries the long request text');
    const body = JSON.parse(text) as { ok?: boolean; conversations?: unknown[] };
    assert.equal(body.ok, true);
    assert.equal(body.conversations?.length, 1);
    assert.ok(res.body.length < Buffer.byteLength(text), 'compressed wire bytes smaller than plain');
  });

  it('stays plain with no Accept-Encoding, identity, or q=0', async () => {
    const absent = await rawGet(server.base, RECENT, { ...server.auth });
    assert.equal(absent.status, 200);
    assert.equal(absent.headers['content-encoding'], undefined);
    const absentText = absent.body.toString('utf8');
    assert.ok(absentText.includes(longText));

    const identity = await rawGet(server.base, RECENT, { ...server.auth, 'accept-encoding': 'identity' });
    assert.equal(identity.status, 200);
    assert.equal(identity.headers['content-encoding'], undefined);
    assert.equal(identity.body.toString('utf8'), absentText);

    const refused = await rawGet(server.base, RECENT, { ...server.auth, 'accept-encoding': 'gzip;q=0, *' });
    assert.equal(refused.status, 200);
    assert.equal(refused.headers['content-encoding'], undefined);
    assert.equal(refused.body.toString('utf8'), absentText);
  });

  it('keeps small JSON bodies plain even when gzip is accepted', async () => {
    const res = await rawGet(server.base, '/api/v1/health', { 'accept-encoding': 'gzip' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], undefined);
    assert.equal(res.headers['vary'], undefined);
    const body = JSON.parse(res.body.toString('utf8')) as { ok?: boolean; service?: string };
    assert.equal(body.ok, true);
    assert.equal(body.service, 'voice-inbox');
  });

  it('answers 304 unchanged (no compression, empty body, same etag)', async () => {
    const plain = await rawGet(server.base, RECENT, { ...server.auth });
    const etag = plain.headers['etag'];
    assert.equal(typeof etag, 'string');
    assert.match(String(etag), /^W\/"[0-9a-f]{32}"$/);
    const conditional = await rawGet(server.base, RECENT, {
      ...server.auth,
      'accept-encoding': 'gzip',
      'if-none-match': String(etag),
    });
    assert.equal(conditional.status, 304);
    assert.equal(conditional.body.length, 0);
    assert.equal(conditional.headers['content-encoding'], undefined);
    assert.equal(conditional.headers['vary'], undefined);
    assert.equal(conditional.headers['etag'], etag);
  });

  it('gzips the HTML share page when accepted', async () => {
    const html = readFileSync(join(PKG_ROOT, 'public', 'share.html'), 'utf8');
    const res = await rawGet(server.base, '/s/abc123', { 'accept-encoding': 'gzip' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.equal(res.headers['vary'], 'accept-encoding');
    assert.equal(res.headers['content-length'], String(res.body.length));
    assert.equal(gunzipSync(res.body).toString('utf8'), html);
  });

  it('gzips app.js with matching content and serves it plain for identity', async () => {
    const app = readFileSync(join(PKG_ROOT, 'public', 'app.js'));
    const res1 = await rawGet(server.base, '/app.js', { 'accept-encoding': 'gzip' });
    assert.equal(res1.status, 200);
    assert.equal(res1.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(res1.headers['content-encoding'], 'gzip');
    assert.equal(res1.headers['vary'], 'accept-encoding');
    assert.equal(res1.headers['content-length'], String(res1.body.length));
    assert.ok(res1.body.length < app.length);
    assert.ok(gunzipSync(res1.body).equals(app), 'decompressed app.js matches the file');
    const res2 = await rawGet(server.base, '/app.js', { 'accept-encoding': 'gzip' });
    assert.ok(res2.body.equals(res1.body), 'cached gzip bytes are stable across requests');

    const plain = await rawGet(server.base, '/app.js', { 'accept-encoding': 'identity' });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.ok(plain.body.equals(app), 'identity gets the raw app.js bytes');
  });

  it('never compresses the APK, images, or small static text files', async () => {
    const downloadDir = join(PKG_ROOT, 'public', 'download');
    const createdDownloadDir = !existsSync(downloadDir);
    let tempApk: string | undefined;
    let apkFile: { name: string; size: number } | undefined;
    if (existsSync(downloadDir)) {
      apkFile = readdirSync(downloadDir)
        .filter((name) => name.endsWith('.apk'))
        .map((name) => ({ name, size: statSync(join(downloadDir, name)).size }))
        .sort((a, b) => a.size - b.size)[0];
    }
    if (!apkFile) {
      // public/download is git-ignored, so a clean checkout has no APK to read.
      // Use a temporary compressible APK fixture and remove it afterwards.
      mkdirSync(downloadDir, { recursive: true });
      tempApk = `compress-test-${process.pid}.apk`;
      const bytes = Buffer.alloc(GZIP_MIN_BYTES * 2, 0x41);
      writeFileSync(join(downloadDir, tempApk), bytes);
      apkFile = { name: tempApk, size: bytes.length };
    }
    try {
      const apk = await rawGet(server.base, `/download/${apkFile.name}`, { 'accept-encoding': 'gzip' });
      assert.equal(apk.status, 200);
      assert.equal(apk.headers['content-type'], 'application/vnd.android.package-archive');
      assert.equal(apk.headers['content-encoding'], undefined);
      assert.equal(apk.headers['vary'], undefined);
      assert.equal(apk.headers['content-length'], String(apkFile.size));
      assert.equal(apk.body.length, apkFile.size);

      const png = await rawGet(server.base, '/icons/icon-512.png', { 'accept-encoding': 'gzip' });
      assert.equal(png.status, 200);
      assert.equal(png.headers['content-type'], 'image/png');
      assert.equal(png.headers['content-encoding'], undefined);

      const manifestName = 'manifest.webmanifest';
      assert.ok(statSync(join(PKG_ROOT, 'public', manifestName)).size < GZIP_MIN_BYTES);
      const manifest = await rawGet(server.base, `/${manifestName}`, { 'accept-encoding': 'gzip' });
      assert.equal(manifest.status, 200);
      assert.equal(manifest.headers['content-encoding'], undefined);
    } finally {
      if (tempApk) {
        rmSync(join(downloadDir, tempApk), { force: true });
        if (createdDownloadDir) rmdirSync(downloadDir);
      }
    }
  });

  it('requests.log bytes_out records the compressed bytes actually sent', async () => {
    const res = await rawGet(server.base, '/app.js', { 'accept-encoding': 'gzip' });
    const compressedLength = res.body.length;
    const logPath = join(server.paHome, 'voice-inbox', 'logs', 'requests.log');
    const deadline = Date.now() + 3_000;
    let hit: { status?: number; path?: string; bytes_out?: number } | undefined;
    while (Date.now() < deadline) {
      if (existsSync(logPath)) {
        const lines = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
        for (const line of lines) {
          const entry = JSON.parse(line) as { status?: number; path?: string; bytes_out?: number };
          if (entry.path === '/app.js' && entry.status === 200 && entry.bytes_out === compressedLength) {
            hit = entry;
            break;
          }
        }
        if (hit) break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(hit, `requests.log has a /app.js line with bytes_out ${compressedLength}`);
    assert.equal(hit.bytes_out, compressedLength);
  });
});
