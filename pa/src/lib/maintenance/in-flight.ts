/**
 * Per-process in-flight guard, shared by the maintenance runner and jobs that
 * invoke other jobs directly (claude-cli-refresh claims its two downstream jobs
 * here so an overlapping pass can never run them twice). The guard is live in
 * `pa catchup --loop`, whose repeated passes in one process start jobs without
 * waiting for them (runner.ts, opts.parallel). It is not a cross-process lock
 * (that stays a caller-level question).
 */
export const IN_FLIGHT = new Set<string>();
