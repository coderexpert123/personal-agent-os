import { randomBytes } from 'crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import type { WorkerCooldown } from '../availability-store.js';
import type { QuotaStateFile } from '../model-router/quota-headroom.js';

/**
 * Shared limits: one computer holds the live numbers for every computer of one operator (24 Dec 2026).
 *
 * The OWNER's app server keeps them in memory (owner.ts) with a backup file. Every computer, the owner's
 * own included, talks to it over HTTP with its own key: a sync every few seconds (exchange.ts), and one
 * question before each worker starts (`roomFor`). This module is the leaf both sides share: the files
 * under `<PA_HOME>/shared-limits/`, their types, the request, and the question.
 *
 *   link.json      this computer's name, the owner's address and this computer's key (absent = not linked)
 *   owner.json     only on the owner: the computers that may talk to it, as key hashes
 *   memory.json    only on the owner: the backup of its memory
 *   accounts.json  one-way account fingerprints of the assistants here (shared-limits-check job)
 *   settings.json  the Models-page choices last agreed with the owner
 *   view.json      what the owner last said about the other computers
 */
export interface SharedLink { machine: string; url: string; key: string }

export interface Rest { until: string; last_event: string; classification: NonNullable<WorkerCooldown['classification']> }
export interface Credit { at: string; [k: string]: unknown }
/** What one computer knows about one assistant. */
export interface AssistantUsage {
  busy: Record<string, number>;
  learned: Record<string, { cap: number; lastRateLimitedAtMs: number }>;
  rests: Record<string, Rest>;
  quota?: QuotaStateFile;
  credit?: Credit;
}
/** What one computer tells the owner: only assistants whose account it can tell (`sub` = fingerprint). */
export interface UsageReport { profile: string; assistants: Record<string, AssistantUsage & { sub: string }> }
/** Another computer, as the owner describes it: details only for assistants on the same subscription. */
export interface PeerUsage { machine: string; profile: string; same: Record<string, AssistantUsage>; different: string[] }

export type SettingValue = boolean | number | null;
export type Settings = Record<string, SettingValue>;

export interface SyncRequest {
  at: number;
  usage: { hash: string; data?: UsageReport };
  peers_rev: string | null;
  settings: { rev: string | null; changes: Settings } | null;
}
export interface SyncReply {
  ok: true;
  need_usage: boolean;
  /** Milliseconds since each other computer was last heard. */
  ages: Record<string, number>;
  peers?: { rev: string; list: PeerUsage[] };
  settings?: { rev: string; values: Settings };
}
export interface ClaimRequest { at: number; cli: string; tag: string; holding: number; cap: number }

/** What this computer last heard, for the Models page and for when the owner cannot be reached. */
export interface SharedView {
  at: number;
  /** Since when the owner has not answered; null while it does. */
  down_since: number | null;
  /** Assistant switches from another computer that would have left this one with none able to start. */
  held: boolean;
  /** Assistants set up here, to tell which one a limit tag belongs to. */
  workers: string[];
  peers: Array<{ machine: string; profile: string; at: number; same: string[]; different: string[]; busy: Record<string, number> }>;
  /** Rests taken over from another computer: key → that record's `last_event`. */
  imported: Record<string, string>;
}

/** A computer silent for longer than this counts as running nothing. */
export const PEER_FRESH_MS = 5 * 60_000;
export const API_PREFIX = '/api/v1/shared-limits/';

export type SharedFile = 'link' | 'owner' | 'memory' | 'accounts' | 'settings' | 'view';
export const sharedPath = (home: string, name: SharedFile): string => join(home, 'shared-limits', `${name}.json`);

export function readShared<T>(home: string, name: SharedFile): T | null {
  try { return JSON.parse(readFileSync(sharedPath(home, name), 'utf8')) as T; } catch { return null; }
}

/** Owner-only file mode: two of these files hold keys. */
export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
}

export function readLink(home: string): SharedLink | null {
  const l = readShared<SharedLink>(home, 'link');
  return l && l.machine && l.url && l.key ? l : null;
}

export const readView = (home: string): SharedView | null => {
  const v = readShared<SharedView>(home, 'view');
  return Array.isArray(v?.peers) ? v : null;
};

/** The assistant a limit tag belongs to: the longest name it starts with. */
export function cliOfTag(tag: string, names: readonly string[]): string | undefined {
  return names.filter((n) => tag === n || tag.startsWith(`${n}-`)).sort((a, b) => b.length - a.length)[0];
}

/** One request to the owner. A connection the other side had just closed is tried once more. */
export async function callOwner<T>(link: SharedLink, verb: 'sync' | 'claim', body: unknown, timeoutMs: number): Promise<T> {
  const signal = AbortSignal.timeout(timeoutMs);
  const send = () => fetch(new URL(API_PREFIX + verb, link.url), {
    method: 'POST', signal, body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${link.machine}:${link.key}` },
  });
  const res = await send().catch((e) => { if (signal.aborted) throw e; return send(); });
  if (!res.ok) throw new Error(`owner answered ${res.status}`);
  return await res.json() as T;
}

const CLAIM_TIMEOUT_MS = 1500;

/**
 * May this computer run `holding` workers of `tag`, the one about to start included? The owner answers
 * for every computer on the same subscription, one question at a time, so two can never take the last
 * place together. Unreachable owner: the last numbers heard decide.
 */
export async function roomFor(home: string, tag: string, cap: number, countHolding: () => number): Promise<boolean> {
  const link = readLink(home);
  const view = link && readView(home);
  if (!view) return true;
  const cli = cliOfTag(tag, view.workers);
  const sharing = view.peers.filter((p) => cli !== undefined && p.same.includes(cli));
  if (cli === undefined || sharing.length === 0) return true;
  // Stamped BEFORE counting: the owner orders this computer's reports by it.
  const at = Date.now();
  const holding = countHolding();
  try {
    const req: ClaimRequest = { at, cli, tag, holding, cap };
    return (await callOwner<{ granted: boolean }>(link, 'claim', req, CLAIM_TIMEOUT_MS)).granted;
  } catch {
    const away = sharing.filter((p) => Date.now() - p.at <= PEER_FRESH_MS).reduce((n, p) => n + (Number(p.busy[tag]) || 0), 0);
    return holding + away <= cap;
  }
}
