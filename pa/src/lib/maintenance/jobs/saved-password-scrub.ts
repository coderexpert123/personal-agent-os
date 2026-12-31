/**
 * saved-password-scrub — stars out saved passwords found in record files
 * (operator, 2026-12-31: passwords live only in the vault). The work and every
 * rule about which files are touched are in pa/scripts/scrub_saved_passwords.py.
 * It overwrites in place and deletes nothing, so it declares no retention target.
 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { paHome } from '../../../paths.js';
import { resolvePythonCommand } from '../../python.js';
import { frameworkRootSync } from '../../roots.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const TIMEOUT_MS = 25 * 60_000;
// The script stops here by itself and the next run goes on from that place.
const RUN_MINUTES = 20;

interface ScrubReport {
  changed: string[];
  starred: number;
  deferred: number;
  held_back: string[];
  failed: string[];
  /** Files where a value may still stand: it cannot be starred there. */
  remaining: string[];
  full: boolean;
  unfinished: boolean;
}

export async function runSavedPasswordScrub(): Promise<MaintenanceJobResult> {
  let stdout = '';
  let failed = false;
  try {
    ({ stdout } = await promisify(execFile)(resolvePythonCommand(),
      [join(frameworkRootSync(), 'pa', 'scripts', 'scrub_saved_passwords.py'), '--json', '--max-minutes', String(RUN_MINUTES)],
      { env: { ...process.env, PA_HOME: paHome() }, timeout: TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, windowsHide: true }));
  } catch (err) {
    stdout = String((err as { stdout?: unknown }).stdout ?? '');
    failed = true;
  }
  let report: ScrubReport | undefined;
  try {
    report = JSON.parse(stdout) as ScrubReport;
  } catch { /* no report */ }
  // Counts only: nothing the script printed is copied into an error.
  if (failed || !report) {
    throw new Error(report
      ? `saved password clean-up: ${report.failed.length} file(s) failed, ${report.changed.length} changed`
      : 'saved password clean-up did not finish');
  }
  return {
    touched: report.changed.length,
    detail: {
      starred: report.starred,
      deferred: report.deferred,
      heldBack: report.held_back.length,
      remaining: report.remaining.length,
      full: report.full,
      unfinished: report.unfinished,
    },
  };
}

export const savedPasswordScrubJob: MaintenanceJob = {
  name: 'saved-password-scrub',
  host: 'pa',
  everyMs: 30 * 60_000,
  description:
    'Every 30 minutes: replaces saved passwords found in conversation records, logs and databases with asterisks of the same length. Deletes, moves and shortens nothing.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  holds: ['~/.claude records', '~/.codex records', '~/.gemini records', 'PA home records', 'temporary session files'],
  async run(_ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runSavedPasswordScrub();
  },
};
