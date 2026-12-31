/**
 * condition-resume-watch — keeps every scheduled check going until it is closed.
 *
 * An armed check (~/.pa/condition-resume/*.json, status "active") goes on only
 * because the turn it started runs `rearm` or `resolve`. When that turn fails,
 * is pushed aside, never starts or ends without either, no timer is left and the
 * check would wait forever. Every 5 minutes this job runs
 * `condition_resume.py recover-stalled`, which gives such a check a new timer.
 * That command owns the state files, the timers and the rules (waits, the 8 day
 * limit); this job only runs it and tells the operator about a check that was
 * given up. The command names such a check on every sweep until this job says
 * `--told`, so a notice that did not get out is sent again.
 *
 * Until 2026-12-31 the job only sent a quiet card a day and never restarted
 * anything, and it did not see a run that died before its first command.
 */

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { log } from '../../log.js';
import { repoRootFromModule } from '../../git-root.js';
import { resolvePythonCommand } from '../../python.js';
import { notifyUser } from '../../notify.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const MODULE = 'condition-resume-watch';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export const JOB_EVERY_MS = 5 * MINUTE;

interface CheckRef {
  id: string;
  label: string;
}

export interface RecoverReport {
  ok: boolean;
  recovered: CheckRef[];
  gave_up: CheckRef[];
  closed: CheckRef[];
  /** `again`: the sweep before could not handle it either (a script that does not say so counts as yes). */
  skipped: { id: string; why: string; again?: boolean }[];
  error?: string;
}

export interface ConditionResumeWatchDeps {
  /** Runs `recover-stalled` with these extra arguments and returns its stdout. */
  runnerFn?: (args: string[]) => Promise<string>;
  notifyFn?: typeof notifyUser;
}

async function defaultRunner(args: string[]): Promise<string> {
  const script = join(await repoRootFromModule(__filename), 'projects', 'reminders', 'condition_resume.py');
  try {
    const { stdout } = await promisify(execFile)(resolvePythonCommand(process.env), [script, 'recover-stalled', ...args], {
      timeout: 2 * MINUTE,
      windowsHide: true,
      encoding: 'utf8',
    });
    return stdout;
  } catch (err: any) {
    // Exit 1 still prints the report, with the reason in it.
    if (typeof err?.stdout === 'string' && err.stdout.trim()) return err.stdout;
    throw err;
  }
}

export async function runConditionResumeWatch(
  _ctx: MaintenanceJobContext,
  deps: ConditionResumeWatchDeps = {}
): Promise<MaintenanceJobResult> {
  const run = deps.runnerFn ?? defaultRunner;
  const stdout = await run([]);
  // The report is the last line. An unreadable one throws, so a sweep that
  // stops working is reported by the maintenance runner, never taken for quiet.
  const report = JSON.parse(stdout.trim().split('\n').pop() ?? '') as RecoverReport;
  if (!report.ok) throw new Error(`scheduled checks could not be read: ${report.error ?? 'no reason given'}`);

  for (const s of report.skipped) log('warn', MODULE, 'check skipped', { ...s });
  if (report.recovered.length > 0) {
    log('info', MODULE, 'stopped checks set to run again', { ids: report.recovered.map((r) => r.id) });
  }
  if (report.gave_up.length > 0) {
    const labels = report.gave_up.map((r) => `- ${r.label}`).join('\n');
    const one = report.gave_up.length === 1;
    const told = await (deps.notifyFn ?? notifyUser)(
      one ? `Scheduled check not done: ${report.gave_up[0].label}` : `${report.gave_up.length} scheduled checks not done`,
      `${one ? 'This check' : 'These checks'} kept stopping before the end and will not run again:\n${labels}\n` +
        `If you still need ${one ? 'it' : 'one'}, ask for it again in its conversation.`,
      { severity: 'warn', dedupKey: `condition-resume-gave-up:${report.gave_up.map((r) => r.id).join(',')}`, dedupWindowMs: DAY }
    );
    // notifyUser never throws; only a confirmed notice ends the reminder. A
    // muted repeat is neither: the next sweep after the mute sends it again.
    if (!told.sent && !told.suppressed) throw new Error(`the notice about ${report.gave_up.length} given-up check(s) did not get out: ${told.reason}`);
    if (told.sent) await run(['--told', ...report.gave_up.map((r) => r.id)]);
  }
  // A busy file is free again by the next sweep; one that cannot be read stays that way.
  const unreadable = report.skipped.filter((s) => s.again !== false);
  if (unreadable.length > 0) {
    const told = await (deps.notifyFn ?? notifyUser)(
      'Scheduled checks need a repair',
      `${unreadable.length} scheduled ${unreadable.length === 1 ? 'check' : 'checks'} cannot be read, so nobody can tell whether ` +
        `${unreadable.length === 1 ? 'it still runs' : 'they still run'}. Ask the assistant to repair the scheduled checks.`,
      { severity: 'warn', dedupKey: 'condition-resume-unreadable', dedupWindowMs: DAY }
    );
    if (!told.sent && !told.suppressed) throw new Error(`the notice about ${unreadable.length} unreadable check(s) did not get out: ${told.reason}`);
  }
  return {
    touched: report.recovered.length + report.gave_up.length + report.closed.length,
    detail: {
      recovered: report.recovered.length,
      gaveUp: report.gave_up.length,
      closed: report.closed.length,
      skipped: report.skipped.length,
    },
  };
}

export const conditionResumeWatchJob: MaintenanceJob = {
  name: 'condition-resume-watch',
  host: 'pa',
  everyMs: JOB_EVERY_MS,
  description:
    'Keeps scheduled checks going: every 5 min it runs condition_resume.py recover-stalled, which sets a new ' +
    'timer for each active check whose run failed, was pushed aside, never started or ended without closing it. ' +
    'It tells the operator once about a check given up after 8 days. Non-destructive, never shed.',
  destructive: false,
  shedWhenDegraded: false,
  targets: [],
  runWhen: 'always',
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runConditionResumeWatch(ctx);
  },
};
