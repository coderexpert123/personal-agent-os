import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { parse as parseYaml } from 'yaml';
import {
  loadFaultStreaks, loadState, saveState, withRateLimitStoreLock,
  type RateLimitClassification, type WorkerCooldown,
} from '../availability-store.js';
import { adoptLearnedCaps, heldSlotCounts, readModelConcurrency, setOperatorCaps, type ModelConcurrencyState } from '../model-concurrency.js';
import { readQuotaStates, writeQuotaState } from '../model-router/quota-headroom.js';
import { readProfileBlockSync } from '../profiles.js';
import { sha256 } from './owner.js';
import {
  PEER_FRESH_MS, callOwner, cliOfTag, readLink, readShared, readView, sharedPath, writeJson,
  type AssistantUsage, type Credit, type PeerUsage, type Settings, type SharedView, type SyncReply, type SyncRequest, type UsageReport,
} from './store.js';

/**
 * One computer's side of the shared limits: tell the owner what changed here, take over what changed
 * elsewhere. The app server runs `startSharedLimits`; a computer without link.json does nothing.
 *
 * Shared by every linked computer: assistant switches, model switches, worker limits the operator set.
 * Shared only between computers whose assistant is on the SAME subscription: usage and credit readings,
 * limits hit, learned worker limits, running work. Refusal texts, account names and keys never leave.
 */
const SYNC_EVERY_MS = 5_000;
const SYNC_TIMEOUT_MS = 8_000;
/** The view is rewritten and peers' limits re-applied this often even when nothing changed. */
const REFRESH_MS = 60_000;
const LEARNED_TTL_MS = 7 * 86_400_000;

/** Refusals that speak for the whole account. Bursts, sign-in faults and crashes stay local. */
const ACCOUNT_WIDE: ReadonlySet<string> = new Set<RateLimitClassification>([
  'quota-daily', 'quota-exhausted', 'usage-limit-session', 'account-exhausted', 'free-tier-exhausted',
]);

interface RosterEntry { name: string; manual_only: boolean }
export function readRoster(home: string): RosterEntry[] {
  try {
    const cfg = parseYaml(readFileSync(join(home, 'config.yaml'), 'utf8')) as { workers?: Array<{ name?: unknown; manual_only?: unknown }> };
    return (cfg.workers ?? []).filter((w) => typeof w?.name === 'string').map((w) => ({ name: w.name as string, manual_only: w.manual_only === true }));
  } catch {
    return [];
  }
}

const cliOfKey = (key: string): string => key.split('::')[0];

function readCredits(home: string): Record<string, Credit> {
  const out: Record<string, Credit> = {};
  try {
    for (const n of readdirSync(join(home, 'credit-state'))) {
      if (!n.endsWith('.json')) continue;
      try {
        const c = JSON.parse(readFileSync(join(home, 'credit-state', n), 'utf8')) as Credit;
        if (typeof c?.at === 'string') out[n.slice(0, -5)] = c;
      } catch { /* half-written: next round */ }
    }
  } catch { /* no credit readings here */ }
  return out;
}

// --- Usage ---------------------------------------------------------------------

export async function collectUsage(home: string, names: readonly string[], now: number): Promise<UsageReport> {
  const subs = readShared<{ subs: Record<string, string> }>(home, 'accounts')?.subs ?? {};
  const assistants: UsageReport['assistants'] = {};
  for (const cli of names) if (subs[cli]) assistants[cli] = { sub: subs[cli], busy: {}, learned: {}, rests: {} };
  const of = (cli: string | undefined) => (cli === undefined ? undefined : assistants[cli]);

  for (const [tag, n] of Object.entries(heldSlotCounts(home)).sort()) {
    const a = of(cliOfTag(tag, names));
    if (a) a.busy[tag] = n;
  }
  for (const [tag, r] of Object.entries((await readModelConcurrency(home)).groups)) {
    const a = of(cliOfTag(tag, names));
    if (a && r.source === 'learned' && r.lastRateLimitedAtMs !== null && now - r.lastRateLimitedAtMs < LEARNED_TTL_MS) {
      a.learned[tag] = { cap: r.cap, lastRateLimitedAtMs: r.lastRateLimitedAtMs };
    }
  }
  for (const [key, r] of Object.entries(await loadState())) {
    const a = of(cliOfKey(key));
    if (!a || r.shared_from || !r.classification || !ACCOUNT_WIDE.has(r.classification)) continue;
    if (Date.parse(r.cooldown_until) > now) a.rests[key] = { until: r.cooldown_until, last_event: r.last_event, classification: r.classification };
  }
  for (const [cli, f] of Object.entries(await readQuotaStates(join(home, 'quota-state')))) {
    const a = of(cli);
    if (a && !f.error && f.source !== 'estimate' && f.source !== 'none' && f.windows?.length > 0) a.quota = f;
  }
  for (const [cli, c] of Object.entries(readCredits(home))) {
    const a = of(cli);
    if (a) a.credit = c;
  }
  return { profile: readProfileBlockSync(join(home, 'config.yaml'))?.name ?? 'default', assistants };
}

/** Bring what the other computers know into this one. Returns the rests taken over, for the view. */
export async function applyPeers(
  home: string, names: readonly string[], peers: readonly PeerUsage[], ages: Record<string, number>, now: number,
): Promise<Record<string, string>> {
  const before = readView(home)?.imported ?? {};
  const imported: Record<string, string> = {};
  const ownQuota = await readQuotaStates(join(home, 'quota-state'));
  const ownCredit = readCredits(home);
  const time = (iso: string | undefined): number => Date.parse(iso ?? '') || 0;
  const shared = (p: PeerUsage): Array<[string, AssistantUsage]> => Object.entries(p.same).filter(([cli]) => names.includes(cli));

  for (const p of peers) {
    for (const [cli, a] of shared(p)) {
      if (a.quota && time(a.quota.at) > time(ownQuota[cli]?.at)) {
        await writeQuotaState({ ...a.quota, worker: cli }, join(home, 'quota-state'));
        ownQuota[cli] = a.quota;
      }
      if (a.credit && time(a.credit.at) > time(ownCredit[cli]?.at)) {
        writeJson(join(home, 'credit-state', `${cli}.json`), a.credit);
        ownCredit[cli] = a.credit;
      }
      await adoptLearnedCaps(Object.fromEntries(Object.entries(a.learned).filter(([t]) => cliOfTag(t, names) === cli)), home);
    }
  }

  const streaks = await loadFaultStreaks();
  await withRateLimitStoreLock(async () => {
    const state = { ...(await loadState()) };
    let changed = false;
    for (const p of peers) {
      const live = shared(p).flatMap(([cli, a]) => Object.entries(a.rests).filter(([k, r]) => cliOfKey(k) === cli && Date.parse(r.until) > now));
      for (const [key, r] of live) {
        const mine = state[key];
        // Lifted here since it was taken over (it worked, or was cleared by hand): do not put it back.
        if (!mine && before[key] === r.last_event) { imported[key] = r.last_event; continue; }
        const worked = key.includes('::') ? undefined : streaks[key]?.last_success_at;
        if (worked && Date.parse(worked) > Date.parse(r.last_event)) continue;
        if (mine && Date.parse(mine.cooldown_until) >= Date.parse(r.until)) {
          if (mine.shared_from === p.machine) imported[key] = r.last_event;
          continue;
        }
        const rest: WorkerCooldown = {
          cooldown_until: r.until, last_event: r.last_event, classification: r.classification,
          reason: `Limit reached from ${p.profile}, on the same subscription`, shared_from: p.machine,
        };
        state[key] = rest;
        imported[key] = r.last_event;
        changed = true;
      }
      // The computer that hit the limit no longer rests it: neither does this one.
      if ((ages[p.machine] ?? Infinity) > PEER_FRESH_MS) continue;
      const liveKeys = new Set(live.map(([k]) => k));
      for (const [key, r] of Object.entries(state)) {
        if (r.shared_from === p.machine && !liveKeys.has(key)) { delete state[key]; changed = true; }
      }
    }
    if (changed) await saveState(state);
  });
  return imported;
}

// --- Models-page choices ---------------------------------------------------------

interface Prefs { cli: Record<string, boolean>; model: Record<string, boolean> }

/** Parsed file; null when there is none. Throws when it cannot be read right now: a choice that is only
 *  unreadable must never look like a choice that was removed. */
function readOrAbsent<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}
const prefsPath = (home: string): string => join(home, 'model-prefs.json');

function readPrefs(home: string): Prefs | null {
  const p = readOrAbsent<Partial<Prefs>>(prefsPath(home));
  return p && { cli: { ...(p.cli ?? {}) }, model: { ...(p.model ?? {}) } };
}

/** The choices set here, and which kinds have no file (then the shared copy fills it again). */
export function readLocalSettings(home: string): { values: Settings; missing: RegExp | null } {
  const values: Settings = {};
  const prefs = readPrefs(home);
  for (const kind of ['cli', 'model'] as const) {
    for (const [k, v] of Object.entries(prefs?.[kind] ?? {})) if (typeof v === 'boolean') values[`${kind}:${k}`] = v;
  }
  const limits = readOrAbsent<ModelConcurrencyState>(join(home, 'model-concurrency.json'));
  for (const [tag, row] of Object.entries(limits?.groups ?? {})) if (row.source === 'operator') values[`cap:${tag}`] = row.cap;
  const missing = [...(prefs ? [] : ['cli', 'model']), ...(limits ? [] : ['cap'])];
  return { values, missing: missing.length > 0 ? new RegExp(`^(${missing.join('|')}):`) : null };
}

/** What changed here since the last agreement. A removed limit is a change to automatic (null). */
export function settingChanges(local: Settings, agreed: Settings): Settings {
  const out: Settings = {};
  for (const key of new Set([...Object.keys(local), ...Object.keys(agreed)])) {
    const mine = local[key] ?? null;
    if (mine !== (agreed[key] ?? null)) out[key] = mine;
  }
  return out;
}

/**
 * Write the shared choices here. `sent` is what this computer had when it asked: a choice made here since
 * then is left alone and goes out next round. Returns the new agreement, and whether the assistant
 * switches were held back because they would leave this computer with none able to start by itself.
 */
export async function applySettings(home: string, sent: Settings, values: Settings): Promise<{ agreed: Settings; held: boolean }> {
  const auto = readRoster(home).filter((w) => !w.manual_only);
  const startsOne = (cli: Record<string, boolean>): boolean => auto.length === 0 || auto.some((w) => cli[w.name] !== false);
  const now = readLocalSettings(home).values;
  const prefs = readPrefs(home) ?? { cli: {}, model: {} };
  const next: Prefs = { cli: { ...prefs.cli }, model: { ...prefs.model } };
  const caps: Record<string, number | null> = {};
  const agreed: Settings = {};
  let prefsChanged = false;
  for (const [key, v] of Object.entries(values)) {
    const had = sent[key] ?? null;
    const have = now[key] ?? null;
    if (have !== had) { agreed[key] = had; continue; }
    agreed[key] = v;
    if (have === v) continue;
    const kind = key.slice(0, key.indexOf(':'));
    const id = key.slice(kind.length + 1);
    if (kind === 'cap') { caps[id] = v as number | null; continue; }
    const into = next[kind as 'cli' | 'model'];
    if (typeof v === 'boolean') into[id] = v; else delete into[id];
    prefsChanged = true;
  }
  const held = !startsOne(next.cli) && startsOne(prefs.cli);
  if (held) {
    next.cli = prefs.cli;
    for (const key of Object.keys(agreed)) if (key.startsWith('cli:')) agreed[key] = now[key] ?? null;
  }
  // No await between reading the switches above and writing them here.
  if (prefsChanged) writeJson(prefsPath(home), next);
  if (Object.keys(caps).length > 0) await setOperatorCaps(caps, home);
  return { agreed, held };
}

// --- The round -------------------------------------------------------------------

/** What this process remembers between rounds; all of it can be lost. */
export interface RoundMemory { acked: string | null; peersRev: string | null; peers: PeerUsage[]; refreshed: number }
export const newRound = (): RoundMemory => ({ acked: null, peersRev: null, peers: [], refreshed: 0 });

/** One exchange with the owner. False = not linked. Throws when the owner did not answer. */
export async function syncOnce(home: string, mem: RoundMemory): Promise<boolean> {
  const link = readLink(home);
  if (!link) return false;
  const names = readRoster(home).map((w) => w.name);
  const at = Date.now();
  const usage = await collectUsage(home, names, at);
  const hash = sha256(JSON.stringify(usage));

  let local: Settings | null = null;
  let agreement: { rev: string; values: Settings } | null = null;
  // With the limits switched off (PA_MODEL_CONCURRENCY=0) none can be written here, so none are agreed.
  if (process.env.PA_MODEL_CONCURRENCY !== '0') {
    try {
      const read = readLocalSettings(home);
      local = read.values;
      agreement = readShared(home, 'settings');
      if (agreement && read.missing && Object.entries(agreement.values).some(([k, v]) => v !== null && read.missing!.test(k))) agreement = null;
    } catch { /* unreadable this moment: next round */ }
  }
  const req: SyncRequest = {
    at, usage: { hash, ...(mem.acked === hash ? {} : { data: usage }) }, peers_rev: mem.peersRev,
    settings: local && { rev: agreement?.rev ?? null, changes: agreement ? settingChanges(local, agreement.values) : {} },
  };
  let reply: SyncReply;
  let view = readView(home);
  try {
    reply = await callOwner<SyncReply>(link, 'sync', req, SYNC_TIMEOUT_MS);
    if (reply.need_usage) reply = await callOwner<SyncReply>(link, 'sync', { ...req, usage: { hash, data: usage } }, SYNC_TIMEOUT_MS);
  } catch (e) {
    if (view?.down_since == null) {
      view = view ?? { at: 0, down_since: null, held: false, workers: names, peers: [], imported: {} };
      writeJson(sharedPath(home, 'view'), { ...view, down_since: at } satisfies SharedView);
    }
    mem.acked = null;
    throw e;
  }
  mem.acked = hash;

  let held = view?.held ?? false;
  if (local && reply.settings) {
    const done = await applySettings(home, local, reply.settings.values);
    writeJson(sharedPath(home, 'settings'), { rev: reply.settings.rev, values: done.agreed });
    held = done.held;
  }
  const fresh = reply.peers !== undefined;
  if (reply.peers) { mem.peers = reply.peers.list; mem.peersRev = reply.peers.rev; }
  if (fresh || view === null || view.down_since !== null || held !== view.held || at - mem.refreshed >= REFRESH_MS) {
    const imported = await applyPeers(home, names, mem.peers, reply.ages, at);
    writeJson(sharedPath(home, 'view'), {
      at, down_since: null, held, workers: names, imported,
      peers: mem.peers.map((p) => ({
        machine: p.machine, profile: p.profile, at: at - (reply.ages[p.machine] ?? 0), same: Object.keys(p.same), different: p.different,
        busy: Object.assign({}, ...Object.values(p.same).map((a) => a.busy)) as Record<string, number>,
      })),
    } satisfies SharedView);
    mem.refreshed = at;
  }
  return true;
}

export interface SharedLimitsLoop {
  /** Something changed here (a switch, a worker limit): tell the owner now. */
  nudge(): void;
  stop(): void;
}

/** Keeps this computer in step with the owner until stopped. */
export function startSharedLimits(home: string): SharedLimitsLoop {
  const mem = newRound();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let again = false;
  let stopped = false;
  const round = async (): Promise<void> => {
    if (running) { again = true; return; }
    if (timer) clearTimeout(timer);
    running = true;
    again = false;
    try { await syncOnce(home, mem); } catch { /* the view says since when; shared-limits-check tells the operator */ }
    running = false;
    if (stopped) return;
    timer = setTimeout(() => void round(), again ? 0 : SYNC_EVERY_MS);
    timer.unref();
  };
  timer = setTimeout(() => void round(), 1000);
  timer.unref();
  return {
    nudge: () => void round(),
    stop: () => { stopped = true; if (timer) clearTimeout(timer); },
  };
}
