# pa worker availability + cooldown (extracted from pa/CLAUDE.md 2026-11-27)

Full wording of the cooldown-retirement and worker-close-logging bullets whose rule
headlines stay in `pa/CLAUDE.md`. Read the named section before touching cooldown,
probe, quota-retirement or worker-close seams.

## § cooldown-recovery — retire on EVIDENCE through ONE authority (2026-11-13/14)

- **Cooldown auto-recovery (2026-11-13 stale-zclaude-bench; re-anchored 2026-11-14)**: cooldown entries retire on EVIDENCE, not only expiry — and every retirement funnels through ONE authority, `lib/worker-availability.ts`'s `retireNegative` (kinds `success`/`probe`/`measured`/`expiry`/`operator`). Every successful dispatch retires the worker's own records untargeted at worker-exec's success close (incl. the `<cli>::<model>` bench via the claimed cap tag — kind `success`), the `cooldown-recovery-probe` maintenance job hourly probes still-cooling probe-safe entries (never auth/terminal/unknown classes, never a zai worker inside the peak window, max 2/run, 60-min re-probe throttle in its ledger detail) with one tiny real dispatch, retiring candidate keys on exit 0 + non-empty output (kind `probe`), and BOTH the probe's pass-1 and `quota-poll`'s post-write consult the measured rung — a fresh quota measurement with recovered headroom retires stale SELF_HEALING records with no probe spent. Do not assume a recorded rate-limit-state entry outlives a success, a probe or a fresh measurement; `rate-limits.ts`'s reader exports (incl. `clearWorkerCooldown`) are compat delegations to the module. Pins: `tests/worker-exec-cooldown-clear-success.test.ts` (CC-1–4), `tests/cooldown-recovery-probe.test.ts` (PROBE-C1–C11), `tests/worker-availability.test.ts`.
- **Stale `quota-exhausted` outcome memory clears on measured recovery and targeted operator reset (2026-12-20 `agy` stuck-threads incident, `33a3f8eb`)**: `retireNegative` previously cleared `worker-fault-streaks.json`'s `last_outcome: 'quota-exhausted'` only while a matching entry still existed in `rate-limit-state.json`, so after natural expiry operator turns kept skipping the worker via `isWorkerQuotaExhaustedWithNoSuccess`. Now `kind === 'measured'` and `operator` + `onlyClassification === 'quota-exhausted'` clear stale `quota-exhausted` outcomes even when the cooldown entry is already absent (and `consultMeasuredRetirement` triggers it when a fresh measurement with recovered headroom is newer than `last_outcome.at`). `expiry` and `success` remain untouched (WP-16 blind-reprobe guard). Pinned in `tests/worker-availability.test.ts`.

## § worker-close-context — exit context on every close row (AI-472, 2026-10-17)

- **Every worker close logs its exit context (2026-10-17, AI-472, `e4c5c2e`)**: both close rows (`spawn-failed` warn, `spawn-exited` debug) carry `exitSignal` + `lastActivityAgeMs`, and every runner-side kill (`killWithMessage`/`killWithSummary`/`killWithSuccess`) stamps `runnerKillNote` (a self-exited crash leaves it undefined). Clean exits also carry `stderrBytes` + a bounded `stderrTail`; crash rows keep the full 8KB `stderr` (D9 `stderr_excerpt` contract untouched).

## § worker-close-context-and-ceilings — close context + ceilings follow signs of life (2026-10-17 to 2026-11-26)

Moved verbatim from pa/CLAUDE.md, 2026-12-01.

- **Every worker close logs its exit context (2026-10-17, AI-472, `e4c5c2e`)**: close rows carry `exitSignal` + `lastActivityAgeMs`, kills stamp `runnerKillNote`, crash rows keep the full 8KB `stderr` (D9 `stderr_excerpt` untouched); fields: `docs/pa-worker-availability.md` § worker-close-context. **Worker-run ceiling (2026-10-18)**: the lane watchdog's worker-run exemption has a finite ceiling; breach tree-kills — not an agy fault prefix, no cooldown; mechanics: `docs/bot-reliability-internals.md` § Topic lane watchdog. **Ceilings follow SIGNS OF LIFE, never the clock (operator 2026-11-24/25 + 2026-11-26; `8ad429c`/`05751d0`)**: the lane-worker idle ceiling (`PA_PWA_LANE_WORKER_CEILING_MS`, def 45 min) counts SILENCE since the last heartbeat — tee output or a progress event touches `PA_LANE_HEARTBEAT_FILE` (`task_telemetry.py`), so non-streaming CLIs heartbeat; alive ⇒ defer + re-arm; never-heartbeated dies at first fire. worker-exec's hard max re-arms INDEFINITELY on signs of life — NO cap (the built 12-h cap was dropped on operator order); only dual-channel silence reaches the evaluator/2-extension ladder; verdicts are logged; relocated Claude config dir followed (INT-4 `03d3f33`). NEVER restore wall-clock ceilings or a fixed cap; mechanics: `lane-engine/executor.ts` header.

## § stuck-helper-stop — a helper with no sign of work (PA-25, 2026-12-28)

A conversation turn asks for this stop. `pa/src/lib/stall-watch.ts` decides at every 30-second check of the running helper. It has three arms.

| | Quiet arm | Never-started arm | Hung-tool arm |
|---|---|---|---|
| Which helpers | `claude`, `aclaude`, with stream output | Any helper with plain-text output | Claude Code helpers with stream output |
| Limit | 12 min since the last sign of work | 12 min since the start | 45 min with nothing but tool-progress lines |
| Signs that restart the clock | Any output byte. A progress note. An open tool call. An open background task (this covers subagents). A child process started more than 10 s after the helper that is not a tool server. Tree CPU over 1 %. Process list unreadable. The check itself paused | Bytes on stderr. Tree CPU over 1 %. Process list unreadable. The check paused | Any other event. Tree CPU over 1 %. A new child process. Process list unreadable. The check paused |
| Ends the arm for this run | Nothing | Any stdout byte, any progress note, any session file written since the start, or no session folder to look at | Nothing |

Every other helper keeps only the 45-minute ceiling. Unknown never counts as idle.

Right before the stop a last look can keep the helper. It does so when the switch is off, or the record is unreadable or no longer running. It also does so when a served request is unreadable or waits for the operator, has a live tracked background run, or the look fails. After that the clock starts again.

The stop ends the whole process tree, and the run error starts with `Killed: no sign of work`. No cooldown follows. A quiet helper that already printed its final answer is ended as finished, with that answer.

Switch: `voice_inbox.stuck_helper_stop: false` turns the stop off within 5 seconds, without a restart.

Log messages:

- `stuck helper stopped`: the arm and the silent time.
- `quiet helper kept: …`: the sign or reason that kept a silent helper.
- `quiet helper ended: its answer was complete`: the finished helper whose process stayed.
- `stuck-helper check failed`: the check itself threw, and the other liveness checks still ran.

Evidence, measured on 28 December 2026:

- The longest true pause of a Claude model that later continued was 549 s, over 15,080 session files and 60 days.
- The longest silence in 225 run-output files was 420 s.
- Server-side advisor calls took 361 to 366 s.
- Other models paused for up to 3,606 s and then answered, so they get no shorter limit.
- At the end of 190 finished runs one background task and no ordinary tool call were still open.
- A waiting helper with its tool servers used 0.07 to 0.23 % of one core.
- A printing helper used a median of 1.2 to 1.65 %, and one running tools 60 to 150 %.
- The two tool servers of a helper started within about 1 s of it.
- The two hung runs behind PA-25 had 204 live child processes, no CPU and no output.

Known gaps:

- A plain-text helper that wrote its session file and then hung is stopped only by the 45-minute ceiling.
- A tool whose work happens outside its own process tree (another machine, a build daemon, a container) with no CPU and no new process for 45 min is stopped too. The last look keeps a helper whose request has a live `pa run-tracked --task` run.
- A run whose caller does not ask for this stop (scheduled skills) still has no protection from a hung tool.

## § pa-admit-reader — pa admit reads persisted state (2026-10-28)

Moved verbatim from pa/CLAUDE.md, 2026-12-01.

- **`pa admit` is a READER of persisted state, never a sampler (2026-10-28, ga-05)**: a one-shot CLI cannot measure, so the no-`over` caller (worker-exec's dispatch admission) of `memoryAdmission` throttled-persists `{savedAtMs, episodeActive, commitFreeMb, commitSampledAtMs}` to `PA_HOME/pressure-admission-state.json` (15 s heartbeat/on change, tmp+rename, skipped when PA_HOME unset), and `runAdmitCommand` feeds it back via the `over` overrides. Invariants: passing `over` NEVER persists; missing/stale/corrupt state fails OPEN (admit, exit 0) — the deny path is only real with fresh persisted state. `dynamic-slots.test.ts` suppresses the real writer/reader in `beforeEach` (new tests inherit the no-op seams — inject your own capturer to assert persistence; `_resetForTest()` restores).
