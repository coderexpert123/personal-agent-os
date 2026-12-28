/**
 * The dictation cleanup for words that were transcribed elsewhere: the phone sends the words a person
 * addressed to this profile ("Work, ..."), so this machine's name list is the one applied. pa owns the pass.
 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { paHome } from './config.js';

/** pa's outcomes in which this machine really went over the words. In every other one (switched off, no key, no
 *  answer, an answer it threw away) pa returns the words as they came, and still exits 0. */
const CLEANED = new Set(['always', 'jev', 'marker', 'cleaned', 'gate-no', 'names-only']);

/** Rejects when the pass did not run: the phone then keeps its own text and says so. */
export function cleanDictation(repoRoot: string, text: string, targetApp: string | null): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [join(repoRoot, 'pa', 'dist', 'src', 'lib', 'dictation-cleanup-cli.js')],
      { env: { ...process.env, PA_HOME: paHome() }, timeout: 14_000, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => {
        if (err) return reject(err);
        try {
          const answer = JSON.parse(String(stdout)) as { text?: unknown; note?: { decided_by?: unknown } };
          const cleaned = answer.text, decided = String(answer.note?.decided_by);
          if (!CLEANED.has(decided)) return reject(new Error('the cleanup did not run: ' + decided));
          if (typeof cleaned !== 'string' || !cleaned) return reject(new Error('the cleanup returned no text'));
          resolve(cleaned);
        } catch (parseErr) {
          reject(parseErr);
        }
      }
    );
    // A child that dies before reading must not take the server down; the exit reports it.
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify({ text, ...(targetApp ? { target_app: targetApp } : {}) }));
  });
}
