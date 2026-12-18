/**
 * Phone jobs through the app's own link (18 Dec 2026, operator: "keep it as
 * backup ... like it is for the voice inbox app itself"). scripts/phone_control.py
 * drives the phone over adb first; when adb cannot reach it (the debugging port
 * closes on every phone restart), it drops one op file per step into
 * <voice-inbox>/phone-control/remote/<id>.op.json. The app, signed in as the
 * operator, takes the oldest with GET /api/v1/phone/next over whichever path it
 * already uses (direct, or the Cloudflare gateway as its own backup) and posts
 * the answer with POST /api/v1/phone/result, which lands as <id>.result.json
 * for the script. The op files are written only on this machine; the app is told
 * there is work by the usual 'changed' nudge (startPhoneQueueWatcher).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import type { ApiRequest, ApiResponse } from './routes.js';

/** An op not taken within this long is dropped: the script has given up on it. */
export const PHONE_OP_STALE_MS = 60_000;
const ID = /^[a-f0-9]{8,32}$/;

export function phoneQueueDir(db: Database.Database): string {
  return join(dirname(db.name.replace(/\\/g, '/')), 'phone-control', 'remote');
}

/** GET /api/v1/phone/next and POST /api/v1/phone/result (below the session gate, operator only). */
export function handlePhoneRoute(
  req: ApiRequest, method: string, rest: string[], role: string | null | undefined, dir: string, now: () => number = Date.now,
): ApiResponse {
  const err = (status: number, error: string): ApiResponse => ({ status, body: { ok: false, error } });
  if (role !== 'operator') return err(403, 'forbidden');
  if (rest.length === 2 && rest[1] === 'next') {
    if (method !== 'GET') return err(405, 'method not allowed');
    if (!existsSync(dir)) return { status: 200, body: { ok: true, op: null } };
    const names = readdirSync(dir).filter((n) => n.endsWith('.op.json')).sort();
    let oldest: { name: string; at: number } | null = null;
    for (const name of names) {
      const path = join(dir, name);
      let at: number;
      try { at = statSync(path).mtimeMs; } catch { continue; }
      if (now() - at > PHONE_OP_STALE_MS) {
        try { unlinkSync(path); } catch { /* already gone */ }
        continue;
      }
      if (oldest === null || at < oldest.at) oldest = { name, at };
    }
    if (oldest === null) return { status: 200, body: { ok: true, op: null } };
    const from = join(dir, oldest.name);
    const taken = from.replace(/\.op\.json$/, '.taken.json');
    let op: unknown;
    try {
      renameSync(from, taken); // one taker only
      op = JSON.parse(readFileSync(taken, 'utf8'));
    } catch {
      return { status: 200, body: { ok: true, op: null } };
    }
    return { status: 200, body: { ok: true, op } };
  }
  if (rest.length === 2 && rest[1] === 'result') {
    if (method !== 'POST') return err(405, 'method not allowed');
    let parsed: unknown;
    try { parsed = JSON.parse(req.body.toString('utf8')); } catch { return err(400, 'invalid json'); }
    const { id, result } = (parsed ?? {}) as { id?: unknown; result?: unknown };
    if (typeof id !== 'string' || !ID.test(id)) return err(400, 'bad id');
    if (typeof result !== 'string' || result.length > 4_000_000) return err(400, 'bad result');
    if (!existsSync(join(dir, id + '.taken.json'))) return err(404, 'no such op');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, id + '.result.tmp'), JSON.stringify({ id, result }), { mode: 0o600 });
    renameSync(join(dir, id + '.result.tmp'), join(dir, id + '.result.json'));
    try { unlinkSync(join(dir, id + '.taken.json')); } catch { /* fine */ }
    return { status: 200, body: { ok: true } };
  }
  if (rest.length === 2 && rest[1] === 'adb-port') {
    // The phone's Wireless debugging port (new after each restart or Wi-Fi change), so
    // phone_control.py can reconnect adb over Tailscale from any network.
    if (method !== 'POST') return err(405, 'method not allowed');
    let parsed: unknown;
    try { parsed = JSON.parse(req.body.toString('utf8')); } catch { return err(400, 'invalid json'); }
    const port = (parsed ?? {}) as { port?: unknown };
    if (typeof port.port !== 'number' || !Number.isInteger(port.port) || port.port < 1024 || port.port > 65535) {
      return err(400, 'bad port');
    }
    const home = dirname(dir);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'adb-port.tmp'), JSON.stringify({ port: port.port, at: new Date(now()).toISOString() }), { mode: 0o600 });
    renameSync(join(home, 'adb-port.tmp'), join(home, 'adb-port.json'));
    return { status: 200, body: { ok: true } };
  }
  return err(404, 'not found');
}

/** Calls onNew whenever a new op file appears, so the app is nudged to fetch it. */
export function startPhoneQueueWatcher(dir: string, onNew: () => void, everyMs = 300): { stop(): void } {
  const seen = new Set<string>();
  const timer = setInterval(() => {
    let names: string[];
    try { names = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.op.json')) : []; } catch { return; }
    let fresh = false;
    for (const name of names) if (!seen.has(name)) { seen.add(name); fresh = true; }
    for (const name of [...seen]) if (!names.includes(name)) seen.delete(name);
    if (fresh) onNew();
  }, everyMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
