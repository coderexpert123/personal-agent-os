# pa/scripts/hooks — gotchas for hook scripts

Auto-loads on any read under `hooks/`.

## § tenant-read-guard — hooks/tenant-read-guard.py (member-tenant leak fence WP-9; code deep-recheck 2026-11-23)

- **The hook is LIVE ON SAVE for every claude-family session on the machine** (user-level `~/.claude/settings.json` points at this file): make each edit atomic, then `compile()` it and run `python -m unittest discover -s pa/scripts/tests -p "test_tenant_read_guard.py"` at once. A half-written edit is a SyntaxError, which Claude Code treats as a non-blocking hook error — the fence fails OPEN for every member worker until fixed (happened for ~1-2 min during the recheck's pass 7). Never write it through a script whose own string literals hold backslashes — one escaping level is lost (a doubled-backslash literal landed in the hook as a single, unterminated one); use the Edit tool.
- **Recursive search is judged by its ROOT, not its target list**: Grep/Glob rooted at an ANCESTOR of a denied surface (PA_HOME, `~/.pa/data`, `~/.pa/voice-inbox`, the claude home, the repo root, the home dir) is denied (`_search_covers_denied`), and a path-less Grep/Glob is checked against its cwd. The Bash twin denies a denied/ancestor dir named BARE (`_bash_names_bare_denied_dir` — ends at end-of-command or a shell delimiter); the repo root is deliberately NOT bare-denied in Bash (`cd "<repo>" && python projects/...` is her sanctioned flow).
- **Every root needs every spelling a worker can type**: absolute (both separators fold via normcase), Git Bash MSYS (`/c/Users/user`, `_with_msys`), `~`, `$HOME`/`${HOME}`/`$USERPROFILE`/`%USERPROFILE%`/`$env:USERPROFILE` + `/.pa|/.claude`, and `$PA_HOME`/`${PA_HOME}`/`%PA_HOME%`/`$env:PA_HOME`. File tools additionally expand `~` and map `/x/...` to `X:/...` in `_resolve_path` (the tools accept both; a raw relative resolve lands outside every root). A new root added without its spellings is a hole — each spelling gap found in the recheck was a bypass.
- **Refusal text is ONE plain sentence with no echo (member-experience wave, 2026-11-23)**: `DENY_TEMPLATE` (= `CLI_DENY_TEMPLATE`, an alias) and `FAIL_CLOSED_TEMPLATE` name no command, path, env var or reason — the member's AI worker reads them and answers the person. The detail lives ONLY in the `app.log.jsonl` denial line, fail-closed reasons included (toolName `fail-closed`, path = the reason; proof 6b pins it). Call sites still pass `.format(path=…)`/`.format(what=…)` — never add a `{placeholder}` to the shared template (the alias makes one caller KeyError). `_fail_closed` must never raise: every step is try-guarded, because a crash exits 1 and the harness reads that as non-blocking (fence open).
- Residual (declared, spec §3.7): Bash after a `cd` with relative paths, globs, and other indirection are not string-visible; non-claude CLIs never run the hook at all (operator-accepted 2026-11-23).
- **Every command-running tool is checked, not only Bash (cli-deny verify, 2026-11-23)**: `_run` routes any tool whose `tool_input.command` is a string through `_check_bash` — this machine sets `CLAUDE_CODE_USE_POWERSHELL_TOOL=1`, so workers have a PowerShell tool that used to pass unchecked. The hook only SEES a tool its settings.json matcher names: the matcher must list `PowerShell` (and `Monitor`) or the fix is inert.
- **Member CLI/script layer (`_member_cli_denial`)**: denies `pa` in every spelling, running any repo file outside `MEMBER_ALLOWED_REPO_SCRIPTS` (task_blocker_ask.py is NOT on it: members have no browser and its `--screenshot` copy is a file-exfil primitive), interpreters/shells fed their program from a pipe/`<`/here-string (a HEREDOC-fed `python3 - <<EOF` stays open: it is the inline-code class, like `-c`), and ANY member command naming a fence env var (`_FENCE_ENV_RE`: PA_WORKER_*/PA_VOICE_INBOX_*/PA_OPERATOR_USER_ID/PA_TASK_COMPLETE_SCRIPT/PA_HOME writes/NODE_OPTIONS/PYTHONPATH…) — the in-process fences key on those vars, so rewriting one in the command line made a member the operator. `$PA_HOME` READ expansions stay open (proof 4i). Re-joined command text goes through `_join` (re-quotes spaced words), never `' '.join`, or a spaced path re-splits outside the repo. It is a DRIFT guard, not a boundary: `python -c`/`node -e` code and a member-written script outside the repo run arbitrary code as the operator's OS user (design residual; real isolation = separate OS account). Pins: proofs 8a–8f, 9a–9d.
- **Profile root denied to members (public/private split)**: the operator's profile data repo root (`PA_PROFILE_ROOT`, else `profile.data_repo` in `<PA_HOME>/config.yaml`) is a denied member surface, WHOLE, alongside the notes roots and the private roots below; the hook holds no machine path for it. Placement rules: `docs/placement.md`.
- **Notes tree + sqlite denied to members (kb-exposure fix, 2026-11-23)**: the notes roots derive from `secrets.env` (no machine paths in the hook) and are denied WHOLE; every top-level `PA_HOME` `*.sqlite*` and the recall index are denied too. Tenant allow is an exact-segment match, and an ARMED member fails CLOSED.
- **The member task-script allowlist is pinned twice**: `MEMBER_ALLOWED_REPO_SCRIPTS` (task_* scripts, check_routed_work, condition_resume) and `test_proof4c/4d/8*` — moving a script means updating both. Allowed task scripts self-check the tenant through `projects/voice-inbox/scripts/_member_tenant_guard.py`, which is fail-closed (see vi CLAUDE.md).
- **Spaces policy + operator arm + measured coverage (account isolation, 2026-11-26)**: member file tools get `spaces/common` READ-ONLY (the publisher rewrites the folder whole every 15 min), their own `spaces/members/<id>` exact-segment read+write, other members' dirs denied; `approvals.json`/`approval-asks.json`/`proposals` are operator-only; extra private roots ride `PA_PRIVATE_ROOTS` in `secrets.env`. The Bash residual is declared: the Bash layer cannot tell read from write on `spaces/common`. The OPERATOR arm refuses an UNARMED session's file tools on member spaces and member lane brains/stores, searches rooted at or inside them, and Bash naming them — anchored to the live home; an ancestor-rooted search and indirection are declared residuals; it FAILS OPEN on an internal error while the member arm stays fail-closed. **Measured coverage (copied from WP-19's report §7, 2026-11-26)**: the guard is registered repo-level only on this machine (no user-level registration), so a headless `claude`/`zclaude` probe from outside the repo was NOT bound — the Read was intercepted by headless permission gating, no hook text; `gclaude`/`gaclaude`/`kgclaude`/`kgqclaude`/`kgzclaude`/`lclaude`/`dclaude` were not probed (launcher failures) — all UNCOVERED, never assumed covered (S16); user-level registration is a separate deployment decision. (The Windows fact in the first bullet above — user-level `~/.claude/settings.json` pointing at this file — is that machine's registration; on this Mac the registration is repo-level only.)

## § checkout-guard — hooks/checkout-guard.py (wired for every session on the machine)

- `pa bus hooks install` puts it in the user-level Claude settings, so it runs before every Bash command in any folder. It must stay silent for work outside this checkout, for another working copy nested in it, and when the checkout is missing or damaged.
- **On PreToolUse, exit 2 blocks the command, and Python exits 2 by itself when it cannot open the script.** That is why `pa-hook.sh` tests `-r`, not `-f`, and why the helper import in the guard sits in a `try`.
- Block only when the target directory is certain. One named by a variable, or created earlier in the same command, can only warn.

## § bus hooks — launcher, wake, shared helpers (bus-unify P2, 2026-11-30)

- **`pa-hook.sh` is the only entry `pa bus hooks install` writes to user-level Claude settings**: `sh "$HOME/.claude/hooks/pa-hook.sh" <script> <Event>` (allowlist: `bus-session-start.py`, `bus-inject-claude.py`, `bus-watch-claude.py`, `checkout-guard.py`). It reads `<home>/bus/hooks-dir` (home = `PA_HOME`, else the one-line `~/.pa-home` pointer, else `~/.pa`), exits 0 silently when anything is missing, and `exec`s the script so exit 2 survives. It never exports a home it derived itself (Git Bash `/c/...` would reach Windows Python unconverted).
- **`bus-watch-claude.py` is the wake**: a `FileChanged` hook with `asyncRewake`, armed by SessionStart's `watchPaths`. It prints the body-free notice to stderr and exits 2; the cap is 6 wakes per rolling hour (deferred ids go to the cursor's `notified` ring). Worker env never wakes. Test it only through exit code AND the exact first line (`python <missing file>` also exits 2).
- **`_bus_common.py` holds the shared helpers** (home, repo slug with the `no-repo` neutral name, queue/cursor paths, `write_cursor`, address kinds, claude provider/self address). Every cursor write goes through `write_cursor`, a read-modify-write that preserves all keys (`delivered`, `notified`, `wakes`); never write a fresh cursor dict.
- **Worker turns** pinned to `conv:`/`lane:` (`PA_BUS_ADDRESS`) get the unread count at UserPromptSubmit/PostToolUse (and a SessionStart line) only; they never register, touch a cursor or arm the wake.
- **`pa/scripts/bus-wake-live-check.mjs`** is the live end-to-end proof (real streaming haiku session, not for CI): `node pa/scripts/bus-wake-live-check.mjs` prints PASS/FAIL.

## § mail-gate — hooks/mail-gate.sh, hooks/mail-gate-browser.py (outbound email check)

- **Email leaves through `pa/scripts/mail_gate.py`; `mail-gate.sh` refuses the Gmail connector's own send tools** (`send_message`, `reply`, `forward`) and prints the two gate commands. It decides nothing: the settings matcher chooses which tools reach it, so it adds no time to any other tool. It fires inside Code Mode and under `bypassPermissions` (both checked with real sessions).
- **`mail-gate-browser.py` refuses a `browse_step` call that presses Send in Gmail** and prints the same text by running `mail-gate.sh`. It reads the words of the call (goal, steps, pick, links), never the page. It passes a call that does not name Gmail, or that says neither "send" nor the send keys ("submit the reply"), or that puts "not" up to three words before "send" ("do not wait and send it"); it refuses a harmless Gmail step that says "send", so put mail titles and search words in `values`.
- **Installed by two `PreToolUse` entries in the user-level Claude settings, printed here and nowhere else** (`test_mail_gate_hook.py` runs this exact block):

```json
[
  {
    "matcher": "^mcp__claude_ai_Gmail__(send_message|reply|forward)$",
    "hooks": [
      {
        "type": "command",
        "command": "sh -c 'for r in \"$PA_FRAMEWORK_ROOT\" \"$HOME/pa-framework\"; do f=\"$r/pa/scripts/hooks/mail-gate.sh\"; [ -f \"$f\" ] && { sh \"$f\"; exit 2; }; done; exit 0'",
        "timeout": 10
      }
    ]
  },
  {
    "matcher": "^mcp__jev-browser-wingman__browse_step$",
    "hooks": [
      {
        "type": "command",
        "command": "sh -c 'for r in \"$PA_FRAMEWORK_ROOT\" \"$HOME/pa-framework\"; do f=\"$r/pa/scripts/hooks/mail-gate-browser.py\"; [ -f \"$f\" ] || continue; for p in \"$PYTHON\" python3 python; do command -v \"$p\" >/dev/null 2>&1 && exec \"$p\" \"$f\"; done; done; exit 0'",
        "timeout": 10
      }
    ]
  }
]
```

- **The two fail in opposite directions, on purpose.** Connector: `exit 2` after the script is load-bearing, because any other nonzero exit is a non-blocking hook error and a broken script would let the send through. Browser: a fault lets the call through, because the same tool does all other browsing. When `PA_FRAMEWORK_ROOT` names a copy without the script, the one in the home folder answers. A machine with neither is left alone (exit 0).
- **What they do not cover**: other CLIs and the phone (there the worker rule in `pa/src/lib/pwa-worker-rules.ts` is all there is), `wingman_page` clicks at a position, other browser tools, other web mail, and the connector's `create_draft` (a draft is sent by the operator's own hand; `replyToMessageId` puts it in its conversation). Scripts on the shared Google sign-in are stopped elsewhere: `examples/oauth/google_auth.py` hands out credentials without mail-write rights.
