# Common problems

Start with the first section if you are setting up. The rest is sorted by the message you see. Commands use `node pa/dist/bin/pa.js`, run from the project folder. If you installed the short form, type `pa` instead.

## First-time setup

### The build stops with errors

Check your Node.js version with `node --version`. It must be 22 or newer.

If the message mentions `node-gyp`, `make` or a C++ compiler, the build tools for your system are missing. On a Mac, run `xcode-select --install`. On Windows, install the [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) with "Desktop development with C++". Then run the build commands again.

### "better-sqlite3 was built for NODE_MODULE_VERSION ..."

You have two versions of Node.js, and the project was built with a different one from the one running now. To see them, run `which -a node` on Mac and Linux, or `where.exe node` on Windows. Remove the one you do not need, then build again:

```bash
cd pa && npm rebuild && cd ..
cd projects/voice-inbox && npm rebuild && cd ../..
```

### The browser cannot open the app

The app runs only while `node projects/voice-inbox/dist/server.js` is running. Start it, leave that window open and go to <http://127.0.0.1:8787>.

### The sign-in page asks for a code

Run `node pa/dist/bin/pa.js pair` in a second terminal, in the project folder. The page suggests typing `/pair` in a chat, but on a new install the command is the way to get a code. A code works once and lasts 10 minutes.

### A request never finishes

Open the AI tool by itself in a terminal and check that it answers. The usual causes are that it is not signed in or has reached its limit. Also check that you did not remove its permission option from `config.yaml`: see [Set limits](WORKERS_GUIDE.md#set-limits-on-what-it-can-do).

### Turn off scheduled runs

This stops skills that run by themselves.

- **Mac and Linux:** run `crontab -e` and delete the line that contains `PA-Catchup` and the line below it.
- **Windows:** run `schtasks /delete /tn PA-Catchup /f`.

Then restart the computer to end a run that is already active. To turn it on again, run `pa schedules sync`.

## Quick diagnosis: run `pa health`

```
node pa/dist/bin/pa.js health
```

Each line starts with `OK`, `WARN` or `FAIL`, followed by a short message that says what to do. A few `WARN` lines are normal on a new install.

## Messages from `pa health`

### secrets-backup FAIL — "PA_GEMINI_SHIM_DIR=... is set but the directory does not exist"

The weekly secrets backup refuses to run when the shim directory you configured
is missing. It never guesses a path. Fix the `PA_GEMINI_SHIM_DIR` value in
`~/.pa/secrets.env`, or unset it if this machine has no CLI wrapper shims — the
backup then skips that section and still bundles your secrets.

### `blackboard` WARN/FAIL — "stale locks > 4h"

Workers died without releasing their locks. Reasons: SIGKILL by OS, system reboot, crash mid-execution.

```
node pa/dist/bin/pa.js purge-locks
```

If stale locks keep reappearing, grep `~/.pa/app.log.jsonl` for repeated crashes:

```powershell
Get-Content ~/.pa/app.log.jsonl | ConvertFrom-Json | Where-Object { $_.level -eq 'error' } | Select-Object -Last 20
```

### `conversation-log` FAIL — "> 5MB"

The conversation archive at `~/.pa/conversation-history.jsonl` has grown. Archive it:

```bash
# macOS / Linux
mv ~/.pa/conversation-history.jsonl ~/.pa/archive/conv-$(date +%Y-%m-%d).jsonl
touch ~/.pa/conversation-history.jsonl
```

```powershell
# Windows PowerShell
Move-Item ~/.pa/conversation-history.jsonl ~/.pa/archive/conv-$(Get-Date -Format yyyy-MM-dd).jsonl
New-Item -ItemType File ~/.pa/conversation-history.jsonl
```

### `workers` WARN — "all unavailable"

None of your AI tools could be found. The app still opens, but it cannot answer. To fix it:

1. **Worker CLI not installed** — install at least one (Claude Code or OpenAI Codex) and sign in to it.
2. **`command` path wrong** in `~/.pa/config.yaml` — see [`WORKERS_GUIDE.md`](WORKERS_GUIDE.md).
3. **PATH issue** — if commands work in a fresh shell but `pa workers` reports unavailable, the app may not see the same PATH. Set `command` to an absolute path.

### `workers` FAIL — "all available workers cooling / rate-limited"

All your AI tools have reached their limits at the same time. Wait until one is free again, or add another tool. If you are sure a limit is over, delete `~/.pa/rate-limit-state.json` to try again now.

### `workers` WARN — "X cooling"

A worker is in rate-limit cooldown. Other workers should pick up. If you specifically need that worker (e.g., it's the only one with grounded search), wait or use `--worker <other>` on individual `pa run` calls.

### `skills` FAIL — "parse error: <name>"

A skill's YAML frontmatter is malformed. Read the parse error message — it usually pinpoints the line.

Common YAML mistakes:
- Indentation (YAML is whitespace-sensitive; use 2 spaces, no tabs)
- Unquoted strings containing `:` or `#` (must be quoted: `chat_id: '-1001234567890'`)
- Boolean strings (`true`/`false` vs `'true'`/`'false'`)
- Comments after `---` markers (allowed inside the YAML block, not on the marker line)

Verify with a YAML linter (e.g., `yamllint`).

### `secrets` FAIL — "missing: <key>"

Required env vars are not in `~/.pa/secrets.env`. A new install needs only one: `PA_OPERATOR_USER_ID`.

Add the missing keys. See [`CONFIGURATION.md`](CONFIGURATION.md) for the full list.

### `last-catchup` FAIL — "no run logs found"

No skill has ever run. Either:

1. You just installed (normal) — try `pa run reminders` to confirm execution works.
2. The catchup task isn't firing automatically — register Windows Task Scheduler / crontab. See [`QUICKSTART.md`](QUICKSTART.md) step 9, "Schedule recurring runs".

### `last-catchup` WARN / FAIL — "stale > 30m / 2h"

Catchup hasn't run recently. Check which tasks are registered (cross-platform):

```
pa schedules list
```

Or check your platform's scheduler directly:

```powershell
# Windows
schtasks /query /tn PA-Catchup
```

```bash
# macOS / Linux
crontab -l | grep pa
```

> **Non-default `PA_HOME`?** The literal name `PA-Catchup` above is only correct when `PA_HOME` resolves to the default `~/.pa` (unset, or explicitly set to that same path). Any other resolved `PA_HOME` (see [`docs/CONFIGURATION.md`](CONFIGURATION.md#pa_home-env-var)) gets a task/cron entry suffixed with a short hash unique to that path instead — run `node pa/dist/bin/pa.js schedules list` to see the exact name your install actually registered, rather than assuming the plain literal.

If the task disappeared, re-register: `node pa/dist/bin/pa.js schedules sync`.

### `disk-logs` FAIL — "> 500MB"

`~/.pa/logs/` has accumulated. Bulk-archive old skill logs:

```powershell
Get-ChildItem ~/.pa/logs -Recurse -File | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Move-Item -Destination ~/.pa/archive/
```

### Inbox alert: "The inbox app may lose answers until it is rebuilt"

macOS and Linux only. Find the `SQLITE SPLIT HAZARD` line in the inbox server log. Rebuild pa, then voice-inbox, and restart the server:

```bash
cd pa && npm run build
cd ../projects/voice-inbox && npm run build
pa svc restart voice-inbox
```

Confirm the log now shows `sqlite guard (engine-loaded): ok`. If it still reports `second-copy-loaded` after a rebuild, some module loads `better-sqlite3` directly: run `npm test -- sqlite-driver` in both `pa` and `projects/voice-inbox`.

## Other first-time questions

### "What API keys?"

The init message points at this doc and `examples/secrets.env.example`. Read those — they list every supported env var with descriptions.

### "No skills found"

`pa init` doesn't pre-install any skills. Copy from `examples/skills/`:

```powershell
# PowerShell
Copy-Item -Recurse examples/skills/reminders ~/.pa/skills/

# Bash
cp -r examples/skills/reminders ~/.pa/skills/
```

Then `pa list` will show it.

### macOS: `pa schedules sync` fails with "crontab: tmp/tmp.NNNNN: Operation not permitted"

macOS blocks `crontab` from writing unless the app running it has Full Disk Access. This is most common over SSH. Open System Settings, then Privacy & Security, then Full Disk Access, and enable your terminal app (for SSH sessions, the SSH service). Quit and reopen the terminal, then re-run `node pa/dist/bin/pa.js schedules sync`. The command fails loudly on purpose.

### "Worker '<name>' check failed or script missing"

The AI tool named in the message is in `config.yaml`, but it is not installed or its path is wrong. A new install lists `claude` and `codex`.

Install at least one of them, or delete the block of a tool you do not use:

- Claude Code: [installation guide](https://github.com/anthropics/claude-code)
- OpenAI Codex: [installation guide](https://github.com/openai/codex)

Then check with `pa workers`.

### Restarts and stuck commits

- A stale `.git/index.lock` left by a reboot blocks every commit until removed. Confirm no git process is running first.
- The voice-inbox server and the catchup loop are restarted by killing their captured PID; their supervisor relaunches them.
- The voice-inbox server answers 200 on `/` and 404 on `/health`, so a 404 there is not a failure.

## Voice-message transcription

### "No transcription engine is set up yet"

You sent a voice note, audio file or video, and nothing is set up to turn speech into text — neither a cloud API key nor a local install.

Fastest fix (cloud, ~1 minute, transcribes in seconds):
1. Get a free key at https://console.groq.com/keys.
2. Add `GROQ_API_KEY=<your key>` to `~/.pa/secrets.env`.
3. Stop the app and start it again.

`OPENAI_API_KEY` and `DEEPGRAM_API_KEY` work the same way. Fully offline instead: install Phonon-2 (`pip install fermion-research "transformers>=5.9"`, then fetch its model once with `fermion transcribe --download-only unused.wav`) or the heavier local Whisper (the `transcription` Python package plus ffmpeg), then set `transcription: { engine_preference: local }` in `~/.pa/config.yaml` — expect a few minutes per note on CPU. Full walkthrough: [`CONFIGURATION.md` "Voice transcription env vars"](CONFIGURATION.md#voice-transcription-env-vars).

### "Phonon-2 is not set up"

You chose Phonon-2 (`engine_preference: phonon`) or ran the transcription script with `--engine phonon`, but its runtime or model is missing on this machine. Phonon-2 is a 164 MB English-only speech model that runs on a plain CPU (Linux, Windows x86-64) and on Apple silicon.

Fix it in this order:
1. `pip install fermion-research "transformers>=5.9"`. The `transformers` version matters: 5.8 lacks the classes Phonon-2 needs.
2. `fermion transcribe --download-only unused.wav` fetches the model once. The app never downloads it during a note, so a slow link cannot stall a transcription.
3. Run `fermion models`: the Phonon-2 line should start with `*` (model already on this machine) and the `speech runtime` line should say `ready`. If the `fermion` command is not on your PATH, set `TRANSCRIBE_PHONON_CLI` in `~/.pa/secrets.env` to its full path.

If your notes are not in English, use a cloud engine instead: Phonon-2 mistranscribes other languages rather than failing.

### Transcription is slow (one to several minutes per note)

Expected on the local engine in `spawn` mode (the default) — it reloads the speech model from disk on every note. Two ways to speed it up:
- Set `GROQ_API_KEY` (or `OPENAI_API_KEY`/`DEEPGRAM_API_KEY`) in `~/.pa/secrets.env` and switch to cloud transcription — seconds, not minutes.
- Keep using local, but set `transcription: { worker_mode: persistent }` in `~/.pa/config.yaml` — the model stays resident in memory (~230MB+ RAM) between notes, so only the first one after a restart is slow.

Phonon-2 starts a fresh process for every note, so `worker_mode: persistent` does not speed it up; expect a few minutes per note on a laptop CPU.

### Every transcription attempt times out, and `pa health` says `python-interpreter: FAIL interpreter hung`

The Python interpreter pa spawns is blocking before it starts. On Windows this is the signature of a Microsoft Store (AppX) Python whose package activation has wedged, typically after a reboot: `python -c "print(1)"` never returns, the process sits at near-zero CPU, and no service restart clears it. The transcriber's 10 s preflight and `pa health` report it within seconds; the retry ladder stops after its usual bound.

Fix: point pa at a non-Store interpreter. Install Python from python.org (or any non-Store build), set `PYTHON=<path to its python.exe>` in the environment pa runs under (user-level variable so Task Scheduler jobs see it), and remove the `python.exe`/`python3.exe` app execution aliases (Settings → Apps → Advanced app settings → App execution aliases). pa's resolver also skips any candidate under `WindowsApps` or `PythonSoftwareFoundation` on its own, so an explicit `PYTHON` is the belt and the resolver is the braces. Voice notes that reached `transcribe_failed` keep their audio under `~/.pa/voice-inbox/files/<task>/`; retry them from the app once the interpreter works.

### Transcription timed out or failed

The message names the reason, such as a timeout, no engine, a wrong key, missing ffmpeg or a file that is too large. Your recording is kept. Fix the cause, then press **Try again** in the app.

## Cross-platform issues

### Platform capabilities

All commands are cross-platform. Per-platform backends:

| Feature | Windows | macOS | Linux |
|---------|---------|-------|-------|
| `pa schedules sync` | Windows Task Scheduler | crontab | crontab |
| Process tree / bgtasks | PowerShell + CIM | `ps`/`pgrep` | `ps`/`pgrep` |
| Local notification (`pa ping` toast leg) | PowerShell WinRT toast | `osascript` notification | `notify-send` |

> **Attention loud-degraded floor:** when the local-notification leg cannot fire
> (an unsupported platform, or a failed `osascript`/`notify-send` spawn), the
> attention channel degrades LOUDLY, never silently: it logs a WARN and writes
> the message to `~/.pa/outbox/attention-<timestamp>-<title>.md`. If you expected
> a desktop notification and none arrived, check the outbox and the log — the
> message was never dropped.

### Unsupported OS (FreeBSD, Alpine, musl, other POSIX)

The framework is designed to tell you exactly what to change when something is missing on your OS. Every OS-specific feature either degrades gracefully or throws/warns with a precise adaptation pointer.

**Works natively on any POSIX-compliant system (no changes needed):**

| Component | How |
|-----------|-----|
| The app, skills and AI tools | Pure Node.js / Python |
| `areProcessesAlive()` / `killProcessTree()` | Uses `process.kill(pid, 0)` / `process.kill(-pid, 'SIGTERM')` — POSIX signals, no subprocess |

**Needs `crontab` — self-describes if absent:**

`pa schedules sync` and `pa schedules list` use `crontab`. If not installed, `sync` throws:

```
pa schedules sync: crontab not found on this system. To add scheduling support,
implement a new branch in pa/src/scheduler.ts:syncSchedules() that registers
"pa catchup" on your platform's scheduler (systemd timers, fcron, launchd, etc.).
See syncSchedulesWindows() and syncSchedulesPosix() as reference implementations.
```

The two existing implementations in that file are complete references. The contract: register `pa catchup` and `pa catchup --topic reminders` to both run every minute, under a name derived from `scheduledTaskName()` (not a fixed literal — see the multi-instance note above and in `docs/CONFIGURATION.md`'s `PA_HOME` section) so a new scheduler backend doesn't reintroduce the collision the existing two implementations already fixed.

**Needs `pgrep` / `ps` — warns once if absent:**

`pa bgtasks` and orphan detection use `pgrep -P` (child PIDs) and `ps -eo pid,ppid` (full tree). On systems where these are missing, the framework emits one warning per process lifetime and returns empty results (non-fatal — bgtasks shows "no active workers" rather than crashing):

```
[pa/process-tree] pgrep not found. Child-process tracking disabled.
To add support for this system, implement the POSIX branch in
pa/src/process-tree.ts:getChildPids() using your platform's process-listing tool.
```

Adaptation point: `pa/src/process-tree.ts` — two functions: `getChildPids()` (immediate children) and `getDescendantPids()` (full subtree via BFS). Both have complete Windows and POSIX implementations in the same file.

### Path separators

The framework normalizes `/` and `\` internally. User-facing config (`config.yaml`, `secrets.env`) accepts both. But:

- Cron expressions: always use Unix `* * * * *` syntax (no Windows variants)
- File paths in `cmd:` and `cwd:`: prefer `/` (forward slash) — works on both Windows and POSIX

### Line endings

Tracked files use LF line endings. Git may warn `LF will be replaced by CRLF` on Windows checkout — this is fine, just `core.autocrlf` behavior.

## Related docs

- [`QUICKSTART.md`](QUICKSTART.md) — initial setup
- [`CONFIGURATION.md`](CONFIGURATION.md) — config reference
- [`SKILLS_GUIDE.md`](SKILLS_GUIDE.md) — skill authoring
- [`WORKERS_GUIDE.md`](WORKERS_GUIDE.md) — worker setup
