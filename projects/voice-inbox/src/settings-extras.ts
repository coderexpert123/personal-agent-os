/**
 * Settings → Extras: the read model and switch behind
 * `GET`/`PATCH /api/v1/settings/extras`. The extras are the family pack's
 * scheduled features (projects/family-features); its own command line is the
 * only reader and writer of their on/off state.
 *
 * Contracts held here:
 *  - The list is rebuilt key by key with type checks.
 *  - The process is spawned with `execFile` and an argv array (no shell string),
 *    15 s timeout. Test seam: env `VOICE_INBOX_EXTRAS_CMD` (JSON array argv
 *    prefix) replaces shell + run.sh.
 *  - The child gets PA_HOME = paHome(), so it always acts on this server's own
 *    account.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { paHome } from './config.js';
import { repoRootFromModule } from './repo-root.js';

export const EXTRAS_TIMEOUT_MS = 15_000;

export interface Extra {
  id: string;
  title: string;
  about: string;
  when: string;
  on: boolean;
  needs_google: boolean;
}

export interface ExtrasList {
  google_connected: boolean;
  features: Extra[];
}

/** False on an account without the family pack. */
export function extrasInstalled(): boolean {
  return existsSync(join(paHome(), 'skills', 'mail-summary', 'skill.md'));
}

function extrasArgv(): string[] {
  const override = process.env.VOICE_INBOX_EXTRAS_CMD;
  if (override !== undefined && override.trim() !== '') {
    const parsed: unknown = JSON.parse(override);
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((p) => typeof p === 'string')) {
      throw new Error('bad VOICE_INBOX_EXTRAS_CMD');
    }
    return parsed as string[];
  }
  return ['/bin/sh', join(repoRootFromModule(import.meta.url), 'projects', 'family-features', 'run.sh')];
}

/** Run `features <args>`; rejects on a spawn failure, timeout or non-zero exit. */
function runFeatures(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const [cmd, ...prefix] = extrasArgv(); // a throw here rejects the promise
    execFile(
      cmd,
      [...prefix, 'features', ...args],
      {
        env: { ...process.env, PA_HOME: paHome() },
        timeout: EXTRAS_TIMEOUT_MS,
        windowsHide: true,
        encoding: 'utf8',
      },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout)))
    );
  });
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** null when the command failed or did not answer in the expected shape. */
export async function listExtras(): Promise<ExtrasList | null> {
  try {
    const body = asRecord(JSON.parse(await runFeatures(['list', '--json'])));
    if (!body || typeof body['google_connected'] !== 'boolean' || !Array.isArray(body['features'])) return null;
    const features: Extra[] = [];
    for (const raw of body['features']) {
      const r = asRecord(raw);
      if (!r || typeof r['id'] !== 'string' || typeof r['on'] !== 'boolean') continue;
      features.push({
        id: r['id'],
        title: typeof r['title'] === 'string' ? r['title'] : r['id'],
        about: typeof r['about'] === 'string' ? r['about'] : '',
        when: typeof r['when'] === 'string' ? r['when'] : '',
        on: r['on'],
        needs_google: r['needs_google'] === true,
      });
    }
    return { google_connected: body['google_connected'], features };
  } catch {
    return null;
  }
}

/** Caller must have checked `id` against listExtras(). False when the command failed. */
export async function setExtra(id: string, on: boolean): Promise<boolean> {
  try {
    await runFeatures([on ? 'on' : 'off', id]);
    return true;
  } catch {
    return false;
  }
}
