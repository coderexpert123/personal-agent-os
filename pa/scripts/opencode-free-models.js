#!/usr/bin/env node
/**
 * opencode free-model dispatcher.
 *
 * opencode's free models have SEPARATE allowances (live matrix 2026-10-24),
 * and only the catalogue knows which of them are live today. opencode 2 reports a
 * typed `provider.free-limit` error on stdout with `retryAfterMs`, so this
 * wrapper can remember each model's own window and never treat one model's
 * exhaustion as "opencode is down".
 *
 * Usage (pa passes the opencode argv through):
 *   node opencode-free-models.js run --standalone --format json --auto @prompt [-s ses_x]
 *
 * - The free-model roster comes ONLY from ~/.pa/model-catalog.json (operator
 *   2026-12-04, one source of truth): this wrapper no longer probes
 *   `opencode models` and keeps no roster cache. It owns only the
 *   healthiest-first ordering and the per-model cooldowns.
 * - A caller-supplied `--model` wins outright (the pa `model` tunable): one
 *   attempt, no ladder.
 * - Otherwise: free models whose window has passed are tried healthiest-first;
 *   a model that returns a free-limit error is recorded with its exact
 *   `retryAfterMs` and skipped until then.
 * - When every model is cooling, the wrapper exits 1 with the EARLIEST reset in
 *   `retryAfterMs`, so pa benches opencode only until the first model returns.
 * - Attempts are capped (3) so a dispatch never spends minutes laddering; the
 *   winner's stdout is replayed verbatim, so pa's dialect sees normal events.
 *
 * Messages sent while the worker runs (pa/src/lib/live-inbox.ts): when pa offers
 * a mailbox, an attempt runs on a private server of its own instead of
 * --standalone (same process tree, 127.0.0.1, a random password). Each message is
 * posted to it as a "steer", which OpenCode reads after its present step. The
 * server ends with this script: it watches its input, which only we hold.
 */
'use strict';

const { spawn, spawnSync } = require('child_process');
const { randomBytes } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_ATTEMPTS = 3;
const ATTEMPT_TIMEOUT_MS = Number(process.env.PA_OPENCODE_ATTEMPT_MS) || 60_000; // the env value is for tests
// On its own server: the limit above holds until the model has answered anything
// (a hung one opens a step and then says nothing). After that one step can take
// minutes, and this is the limit.
const STEP_SILENCE_MS = 10 * 60_000;
const SERVER_START_MS = 20_000;
const DELIVER_MS = 1_000;
const HEARTBEAT_MS = 30_000;

const paHome = process.env.PA_HOME || path.join(os.homedir(), '.pa');
const healthPath = path.join(paHome, 'opencode-model-health.json');

function readHealth() {
  try {
    const h = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
    return { models: h.models && typeof h.models === 'object' ? h.models : {} };
  } catch {
    return { models: {} };
  }
}

function writeHealth(h) {
  try {
    fs.mkdirSync(path.dirname(healthPath), { recursive: true });
    const tmp = `${healthPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(h, null, 2), 'utf8');
    fs.renameSync(tmp, healthPath);
  } catch {
    // best effort — the dispatcher still works without persistence
  }
}

function catalogFreeModels() {
  try {
    const catalog = JSON.parse(fs.readFileSync(path.join(paHome, 'model-catalog.json'), 'utf8'));
    const live = catalog && catalog.workers && catalog.workers.opencode && catalog.workers.opencode.live;
    if (!Array.isArray(live)) return [];
    return live.filter((m) => typeof m === 'string' && /^opencode\/.+free$/.test(m));
  } catch {
    return [];
  }
}

function stripModel(args) {
  const out = [];
  let pin;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--model' || a === '-m') {
      pin = args[i + 1];
      i++;
      continue;
    }
    if (a.startsWith('--model=') || a.startsWith('-m=')) {
      pin = a.slice(a.indexOf('=') + 1);
      continue;
    }
    out.push(a);
  }
  return { args: out, pin };
}

function recordModel(h, model, outcome, retryAfterMs) {
  const now = Date.now();
  const entry = h.models[model] || { fails: 0 };
  if (outcome === 'ok') {
    entry.nextOkAt = 0;
    entry.lastOkAt = new Date(now).toISOString();
    entry.fails = 0;
  } else {
    entry.fails = (entry.fails || 0) + 1;
    entry.lastLimitAt = new Date(now).toISOString();
    entry.nextOkAt = now + (typeof retryAfterMs === 'number' && retryAfterMs > 0 ? retryAfterMs : 15 * 60 * 1000);
  }
  h.models[model] = entry;
  writeHealth(h);
}

function candidates(h, models) {
  const now = Date.now();
  const ready = models.filter((m) => (h.models[m]?.nextOkAt || 0) <= now);
  ready.sort((a, b) => {
    const la = h.models[a]?.lastOkAt ? Date.parse(h.models[a].lastOkAt) : 0;
    const lb = h.models[b]?.lastOkAt ? Date.parse(h.models[b].lastOkAt) : 0;
    if (la !== lb) return lb - la;
    return (h.models[a]?.fails || 0) - (h.models[b]?.fails || 0);
  });
  return ready;
}

function parseFreeLimit(stdout) {
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev && ev.type === 'error' && ev.error && /free\s*usage\s*limit|freeusagelimiterror/i.test(String(ev.error.message || ev.error.type || ''))) {
      return typeof ev.error.retryAfterMs === 'number' ? ev.error.retryAfterMs : 0;
    }
  }
  return undefined;
}

function runAttempt(model, args) {
  return new Promise((resolve) => {
    // Heartbeat: pa's NDJSON parser ignores unknown types, and the line keeps
    // the first-output deadline and idle timer satisfied while we buffer.
    try { process.stdout.write(JSON.stringify({ type: 'free-model-attempt', model }) + '\n'); } catch {}
    const child = spawn('opencode', [...args, '--model', model], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Windows needs a shell for the .cmd shim; on POSIX a shell would word-split and execute the prompt text.
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    let out = '';
    let err = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    }, ATTEMPT_TIMEOUT_MS);
    child.on('error', () => { clearTimeout(timer); resolve({ code: 1, out, err, timedOut }); });
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out, err, timedOut }); });
  });
}

// ---- an attempt that takes messages ----

const RUN_ID = process.env.PA_WORKER_DISPATCH_ID;
const offered = process.env.PA_WORKER_LIVE;
delete process.env.PA_WORKER_LIVE; // not for what opencode itself starts
let mailbox;

/** A private server for one attempt, or undefined. */
function startServer() {
  return new Promise((resolve) => {
    const password = randomBytes(24).toString('hex');
    const env = { ...process.env, OPENCODE_SERVER_PASSWORD: password };
    const child = spawn('opencode', ['serve', '--stdio', '--port', '0'], { stdio: ['pipe', 'pipe', 'ignore'], env });
    child.stdin.on('error', () => {});
    const stop = () => new Promise((done) => {
      if (child.exitCode !== null || child.signalCode !== null) return done();
      const hard = setTimeout(() => child.kill('SIGKILL'), 3_000);
      child.on('exit', () => { clearTimeout(hard); done(); });
      child.stdin.end();
    });
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(undefined); }, SERVER_START_MS); // this script may end before stop() would
    const gone = () => { clearTimeout(timer); resolve(undefined); };
    child.on('error', gone);
    child.on('exit', gone);
    let said = '';
    child.stdout.on('data', (d) => {
      said += d;
      const url = /"url":"(http:\/\/127\.0\.0\.1:\d+)"/.exec(said)?.[1];
      if (url === undefined) return;
      clearTimeout(timer);
      const headers = { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` };
      const call = async (method, route, body) => {
        try {
          const r = await fetch(url + route, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
          return r.ok ? await r.json().catch(() => ({})) : undefined;
        } catch {
          return undefined;
        }
      };
      resolve({ url, env, call, stop });
    });
  });
}

/** One `opencode run` on that server; posts what arrives while it works. */
function runOnServer(server, model, args, run) {
  return new Promise((resolve) => {
    const beat = () => { try { process.stdout.write(JSON.stringify({ type: 'free-model-attempt', model }) + '\n'); } catch { /* pa gone */ } };
    beat();
    const child = spawn('opencode', args, { stdio: ['ignore', 'pipe', 'pipe'], env: server.env });
    let rest = '';
    let err = '';
    let timedOut = false;
    let lastLineAt = Date.now();
    let limitMs = ATTEMPT_TIMEOUT_MS;
    let busy = false;
    let delivering;
    let step;
    let worked = false;
    /** The model has answered something in its present step. */
    const works = () => {
      if (worked) return;
      worked = true;
      limitMs = STEP_SILENCE_MS;
      lastLineAt = Date.now();
      try { mailbox.noteAllActed(RUN_ID); } catch { /* the next step notes it */ }
    };
    const deliver = async () => {
      if (busy || run.session === undefined) return;
      busy = true;
      for (const m of mailbox.pullMessages(RUN_ID)) {
        if (run.posted.has(m.id)) continue;
        const r = await server.call('POST', `/api/session/${run.session}/prompt`, { text: m.text, delivery: 'steer' });
        if (typeof r?.data?.id === 'string') run.posted.set(m.id, r.data.id);
      }
      if (step !== undefined && !worked) {
        // The client prints a tool only once it has ended; the server shows it from its start.
        const newest = (await server.call('GET', `/api/session/${run.session}/message?limit=1&order=desc`))?.data?.[0];
        if (newest?.id === step && newest.content?.length > 0) works();
      }
      busy = false;
    };
    /** Ids rise with time: a step newer than a message was given that message. */
    const noteRead = () => {
      const read = [...run.posted].filter(([, id]) => id < step).map(([id]) => id);
      try {
        mailbox.notePulled(RUN_ID, read, 'read');
      } catch { /* still unread: it is asked once more at the end */ }
    };
    const take = (line) => {
      lastLineAt = Date.now();
      let ev;
      try { ev = JSON.parse(line); } catch { run.out += `${line}\n`; return; }
      if (typeof ev?.sessionID === 'string') run.session = ev.sessionID;
      if (['text', 'tool_use', 'step_finish'].includes(ev?.type)) works();
      if (ev?.type === 'step_start') {
        step = ev.part?.messageID;
        worked = false;
        noteRead();
      }
      // pa joins the texts as they are: a second answer starts on its own line.
      if (ev?.type === 'text' && run.ended) run.out += `${JSON.stringify({ type: 'text', sessionID: run.session, part: { type: 'text', text: '\n' } })}\n`;
      if (ev?.type === 'text') run.ended = false;
      if (ev?.type === 'step_finish' && ev.part?.reason === 'stop') run.ended = true;
      run.out += `${line}\n`;
    };
    child.stdout.on('data', (d) => {
      rest += d;
      const lines = rest.split('\n');
      rest = lines.pop();
      for (const l of lines) if (l.trim()) take(l);
    });
    child.stderr.on('data', (d) => { err += d; });
    const timers = [
      setInterval(() => { if (!busy) delivering = deliver(); }, DELIVER_MS),
      setInterval(beat, HEARTBEAT_MS),
      setInterval(() => {
        if (Date.now() - lastLineAt < limitMs) return;
        child.kill(timedOut ? 'SIGKILL' : 'SIGTERM'); // one that ignores the first ends at the next look
        timedOut = true;
      }, 1_000),
    ];
    const end = async (code) => {
      timers.forEach(clearInterval);
      if (rest.trim()) take(rest);
      rest = '';
      await delivering; // the id of a message on its way: it may be in the last step, or still wait
      noteRead();
      resolve({ code, out: run.out, err, timedOut });
    };
    child.on('error', () => end(1));
    child.on('close', (code) => end(code ?? 1));
  });
}

/** The attempt, and whatever arrived too late for it as one more prompt. */
async function liveAttempt(server, model, args) {
  const run = { out: '', session: undefined, posted: new Map(), ended: false };
  const onServer = args.flatMap((a) => (a === '--standalone' ? ['--server', server.url] : [a]));
  let r = await runOnServer(server, model, [...onServer, '--model', model], run);
  const asked = new Set();
  while (r.code === 0 && !mailbox.closePull(RUN_ID)) {
    const late = mailbox.pullMessages(RUN_ID).filter((m) => !asked.has(m.id)); // unread still: its note cannot be written
    if (late.length === 0 || run.session === undefined) break;
    const base = `/api/session/${run.session}`;
    for (const m of late) if (run.posted.has(m.id)) await server.call('DELETE', `${base}/inbox/${run.posted.get(m.id)}`);
    await server.call('POST', `${base}/interrupt`, {});
    for (const m of late) { asked.add(m.id); run.posted.set(m.id, ''); } // the prompt of the next run
    r = await runOnServer(server, model, ['run', '--server', server.url, '--format', 'json', '--auto', '--session', run.session, '--model', model, late.map((m) => m.text).join('\n\n')], run);
  }
  return r;
}

/** runAttempt, with a mailbox where pa offers one and a server starts. */
async function attempt(model, args, again) {
  if (offered !== '1' || !args.includes('--standalone')) return runAttempt(model, args);
  const server = await startServer();
  try {
    if (server !== undefined && mailbox === undefined && !again) {
      try {
        const live = require('../dist/src/lib/live-inbox.js');
        if (live.openPull(RUN_ID, offered)) mailbox = live;
      } catch { /* no build: run without */ }
    }
    if (server !== undefined && mailbox !== undefined) {
      if (again) mailbox.pullAgain(RUN_ID); // the attempt before may have read some
      return await liveAttempt(server, model, args);
    }
    if (mailbox !== undefined) {
      // This one takes no messages: what the attempt before had read goes with its prompt.
      mailbox.pullAgain(RUN_ID);
      const got = mailbox.pullMessages(RUN_ID);
      mailbox.notePulled(RUN_ID, got.map((m) => m.id), 'read');
      mailbox.closePull(RUN_ID, true);
      if (got.length > 0) return await runAttempt(model, [...args, got.map((m) => m.text).join('\n\n')]);
    }
  } finally {
    await server?.stop();
  }
  return runAttempt(model, args);
}

(async () => {
  const { args, pin } = stripModel(process.argv.slice(2));
  if (args.length === 0) {
    process.stderr.write('opencode-free-models: missing opencode args\n');
    process.exit(2);
  }

  const h = readHealth();
  const models = pin ? [pin] : catalogFreeModels();
  if (models.length === 0) {
    process.stderr.write('opencode-free-models: the catalogue (~/.pa/model-catalog.json) has no live free opencode models\n');
    process.exit(2);
  }

  const queue = pin ? models : candidates(h, models);
  if (queue.length === 0) {
    const earliest = models
      .map((m) => h.models[m]?.nextOkAt || 0)
      .filter((t) => t > Date.now())
      .sort((a, b) => a - b)[0];
    const retry = earliest ? earliest - Date.now() : 15 * 60 * 1000;
    process.stderr.write(`Free usage limit reached (opencode free tier: every model cooling). retryAfterMs=${retry}\n`);
    process.exit(1);
  }

  for (const [n, model] of queue.slice(0, MAX_ATTEMPTS).entries()) {
    const { code, out, err, timedOut } = await attempt(model, args, n > 0);
    if (code === 0) {
      process.stdout.write(out);
      recordModel(h, model, 'ok');
      process.exit(0);
    }
    const retryMs = parseFreeLimit(out);
    if (retryMs !== undefined) {
      recordModel(h, model, 'limited', retryMs);
      continue; // this model is cooling; try the next one
    }
    if (timedOut) {
      recordModel(h, model, 'limited', 5 * 60 * 1000);
      continue;
    }
    // A non-quota failure (auth, bad flag, crash) is not fixed by another model.
    process.stderr.write(err || out || `opencode-free-models: ${model} failed (exit ${code})\n`);
    process.exit(code);
  }

  // Every attempted model was cooling: report the earliest recovery we know.
  const earliest = models
    .map((m) => h.models[m]?.nextOkAt || 0)
    .filter((t) => t > Date.now())
    .sort((a, b) => a - b)[0];
  process.stderr.write(`Free usage limit reached (opencode free tier: all attempted models cooling). retryAfterMs=${earliest ? earliest - Date.now() : 900000}\n`);
  process.exit(1);
})().catch((err) => {
  process.stderr.write(`opencode-free-models: ${err && err.message ? err.message : String(err)}\n`);
  process.exit(1);
});
