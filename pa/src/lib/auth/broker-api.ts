/**
 * In-process call surface over the auth broker (Phase B relogin wave,
 * 2026-09-23 spec WP-2) — the reusable guts of `commands/auth.ts` lifted so
 * the relogin driver (`relogin-driver.ts`) can mint/wait/close broker
 * requests without shelling back through the CLI. `commands/auth.ts` keeps
 * CLI parsing + the frozen one-JSON-line contract and delegates here; this
 * module carries the mechanics.
 *
 *  - `mintRequest`   — everything `pa auth request` does (tenant resolution,
 *                      standing-conversation reuse, createInputRequest, the
 *                      `auth_url` params merge, writeRow, quiet notify).
 *  - `waitRequest`   — the `pa auth wait` poll loop + answered-result
 *                      semantics, returned as data (the CLI formats it).
 *  - `deliverAnswer` — the `pa auth answer` answerAndResume path.
 *  - `closeRequest`  — Phase B addition: store-row status transition +
 *                      `UPDATE input_requests SET status = ?` via the same
 *                      direct-SQL precedent `commands/auth.ts` uses for
 *                      `--url` (the ledger's status vocabulary is
 *                      `pending|answered|expired|cancelled`). Display-only
 *                      requests (device-flow) get closed `answered` on
 *                      child success — the operator DID perform the auth;
 *                      the widget must not stay pending.
 *  - `readSecretAnswer` — S3/S4 `waitRequest` returns a `pointer`; this
 *                      reads the pointer file to obtain the value. NEVER
 *                      logged, never placed in a JSON result (C7 invariant).
 *  - `updateRequestAuthUrl` — evergreen sign-in card (2026-09-28): rotate a
 *                      widget row's `auth_url` in place and revive an
 *                      `expired` one, so the relogin re-drive loop keeps ONE
 *                      card per run instead of minting a pileup. The revive
 *                      moves BOTH stores (AI-396): the ledger row back to
 *                      `pending` and the broker row out of its terminal status,
 *                      because the auto-relogin dedup reads the broker row.
 *
 * Deps inject `loadVoiceInboxModules`/`repoRootFn` exactly like
 * `AuthCommandDeps` — tests pass the same fakes `auth-cmd.test.ts` builds.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import lockfile from 'proper-lockfile';
import { safeLockOptions } from '../safe-lock.js';
import { AUTH_SHAPES, SHAPE_DEFAULT_EXPIRY_SECONDS, widgetForShape, type AuthShape } from './shapes.js';
import {
  listRows,
  markPending,
  readRow,
  readStanding,
  requestsDir,
  touchExpiry,
  writeRow,
  writeStanding,
  type AuthRequestRow,
} from './store.js';
import {
  loadVoiceInboxModules as defaultLoadVoiceInboxModules,
  type VoiceInboxLedgerModules,
} from './ledger-bridge.js';
import { repoRootFromModule } from '../git-root.js';
import { resolveNotifyTopic } from '../notify.js';
import { notifyAttention, type AttentionOpts } from '../attention.js';
import { log } from '../log.js';
import { tenantRole } from '../voice-inbox-ledger.js';
import { readVoiceInboxRoutingFileConfig } from '../voice-inbox-routing-config.js';

export interface BrokerDeps {
  loadVoiceInboxModules?: (repoRoot: string) => Promise<VoiceInboxLedgerModules>;
  repoRootFn?: () => Promise<string>;
  /** Attention seam (2026-09-30, spec WP5): `mintRequest`'s per-mint notify
   *  fires through this, so a test can prove the push DID or DID NOT happen
   *  instead of inferring it from the absence of a toast. Default: the real
   *  `notifyAttention`. */
  notifyFn?: (subject: string, body: string, opts?: AttentionOpts) => Promise<unknown>;
}

export interface MintRequestInput {
  shape: AuthShape;
  provider: string;
  prompt?: string;
  url?: string;
  userCode?: string;
  options?: string[];
  confirmable?: boolean;
  taskId?: string;
  tenantId?: string;
  expiresSeconds?: number;
  /** Pin the mint's new task into this conversation (re-drive iterations
   *  reuse the run's first-mint conversation instead of re-entering the
   *  standing one). Also exposed as `pa auth request --conversation` (2026-10-18)
   *  so a worker without a live --task can name the thread that triggered the
   *  request explicitly. */
  conversationId?: string;
  /** Mint into a brand-new conversation, never the tenant's standing one
   *  (2026-09-28, agy phone-reauth E2E): a relogin run's re-drive loop mints
   *  up to redrive_max+1 tasks; in the standing conversation the dead
   *  superseded rows bury the live card — "attached to an older card". One
   *  fresh conversation per run keeps the newest card on a fresh row. */
  freshConversation?: boolean;
  /** Suppress this mint's own attention push (2026-09-30, spec deviation D1).
   *  `mintRequest` has ALWAYS paged the operator per mint; the relogin driver
   *  passes `notify: false` on every mint because it fires ONE
   *  once-per-run push itself (the first completable card), and per-mint
   *  pushes would double-fire on iteration 1 and re-push on every fallback
   *  remint. Absent (every non-driver caller, `pa auth request` included) ⇒
   *  today's behavior, unchanged. */
  notify?: boolean;
  /** Refuse when another conversation is already waiting for a one-time code
   *  from the same website: a second code request kills the first code. */
  refuseIfCodePending?: boolean;
  /** The caller holds the PKCE verifier for `url` (a worker that ran the CLI
   *  login in its own pty and passed the hosted URL to `pa auth request
   *  --url`). Stamps `params.link_owner = 'caller'` so a tap serves the
   *  stored url instead of looking for a relogin run. Absent for the relogin
   *  driver, whose links are published on its run record. */
  linkOwnedByCaller?: boolean;
  /** Refuse while the person is using a page shared into the task's
   *  conversation: they may just have done what the question asks for. */
  refuseIfPageInUse?: boolean;
}

export interface MintRequestResult {
  requestId: string;
  taskId: string;
  tenantId: string;
  expiresAt: string;
  /** The task's conversation — callers doing bounded re-mints (the relogin
   *  re-drive loop) pass this back as `conversationId` so all of a run's
   *  cards share one fresh conversation. */
  conversationId: string;
}

export interface WaitRequestResult {
  /** `aborted` is the caller's own cancel (`opts.signal`) — the driver
   *  abandons a superseded poll so it cannot hold the process open for the
   *  rest of the wait timeout. It is NOT a card outcome: the row is
   *  untouched, and the CLI never sends a signal, so it can only appear
   *  in the relogin driver. Same outward "not resolved" class as
   *  `timeout` everywhere the status is printed. */
  status: 'answered' | 'expired' | 'timeout' | 'aborted';
  /** Why an unanswered wait ended early: a newer message closed the question,
   *  or the person worked on the shared page (the question stays open). */
  reason?: 'newer_message' | 'page_used';
  /** With `newer_message`: the task that holds the conversation now. */
  newerTask?: string;
  kind?: string;
  value?: string;
  approved?: boolean;
  pointer?: string | null;
}

export interface UpdateAuthUrlResult {
  requestId: string;
  provider: string;
  status: 'pending' | 'answered' | 'expired' | 'cancelled';
  changed: boolean;
}

function defaultPromptForShape(shape: AuthShape): string {
  switch (shape) {
    case 'S1':
      return 'Authorization needed — open the link and approve.';
    case 'S2':
      return 'Authorization needed — open the link and enter the code shown.';
    case 'S3':
      return 'Enter the code shown on your other device.';
    case 'S4':
      return 'Provide the requested value.';
    case 'S5':
      return 'Please respond.';
    default:
      return 'Authorization needed.';
  }
}

/** They paused this long after a touch, so the page can be read. Longer than
 *  the 10 s between two logged scrolls (voice-inbox routes-live.ts). */
const PAGE_SETTLED_MS = 12_000;
/** A touch this recent may have been the very step a new question asks for. */
const PAGE_IN_USE_MS = 60_000;

/** The task at the end of the "replaced by a newer message" chain that starts
 *  at `task`, inside its conversation; undefined when nothing replaced it. */
function successorOf(modules: VoiceInboxLedgerModules, db: any, tenantId: string, task: any): any {
  let current = task;
  for (let hops = 0; hops < 20 && current?.state === 'cancelled'; hops++) {
    let next: unknown;
    try {
      const row = db
        .prepare(
          `SELECT payload_json FROM events WHERE tenant_id = ? AND task_id = ? AND kind = 'task.cancelled'
           ORDER BY event_id DESC LIMIT 1`
        )
        .get(tenantId, current.task_id) as { payload_json: string } | undefined;
      const by = row ? (JSON.parse(row.payload_json) as Record<string, unknown>) : {};
      next = by.superseded_by ?? by.redirected_by ?? by.started_instead_as;
    } catch {
      break;
    }
    const found = typeof next === 'string' ? modules.ledger.getTask(db, tenantId, next) : undefined;
    if (!found || found.conversation_id !== task.conversation_id) break;
    current = found;
  }
  return current === task ? undefined : current;
}

/** When the person last touched a page shared into this conversation (ms). */
function lastPageUse(db: any, tenantId: string, conversationId: string): number | undefined {
  try {
    const row = db
      .prepare(
        `SELECT MAX(ts) AS ts FROM events
         WHERE task_id IN (SELECT task_id FROM tasks WHERE tenant_id = ? AND conversation_id = ?)
           AND kind = 'task.progress' AND payload_json LIKE '{"live_input"%'`
      )
      .get(tenantId, conversationId) as { ts: string | null } | undefined;
    const at = Date.parse(row?.ts ?? '');
    return Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined;
  }
}

async function resolveFallbackTopic(): Promise<string> {
  const { chat_id, thread_id } = await resolveNotifyTopic();
  return `${chat_id}_${thread_id}`;
}

function resolveTenant(db: any, tenantFlag: string | undefined): string | undefined {
  if (tenantFlag) return tenantFlag;
  if (process.env.PA_AUTH_TENANT) return process.env.PA_AUTH_TENANT;
  // Account isolation C33 (2026-11-23) + WP-18 (2026-11-26): a machine-started
  // sign-in card (link, device code) belongs to the operator. Both ledger
  // fallbacks consider ONLY operator-role tenants; with none resolving,
  // nothing is delivered — never a member. On a ledger whose `tenants` has a
  // `role` column the filter runs in SQL; otherwise the legacy C33 loop (the
  // fail-closed per-row reader, where an unreadable role is NOT operator)
  // stays, so the §3.9.7 item-5 rule holds.
  let rows: Array<{ tenant_id: string }>;
  let operators: string[];
  const hasRoleColumn = (db.prepare('PRAGMA table_info(tenants)').all() as Array<{ name: string }>)
    .some((c) => c.name === 'role');
  if (hasRoleColumn) {
    rows = db.prepare('SELECT tenant_id FROM tenants').all() as Array<{ tenant_id: string }>;
    operators = (
      db.prepare("SELECT tenant_id FROM tenants WHERE role = 'operator'").all() as Array<{ tenant_id: string }>
    ).map((r) => r.tenant_id);
    if (operators.length === 1) return operators[0];
    if (operators.length > 1) {
      // Several operator tenants: the one whose input_request is newest.
      const ask = db
        .prepare(
          `SELECT ir.tenant_id FROM input_requests ir JOIN tenants t ON t.tenant_id = ir.tenant_id
           WHERE t.role = 'operator' ORDER BY ir.created_at DESC LIMIT 1`,
        )
        .get() as { tenant_id: string } | undefined;
      if (ask) return ask.tenant_id;
    }
  } else {
    // Legacy (no `role` column): the C33 loop, byte-identical.
    rows = db.prepare('SELECT tenant_id FROM tenants').all() as Array<{ tenant_id: string }>;
    operators = rows.filter((r) => tenantRole(db, r.tenant_id) === 'operator').map((r) => r.tenant_id);
    if (operators.length === 1) return operators[0];
    if (operators.length > 1) {
      const asks = db
        .prepare('SELECT tenant_id FROM input_requests ORDER BY created_at DESC')
        .all() as Array<{ tenant_id: string }>;
      for (const ask of asks) {
        if (operators.includes(ask.tenant_id)) return ask.tenant_id;
      }
    }
  }
  log('warn', 'auth-broker', 'auth card not delivered: no operator-role tenant resolved (a member tenant is never a fallback)', {
    tenantRows: rows.length,
    operatorTenants: operators.length,
  });
  return undefined;
}

async function openModulesAndDb(deps: BrokerDeps): Promise<{ modules: VoiceInboxLedgerModules; db: any }> {
  const repoRootFn = deps.repoRootFn ?? (() => repoRootFromModule(__filename));
  const loadModulesFn = deps.loadVoiceInboxModules ?? defaultLoadVoiceInboxModules;
  const repoRoot = await repoRootFn();
  const modules = await loadModulesFn(repoRoot);
  const db = modules.ledger.openLedger(modules.config.ledgerPath());
  return { modules, db };
}

/** Resolution of WHERE a mint lands (task binding + conversation pinning),
 *  split out of `mintRequest` so the target is a definite `{ taskId,
 *  conversationId }` on every return path.
 *
 *  A finished task no longer throws (2026-10-18, vi-43d391e46e2b account-OTP
 *  misroute): a worker re-minting against a task that completed between its
 *  dispatch and the mint used to get the "created from running" throw, and
 *  its unbound retry then landed wherever the tenant's standing pointer
 *  pointed — for a month that was the AI-platform thread, so the operator's
 *  account-OTP card materialized in an unrelated conversation. Now a FOUND but
 *  non-running task takes the run-scoped path pinned to THAT task's
 *  conversation: a fresh task carries the card, answerAndResume still
 *  operates on a running task (the ledger invariant the old throw guarded),
 *  and the standing pointer is never consulted — the code goes back to the
 *  thread that triggered it. An UNKNOWN taskId still throws: a caller that
 *  names a task that never existed is a bug worth surfacing, not routing.
 */
async function resolveMintTarget(
  modules: VoiceInboxLedgerModules,
  db: any,
  tenantId: string,
  input: MintRequestInput,
  prompt: string
): Promise<{ taskId: string; conversationId: string }> {
  if (input.taskId) {
    const task = modules.ledger.getTask(db, tenantId, input.taskId);
    if (!task) {
      throw new Error(`pa auth: task ${input.taskId} not found for tenant ${tenantId}`);
    }
    if (task.state === 'running') {
      return { taskId: input.taskId, conversationId: task.conversation_id };
    }
    // Replaced by a newer message: the run goes on under that one, so the
    // question belongs there, not on an extra message in the thread.
    const successor = successorOf(modules, db, tenantId, task);
    if (successor?.state === 'running') {
      return { taskId: successor.task_id, conversationId: successor.conversation_id };
    }
    // An extra message would close the question that is already open there.
    const holder = successor ?? task;
    const open = holder.state === 'awaiting_input' &&
      db.prepare(`SELECT 1 FROM input_requests WHERE tenant_id = ? AND task_id = ? AND status = 'pending' LIMIT 1`)
        .get(tenantId, holder.task_id) !== undefined;
    if (open) {
      throw new Error(
        `pa auth: task ${holder.task_id} already has an open question. Wait on that one, or close it first with ` +
        `task_input.py cancel --task ${holder.task_id}.`);
    }
    // Found but finished — pin the fresh mint to the finished task's own
    // conversation (fall through to the run-scoped path below).
    return mintIntoConversation(modules, db, tenantId, task.conversation_id, prompt);
  }
  // Run-scoped conversation (relogin): freshConversation mints a new
  // conversation on the first iteration; later iterations pin to the
  // conversation_id mintRequest returned. Run-scoped mints never touch
  // the tenant's standing conversation. `--conversation` (2026-10-18) is the
  // worker-facing form of the same pin.
  if (input.freshConversation === true || input.conversationId !== undefined) {
    return mintIntoConversation(modules, db, tenantId, input.conversationId, prompt);
  }
  const standing = readStanding();
  const minted = await mintIntoConversation(modules, db, tenantId, standing[tenantId]?.conversation_id, prompt);
  if (standing[tenantId] === undefined) {
    standing[tenantId] = { conversation_id: minted.conversationId };
    writeStanding(standing);
  }
  return minted;
}

/** Create the carrier task for a mint inside `conversationId` (undefined ⇒
 *  the ledger default) and walk it received → routed → running. */
async function mintIntoConversation(
  modules: VoiceInboxLedgerModules,
  db: any,
  tenantId: string,
  conversationId: string | undefined,
  prompt: string
): Promise<{ taskId: string; conversationId: string }> {
  const task = modules.ledger.createTask(db, tenantId, {
    source: 'text',
    requestText: prompt,
    conversationId,
  });
  // Account-isolation C21c (WP-18, 2026-11-26): a member tenant's mint routes
  // to the voice-inbox inbox topic, never the operator's notify topic — the
  // operator fallback would hand a member's sign-in card to the operator's
  // own thread. Fail-closed role read on the handle mintRequest already
  // holds; an operator keeps resolveFallbackTopic() byte-identical.
  const fallbackTopic = tenantRole(db, tenantId) === 'operator'
    ? await resolveFallbackTopic()
    : (readVoiceInboxRoutingFileConfig().inboxTopic ?? '0_0');
  modules.ledger.transitionTask(db, tenantId, task.task_id, 'routed', {
    eventKind: 'task.routed',
    routedTo: fallbackTopic,
  });
  modules.ledger.transitionTask(db, tenantId, task.task_id, 'running', {
    eventKind: 'task.progress',
    eventPayload: { step: 'auth' },
  });
  return { taskId: task.task_id, conversationId: task.conversation_id };
}

/** One website, however it was written: host only, without `www.`. */
function siteOf(provider: string): string {
  return provider.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/:]/)[0];
}

/** Throws when a still-open code question for this website belongs to another conversation. */
function assertNoOtherCodeWait(
  modules: VoiceInboxLedgerModules,
  db: any,
  tenantId: string,
  input: MintRequestInput
): void {
  const conversationOf = (taskId: string): string | undefined =>
    modules.ledger.getTask(db, tenantId, taskId)?.conversation_id;
  const own = input.taskId ? conversationOf(input.taskId) : input.conversationId ?? readStanding()[tenantId]?.conversation_id;
  const site = siteOf(input.provider);
  const blocking = listRows().some((row) =>
    row.shape === 'S3' && row.status === 'pending' && row.tenant_id === tenantId &&
    Date.parse(row.expires_at) > Date.now() && siteOf(row.provider ?? '') === site &&
    modules.ledger.getInputRequest(db, tenantId, row.task_id, row.request_id)?.status === 'pending' &&
    conversationOf(row.task_id) !== own);
  if (blocking) {
    throw new Error(
      `pa auth: another conversation is already waiting for a code from ${input.provider}. Wait until it is finished.`);
  }
}

/**
 * Mint a broker request — the `pa auth request` mechanics, returned as data.
 * Throws (never exits) on precondition failure; the CLI maps that to exit 3.
 */
export async function mintRequest(input: MintRequestInput, deps: BrokerDeps = {}): Promise<MintRequestResult> {
  const notifyFn = deps.notifyFn ?? notifyAttention;
  const { modules, db } = await openModulesAndDb(deps);
  let releaseCodeLock: (() => Promise<void>) | undefined;
  try {
    const tenantId = resolveTenant(db, input.tenantId);
    if (!tenantId) {
      throw new Error('pa auth: cannot resolve a tenant — pass --tenant <t-id>');
    }

    const prompt = input.prompt ?? defaultPromptForShape(input.shape);
    if (input.refuseIfPageInUse && input.taskId) {
      const conversation = modules.ledger.getTask(db, tenantId, input.taskId)?.conversation_id;
      const ago = conversation ? Date.now() - (lastPageUse(db, tenantId, conversation) ?? -Infinity) : Infinity;
      if (ago < PAGE_IN_USE_MS) {
        throw new Error(
          `pa auth: the person used the shared page ${Math.max(0, Math.round(ago / 1000))} s ago and may have done this already. ` +
          'Read the page now; if the question is still needed, ask again with --page-checked.');
      }
    }
    if (input.refuseIfCodePending) {
      // Held until this request's row is written, so two askers cannot both find nobody waiting.
      mkdirSync(requestsDir(), { recursive: true });
      releaseCodeLock = await lockfile.lock(requestsDir(), safeLockOptions('auth-code-wait', {
        retries: { retries: 40, minTimeout: 50, maxTimeout: 250 }, realpath: false,
      }));
      assertNoOtherCodeWait(modules, db, tenantId, input);
    }

    const { taskId, conversationId } = await resolveMintTarget(modules, db, tenantId, input, prompt);

    const widget = widgetForShape(input.shape, {
      provider: input.provider,
      userCode: input.userCode,
      confirmable: input.confirmable,
      options: input.options,
    });
    const created = modules.ledger.createInputRequest(db, tenantId, taskId, {
      kind: widget.kind,
      prompt,
      params: widget.params,
    });

    if (input.url) {
      const paramsObj = JSON.parse(created.request.params_json);
      paramsObj.auth_url = input.url;
      // provider rides params too — the phone card labels the link button
      // "Continue with <provider>" instead of falling back to a generic name.
      if (paramsObj.provider === undefined) paramsObj.provider = input.provider;
      // `signin` marks this card as a PROVIDER SIGN-IN (2026-09-29): the phone
      // offers the "Continue with …"/"Get a new link" controls on it and on
      // nothing else. `kind === 'secret'` is NOT that signal — a token-env
      // card (zclaude's "mint a new API key at the z.ai console") is a secret
      // card with no sign-in link, and a link control on it can only ever
      // answer 503. Stamped ONLY on the auth_url path (S1/S2/S3), never on the
      // token-env path. Same post-create merge as `auth_url`/`provider` because
      // `createInputRequest` validates params at WRITE time and would reject an
      // unknown key outright (contracts.ts PARAM_KEYS).
      paramsObj.signin = true;
      if (input.linkOwnedByCaller === true) paramsObj.link_owner = 'caller';
      db.prepare('UPDATE input_requests SET params_json = ? WHERE request_id = ? AND tenant_id = ?').run(
        JSON.stringify(paramsObj),
        created.request.request_id,
        tenantId
      );
    }

    const expirySeconds = input.expiresSeconds ?? SHAPE_DEFAULT_EXPIRY_SECONDS[input.shape];
    const expiresAt = new Date(Date.now() + expirySeconds * 1000).toISOString();

    const row: AuthRequestRow = {
      request_id: created.request.request_id,
      task_id: taskId,
      tenant_id: tenantId,
      shape: input.shape,
      provider: input.provider,
      kind: widget.kind,
      status: 'pending',
      created_at: created.request.created_at,
      expires_at: expiresAt,
      state: null,
      code_verifier: null,
      redirect_uri: null,
      auth_id: null,
      answer_pointer: null,
      delivered_at: null,
    };
    writeRow(row);
    // A failed release must not hide the request that was just written; a dead lock goes stale.
    await releaseCodeLock?.().catch(() => {});
    releaseCodeLock = undefined;

    // Attention channel — opt-in only (PA_ATTENTION_ENABLED); quiet:true so a
    // toast/ping info line can never corrupt a caller's stdout contract.
    // pwaCard:false (2026-09-28): the input_request row IS the actionable
    // card; the attention leg's born-done pwa card is duplicate inbox junk
    // minted per mint (up to redrive_max+1 per relogin run) — webpush still
    // wakes the phone. pushUrl deep-links the notification tap to this
    // request's conversation (the app reads #c=<id> at boot).
    // `notify:false` (2026-09-30, deviation D1) is the relogin driver's
    // once-per-run suppression — the push itself is the driver's, carrying
    // the same deep link.
    if (input.notify !== false) {
      await notifyFn(`Authorization needed — ${input.provider}`, prompt, {
        quiet: true,
        pwaCard: false,
        pushUrl: './#c=' + conversationId,
      }).catch(() => {});
    }

    return {
      requestId: created.request.request_id,
      taskId,
      tenantId,
      expiresAt,
      conversationId,
    };
  } finally {
    await releaseCodeLock?.().catch(() => {});
    db.close();
  }
}

/** The §3.8 answered-result builder — kind-keyed, reads pointer files ONLY
 * for `choice`/`confirm` (never `secret` — C7). Shared by the CLI printer
 * and exposed here so `waitRequest` and `auth.ts` produce byte-identical
 * results. */
export function buildAnsweredResult(ir: any): Record<string, unknown> {
  switch (ir.kind) {
    case 'secret':
      return { ok: true, status: 'answered', kind: 'secret', pointer: ir.answer_pointer };
    case 'choice': {
      let value = '';
      try {
        if (ir.answer_pointer) value = readFileSync(ir.answer_pointer, 'utf8');
      } catch {
        // pointer file missing — degrade to empty rather than throw
      }
      return { ok: true, status: 'answered', kind: 'choice', value };
    }
    case 'confirm': {
      let approved = false;
      try {
        if (ir.answer_pointer) approved = readFileSync(ir.answer_pointer, 'utf8').trim() === 'true';
      } catch {
        // pointer file missing — degrade to false rather than throw
      }
      return { ok: true, status: 'answered', kind: 'confirm', approved };
    }
    case 'oauth':
      return { ok: true, status: 'answered', kind: 'oauth', approved: true };
    default:
      return { ok: true, status: 'answered', kind: ir.kind, pointer: ir.answer_pointer ?? null };
  }
}

/** Sleep between polls, but stop the instant the caller's signal aborts.
 *  Returns which of the two ended the sleep so the poll loop can report
 *  `aborted` rather than silently continuing (or hanging the process for
 *  the rest of the wait timeout — the 2026-09-29 measurement: the driver
 *  had decided at 14 ms and `pa auth relogin` exited 6 s later, on a 6 s
 *  stand-in for the production 300 s). The timer stays REF'd, never
 *  unref'd — the driver's tail awaits need the loop held open. */
function sleep(ms: number, signal?: AbortSignal): Promise<'timeout' | 'aborted'> {
  if (signal?.aborted) return Promise.resolve('aborted');
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve('aborted');
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve('timeout');
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Poll a minted request to resolution — the `pa auth wait` loop, returned as
 * data. Throws on an unknown requestId (CLI maps to exit 3); 'expired' and
 * 'timeout' arrive as DATA, never throws (CLI maps both to exit 4).
 *
 * `opts.signal` cancels the poll: it stops between polls and resolves
 * `aborted` promptly, leaving the ledger row exactly as it was. The relogin
 * driver holds one controller per re-drive iteration and aborts the losing
 * one — without it, an orphaned poll kept the CLI alive until its own
 * deadline.
 */
export async function waitRequest(
  requestId: string,
  timeoutSeconds: number = 300,
  deps: BrokerDeps = {},
  opts: { signal?: AbortSignal; wakeOnPageUse?: boolean } = {}
): Promise<WaitRequestResult> {
  const brokerRow = readRow(requestId);
  if (!brokerRow) {
    throw new Error(`pa auth: unknown request ${requestId}`);
  }

  const { modules, db } = await openModulesAndDb(deps);
  try {
    const deadline = Date.now() + timeoutSeconds * 1000;
    const expiresAtMs = Date.parse(brokerRow.expires_at);
    const asked = opts.wakeOnPageUse
      ? modules.ledger.getTask(db, brokerRow.tenant_id, brokerRow.task_id)
      : undefined;
    const pageSeenMs = Date.parse(brokerRow.page_use_seen ?? brokerRow.created_at);

    for (;;) {
      if (opts.signal?.aborted) return { status: 'aborted' };
      const ir = modules.ledger.getInputRequest(db, brokerRow.tenant_id, brokerRow.task_id, requestId);
      if (ir && ir.status !== 'pending') {
        if (ir.status === 'answered') {
          // FIX 3 (2026-09-29 churn): the answered resolution must ALSO
          // transition the STORE row. markDelivered stamped only
          // `delivered_at`, so the row stayed `pending` — and the
          // auto-relogin live-request gate (REQUEST_STATUSES_LIVE =
          // pending|exchanging) then blocked every spawn for the row's whole
          // tap-extendable expiry window. Read-modify-write via store.writeRow
          // preserves every other field; the pointer rides in from the ledger
          // row (`ir`), never fabricated when the ledger has none.
          // closeRequest transitions the store row the same way, minus the
          // pointer — display-only rows have no ledger pointer to copy.
          const row = readRow(requestId);
          if (row) {
            writeRow({
              ...row,
              status: 'answered',
              answer_pointer: ir.answer_pointer ?? row.answer_pointer,
              delivered_at: new Date().toISOString(),
            });
          }
          const built = buildAnsweredResult(ir);
          return {
            status: 'answered',
            kind: built.kind as string,
            value: built.value as string | undefined,
            approved: built.approved as boolean | undefined,
            pointer: built.pointer as string | null | undefined,
          };
        }
        // 'expired' / 'cancelled' on the ledger row — same outward shape as a
        // broker-side expiry (§3.8 defines no third variant); `reason` says
        // when it was a newer message that closed it.
        const newer = ir.status === 'cancelled'
          ? successorOf(modules, db, brokerRow.tenant_id, modules.ledger.getTask(db, brokerRow.tenant_id, brokerRow.task_id))
          : undefined;
        return newer
          ? { status: 'expired', reason: 'newer_message', newerTask: newer.task_id }
          : { status: 'expired' };
      }
      // After the ledger read: an answer typed in time counts, also when this wait looks later.
      if (Number.isFinite(expiresAtMs) && Date.now() >= expiresAtMs) {
        return { status: 'expired' };
      }

      if (asked) {
        const used = lastPageUse(db, brokerRow.tenant_id, asked.conversation_id);
        if (used !== undefined && used > pageSeenMs && Date.now() - used >= PAGE_SETTLED_MS) {
          const row = readRow(requestId);
          if (row) writeRow({ ...row, page_use_seen: new Date(used).toISOString() });
          return { status: 'timeout', reason: 'page_used' };
        }
      }

      if (Date.now() >= deadline) {
        return { status: 'timeout' };
      }

      const slept = await sleep(Math.max(0, Math.min(2000, deadline - Date.now())), opts.signal);
      if (slept === 'aborted') return { status: 'aborted' };
    }
  } finally {
    db.close();
  }
}

/** The `pa auth answer` path — answerAndResume into the ledger. Throws on
 * unknown requestId (CLI maps to exit 3). The value rides an argument, never
 * argv/stdin — callers handling secrets keep it out of every log. */
export async function deliverAnswer(
  requestId: string,
  value: string,
  tenantId?: string,
  deps: BrokerDeps = {}
): Promise<void> {
  const brokerRow = readRow(requestId);
  if (!brokerRow) {
    throw new Error(`pa auth: unknown request ${requestId}`);
  }
  const tenant = tenantId ?? brokerRow.tenant_id;

  const { modules, db } = await openModulesAndDb(deps);
  try {
    // A failed resume is logged by answerAndResume itself, for every caller.
    await modules.answerResume.answerAndResume(
      db,
      tenant,
      brokerRow.task_id,
      requestId,
      { kind: 'value', value },
      { routeQueuePath: modules.config.routeQueuePath(), answersDir: modules.config.answersDir() }
    );
  } finally {
    db.close();
  }
}

/**
 * Phase B addition — close out a broker request that no `wait` will ever
 * observe (display-only widgets: the device-flow CLI finishes itself, the
 * widget is only a phone display). The broker row's status and
 * `delivered_at` move with the ledger's;
 * the direct-SQL `UPDATE input_requests SET status = ?` mirrors the
 * `--url`/params merge precedent in `commands/auth.ts`. Status vocabulary is
 * `pending|answered|expired|cancelled` (voice-inbox ledger). Throws on an
 * unknown requestId — a driver that minted the row always has it.
 *
 * A task minted only to carry the question ends with it, so the conversation
 * leaves "Needs You"; a worker's own task is left alone.
 */
export async function closeRequest(
  requestId: string,
  mark: 'answered' | 'expired',
  deps: BrokerDeps = {}
): Promise<void> {
  const brokerRow = readRow(requestId);
  if (!brokerRow) {
    throw new Error(`pa auth: unknown request ${requestId}`);
  }

  const { modules, db } = await openModulesAndDb(deps);
  try {
    db.transaction(() => {
      db.prepare('UPDATE input_requests SET status = ? WHERE request_id = ? AND tenant_id = ?').run(
        mark,
        requestId,
        brokerRow.tenant_id
      );
      try {
        settleAskingTask(modules, db, brokerRow.tenant_id, brokerRow.task_id, requestId, true);
      } catch {
        // the question itself still closes
      }
    }).immediate();
  } finally {
    db.close();
  }
  // The STORE row transitions too, not just the ledger: a bare markDelivered
  // left it `pending`, and the auto-relogin live-request gate (pending |
  // exchanging with an unexpired expires_at) then refused every spawn for the
  // row's window (2026-09-29). Read-modify-write keeps every other field.
  const row = readRow(requestId);
  if (row) {
    writeRow({ ...row, status: mark, delivered_at: new Date().toISOString() });
  }
}

/**
 * Settles the asking task for a carrier request: transitions it to 'cancelled'
 * if the task's request text matches the prompt, or to 'running' otherwise
 * (the "No answer came in time" step). Returns early if the task is not in
 * 'awaiting_input' state, or if another input_request of the task is pending.
 * When carrierOnly is true the 'running' step is skipped entirely.
 */
function settleAskingTask(
  modules: VoiceInboxLedgerModules,
  db: any,
  tenant: string,
  taskId: string,
  requestId: string,
  carrierOnly: boolean
): void {
  const task = modules.ledger.getTask(db, tenant, taskId);
  if (!task || task.state !== 'awaiting_input') return;
  if (db.prepare("SELECT 1 FROM input_requests WHERE task_id = ? AND status = 'pending'").get(taskId)) return;
  // mintIntoConversation gives a carrier the question as its request text.
  if (task.request_text === modules.ledger.getInputRequest(db, tenant, taskId, requestId)?.prompt) {
    modules.ledger.transitionTask(db, tenant, taskId, 'cancelled', { eventKind: 'task.cancelled' });
    return;
  }
  if (!carrierOnly) {
    modules.ledger.transitionTask(db, tenant, taskId, 'running', {
      eventKind: 'task.progress',
      eventPayload: { step: 'No answer came in time' },
    });
  }
}

/**
 * A `pa auth wait` that found the request expired closes its question, so the
 * task leaves "Needs You" and the worker can post and ask again. A task minted
 * only to carry the question has no helper, so it ends instead of reading as
 * running for ever. Writes only while the question is still pending: an answer
 * arriving in the same second wins, and false is returned.
 */
export async function expireWaitedRequest(requestId: string, deps: BrokerDeps = {}): Promise<boolean> {
  const brokerRow = readRow(requestId);
  if (!brokerRow) return false;
  const { tenant_id: tenant, task_id: taskId } = brokerRow;
  const { modules, db } = await openModulesAndDb(deps);
  let changed = false;
  try {
    db.transaction(() => {
      changed = db.prepare(
        "UPDATE input_requests SET status = 'expired', answered_at = ? WHERE request_id = ? AND tenant_id = ? AND status = 'pending'"
      ).run(new Date().toISOString(), requestId, tenant).changes > 0;
      if (changed) settleAskingTask(modules, db, tenant, taskId, requestId, false);
    }).immediate();
  } finally {
    db.close();
  }
  const row = readRow(requestId);
  if (changed && row) writeRow({ ...row, status: 'expired', delivered_at: new Date().toISOString() });
  return changed;
}

/**
 * Rotate an existing widget card's `auth_url` IN PLACE (evergreen sign-in
 * card, 2026-09-28 spec). The relogin driver's re-drive loop used to mint a
 * NEW input_request per iteration, which left the operator staring at a pile
 * of superseded cards rendering a bare "This question expired." — and every
 * one of them carried a link bound to a login child that no longer existed.
 * This is the in-place half: one card, one identity, a rotating link.
 *
 * Semantics, in order:
 *  - unknown broker row or unknown ledger row ⇒ throw (same message shape as
 *    `waitRequest`; the caller owns the mapping);
 *  - `answered`/`cancelled` ⇒ `{ changed: false }` with NO write. A resolved
 *    card is NEVER resurrected — an answered consent is history;
 *  - anything else (incl. `expired`, whose dead link is exactly the case
 *    this exists for) ⇒ merge the URL into `params_json` and flip the row
 *    back to `pending` — in BOTH stores (AI-396). The broker row is the one the
 *    auto-relogin live-request gate reads (`listRows()`, `pending|exchanging`),
 *    so reviving only the ledger row left a card the operator was re-linking
 *    invisible to the dedup and let a second sign-in run spawn behind it.
 *
 * `opts.expiresSeconds` extends the BROKER row's `expires_at` through the
 * store's own writer (`touchExpiry`) — the CLI-side half of the widget's
 * life, so a re-linked card is not expired on the phone seconds later. The
 * status flip (`markPending`) is unconditional on a rotation and runs after
 * the bump, so the gate never sees a `pending` row whose window already ran
 * out.
 */
export async function updateRequestAuthUrl(
  requestId: string,
  url: string,
  opts: { expiresSeconds?: number } = {},
  deps: BrokerDeps = {}
): Promise<UpdateAuthUrlResult> {
  const brokerRow = readRow(requestId);
  if (!brokerRow) {
    throw new Error(`pa auth: unknown request ${requestId}`);
  }
  const provider = brokerRow.provider ?? '';

  const { modules, db } = await openModulesAndDb(deps);
  let resolved: UpdateAuthUrlResult | undefined;
  try {
    const ir = modules.ledger.getInputRequest(db, brokerRow.tenant_id, brokerRow.task_id, requestId);
    if (!ir) {
      throw new Error(`pa auth: unknown request ${requestId}`);
    }
    const status = (typeof ir.status === 'string' ? ir.status : 'pending') as UpdateAuthUrlResult['status'];
    if (status === 'answered' || status === 'cancelled') {
      resolved = { requestId, provider, status, changed: false };
    } else {
      // Same parse-then-merge shape as mintRequest's `auth_url` params merge
      // above; a torn/!object `params_json` degrades to a fresh object
      // rather than throwing — the card must still get its link back.
      let paramsObj: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(ir.params_json);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          paramsObj = parsed as Record<string, unknown>;
        }
      } catch {
        paramsObj = {};
      }
      paramsObj.auth_url = url;
      // provider rides params too — the phone card labels the link button
      // "Continue with <provider>"; only fill a gap, never overwrite.
      if (paramsObj.provider === undefined && provider) paramsObj.provider = provider;
      // Direct SQL follows the SAME precedent as `closeRequest`'s
      // `UPDATE input_requests SET status = ?` and mintRequest's params
      // merge in this file. The ledger's own transition gate does not govern
      // an auth-broker-OWNED widget row: the broker minted it, the broker
      // re-drives it, and re-linking an expired one is a legal broker
      // operation — a state-machine gate would reject exactly the rows this
      // function exists to revive.
      db.prepare('UPDATE input_requests SET params_json = ?, status = ? WHERE request_id = ? AND tenant_id = ?').run(
        JSON.stringify(paramsObj),
        'pending',
        requestId,
        brokerRow.tenant_id
      );
      resolved = { requestId, provider, status: 'pending', changed: true };
    }
    // The window bump rides INSIDE the protected region and is non-fatal to
    // the rotation (2026-09-29 NIT-8): `touchExpiry` is a second, independent
    // store write, and a throw from it used to escape past the `finally` that
    // had already closed the db — so the caller (the phone's tap-time read)
    // reported "sign-in is not running" for a card that HAD been re-linked.
    // Worst case now is a re-linked card whose window ends early; the next
    // tap re-links it again.
    if (resolved.changed) {
      if (opts.expiresSeconds !== undefined) {
        try {
          touchExpiry(requestId, new Date(Date.now() + opts.expiresSeconds * 1000).toISOString());
        } catch {
          // the link IS rotated — the card keeps working, just for less long
        }
      }
      // AI-396: the LEDGER row is back to `pending` at this point, so the
      // STORE row has to be too. It was the half that was missing — the window
      // bump left the status terminal — and the auto-relogin live-request gate
      // reads THIS row (`listRows()`), counting only `pending|exchanging`, so a
      // revived card was invisible to it and a second sign-in run could spawn
      // behind the live one. Runs AFTER the window bump so the gate never sees
      // a `pending` row whose expiry has already passed; same non-fatal
      // discipline as the bump above, and only on rows this function already
      // revived (an answered/cancelled card returned `changed: false` above
      // and reaches none of it).
      try {
        markPending(requestId);
      } catch {
        // the link IS rotated — the phone's card works; only the CLI-side
        // dedup stays blind until the row's own lifecycle ends it
      }
    }
  } finally {
    db.close();
  }

  return resolved!;
}

/**
 * The stored sign-in link of a caller-owned card (`params.link_owner ===
 * 'caller'` with an https `auth_url`), or `undefined` for every other card
 * (driver-minted, unknown, torn params). Read-only.
 */
export async function readCallerOwnedLink(
  tenantId: string,
  taskId: string,
  requestId: string,
  deps: BrokerDeps = {}
): Promise<{ url: string; status: string; createdAt?: string } | undefined> {
  let opened: { modules: VoiceInboxLedgerModules; db: any };
  try {
    opened = await openModulesAndDb(deps);
  } catch {
    return undefined;
  }
  const { modules, db } = opened;
  try {
    const ir = modules.ledger.getInputRequest(db, tenantId, taskId, requestId);
    if (!ir) return undefined;
    const parsed = JSON.parse(ir.params_json);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    if (parsed.link_owner !== 'caller') return undefined;
    if (typeof parsed.auth_url !== 'string' || !parsed.auth_url.startsWith('https://')) return undefined;
    return {
      url: parsed.auth_url,
      status: typeof ir.status === 'string' ? ir.status : 'pending',
      createdAt: typeof ir.created_at === 'string' ? ir.created_at : undefined,
    };
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

/**
 * Read an answered SECRET pointer file — the ONLY path that touches a secret
 * answer's bytes (the relogin driver feeds it to a child's stdin or a
 * secrets.env key). NEVER log the return value, NEVER interpolate it into a
 * JSON result (C7). One trailing newline is stripped — the same rule
 * `readStdinTrimmed` applies to `pa auth answer`'s stdin, so a driver
 * writing `value + '\n'` cannot double-terminate.
 */
export function readSecretAnswer(pointerPath: string): string {
  let text = readFileSync(pointerPath, 'utf8');
  if (text.endsWith('\r\n')) text = text.slice(0, -2);
  else if (text.endsWith('\n')) text = text.slice(0, -1);
  return text;
}

export { AUTH_SHAPES };
