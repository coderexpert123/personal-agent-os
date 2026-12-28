# AI tools, models and limits

This guide explains how to choose the AI tools that work for you, pick their models, set limits on them and add new ones. The second half is reference for developers.

Two words used here:

- A **harness** is an AI tool that runs in a terminal and can act on your computer, such as Claude Code or Codex.
- A **worker** is a harness that you have added to Personal Agent OS. The settings file uses this word.

Your settings are in `config.yaml`, inside the `.pa` folder in your home folder. Save a copy before you change it. Commands below use `pa`. If you have not [installed that short form](QUICKSTART.md#8-make-it-do-things-regularly), type `node pa/dist/bin/pa.js` instead.

## See and order your tools

`pa workers` lists your tools and shows whether each one was found.

- **Set up from the start:** Claude Code (`claude`) and OpenAI Codex (`codex`).
- **Settings ready to copy:** Antigravity (`agy`), Devin CLI (`devin`), OpenCode (`opencode`) and Kilo Code (`kilo`). Copy the tool's block from [`config.example.yaml`](../config.example.yaml) into the `workers:` list in your own file.

Install each tool and sign in to it first. Personal Agent OS uses the sign-in you already have.

Each tool has a `priority`. The lowest number is tried first. A tool with `manual_only: true` runs only when you pick it. OpenCode and Kilo Code start that way.

## What happens when a tool hits its limit

1. The tool reports that it has reached its limit, or it fails.
2. The same request goes to the next tool on your list.
3. The limited tool is left alone for a while, then tried again.

If no tool is available, the task waits or asks you what to do. It is not lost.

## Choose a model

You can use any model that the tool itself offers.

- **In the app:** pick a model for a message, or leave it on automatic. The list is filled once a day when [scheduled runs](QUICKSTART.md#9-schedule-recurring-runs) are on; PA also keeps Claude Code updated, so a new Claude model usually shows up within about an hour and a quarter. To fill it now, run `pa maintenance run cli-model-catalog`. To switch the Claude refresh off, set `maintenance.claude-cli-refresh.enabled: false` in `config.yaml`.
- **In the settings file:** to always use one model, add the tool's own model option to its `args`. For Claude Code that is `"--model", "sonnet"`.

## Set limits on what it can do

The tools start with their own permission prompts switched off, so that they can finish a job without you. These are the options in `config.yaml` that do it:

- Claude Code and Antigravity: `--dangerously-skip-permissions`
- Codex: `--dangerously-bypass-approvals-and-sandbox`
- Devin CLI: `--permission-mode dangerous`
- OpenCode and Kilo Code: `--auto`

A tool started this way has the same access as your user account. Here is how to limit it, safest first.

**1. Give it its own space.** Run everything under a separate user account, or on a spare computer. Put only the files and sign-ins there that you want it to reach.

**2. Use only the tools you trust.** Delete a tool's block from `config.yaml` and it is never started.

**3. Block certain actions.** In Claude Code you can forbid commands by name. Add this option to the `args` of the `claude` block, right after `"--dangerously-skip-permissions"`:

```yaml
"--disallowedTools", "Bash(rm *)",
```

Claude Code then refuses to run commands that start with `rm`, and the rest of the job continues. This stops accidents. It is not a wall, because there is often another way to do the same thing.

**Do not just remove the permission option.** The tool would then wait for an approval that nobody can give, and tasks would not finish.

**To stop everything:** press stop on the task in the app, then close the window the app runs in. If you turned on scheduled runs, see [Turn off scheduled runs](TROUBLESHOOTING.md#turn-off-scheduled-runs).

## Add another AI tool

Any tool works if you can start it from a terminal, give it a request and get its answer as text.

**1. Check that it works by itself.** This example uses [Ollama](https://ollama.com), which runs models on your own computer:

```bash
echo "What is 2 + 2?" | ollama run llama3
```

**2. Add it to `config.yaml`,** in the `workers:` list:

```yaml
  - name: ollama
    command: ollama
    args: ["run", "llama3"]
    input_mode: stdin-text      # the request is sent as plain text
    check: ollama --version     # how to test that it is installed
    priority: 5                 # tried after tools with a lower number
```

**3. Check that it was found:** `pa workers`

**4. Try it.** Create `~/.pa/skills/hello/skill.md`:

```markdown
---
trigger_description: "Test an AI tool"
---

What is 2 + 2? Answer with just the number.
```

Then run `pa run hello --worker ollama`.

A plain model such as this one can answer questions, but it cannot work with your files. To do real tasks from the app, the tool must be able to run commands.

If the tool has usage limits, add the words it prints when it reaches one, so that the next tool takes over:

```yaml
    rate_limit_patterns: ["rate limit", "quota"]
```

For deeper support, `pa cli add <name>` walks through every option: [Onboarding a new tool](cli-onboarding.md).

---

# Reference for developers

## The worker contract

A "worker" is an external CLI process that the framework spawns to handle an LLM task. The framework expects:

| What | Details |
|---|---|
| **Stdin** | Receives prompt as text or NDJSON, depending on `input_mode` |
| **Args** | Receives arguments per `WorkerConfig.args`, with `{prompt}` and `{prompt_file}` substituted. A dispatch may pass `RunOptions.stripArgs` (flag names) to remove configured flags for that one run: bare form drops the flag and its following token, `=` form drops the token, repeats all drop; `extraArgs`/`getExtraArgs` output is never stripped. |
| **Env** | `RunOptions.env` is the secrets bag; during `runWithFailover` it is replaced per candidate by the `secret_allowlist`-filtered subset (absent = no secrets.env key passes) — with a list every other key is dropped, so non-secret dispatch keys belong on `getEnv`, never `env`. `RunOptions.getEnv` is the per-hop hook — evaluated with each failover candidate's own `WorkerConfig` and merged AFTER the filtered `env`, so framework-stamped keys (`PA_TASK_ID`, the `PA_WORKER_CLI` provenance) reach allowlisted workers and always reflect the hop that actually ran. |
| **Stdout** | Plain text OR NDJSON events (when `output_format: stream-json`) |
| **Stderr** | Used for rate-limit pattern matching and error diagnostics |
| **Exit code** | 0 = success, non-zero = failure (logged + alerted) |
| **Process tree** | Children should die when parent dies — framework SIGKILLs the tree on timeout |

Use `input_mode: stdin-text` for a simple tool. With `input_mode: arg`, `{prompt}` becomes `@<file>` and `{prompt_file}` becomes the plain path of a temporary file that holds the request. The tool must be able to read it.

### Input and output of the included tools

- `claude`: `stdin-json` in, `stream-json` out
- `codex`: `stdin-text` in, `stream-json` out
- `agy`, `devin`, `opencode`, `kilo`: `arg` in. See their blocks in [`config.example.yaml`](../config.example.yaml)

## Wrapper scripts

A worker's `command:` field is spawned verbatim — `worker-exec.ts` does no name-based rewriting or magic path resolution. If your CLI needs something the framework doesn't do for you, point `command:` at a small wrapper script instead of the bare CLI binary. Common reasons:

- **Env vars** the CLI needs set before it runs (e.g. a cloud project ID, an API base URL).
- **Token refresh** — some CLIs need a credential refreshed before each invocation.
- **Arg-quoting fixes** — a CLI that mishandles how `worker-exec.ts` passes arguments through `shell:true`.

Minimal example, `mycli-wrapper.cmd` (Windows):

```bat
@echo off
set YOUR_VAR=your-value
mycli %*
```

Minimal example, `mycli-wrapper.sh` (POSIX):

```sh
#!/bin/sh
export YOUR_VAR=your-value
exec mycli "$@"
```

Point the worker's `command:` at the wrapper's absolute path in `config.yaml`, e.g. `command: C:/Users/you/mycli-wrapper.cmd` or `command: ~/.local/bin/mycli-wrapper.sh`. Since `worker-exec.ts` spawns `command:` verbatim, this works for any worker without any framework changes.

## Failover behavior

When a skill runs:

1. The list of tools is built from the [skill's worker selection precedence](SKILLS_GUIDE.md#worker-selection-precedence).
2. Each one is tried in priority order:
   - It is skipped if its `check` fails or it is cooling down after a limit.
   - Exit code 0 returns the output. Any other exit code is logged, and the next tool is tried.
   - A matching `rate_limit_patterns` phrase starts a cooldown, and the next tool is tried.
   - Silence for `idle_timeout` seconds asks the evaluator, if you configured one, whether to wait, stop or move on.
   - An empty answer from a skill with `operator_output` also moves on to the next tool.
   - A run that you cancel is not passed to another tool.
3. If every tool fails, the run ends with an error and you get an alert.

`no_fallback: true` on a skill stops after the preferred tool.

## Evaluator's role

When a worker stalls (no stdout for `idle_timeout` seconds), the framework can ask another worker (the "evaluator") to decide what to do. The evaluator chain skips `manual_only` workers and workers in a rate-limit cooldown. An empty chain falls through to standard kill behavior — the stall is handled without a judge verdict, never blocked waiting for one.

The evaluator judges from the stalled worker's usable conversation-state tail and returns a JSON verdict (`extend`, `kill`, or `done`). Evaluator timeout/idle scale 1–3x under governor pressure, floored at the configured values. A state file written inside the firing timer's window (≤60s) extends without consulting the judge.

Configure in `config.yaml`:

```yaml
evaluator:
  worker: claude    # must match a workers[].name
  timeout: 60       # seconds for the evaluator itself
```

If the evaluator returns unparseable JSON, the framework defaults to "extend by idle_timeout" (one retry) before killing.

## Debugging worker failures

### Step 1: Check logs

```
node pa/dist/bin/pa.js logs my-skill
```

Shows the last few runs. Look for:

- `error`: full message
- `exitCode`: non-zero
- `stderr_excerpt`: first 200 chars of stderr
- `worker`: which worker was running

### Step 2: Check per-CLI transcripts

Each worker maintains its own session-state directory:

| Worker | Location | Format |
|---|---|---|
| claude | `~/.claude/projects/<cwd-slug>/<session>.jsonl` | NDJSON |
| agy | `~/.gemini/antigravity-cli/conversations` | SQLite (*.db, WAL) |
| codex | `~/.codex/state_5.sqlite` | SQLite (use `sqlite3` to inspect) |
| opencode | ~/.local/share/opencode/opencode.db | SQLite (opencode session list/export) |

The `<cwd-slug>` for Claude is the cwd with `:`, `\`, `/`, spaces replaced with `-`. E.g., `D:\My Project` → `D--My-Project`.

### Step 3: Manual worker spawn

Reproduce the worker invocation manually:

```powershell
# From the skill's cwd:
echo "<the prompt>" | claude -p --dangerously-skip-permissions --output-format stream-json --input-format stream-json --verbose
```

If this fails too, the problem is in the tool, not in Personal Agent OS.

### Step 4: Check `pa health`

```
node pa/dist/bin/pa.js health
```

Specifically the `workers` row — it shows which workers are available, which are cooling, which fail their `check`.

## Common worker issues

| Symptom | Likely cause | Fix |
|---|---|---|
| `check` command hangs | Worker CLI tries to prompt for credentials | Add `--non-interactive` flag, set env vars to bypass prompts |
| `check` passes but `pa run` errors immediately | `command` path or `args` quoting wrong | Verify with manual invocation |
| Worker exits 0 but output is empty | `output_format: stream-json` mismatch | Set to undefined or match the actual format |
| Rate-limit patterns never match | Patterns case-mismatch or use regex syntax | The framework does case-insensitive substring match, NOT regex |
| Cooldown lingers forever | `rate-limit-state.json` corrupted | `rm ~/.pa/rate-limit-state.json` and restart |

## Context and skill names

**Context.** Each run starts fresh. If a skill needs to remember something between runs, store it in a file in its folder.

**Codex skill names.** Codex writes skills as `$name`, not `/name`. The names listed in `~/.pa/codex-skill-translations.json` are translated for you.

**What `pa run` adds.** Each request gets a short section that names the `pa` commands the tool can use, for example `pa ping` to alert you.

## MCP integration

The pa CLI can run as a local MCP server, exposing read tools plus two claim tools to LLM clients (Claude Code, Codex, agy, Devin, opencode). This enables agents to query pa state without spawning subprocesses.

### Available tools

| Tool | Purpose |
|---|---|
| `pa_ref_lookup` | Look up a ref-ID (e.g. "c-a59a") to find what message produced it |
| `pa_claims` | List active path reservations + recently modified files (multi-session coordination) |
| `pa_claim` / `pa_release` | Explicit exclusivity claim / release (edits publish automatically) |
| `pa_maintenance_status` | Show maintenance ledger (last run, outcome, consecutive failures/skips) |
| `pa_costs` | Usage/cost rollup by worker, model, and skill |
| `pa_slo_report` | SLO error budget report (add your own services via `~/.pa/slo.yaml`) |
| `pa_recall` | Full-text search over archived conversation turns, worker run traces, per-topic brains, the Ecosystem KB, pending review-digest conflicts, decision rows, and the operator profile (interests/preferences/history). `q` required; `thread`/`source`/`limit` optional (`limit` clamped to 50). |
| `bus_send` | Send a message to another agent CLI via the pa bus (durable file-based queue). `to`/`body` required; `from`/`reply_to` optional. |
| `bus_inbox` | Pop the next message from a bus inbox (touches the cursor — the liveness record). `address` required; `peek` optional. |
| `bus_wait` | Wait for a new message on a bus address (fs.watch inside the MCP process). `address` required; `timeout_ms` optional (default 30000). |
| `bus_list` | List queued messages for an address, or all registered bus addresses when `address` is omitted. |
| `bus_whoami` | Print this MCP session's own bus address (provider@repo, cwd-derived). |

### Searching past context

`pa recall "<query>" [--thread <id>] [--source conversation|trace|brain|kb|review|decisions|profile] [--role user|assistant] [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--limit <n>] [--json] [--reindex] [--rebuild]` searches everything a worker might otherwise re-ask about: past turns from any topic, past worker runs and their tool calls/commands/files/errors, topic brains, the Ecosystem KB, past judgment calls (decision rows), and the operator profile (interests, top-level preferences, live history rows). Precedent check before proposing: `pa recall "<intent>" --source decisions --json` returns past decisions with rationale and user reaction. `--reindex`/`--rebuild` alone (no query) run the incremental or full index pass and print a summary. Backed by `pa/src/lib/recall-store.ts` (FTS5 via `better-sqlite3`, in-process — no spawn); kept fresh every 10 minutes by the `recall-index` maintenance job (`docs/maintenance-jobs.md`). Full design: `docs/ARCHITECTURE.md` § "Recall".

### Starting the server

```bash
pa mcp serve
```

The server uses stdio transport — it reads JSON-RPC from stdin and writes responses to stdout.

### Registration

Run `pa mcp manifest` to print the manifest and registration instructions for your CLI:

```bash
pa mcp manifest
```

**Claude (`claude mcp add`):**
```bash
claude mcp add pa-mcp -- pa mcp serve
```

`--` separates the server name from the launch command. Stdio is the default transport, so no transport flag is needed (use `--transport http` only for URL servers). The `-s` scope flag chooses where the entry lands: `local` (default) writes `~/.claude.json` under the current project's entry, `user` makes it available in every project, and `project` writes a `.mcp.json` at the project root.

**Codex (`~/.codex/config.toml` — TOML, one `[mcp_servers.<name>]` table per server):**
```toml
[mcp_servers.pa-mcp]
command = "node"
args = ["<repo-root>/pa/mcp/server.mjs"]
```

Optional `[mcp_servers.<name>.env]` and `[mcp_servers.<name>.tools.<tool>]` (e.g. an `approval_mode` override) tables sit alongside. There is no `~/.codex/config.json` — Codex reads only the TOML file.

**agy (`~/.gemini/settings.json` — top-level `mcpServers` object):**
```json
{
  "mcpServers": {
    "pa-mcp": {
      "command": "node",
      "args": ["<repo-root>/pa/mcp/server.mjs"]
    }
  }
}
```

Entries use the same `{command, args, env, cwd}` stdio shape as Claude (plus `timeout` and `trust`). There is no `~/.agy/config.yaml` — agy's MCP servers are configured in `~/.gemini/settings.json` (a per-project `.gemini/settings.json` works the same way).

**Devin (`devin mcp add --scope user`):**
```bash
devin mcp add --scope user pa-mcp -- node <repo-root>/pa/mcp/server.mjs
```

Devin writes stdio servers to user-level `~/.config/devin/mcp_config.json` (on Windows this resolves to `%APPDATA%\devin\mcp_config.json`).

**opencode (`~/.config/opencode/opencode.jsonc` — flat `mcp` map, v1 shape):**
```jsonc
"mcp": {
  "pa-mcp": {
    "type": "local",
    "command": ["pa", "mcp", "serve"],
    "enabled": true
  }
}
```

Installed 1.18.31 honors flat `mcp.<name>` entries; the v2 `mcp.servers` nesting + `disabled` field must not be used. The launch command is the canonical `pa mcp serve` (never the `pa/mcp/server.mjs` source path).

**Project-root `.mcp.json` (project-scope and external servers):**

A repo can declare MCP servers at its root in a `.mcp.json` using the same `mcpServers` shape, with a per-entry `cwd` so the server runs from its own checkout. Claude Code picks these up per project and records the approval state in `~/.claude.json` (`enabledMcpjsonServers` / `disabledMcpjsonServers`).

The manifest file at `~/.pa/mcp.json` contains the full tool definitions for reference.

### Tool schema

All tools return structured text responses. Example:

```json
{
  "name": "pa_ref_lookup",
  "arguments": {
    "id": "c-a59a"
  }
}
```

Returns:
```text
{
  "refId": "c-a59a",
  "kind": "turn",
  "timestamp": "2026-08-17T12:34:56.789Z",
  "worker": "agy",
  "chatId": 123456789,
  "threadId": 4210,
  "messageId": 12345,
  "text": "The assistant's reply...",
  "source": "conversation-history"
}
```

### Browser use

AI tools use a real Chrome browser through [browser wingman](pa-jev-browser-wingman.md), which clicks, types, reads pages, and handles tabs and pop-ups. It needs a TypeSafe key. Install Wingman, then register it in each tool with that tool's own MCP settings:

```text
npm install -g jev-browser-wingman

jev-browser-wingman mcp
```

Check `jev-browser-wingman --version`. Version 0.4 only acts, so it also needs a page reader beside it: register `jev-browser-wingman with-browser -- npx -y @playwright/mcp@0.0.80 --browser chrome` too.

Without a TypeSafe key, register [Playwright MCP](https://github.com/microsoft/playwright-mcp) alone: `npx -y @playwright/mcp@0.0.80 --browser chrome --user-data-dir <folder for the browser profile>`.

- **Sign in yourself, once.** The profile starts empty. Sign-ins are kept for later runs.
- **One browser at a time.** Two runs cannot share a profile. Add `exclusive_resource: browser-session` to a skill that uses the browser, and runs wait for each other.
- **Tell the tool to wait.** Browser tools can appear a moment after a run starts. Ask the model to wait for them.
- **Watch or take over.** The app can show the live page, and you can control it in full screen.
- **Captchas stop the run.** The assistant asks you to solve them.

## Related docs

- [Every setting](CONFIGURATION.md)
- [Writing skills](SKILLS_GUIDE.md)
- [Common problems](TROUBLESHOOTING.md)
