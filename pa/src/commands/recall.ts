/**
 * `pa recall` — full-text search over archived conversation turns, worker run
 * traces, per-topic brains, the Ecosystem KB and pending review-digest
 * conflicts. Calls `../lib/recall-store.js` IN-PROCESS (no spawn, no Python).
 *
 * Spec: the 2026-08-24 recall-traces spec §3.4 (WP-D).
 */

import { join, dirname } from 'path';
import { createInterface } from 'readline';
import { paHome, profilePath } from '../paths.js';
import { loadSecrets } from '../secrets.js';
import { logger } from '../lib/log.js';
import { redactCredentials, resetRedactCache } from '../lib/redact.js';
import { isMemberRole, memberRefusalMessage } from '../lib/member-gate.js';
import { voiceInboxLedgerPath } from '../lib/voice-inbox-ledger.js';
import { formatIST } from '../ist.js';
import {
  indexRecall,
  rebuildRecall,
  queryRecall,
  relatedConversations,
  refreshMeaningIndex,
  RECALL_REFRESH_MS,
  type RecallSources,
  type RecallQuery,
  type RecallHit,
  type RelatedConversation,
  type MeaningConversation,
  type RecallQueryDeps,
} from '../lib/recall-store.js';
import { loadMeaningEmbedder, setupMeaningSearch, type MeaningEmbedder } from '../lib/recall-meaning.js';

export interface RecallOptions {
  query: string;
  thread?: number;
  source?: string;
  role?: 'user' | 'assistant';
  since?: string;
  until?: string;
  limit?: number;
  json?: boolean;
  reindex?: boolean;
  rebuild?: boolean;
  /** `--related <task_id>`: find conversations related to one task; no query text needed. */
  related?: string;
  /** `--serve-related`: answer related-search requests as JSON lines until stdin closes. */
  serveRelated?: boolean;
  /** `--setup-meaning`: install the optional meaning-search model and build all vectors. */
  setupMeaning?: boolean;
}

const RECALL_USAGE =
  'Usage: pa recall "<query>" [--thread <id>] [--source <conversation|trace|brain|kb|review|decisions|profile|inbox>] ' +
  '[--role <user|assistant>] [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--limit <n>] [--json] [--reindex] [--rebuild] ' +
  '| pa recall --related <task_id> [--limit <n>] [--json] ' +
  '| pa recall --serve-related ' +
  '| pa recall --setup-meaning';

function requireValue(value: string | undefined, flag: string): string {
  if (value === undefined) throw new Error(`${flag} requires a value`);
  return value;
}

function parseStrictInt(value: string | undefined, flag: string): number {
  if (value === undefined || value.trim() === '' || !/^-?\d+$/.test(value.trim())) {
    throw new Error(`${flag} requires a numeric value, got ${JSON.stringify(value ?? '')}`);
  }
  return parseInt(value.trim(), 10);
}

/**
 * Pure argv parser. Throws on a malformed numeric flag, an unrecognized
 * `--flag`, or an invalid `--role` value — `recallCommand` turns any throw
 * from this function into "usage to stderr, exit 2" (the `pa claim`
 * precedent). All non-flag tokens are joined with a single space to form the
 * query, so both `pa recall "a b"` and an unquoted `pa recall a b` work.
 */
export function parseRecallArgs(argv: string[]): RecallOptions {
  const queryParts: string[] = [];
  const opts: RecallOptions = { query: '' };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--thread':
        opts.thread = parseStrictInt(argv[++i], '--thread');
        break;
      case '--source':
        opts.source = requireValue(argv[++i], '--source');
        break;
      case '--role': {
        const v = requireValue(argv[++i], '--role');
        if (v !== 'user' && v !== 'assistant') {
          throw new Error(`--role must be "user" or "assistant", got ${JSON.stringify(v)}`);
        }
        opts.role = v;
        break;
      }
      case '--since':
        opts.since = requireValue(argv[++i], '--since');
        break;
      case '--until':
        opts.until = requireValue(argv[++i], '--until');
        break;
      case '--limit':
        opts.limit = parseStrictInt(argv[++i], '--limit');
        break;
      case '--json':
        opts.json = true;
        break;
      case '--reindex':
        opts.reindex = true;
        break;
      case '--rebuild':
        opts.rebuild = true;
        break;
      case '--related':
        opts.related = requireValue(argv[++i], '--related');
        break;
      case '--serve-related':
        opts.serveRelated = true;
        break;
      case '--setup-meaning':
        opts.setupMeaning = true;
        break;
      default:
        if (arg.startsWith('-')) {
          throw new Error(`Unrecognized option: ${arg}`);
        }
        queryParts.push(arg);
    }
  }

  opts.query = queryParts.join(' ');
  return opts;
}

function toStoreQuery(opts: RecallOptions): RecallQuery {
  return {
    q: opts.query,
    limit: opts.limit,
    thread: opts.thread,
    source: opts.source,
    role: opts.role,
    since: opts.since,
    until: opts.until,
  };
}

/**
 * Derives the store's source config from the live PA_HOME layout plus the
 * Ecosystem KB knob (C10: `PA_KB_SOURCES_PATH` is a FILE, not a directory —
 * the KB source is that file's directory; unset means the KB source is
 * skipped, same "unset means off" convention as `kb-notes.ts`).
 */
export async function buildSourcesConfig(kbSourcesPath?: string): Promise<RecallSources> {
  const home = paHome();
  const p = kbSourcesPath ?? process.env.PA_KB_SOURCES_PATH ?? (await loadSecrets(['PA_KB_SOURCES_PATH'])).PA_KB_SOURCES_PATH;

  return {
    conversation: { live: join(home, 'conversation-history.jsonl'), archiveDir: join(home, 'archive') },
    traces: { live: join(home, 'turn-traces.jsonl'), archiveDir: join(home, 'archive') },
    topicBrains: { dir: join(home, 'topic-brains') },
    kb: p ? { dir: dirname(p) } : null,
    reviewDigest: { path: join(home, 'review-digest-pending.jsonl') },
    decisions: { dbPath: join(home, 'decisions.sqlite') },
    // WP-8 (OD-3): PA_PROFILE_PATH FIRST — learn_agent.py honors it but
    // profilePath() does not; indexing the wrong file is worse than none.
    profile: { path: process.env.PA_PROFILE_PATH || profilePath() },
    // 2026-12-16: the voice-inbox app's conversations, read-only. The frozen
    // conversation-history archive above stays frozen.
    inbox: { ledgerPath: voiceInboxLedgerPath() },
  };
}

/**
 * Calls the recall-store engine IN-PROCESS — no spawn, no
 * `resolvePythonCommand`, no `execFile` (C5/D2.1 amendment). Never throws:
 * the store's exceptions are caught here and returned as `{ok:false, error}`.
 * Exported for the maintenance job and for tests.
 */
export async function runRecallEngine(
  op: 'query' | 'index' | 'rebuild',
  query?: RecallOptions,
  deps?: RecallQueryDeps,
): Promise<Record<string, unknown>> {
  try {
    const db = join(paHome(), 'recall.sqlite');
    const sources = await buildSourcesConfig();
    switch (op) {
      case 'index':
        return (await indexRecall(db, sources)) as unknown as Record<string, unknown>;
      case 'rebuild':
        return (await rebuildRecall(db, sources)) as unknown as Record<string, unknown>;
      case 'query':
        return (await queryRecall(db, sources, toStoreQuery(query!), RECALL_REFRESH_MS, deps)) as unknown as Record<string, unknown>;
      default:
        return { ok: false, error: `unknown op: ${op as string}` };
    }
  } catch (err) {
    logger.warn('recall', 'engine failed', { op, error: (err as Error).message });
    return { ok: false, error: (err as Error).message };
  }
}

function renderHit(n: number, hit: RecallHit): string {
  const tsLabel = hit.ts ? formatIST(new Date(hit.ts)) : 'no date';
  const threadLabel = hit.thread_id !== null ? `thread ${hit.thread_id}` : null;
  const rescueLabel = hit.rescue ? '[or-rescue]' : null;
  const meta = [hit.source, hit.title, tsLabel, threadLabel, rescueLabel].filter(Boolean).join(' · ');
  return `${n}. ${meta}\n   ${hit.snippet}`;
}

function renderQueryResult(query: string, result: Record<string, unknown>): string {
  const hits = (result.hits ?? []) as RecallHit[];
  const total = Number(result.total ?? 0);
  const note = result.note as string | null | undefined;

  const lines: string[] = [];
  lines.push(`${hits.length} hit(s) for ${JSON.stringify(query)} (${total} total)`);
  if (note) lines.push(note);
  lines.push('');
  hits.forEach((hit, i) => lines.push(renderHit(i + 1, hit)));
  const conversations = (result.conversations ?? []) as MeaningConversation[];
  if (conversations.length > 0) {
    lines.push('');
    lines.push('Closest earlier conversations by meaning:');
    conversations.forEach((c, i) => {
      const last = c.last_at ? formatIST(new Date(c.last_at)) : 'no date';
      lines.push(`${i + 1}. ${c.title ?? '(untitled)'} · ${c.conversation_id} · ${last} · ${c.score.toFixed(2)}`);
      if (c.recap) lines.push(`   ${c.recap}`);
    });
  }
  return lines.join('\n');
}

function renderRelated(taskId: string, conversations: RelatedConversation[]): string {
  if (conversations.length === 0) return `No related conversations for ${taskId}`;
  const lines = [`${conversations.length} related conversation(s) for ${taskId}:`];
  conversations.forEach((c, i) => {
    const last = c.last_at ? formatIST(new Date(c.last_at)) : 'no date';
    lines.push(`${i + 1}. ${c.title ?? '(untitled)'} · ${c.conversation_id} · ${last}`);
    if (c.recap) lines.push(`   ${c.recap}`);
  });
  return lines.join('\n');
}

function renderIndexSummary(label: string, result: Record<string, unknown>): string {
  if (result.ok !== true) {
    return `${label} failed: ${String(result.error ?? 'unknown error')}`;
  }
  const indexed = (result.indexed ?? {}) as { added?: number; updated?: number; deleted?: number; ms?: number };
  const sources = (result.sources ?? {}) as Record<string, unknown>;
  const sourceCount = Object.keys(sources).length;
  return (
    `${label}: ${indexed.added ?? 0} added, ${indexed.updated ?? 0} updated, ${indexed.deleted ?? 0} deleted ` +
    `across ${sourceCount} source(s) (${indexed.ms ?? 0} ms)`
  );
}

/** How stale the standing helper's index may be before a request refreshes
 *  it: the app sends many requests and the inbox ledger changes constantly. */
const SERVE_REFRESH_MS = 60_000;

/** Retry interval for the meaning model when it was not installed at start. */
const SERVE_EMBEDDER_RETRY_MS = 600_000;

/** Hard bound after stdin ends: the helper never outlives the app. 1.5 s
 *  leaves margin under the 2 s contract for process teardown. */
const SERVE_STDIN_EXIT_MS = 1500;

function serveLine(obj: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

/**
 * `pa recall --serve-related`: the app starts ONE of these and sends
 * `{"id", "task_id", "limit"}` per line on stdin; each gets
 * `{"id", "ok": true, "conversations": [...]}` (redacted exactly like
 * `--related --json`) or `{"id", "ok": false, "error": "..."}` on stdout, one
 * at a time and in order. `{"ready": true}` is written once the model load
 * has settled. When stdin ends or closes the buffered requests are finished
 * when they can be, but the process is gone within 2 seconds regardless --
 * also while a search runs -- so it never outlives the app; nothing but these
 * protocol lines reaches stdout (every module log goes to stderr while it
 * runs).
 */
async function serveRelated(): Promise<number> {
  const savedLog = console.log;
  console.log = console.error; // logger.info() writes through console.log

  const pending: string[] = [];
  let ended = false;
  let stdinGone = false;
  let wake: (() => void) | null = null;

  // The app owns this process's lifetime: after stdin ends or closes, exit
  // at the hard bound even mid-search (process.exit lands between awaits).
  // Pending stdout flushes first, with a short fallback.
  let exiting = false;
  const exitNow = (): void => {
    if (exiting) return;
    exiting = true;
    setTimeout(() => process.exit(0), 100).unref();
    process.stdout.write('', () => process.exit(0));
  };
  const onStdinGone = (): void => {
    if (stdinGone) return;
    stdinGone = true;
    ended = true;
    setTimeout(exitNow, SERVE_STDIN_EXIT_MS).unref();
    wake?.();
    wake = null;
  };
  process.stdin.on('end', onStdinGone);
  process.stdin.on('close', onStdinGone);
  process.stdin.on('error', onStdinGone);

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    pending.push(line);
    wake?.();
    wake = null;
  });
  rl.on('close', onStdinGone);

  // The embedder loads ONCE; a null load leaves the word search answering,
  // retried at most every 10 minutes.
  let embedder: MeaningEmbedder | null = await loadMeaningEmbedder();
  let lastEmbedderAttempt = Date.now();
  const currentEmbedder = async (): Promise<MeaningEmbedder | null> => {
    if (embedder !== null) return embedder;
    if (Date.now() - lastEmbedderAttempt >= SERVE_EMBEDDER_RETRY_MS) {
      lastEmbedderAttempt = Date.now();
      embedder = await loadMeaningEmbedder();
    }
    return embedder;
  };
  serveLine({ ready: true });

  const sources = await buildSourcesConfig();
  const dbPath = join(paHome(), 'recall.sqlite');
  let lastRefreshAt = 0;

  const answer = async (line: string): Promise<void> => {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      serveLine({ id: null, ok: false, error: 'invalid JSON' });
      return;
    }
    const req = (raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const id = typeof req.id === 'string' ? req.id : req.id === undefined ? null : String(req.id);
    const taskId = req.task_id;
    if (typeof taskId !== 'string' || taskId.trim() === '') {
      serveLine({ id, ok: false, error: 'task_id is required' });
      return;
    }
    const limit = typeof req.limit === 'number' && Number.isFinite(req.limit) ? req.limit : 6;
    const refresh = Date.now() - lastRefreshAt >= SERVE_REFRESH_MS;
    try {
      resetRedactCache(); // a secret saved after the start is masked too
      const conversations = await relatedConversations(dbPath, sources, taskId, limit, {
        embedder: await currentEmbedder(),
        refresh,
      });
      if (refresh) lastRefreshAt = Date.now();
      const redacted = redactCredentials({ ok: true, conversations }) as { conversations: RelatedConversation[] };
      serveLine({ id, ok: true, conversations: redacted.conversations });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      serveLine({ id, ok: false, error: (redactCredentials(message) as string).slice(0, 200) });
    }
  };

  try {
    for (;;) {
      while (pending.length > 0) await answer(pending.shift()!);
      if (ended) return 0;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    console.log = savedLog;
  }
}

/**
 * `pa recall "<query>" [--thread N] [--source s] [--role user|assistant]
 *   [--since d] [--until d] [--limit n] [--json] [--reindex] [--rebuild]`
 *
 * `--rebuild` takes priority over `--reindex`, which takes priority over a
 * plain query — `--reindex`/`--rebuild` with no query run the index op and
 * print a one-line summary. Unknown flags -> usage to stderr, exit 2.
 */
export async function recallCommand(argv: string[]): Promise<number> {
  // Member gate (2026-11-23): recall searches the operator's conversations, memory and profile.
  if (isMemberRole()) {
    console.error(memberRefusalMessage());
    return 1;
  }
  let opts: RecallOptions;
  try {
    opts = parseRecallArgs(argv);
  } catch (err) {
    console.error(RECALL_USAGE);
    console.error((err as Error).message);
    return 2;
  }

  if (!opts.query && !opts.reindex && !opts.rebuild && !opts.related && !opts.serveRelated && !opts.setupMeaning) {
    console.error(RECALL_USAGE);
    return 2;
  }

  if (opts.serveRelated) {
    return serveRelated();
  }

  if (opts.setupMeaning) {
    const setup = await setupMeaningSearch();
    if (!setup.ok) {
      console.error(`meaning search setup failed: ${setup.error}`);
      return 1;
    }
    const embedder = await loadMeaningEmbedder();
    if (!embedder) {
      console.error('meaning search setup failed: the embedder did not load');
      return 1;
    }
    try {
      const sources = await buildSourcesConfig();
      const t0 = Date.now();
      const out = await refreshMeaningIndex(embedder, sources, { refreshInbox: true });
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(
        `Embedded ${out.embedded} text(s) in ${secs}s${out.remaining > 0 ? ` (${out.remaining} remaining)` : ''}`
      );
      return 0;
    } catch (err) {
      console.error(`meaning search setup failed: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (opts.rebuild) {
    const result = await runRecallEngine('rebuild');
    if (opts.json) {
      console.log(JSON.stringify(redactCredentials(result)));
    } else {
      console.log(redactCredentials(renderIndexSummary('rebuild', result)) as string);
    }
    return result.ok === true ? 0 : 1;
  }

  if (opts.reindex) {
    const result = await runRecallEngine('index');
    // The vectors are refreshed HERE, never in runRecallEngine('index'): the
    // 10-minute maintenance job must never load the model.
    let meaning: { embedded: number; remaining: number } | null = null;
    if (result.ok === true) {
      const embedder = await loadMeaningEmbedder();
      if (embedder) {
        try {
          meaning = await refreshMeaningIndex(embedder, await buildSourcesConfig());
        } catch (err) {
          logger.warn('recall', 'meaning vector refresh failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    if (opts.json) {
      console.log(JSON.stringify(redactCredentials(meaning ? { ...result, meaning } : result)));
    } else {
      console.log(redactCredentials(renderIndexSummary('reindex', result)) as string);
      if (meaning) {
        console.log(
          `Meaning vectors: embedded ${meaning.embedded} text(s)${meaning.remaining > 0 ? ` (${meaning.remaining} remaining)` : ''}`
        );
      }
    }
    return result.ok === true ? 0 : 1;
  }

  if (opts.related) {
    const sources = await buildSourcesConfig();
    const conversations = await relatedConversations(
      join(paHome(), 'recall.sqlite'),
      sources,
      opts.related,
      opts.limit ?? 6,
    );
    if (opts.json) {
      console.log(JSON.stringify(redactCredentials({ ok: true, conversations })));
    } else {
      console.log(redactCredentials(renderRelated(opts.related, conversations)) as string);
    }
    return 0;
  }

  // Only the CLI query path loads the meaning model, and only for a query that
  // can use it: a plain search (no thread/role filter, no non-inbox source).
  const wantsMeaning =
    (opts.source === undefined || opts.source === 'inbox') &&
    opts.thread === undefined &&
    opts.role === undefined;
  const deps: RecallQueryDeps | undefined = wantsMeaning
    ? { meaningEmbedder: await loadMeaningEmbedder() }
    : undefined;
  const result = await runRecallEngine('query', opts, deps);
  if (result.ok !== true) {
    console.error(redactCredentials(`recall failed: ${String(result.error ?? 'unknown error')}`) as string);
    return 1;
  }

  if (opts.json) {
    console.log(JSON.stringify(redactCredentials(result)));
  } else {
    console.log(redactCredentials(renderQueryResult(opts.query, result)) as string);
  }
  return 0;
}
