/**
 * Live mode acts only on the operator's own voice (operator, 1 Jan 2027: "Can you train it to listen only for my voice").
 * A small local model makes a voiceprint of a stretch of speech, scored against his stored one. The check only ever refuses:
 * a good score never makes a line "for the phone". Without a print, a model or an answer in time, live mode is as before.
 *
 * The model runs in a child process (voice-check-child.ts): a native library can abort its process, and must never take
 * the server down.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

export interface VoiceScore { score: number; seconds: number }

/** From this long on, speech scoring under this is another voice; the longest first. Under 1 s voices cannot be told apart. */
export const VOICE_LIMITS = [{ from: 3, under: 0.4 }, { from: 2, under: 0.35 }, { from: 1.5, under: 0.3 }, { from: 1, under: 0.25 }] as const;

/** No score after this long: nothing waits longer for the check. */
export const VOICE_MS = 400;
/** The child is ended after this long without use: the model holds memory. */
const IDLE_MS = 300_000;
/** One that crashed is started again at most once in this time. */
const AGAIN_MS = 60_000;
/** One that was asked and has said nothing for this long is stuck: ended, and counted as crashed. */
const STUCK_MS = 30_000;
const MOST_WAITING = 8;

export function otherVoice(one: VoiceScore | null | undefined): boolean {
  const limit = one ? VOICE_LIMITS.find((at) => one.seconds >= at.from) : undefined;
  return limit !== undefined && one!.score < limit.under;
}

interface Helper {
  proc?: ChildProcessByStdio<Writable, Readable, null>;
  waiting: Map<number, (score: number | null) => void>;
  next: number;
  crashed?: true;
  againAt: number;
  /** Since when it has owed an answer. */
  owes?: number;
  idle?: ReturnType<typeof setTimeout>;
}

/** One for each folder, kept here: the server makes its deps anew for each request. */
const helpers = new Map<string, Helper>();
const CHILD = fileURLToPath(new URL('./voice-check-child.js', import.meta.url));

/** The child that runs, started when none does; undefined while one that crashed may not be started again. */
function running(helper: Helper, folder: string, pack: string): Helper['proc'] {
  clearTimeout(helper.idle);
  helper.idle = setTimeout(() => {
    const old = helper.proc;
    helper.proc = undefined;
    old?.kill();
  }, IDLE_MS);
  helper.idle.unref();
  if (helper.proc) return helper.proc;
  if (helper.crashed) {
    if (Date.now() < helper.againAt) return undefined;
    helper.againAt = Date.now() + AGAIN_MS;
    helper.crashed = undefined;
  }
  // None of the server's secrets go with it.
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR'].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
  const proc = spawn(process.execPath, [CHILD, folder, pack], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  helper.owes = undefined;
  const gone = (): void => {
    if (helper.proc !== proc) return; // ended on purpose
    helper.proc = undefined;
    helper.crashed = true;
    for (const done of [...helper.waiting.values()]) done(null);
  };
  proc.on('error', gone);
  proc.on('exit', gone);
  proc.stdin.on('error', () => undefined); // it died: "exit" says so
  createInterface({ input: proc.stdout }).on('line', (line) => {
    try {
      const got = JSON.parse(line) as { id: number; score: unknown };
      helper.owes = undefined;
      helper.waiting.get(got.id)?.(typeof got.score === 'number' ? got.score : null);
    } catch { /* a line of the library's own */ }
  });
  // It never keeps the server, or a test, from ending: it ends by itself when its input closes.
  proc.unref();
  for (const pipe of [proc.stdin, proc.stdout]) (pipe as unknown as { unref?: () => void }).unref?.();
  return (helper.proc = proc);
}

/** dir holds voice/print.json and voice/model.onnx; settings holds the switch. pack (the model's package) and stuckMs: for tests. */
export function voiceCheck(dir: string, settings: string, { pack = 'sherpa-onnx-node', stuckMs = STUCK_MS }: { pack?: string; stuckMs?: number } = {}):
  { warm(): void; score(pcm: Buffer): Promise<number | null> } | undefined {
  const folder = join(dir, 'voice');
  if (!existsSync(join(folder, 'print.json')) || !existsSync(join(folder, 'model.onnx'))) return undefined;
  try {
    if ((JSON.parse(readFileSync(join(settings, 'voice-check.json'), 'utf8')) as { on?: unknown } | null)?.on === false) return undefined;
  } catch { /* no switch file: on */ }
  let helper = helpers.get(folder);
  if (!helper) helpers.set(folder, helper = { waiting: new Map(), next: 0, againAt: 0 });
  const one = helper;
  return {
    warm: () => { running(one, folder, pack); },
    score: (pcm) => new Promise((resolve) => {
      const proc = running(one, folder, pack);
      if (!proc || one.waiting.size >= MOST_WAITING) return resolve(null);
      // What a stuck one is sent only piles up here.
      if (one.owes !== undefined && Date.now() - one.owes > stuckMs) { proc.kill('SIGKILL'); return resolve(null); }
      one.owes ??= Date.now();
      const id = ++one.next;
      const done = (score: number | null): void => {
        clearTimeout(timer);
        one.waiting.delete(id);
        resolve(score);
      };
      const timer = setTimeout(() => done(null), VOICE_MS);
      one.waiting.set(id, done);
      proc.stdin.write(JSON.stringify({ id, pcm: pcm.toString('base64') }) + '\n');
    }),
  };
}
