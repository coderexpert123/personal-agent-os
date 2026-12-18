import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import Database from 'better-sqlite3';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { resetRedactCache } from '../src/lib/redact.js';
import {
  parseRecallArgs,
  buildSourcesConfig,
  runRecallEngine,
  recallCommand,
} from '../src/commands/recall.js';
import { recallIndexJob } from '../src/lib/maintenance/jobs/recall-index.js';

let dir: string;
let savedKbPath: string | undefined;

beforeEach(async () => {
  dir = await createTempPaHome();
  savedKbPath = process.env.PA_KB_SOURCES_PATH;
  delete process.env.PA_KB_SOURCES_PATH;
  resetRedactCache();
});

afterEach(async () => {
  if (savedKbPath === undefined) delete process.env.PA_KB_SOURCES_PATH;
  else process.env.PA_KB_SOURCES_PATH = savedKbPath;
  resetRedactCache();
  await cleanup(dir);
});

function captureConsole() {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  return {
    logs,
    errors,
    restore() {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

describe('parseRecallArgs', () => {
  it('captures a positional query', () => {
    const opts = parseRecallArgs(['reading']);
    assert.equal(opts.query, 'reading');
  });

  it('joins multiple positional tokens with a space', () => {
    const opts = parseRecallArgs(['reading', 'schedule', 'timing']);
    assert.equal(opts.query, 'reading schedule timing');
  });

  it('parses every flag', () => {
    const opts = parseRecallArgs([
      'q',
      '--thread', '7822',
      '--source', 'trace',
      '--role', 'user',
      '--since', '2026-01-01',
      '--until', '2026-02-01',
      '--limit', '5',
      '--json',
      '--reindex',
      '--rebuild',
    ]);
    assert.deepEqual(opts, {
      query: 'q',
      thread: 7822,
      source: 'trace',
      role: 'user',
      since: '2026-01-01',
      until: '2026-02-01',
      limit: 5,
      json: true,
      reindex: true,
      rebuild: true,
    });
  });

  it('throws on a non-numeric --limit', () => {
    assert.throws(() => parseRecallArgs(['q', '--limit', 'abc']));
  });

  it('throws on a non-numeric --thread', () => {
    assert.throws(() => parseRecallArgs(['q', '--thread', 'abc']));
  });

  it('throws on an unrecognized flag', () => {
    assert.throws(() => parseRecallArgs(['q', '--bogus']));
  });

  it('throws on an invalid --role value', () => {
    assert.throws(() => parseRecallArgs(['q', '--role', 'system']));
  });

  it('accepts --json and --rebuild together with no query', () => {
    const opts = parseRecallArgs(['--json', '--rebuild']);
    assert.equal(opts.query, '');
    assert.equal(opts.json, true);
    assert.equal(opts.rebuild, true);
  });

  it('accepts --serve-related with no query', () => {
    assert.deepEqual(parseRecallArgs(['--serve-related']), { query: '', serveRelated: true });
  });
});

describe('buildSourcesConfig', () => {
  it('kb is null when no PA_KB_SOURCES_PATH is set anywhere', async () => {
    const sources = await buildSourcesConfig(undefined);
    assert.equal(sources.kb, null);
  });

  it('kb.dir is the dirname of an explicit sources path', async () => {
    const sources = await buildSourcesConfig('D:/x/Ecosystem KB/Sources.md');
    assert.equal(normalize(sources.kb!.dir), normalize('D:/x/Ecosystem KB'));
  });

  it('kb.dir falls back to PA_KB_SOURCES_PATH when no arg is given', async () => {
    process.env.PA_KB_SOURCES_PATH = 'D:/y/Ecosystem KB/Sources.md';
    try {
      const sources = await buildSourcesConfig(undefined);
      assert.equal(normalize(sources.kb!.dir), normalize('D:/y/Ecosystem KB'));
    } finally {
      delete process.env.PA_KB_SOURCES_PATH;
    }
  });

  it('conversation/traces/topicBrains/reviewDigest/decisions/profile are all derived under PA_HOME', async () => {
    const sources = await buildSourcesConfig(undefined);
    assert.equal(sources.conversation!.live, join(dir, 'conversation-history.jsonl'));
    assert.equal(sources.traces!.live, join(dir, 'turn-traces.jsonl'));
    assert.equal(sources.topicBrains!.dir, join(dir, 'topic-brains'));
    assert.equal(sources.reviewDigest!.path, join(dir, 'review-digest-pending.jsonl'));
    assert.equal(sources.decisions!.dbPath, join(dir, 'decisions.sqlite'));
    assert.equal(sources.profile!.path, join(dir, 'data', 'profile.json'));
  });

  it('PA_PROFILE_PATH wins over profilePath() (WP-8 — learn_agent.py honors it; indexing the wrong file is worse than none)', async () => {
    process.env.PA_PROFILE_PATH = join(dir, 'elsewhere', 'prof.json');
    try {
      const sources = await buildSourcesConfig(undefined);
      assert.equal(sources.profile!.path, join(dir, 'elsewhere', 'prof.json'));
    } finally {
      delete process.env.PA_PROFILE_PATH;
    }
  });
});

describe('runRecallEngine', () => {
  it('index against a real temp PA_HOME with one synthetic conversation line, then query finds it', async () => {
    const convPath = join(dir, 'conversation-history.jsonl');
    writeFileSync(
      convPath,
      JSON.stringify({
        role: 'user',
        timestamp: '2026-08-20T16:32:00.000Z',
        thread_id: 7822,
        text: 'the next distinctivewombat fast is on Thursday',
      }) + '\n',
      'utf8',
    );

    const indexResult = await runRecallEngine('index');
    assert.equal(indexResult.ok, true);
    const indexed = indexResult.indexed as { added: number };
    assert.equal(indexed.added, 1);

    const queryResult = await runRecallEngine('query', { query: 'distinctivewombat' } as any);
    assert.equal(queryResult.ok, true);
    const hits = queryResult.hits as unknown[];
    assert.equal(hits.length, 1);
  });

  it('resolves {ok:false, error} — never rejects — when the store throws', async () => {
    // recall.sqlite as a directory makes `new Database(path)` throw on open.
    mkdirSync(join(dir, 'recall.sqlite'), { recursive: true });
    const result = await runRecallEngine('index');
    assert.equal(result.ok, false);
    assert.equal(typeof result.error, 'string');
  });
});

describe('recallCommand', () => {
  it('prints exactly one JSON line for --json and returns 0', async () => {
    const cap = captureConsole();
    let code: number;
    try {
      code = await recallCommand(['nonexistent-term-xyz', '--json']);
    } finally {
      cap.restore();
    }
    assert.equal(code, 0);
    assert.equal(cap.logs.length, 1);
    assert.equal(cap.logs[0].includes('\n'), false);
    const parsed = JSON.parse(cap.logs[0]);
    assert.equal(parsed.ok, true);
  });

  it('a secret planted in secrets.env and echoed via a doc field comes out redacted', async () => {
    await createTempSecrets(dir, 'MY_LEAKED_TOKEN=abcdefgh12345678\n');
    resetRedactCache();

    const convPath = join(dir, 'conversation-history.jsonl');
    writeFileSync(
      convPath,
      JSON.stringify({
        role: 'user',
        timestamp: '2026-08-20T16:32:00.000Z',
        thread_id: 1,
        text: 'a searchableleaktoken turn',
        // `worker` is copied verbatim into ref_json by recall-store.ts and is
        // NOT redacted at index time (only title/text are) — this is exactly
        // the gap R3 requires the CLI-level redaction pass to close.
        worker: 'abcdefgh12345678',
      }) + '\n',
      'utf8',
    );

    const cap = captureConsole();
    let code: number;
    try {
      code = await recallCommand(['searchableleaktoken', '--json']);
    } finally {
      cap.restore();
    }
    assert.equal(code, 0);
    const parsed = JSON.parse(cap.logs[0]);
    assert.equal(parsed.hits.length, 1);
    assert.equal(parsed.hits[0].ref.worker, '<redacted:MY_LEAKED_TOKEN>');
    assert.ok(!cap.logs[0].includes('abcdefgh12345678'));
  });

  it('rejects with usage on an unknown flag (exit 2, no stack trace)', async () => {
    const cap = captureConsole();
    let code: number;
    try {
      code = await recallCommand(['--bogus']);
    } finally {
      cap.restore();
    }
    assert.equal(code, 2);
    assert.ok(cap.errors.some((l) => l.startsWith('Usage: pa recall')));
    assert.ok(!cap.errors.some((l) => l.includes('at ')), 'no stack trace in usage output');
  });

  it('rejects with usage when no query and no --reindex/--rebuild', async () => {
    const cap = captureConsole();
    let code: number;
    try {
      code = await recallCommand([]);
    } finally {
      cap.restore();
    }
    assert.equal(code, 2);
  });
});

describe('recallIndexJob', () => {
  it('declares the frozen metadata', () => {
    assert.equal(recallIndexJob.name, 'recall-index');
    assert.equal(recallIndexJob.host, 'pa');
    assert.equal(recallIndexJob.everyMs, 600_000);
    assert.equal(recallIndexJob.destructive, false);
    assert.deepEqual(recallIndexJob.targets, []);
  });

  it('run() rejects when the engine reports ok:false', async () => {
    // Force runRecallEngine to fail the same way as the runRecallEngine test
    // above: recall.sqlite as a directory makes the store throw on open.
    mkdirSync(join(dir, 'recall.sqlite'), { recursive: true });
    await assert.rejects(() => recallIndexJob.run({ now: Date.now(), everyMs: 600_000 }));
  });
});

// --- `recall --serve-related`: one standing search process ------------------

const PA_JS = join(__dirname, '..', 'bin', 'pa.js');

const SERVE_IDS = {
  aConv: 'vi-aaaa00000001',
  bConv: 'vi-bbbb00000002',
  follow: 'vi-bbbb00000009',
  unrelated: 'vi-eeee00000003',
};

/** A minimal voice-inbox ledger: A is the earlier conversation, B holds the
 *  follow-up task every request searches from. */
function seedServeLedger(): void {
  mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
  const db = new Database(join(dir, 'voice-inbox', 'ledger.sqlite'));
  try {
    db.exec(`
      CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT);
      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'text',
        request_text TEXT NOT NULL, state TEXT NOT NULL, routed_to TEXT, result_summary TEXT,
        result_short TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        conversation_id TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE conversation_meta (
        conversation_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, title TEXT, recap TEXT,
        updated_at TEXT NOT NULL
      );
    `);
    const tenant = db.prepare('INSERT INTO tenants (tenant_id, role) VALUES (?, ?)');
    tenant.run('t-op', 'operator');
    const meta = db.prepare(
      'INSERT INTO conversation_meta (conversation_id, tenant_id, title, recap, updated_at) VALUES (?, ?, ?, ?, ?)'
    );
    const task = db.prepare(
      `INSERT INTO tasks (task_id, tenant_id, source, request_text, state, routed_to,
         result_summary, result_short, created_at, updated_at, conversation_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const T = '2026-12-15T09:00:00.000Z';
    meta.run(SERVE_IDS.aConv, 't-op', 'Australia points test overhaul', 'points test overhaul summary', T);
    task.run(SERVE_IDS.aConv, 't-op', 'text', 'Australia points test overhaul: compare the new rules',
      'done', null, 'Compared the rules', null, T, T, SERVE_IDS.aConv);
    meta.run(SERVE_IDS.bConv, 't-op', 'Australia PR chances', 'A possible new points test could change her chances', T);
    task.run(SERVE_IDS.follow, 't-op', 'text', 'Australia points test follow-up: weekly news watch',
      'done', null, 'Scheduled the news watch', null, T, T, SERVE_IDS.bConv);
    meta.run(SERVE_IDS.unrelated, 't-op', 'Unrelated note', 'Nothing to do with the subject', T);
    task.run(SERVE_IDS.unrelated, 't-op', 'text', 'garden drip line pressure and mulch depth',
      'done', null, 'Handled', null, T, T, SERVE_IDS.unrelated);
  } finally {
    db.close();
  }
}

/** Reads a child's stdout line by line, keeping every line seen. */
function readLines(stream: NodeJS.ReadableStream) {
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  const seen: string[] = [];
  const pending: string[] = [];
  let ended = false;
  let wake: (() => void) | null = null;
  rl.on('line', (line) => { seen.push(line); pending.push(line); wake?.(); wake = null; });
  rl.on('close', () => { ended = true; wake?.(); wake = null; });
  return {
    seen,
    async next(timeoutMs = 30_000): Promise<string> {
      const deadline = Date.now() + timeoutMs;
      while (pending.length === 0) {
        if (ended) throw new Error(`stdout ended; lines so far: ${JSON.stringify(seen)}`);
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`timed out waiting for a line; lines so far: ${JSON.stringify(seen)}`);
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, left).unref();
        });
      }
      return pending.shift()!;
    },
  };
}

describe('recall --serve-related', () => {
  it('answers two requests and one bad line in order, writes only JSON lines, matches --related --json, and exits 0 within 2 s of stdin close', async () => {
    seedServeLedger();
    const env = { ...process.env, PA_HOME: dir, PA_NOTIFY_DISABLED: '1' };
    const plain = spawnSync(process.execPath, [PA_JS, 'recall', '--related', SERVE_IDS.follow, '--json'], {
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(plain.status, 0, plain.stderr);
    const expected = (JSON.parse(plain.stdout) as { conversations: unknown[] }).conversations;
    assert.ok(expected.length > 0, 'the fixture must produce at least one related conversation');

    const child = spawn(process.execPath, [PA_JS, 'recall', '--serve-related'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.on('error', () => { /* the child exiting first is a test failure, not a crash */ });
    const out = readLines(child.stdout);
    const stderr: string[] = [];
    child.stderr.on('data', (d: Buffer) => stderr.push(d.toString('utf8')));

    let code: number | null = null;
    let elapsed = 0;
    try {
      assert.deepEqual(JSON.parse(await out.next()), { ready: true });

      // one request, a bad line, then a second request - all written at once
      child.stdin.write(JSON.stringify({ id: 'r1', task_id: SERVE_IDS.follow, limit: 6 }) + '\n');
      child.stdin.write('this is not json\n');
      child.stdin.write(JSON.stringify({ id: 'r2', task_id: SERVE_IDS.follow, limit: 1 }) + '\n');

      const r1 = JSON.parse(await out.next()) as { id: string; ok: boolean; conversations: unknown[] };
      const bad = JSON.parse(await out.next()) as { ok: boolean; error: string };
      const r2 = JSON.parse(await out.next()) as { id: string; ok: boolean; conversations: unknown[] };
      assert.equal(r1.id, 'r1');
      assert.equal(r1.ok, true);
      assert.deepEqual(r1.conversations, expected, 'the helper answers what --related --json answers');
      assert.equal(bad.ok, false);
      assert.equal(typeof bad.error, 'string');
      assert.equal(r2.id, 'r2');
      assert.equal(r2.ok, true);
      assert.ok(r2.conversations.length <= 1);
    } finally {
      const t0 = Date.now();
      child.stdin.end();
      code = await new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) resolve(child.exitCode);
        else child.once('exit', (c) => resolve(c));
      });
      elapsed = Date.now() - t0;
    }

    assert.equal(code, 0, `stderr: ${stderr.join('')}`);
    assert.ok(elapsed < 2000, `the helper took ${elapsed} ms to exit after stdin closed`);
    for (const line of out.seen) JSON.parse(line); // every stdout line is JSON
  });
});
