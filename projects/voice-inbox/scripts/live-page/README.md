# Page command

Live mode on a web page in Chrome. It reads the page, decides, and for quick tasks writes short programs that watch the page and react in a fraction of a second. It asks before a press that sends, pays, books or deletes. The server side is the same code the voice assistant uses; only the Mac app is stood in for.

```
node scripts/live-page.mjs --url <address> "Add two of the blue mugs to the basket and stop there"
```

Run it in `projects/voice-inbox` after a build.

| Option | Meaning |
|---|---|
| `--task-file <file>` | the request from a file |
| `--port <n>` | use the browser with this debugging port, on the page that is open |
| `--profile <folder>` | profile of the browser this command starts (a temporary one when left out); only a new or empty folder counts as this command's own for a later `--port` run with `--yes` |
| `--stay` | only start that browser and leave it open; prints its port and profile |
| `--headed` | with a window |
| `--yes` | answer every question with "Yes.", and print each such answer; only in a browser this command started |
| `--model`, `--hands-model`, `--provider <credit|plan|zclaude|agy>` | this run's own settings |
| `--counted` | exit code 4 when an answer came from another provider or model than declared |
| `--dist <folder>` | the compiled server (`dist` when left out) |
| `--log <file>` | the full record, one JSON object a line; what was typed stands in it only as its length |
| `--usage-file <file>` | one JSON line for each model call, for a launcher that adds up what a run used |

Exit codes: 0 the talk is over, 1 the command itself broke, 2 wrong use, 3 live mode failed, 4 not counted, 130 or 143 stopped by a signal. A stopped run lets go of what it holds, ends what it started and keeps the record written so far.

With `--usage-file` each call of a model adds one line, `{"model": "...", "usage": {"input_tokens": 900, "output_tokens": 40}}`, with a `cost` in US dollars where it is known. The file holds numbers and model names, never words, addresses or keys. The calls of the small model pass through a port on this computer, which counts them and hands them on unchanged. A run that is stopped writes its last lines before it ends.

The command writes the model rules files under `<pa home>/quick-ask/page-<8 hex>/`, one folder for each compiled folder.

## What it needs

- Node 22.13 or newer, Python 3.10 or newer, and Google Chrome (`PA_CHROME` names another path).
- Claude Code, installed and signed in with `/login`. The deciding model and the one that writes the programs run on that account.
- A [TypeSafe](https://typesafe.ai) key for the small model that judges single presses: `TYPESAFE_API_KEY` in the environment or in `~/.pa/secrets.env`.
- One build: `npm ci && npm run build` in `pa`, then the same in `projects/voice-inbox`.

Quick hands is the part of live mode that writes those programs. This command switches it on for its own runs. In the phone and Mac apps it is off until its last checks are done; an empty file `~/.pa/live-mode/hands.on` switches it on there.

## On Realtime-Bench

[Realtime-Bench](https://realtimeagents.org) has 15 timed tasks. Its [launcher](https://github.com/RealtimeAgents/Realtime-Bench/tree/main/examples/desktop_agents) can start this command.

1. In `projects/voice-inbox`, start a browser with an empty profile. The command prints its port and leaves the browser open:

   ```bash
   node scripts/live-page.mjs --stay --headed --profile /tmp/live-page-chrome
   ```

2. Open the test in that window, as the only tab. Share this tab when the page asks for it, and go on until it shows the launcher command.
3. Save this as `agent.toml` beside the launcher, with the real path and port filled in:

   ```toml
   command = ["node", "/path/to/projects/voice-inbox/scripts/live-page.mjs", "--port", "<port>", "--yes", "--task-file", "{prompt_file}", "--model", "claude-opus-5-5", "--hands-model", "claude-opus-5-6", "--provider", "plan", "--usage-file", "{run_dir}/usage.jsonl"]
   usage_file = "{run_dir}/usage.jsonl"
   ```

4. Start the launcher with `--agent agent.toml`, and leave the browser alone while it runs.

`--yes` answers the questions about final presses, because the test forbids asking. It works only in a browser that this command started. The rules of live mode name no site and no task; the public tasks helped to find what to improve.

## What leaves the computer

The request, the page's text and pictures of the page go to the model of the account in use. Questions about single presses go to the small model. While a password box is to be seen, no picture is taken. What such a box holds is never sent, and nothing is typed into it.

## Practice pages and proofs

`practice/` holds everyday screen situations with a checker; see its README. `node scripts/live-page/prove.mjs --list` names the end-to-end proofs.

`node scripts/live-page/prove-phone.mjs --adb <file> --serial emulator-<port> --apk <file> [--dist <folder>] [--pin <digits>] [--shots <folder>] [--known-bad] <name ...>` proves the phone app on an emulator; `pause`, `pausestop`, `pauselock`, `banner`, `script` and `link` are the proofs of the pause.
