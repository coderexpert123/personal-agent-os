import { createHash, timingSafeEqual } from 'crypto';
import {
  PEER_FRESH_MS, readShared, sharedPath, writeJson,
  type ClaimRequest, type PeerUsage, type Settings, type SyncReply, type SyncRequest, type UsageReport,
} from './store.js';

/**
 * The owner's side: the numbers of every linked computer, in memory, answered one request at a time.
 * `memory.json` is a backup, so a restart carries on where it was: a granted place is in it before the
 * answer goes out, anything else a second after the change.
 * This computer is an owner exactly while `owner.json` names at least one computer.
 */
export interface OwnerFile { machines: Record<string, { key_sha256: string }> }
interface Held { n: number; at: number; heard: number }
interface Machine { seen: number; hash: string | null; usage: UsageReport | null; held: Map<string, Held> }
interface Backup { settings: Settings; machines: Record<string, Omit<Machine, 'held'> & { held?: Record<string, Held> }> }

export interface OwnerAnswer {
  status: number;
  body: unknown;
  /** Something the other computers should hear about changed. */
  changed: boolean;
}
export interface LimitsOwner {
  /** Null when this computer is not an owner. */
  handle(verb: string, authorization: string | undefined, raw: string): OwnerAnswer | null;
  flush(): void;
}

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

function validSetting(key: string, v: unknown): boolean {
  if (/^(cli|model):./.test(key)) return typeof v === 'boolean' || v === null;
  return /^cap:./.test(key) && (v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 1));
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const count = (v: unknown): number => (typeof v === 'number' && v > 0 ? Math.floor(v) : 0);

function busyOf(usage: UsageReport): Map<string, number> {
  const out = new Map<string, number>();
  for (const a of Object.values(usage.assistants)) for (const [tag, n] of Object.entries(a.busy ?? {})) out.set(tag, count(n));
  return out;
}

export function createLimitsOwner(home: string, clock: () => number = Date.now): LimitsOwner {
  const backup = readShared<Backup>(home, 'memory');
  const settings: Settings = { ...(backup?.settings ?? {}) };
  let settingsRev: string | null = null;
  const machines = new Map<string, Machine>();
  for (const [name, m] of Object.entries(backup?.machines ?? {})) {
    machines.set(name, { ...m, held: new Map(Object.entries(m.held ?? {})) });
  }
  let saving: ReturnType<typeof setTimeout> | null = null;

  const flush = (): void => {
    if (saving !== null) write();
  };
  const write = (): void => {
    if (saving !== null) clearTimeout(saving);
    saving = null;
    try {
      writeJson(sharedPath(home, 'memory'), {
        settings,
        machines: Object.fromEntries([...machines].map(([n, m]) => [n, { ...m, held: Object.fromEntries(m.held) }])),
      } satisfies Backup);
    } catch (e) {
      console.error('shared limits: backup not written:', e instanceof Error ? e.message : e);
    }
  };
  const save = (): void => {
    if (saving !== null) return;
    saving = setTimeout(flush, 1000);
    saving.unref();
  };

  /** Runs of one computer. Its reports can arrive out of order (many processes there ask on their own), so
   *  an older count can only raise a newer one. */
  const setHeld = (m: Machine, tag: string, n: number, at: number, heard: number): void => {
    const cur = m.held.get(tag);
    if (cur && at <= cur.at) { cur.n = Math.max(cur.n, n); cur.heard = heard; return; }
    if (n === 0) m.held.delete(tag); else m.held.set(tag, { n, at, heard });
  };

  const sync = (name: string, m: Machine, req: SyncRequest, allowed: OwnerFile['machines']): OwnerAnswer => {
    const now = clock();
    let changed = false;
    m.seen = now;
    if (isObject(req.usage.data) && isObject(req.usage.data.assistants) && req.usage.hash !== m.hash) {
      m.usage = req.usage.data;
      m.hash = req.usage.hash;
      changed = true;
    }
    const need = m.hash !== req.usage.hash;
    if (!need && m.usage) {
      const busy = busyOf(m.usage);
      for (const tag of new Set([...busy.keys(), ...m.held.keys()])) setHeld(m, tag, busy.get(tag) ?? 0, req.at, now);
    }
    for (const [key, v] of Object.entries(req.settings?.changes ?? {})) {
      if (!validSetting(key, v) || (key in settings && settings[key] === v)) continue;
      settings[key] = v;
      settingsRev = null;
      changed = true;
    }
    if (changed) save();

    const ages: Record<string, number> = {};
    const list: PeerUsage[] = [];
    for (const [other, o] of [...machines].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (other === name || !(other in allowed) || !o.usage) continue;
      ages[other] = now - o.seen;
      const peer: PeerUsage = { machine: other, profile: String(o.usage.profile), same: {}, different: [] };
      for (const [cli, theirs] of Object.entries(o.usage.assistants)) {
        const ours = m.usage?.assistants[cli];
        if (!ours) continue;
        const { sub, ...rest } = theirs;
        if (sub === ours.sub) peer.same[cli] = rest; else peer.different.push(cli);
      }
      list.push(peer);
    }
    const body: SyncReply = { ok: true, need_usage: need, ages };
    const rev = sha256(JSON.stringify(list));
    if (rev !== req.peers_rev) body.peers = { rev, list };
    if (req.settings) {
      settingsRev ??= sha256(JSON.stringify(Object.entries(settings).sort(([a], [b]) => (a < b ? -1 : 1))));
      if (settingsRev !== req.settings.rev) body.settings = { rev: settingsRev, values: settings };
    }
    return { status: 200, body, changed };
  };

  const claim = (name: string, m: Machine, req: ClaimRequest): OwnerAnswer => {
    const now = clock();
    const sub = m.usage?.assistants[req.cli]?.sub;
    let elsewhere = 0;
    for (const [other, o] of machines) {
      if (other === name || sub === undefined || o.usage?.assistants[req.cli]?.sub !== sub) continue;
      const h = o.held.get(req.tag);
      if (h && now - Math.max(h.heard, o.seen) <= PEER_FRESH_MS) elsewhere += h.n;
    }
    const granted = req.holding + elsewhere <= req.cap;
    if (granted) {
      setHeld(m, req.tag, count(req.holding), req.at, now);
      write(); // a restart right after must not give the same place away again
    }
    return { status: 200, body: { ok: true, granted, elsewhere }, changed: false };
  };

  const refuse = (status: number, error: string): OwnerAnswer => ({ status, body: { ok: false, error }, changed: false });

  return {
    flush,
    handle(verb, authorization, raw) {
      const allowed = readShared<OwnerFile>(home, 'owner')?.machines;
      if (!allowed || Object.keys(allowed).length === 0) return null;
      const cred = /^Bearer ([\w.-]+):(\S+)$/.exec(authorization ?? '');
      const want = cred && Object.hasOwn(allowed, cred[1]) ? allowed[cred[1]].key_sha256 : undefined;
      if (!cred || !want || want.length !== 64 || !timingSafeEqual(Buffer.from(sha256(cred[2])), Buffer.from(want))) return refuse(401, 'unknown computer');
      let req: unknown;
      try { req = JSON.parse(raw); } catch { return refuse(400, 'not JSON'); }
      if (!isObject(req) || typeof req.at !== 'number') return refuse(400, 'bad request');
      let m = machines.get(cred[1]);
      if (!m) machines.set(cred[1], m = { seen: 0, hash: null, usage: null, held: new Map() });
      if (verb === 'sync' && isObject(req.usage) && typeof req.usage.hash === 'string') return sync(cred[1], m, req as unknown as SyncRequest, allowed);
      if (verb === 'claim' && typeof req.tag === 'string' && typeof req.cli === 'string' && typeof req.holding === 'number' && typeof req.cap === 'number') {
        return claim(cred[1], m, req as unknown as ClaimRequest);
      }
      return refuse(400, 'bad request');
    },
  };
}
