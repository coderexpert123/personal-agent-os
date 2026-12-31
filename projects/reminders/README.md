# Natural Language Reminders

Scheduled and natural-language reminder system for `pa-framework`.

## Overview

The reminders system manages due reminders stored in `~/.pa/reminders.json` and automatically delivers alerts through the pa card door (`pa notify`).

## Architecture

1. **`add_reminder.py`**: Adds a new reminder with atomic write (`reminders.json.tmp` -> `os.replace`).
2. **`process_reminders.py`**: Evaluates due items against the current timestamp. A due reminder is written to the in-flight journal first and then removed from `reminders.json` (see Claim Semantics). Plain reminders are delivered by `pa notify --subject Reminder --body <text> --dedup-key reminder-<id or due_at>` (`send_reminder_card`; 60 s timeout, a non-zero exit or timeout is a failed send and follows the retry/DLQ path). `--topic-thread <chat_id>_<thread_id>` is passed only when both are set; `voice-inbox` or no thread (or no chat_id) goes to the default alerts conversation. No bot token is read. The card door carries no Done / 1 h / Tomorrow keyboard (2026-11-17). Resume-action reminders only write the pending-resume record (no dispatch notice); if that append fails they fall back to the plain card. A failed send does not block the rest of the batch.
3. **Scheduler Integration**: Polled every minute by the `reminders` lane of `pa catchup --loop`. An older install may also run the legacy `PA-Catchup-Reminders` task (`pa catchup --topic reminders`); retire it through `docs/catchup-watchdog.md`, "Retiring the legacy reminders task".
4. **Store claim lock**: every read-modify-write of `~/.pa/reminders.json` runs under `reminders_store_lock` (`add_reminder.py`), a sibling `reminders.json.lock` created exclusively and treated as abandoned after 60 s, and only when the recorded holder PID is confirmed dead (an unreadable PID falls back to a 900 s hard ceiling). `process_reminders.py` holds it only while it partitions due reminders and writes the rest back, never while sending, so concurrent processors deliver each due reminder exactly once.
5. **At-most-once for resume-action reminders (2026-11-09)**: the claim writes `_claim_pid`/`_claimed_at` and, for a `resume_action`, `_action_started` into `reminders-inflight.json` BEFORE the action runs. A tick leaves a journal entry alone while its claimer is alive (<600 s), so overlapping ticks never re-fire it. The entry leaves the journal right after the resume is queued. A dead claimer's entry with `_action_started` is NOT requeued: it is parked in `reminders-dlq.json` with a loud `NOT resent` warning (trips `reminders-liveness`). When its turn never started, `condition_resume.py recover-stalled` sets a new timer. A claim that never reached the action (queue-append failure) clears the mark, so it is retried instead of parked. `_owner_in_progress` is bounded to 600 s in both directions, so a reused PID or a stepped clock delays a requeue by at most 600 s. Plain reminders stay at-least-once. Tests: `tests/test_fire_at_most_once.py`.

## Claim Semantics

A due reminder is written to the in-flight journal first and then removed from the store. Removal from the store is the commit point of the claim. A journal entry that still equals a store row is an uncommitted claim and is discarded on the next run. Delivering one reminder removes exactly that one journal entry.

## Buttons

A reminder that requires a user decision carries three inline buttons. The keyboard renders only when the record sets `requires_user_decision`; with the key absent, text-only reminders render it and executable reminders do not.

- **Done** — acknowledges the reminder; nothing is re-created, since the due entry is already gone.
- **1 h** — re-adds the same message one hour from now.
- **Tomorrow** — re-adds the same message at 9 AM the next day.

A tap re-creates the reminder through the unchanged `add_reminder.py` atomic writer above, so a snoozed reminder is just a new entry in `reminders.json`.

## CLI Usage

### Add a reminder
```bash
python projects/reminders/add_reminder.py <due_at_iso> <message> <chat_id> [thread_id] [--no-keyboard]
```
- Example:
  ```bash
  python projects/reminders/add_reminder.py "2026-08-21T18:00:00Z" "Call doctor" "-1001234567890" 123
  ```
- `--no-keyboard` stores `requires_user_decision: false` on the record, suppressing the Done / 1 h / Tomorrow buttons for system-executed work.

### Add an executable reminder (follow-up)
```bash
python projects/reminders/condition_resume.py arm --conversation-id vi-<12 hex> \
  --condition "<what must be true>" --action "<what to do>" --due-at-iso <time>
```
This is the one way to arm a follow-up, also a time-only one: it has a condition, an id and a withdrawal. `arm --new-card ...` mints the conversation card and the reminder in one command. `add_reminder.py --resume-action-json` is retired and refused. `arm --chat-id/--thread-id` and the `topic_resume` payload are refused too: the Telegram target no longer exists, and a legacy Telegram-targeted check-in cannot rearm (resolve it with `condition_resume.py resolve --id <id> --outcome cancelled`).

The reminder stores a `resume_action` (type `voice_inbox_resume`: `conversation_id` matching `vi-<12 hex>`, and a single-line `prompt` of at most 500 characters that does not start with `/`), validated when it is stored. `message` remains the human label. At fire time the payload is appended to `~/.pa/pending-reminder-resume.json` for the `reminder-resume-drain` job, which shells out to `projects/voice-inbox/scripts/create_conversation_task.py --conversation-id <id> --text <prompt>`; no notice is sent. If the queue append fails, delivery is never lost: the reminder falls back to the plain card (no keyboard). A reminder about a pending decision must be armed this way: a plain-text-only reminder for that case is a mistake.

**Optional `trigger_summary` (WP-L readable triggers, 2026-11-06)**: a `voice_inbox_resume`
action may carry one extra key — a single-line, <=300-char, non-command human sentence for
WHAT the fired machine turn is (the PWA renders it in the request area; the machine `prompt`
stays the worker-facing text — both are stored). Validated identically to the `prompt`
(byte-identical error strings across `add_reminder.py`, the bot's `oauth.ts`, and pa's
`reminder-resume-drain.ts` — their pin suites move as one); the drains pass it through as
`--trigger-summary`. `condition_resume.py arm` derives it automatically (`--title` >
`--short` > "Automatic follow-up - <humanized label>") and stores it on the arm state, so
every rearm mints the SAME value.

### Restart checks whose run stopped
```bash
python projects/reminders/condition_resume.py recover-stalled
```
The `condition-resume-watch` maintenance job runs this every 5 minutes; the last printed line is a JSON report. A given-up check stays in that report until `recover-stalled --told <id>`. Rules: `docs/maintenance-jobs.md`, `conditionResumeWatchJob`. Every command that changes a check takes a lock on its state file.

**Checks run by hand, and questions.** `check` notes the app turn it runs in (tasks whose `worker_dispatch_id` is `PA_WORKER_DISPATCH_ID`), so a check the operator asks for in any words, in any conversation, is known.

- **Looking changes nothing.** `check` from any turn moves no timer. Only the check's own run, which includes the operator's Retry, takes the place of a pending recovery timer. A recovery that waited behind it is told to do nothing.
- **While such a turn works, the sweep waits**, for a turn in another conversation at most a day after its last sign of life.
- **A question holds a check** when the check's own run asked it, or when a turn named it with `rearm --after-answer`, which `check` prints for a turn the operator started. Any other question changes nothing, because nobody can tell from outside what it is about. The command needs an open question and uses up no attempt.
- **A held check has no timer.** Its conversation reads Scheduled, and the days do not count toward the 8 days. When the question is closed and nobody goes on, `recover-stalled` looks after the check again.
- **In the history** the command writes a `rearmed` entry with `held`: no timer was set. It lets a run close, also the run that asked, until the next `check` after the answer turns it into `waited`.
- **A timer gone before its time** is set again for the same time. That is no failure and starts no 8 days.
- **A recovery is saved before its timer is set**, so a crash in between keeps the warning to repeat nothing.

### Process due reminders
```bash
python projects/reminders/process_reminders.py
```

### Build-tier deferral gate (WP-J, 2026-11-05)

On a build-tier serving turn (`PA_WORKER_CLI` provenance present and `PA_ROUTING_TIER` in `{rich_toolchain, deep_reasoning}`), `condition_resume.py arm` refuses a pure relative-timer condition ("check again in an hour") with exit 1 and guidance to bind the lane instead. Claim-based or credential conditions, provider resets, and business-time schedules (any named schedule, or an explicit `--due-at-iso`) arm unchanged. An ambiguous condition shape fails open but logs one `build-tier-deferral` row to `~/.pa/rules-violations.jsonl` (no report reads it; open it by hand). Interactive and orchestrator arms carry none of that worker-turn env and are never touched. The shape classifier is deterministic regex only; its three pattern lists are the byte-equal twin of `pa/src/lib/build-tier-deferral.ts`, pinned list-equal by the suite — edit both together.

### Member tenant filter (WP-8, member-tenant-leak wave, 2026-11-18)

When `PA_VOICE_INBOX_TENANT` names a non-operator tenant (operator = `'t-' + PA_OPERATOR_USER_ID`, resolved through `_resolve_tenant`'s env→`secrets.env` chain — `_operator_id_via_chain`, the ONE parser), `condition_resume.py list` shows only arms stamped `tenant == <env value>`; untagged arms are operator-owned and hidden. Env absent or operator → byte-identical behavior. `arm` stamps `tenant` on the arm state under member dispatches (additive field; operator/no-env arms carry no key). `check`/`rearm`/`resolve` are id-addressed, not enumerating, and are outside this fence's scope (spec residual: the id space is `cr-<8 hex>`, threat model family-not-adversary).

## Storage Schema (`~/.pa/reminders.json`)
```json
[
  {
    "id": "3f9a1c7e5b2d4a60",
    "due_at": "2026-08-21T18:00:00Z",
    "message": "Call doctor",
    "chat_id": "-1001234567890",
    "thread_id": 123
  }
]
```
`id` is a random 16-hex-character string assigned to every new reminder. It is absent on rows created earlier.

`requires_user_decision` is an optional key: `"requires_user_decision": false` suppresses the Done / 1 h / Tomorrow keyboard for system-executed work. When the key is absent, text-only reminders render the keyboard and executable reminders do not; all pre-AI-207 records keep that legacy default.

## Member tenants (privacy fence, 2026-11-23/24)

`condition_resume.py` arms are tenant-bound. A member-descended caller is refused when it targets another account, and members never use `--new-card`; their own follow-ups and reminders still work.

The process-ancestry check reads `tenantRole`/`tenantId` from worker-pids entries (`_member_worker_entries`) and is a backstop only. When no tenant flag is given, `_resolve_tenant` picks the operator-role tenant, never the newest or only row. The build-tier deferral policy (`_check_build_tier_deferral`) applies to member workers too, and the member timer-return path was fixed to avoid it. Detail: `pa/CLAUDE.md` and `plans/2026-11-19-member-tenant-leak-LANDING-STATE.md`.
