# Step-by-step setup

This guide takes you from nothing to a working assistant on your own computer. Steps 1 to 5 are all you need to start. Everything after that is optional.

Prefer not to type commands? Give [`docs/INSTALL.md`](INSTALL.md) to an AI tool such as Claude Code and let it do the setup with you.

> **Before you start.** The AI tools run without asking permission for each step. Read [It works on its own](../README.md#it-works-on-its-own) first.

## 1. What you need

- **A Mac, Windows or Linux computer.** It has to be on and awake while it works for you.
- **[Node.js](https://nodejs.org/en/download) 22 or newer.** Check with `node --version`.
- **[Git](https://git-scm.com/downloads).** Check with `git --version`.
- **[Python 3](https://www.python.org/downloads/).** Check with `python3 --version`, or `python --version` on Windows. Some of the samples need 3.11 or newer.
- **[PowerShell 7](https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows) or newer**, on Windows only. The PowerShell that comes with Windows is older and cannot run some commands here.
- **At least one AI tool, installed and signed in.** The setup expects [Claude Code](https://github.com/anthropics/claude-code) or [OpenAI Codex](https://github.com/openai/codex). Open it once by itself and check that it answers you.

If a check says "not found" right after an install, open a new terminal window and try again. On a Mac, `git` may offer to install Apple's developer tools. Accept, because the build can need them.

## 2. Download and build

Open the Terminal app on a Mac or Linux, or PowerShell 7 on Windows. Paste these commands:

```bash
git clone https://github.com/coderexpert123/personal-agent-os.git
cd personal-agent-os

cd pa && npm install && npm run build && cd ..
cd projects/voice-inbox && npm install && npm run build && cd ../..
```

The first half is the engine, a command called `pa`. The second half is the app you will use. Stay in this folder for the next steps.

Errors here usually mean an old Node.js. Check the version, then run the commands again.

## 3. Create your settings folder

```bash
node pa/dist/bin/pa.js init
```

This creates a folder called `.pa` in your home folder. All your settings and data live there, separate from the code. The two files you may want to open are:

- `config.yaml`: which AI tools to use, and in which order
- `secrets.env`: private values such as keys

## 4. Configure secrets

Open the settings file. Folders that start with a dot are often hidden, so use a command:

```bash
open -e ~/.pa/secrets.env          # Mac
notepad $HOME\.pa\secrets.env      # Windows
nano ~/.pa/secrets.env             # Linux
```

Add one line and save. It is your name inside the app, and any short name works:

```text
PA_OPERATOR_USER_ID=me
```

**For voice notes (optional).** Typing works without this. To speak instead, the app needs something that turns speech into text. The quickest way is a free key from <https://console.groq.com/keys>:

```text
GROQ_API_KEY=<your key>
```

Your recordings then go to that service. To keep them on your computer, use the offline option in [Voice transcription env vars](CONFIGURATION.md#voice-transcription-env-vars).

**Times (optional).** Times in logs and summaries use UTC. To use your own time zone, add `PA_TZ_OFFSET_MINUTES` with the minutes ahead of UTC: `60` for Berlin in winter, `-300` for New York in winter.

Now check that everything is in place:

```bash
node pa/dist/bin/pa.js health
```

`OK` and `WARN` lines are fine on a new install. A `FAIL` line tells you what to fix.

## 5. Open the app

Start it:

```bash
node projects/voice-inbox/dist/server.js
```

Leave that window open. Open a second terminal window and ask for a sign-in code. If the project is not in your home folder, use its path in the first line:

```bash
cd ~/personal-agent-os
node pa/dist/bin/pa.js pair
```

Open <http://127.0.0.1:8787>, enter the code and send a request. The code works once and lasts 10 minutes. You stay signed in for 7 days.

**Keep it running without the window**

- **Mac:** `node pa/dist/bin/pa.js svc start voice-inbox` runs it in the background and starts it again when you log in.
- **Windows:** `powershell -File projects/voice-inbox/scripts/run_server.ps1` runs it in the background until you restart the computer.
- **Linux:** use your own service manager, such as systemd.

## 6. Use it from your phone

This works on iPhone and Android. There is no app to install for the inbox itself: you open it in the phone's browser and put it on your home screen.

The inbox only listens on your own computer, so your phone needs a way to reach it. There are two ways. Start with the first one.

### The simple way: Tailscale

Tailscale is a free app that links your own devices privately. Only devices signed in to your Tailscale account can open your inbox.

1. Install [Tailscale](https://tailscale.com/download) on your computer and sign in.
2. Install Tailscale on your phone, from the App Store or Google Play. Sign in with the **same account** and leave it switched on.
3. On your computer, while the inbox is running, run this:

   ```bash
   tailscale serve --bg 8787
   ```

   If a Mac says `command not found`, use this instead:

   ```bash
   /Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg 8787
   ```

   It prints your address, which looks like `https://your-computer.something.ts.net`. If it reports that HTTPS is off, turn on **HTTPS Certificates** on [this Tailscale page](https://login.tailscale.com/admin/dns) and run it again. Your computer's name then appears in a public list of web addresses, but nobody can open it from there.
4. Open that address on your phone and put it on your home screen:
   - **iPhone:** in Safari, tap **Share**, then **Add to Home Screen**.
   - **Android:** in Chrome, open the menu, then **Add to Home screen**.
5. Open it from the new icon and sign in. For a new code, run `node pa/dist/bin/pa.js pair` on your computer, as in step 5 above.

The connection comes back by itself when you restart your computer.

### The other way: your own web address on Cloudflare

Choose this if you do not want Tailscale on your phone. You need a [Cloudflare account](https://dash.cloudflare.com/sign-up). Normal use stays in the free allowance, but Cloudflare can ask for a payment card when you turn on its file storage (R2), which this needs.

Run this in the project folder, while the inbox is running:

```bash
cd projects/voice-inbox
node scripts/relay_setup.mjs
```

The command opens your browser so you can sign in to Cloudflare. At the end it prints your web address. If it stops and names something to turn on, do that and run it again. For a missing subdomain, follow [this one-time step](../projects/voice-inbox/README.md#if-the-deploy-reports-a-missing-subdomain).

On Windows and Mac the connection starts by itself from then on. On Linux, run `set -a; . ~/.pa/secrets.env; set +a; node scripts/relay_poller.mjs` and leave it running.

Then do steps 4 and 5 above with the new address. Anyone who has this address can open the sign-in page, but they cannot get in without a code, so do not share codes. More detail: [the app's own guide](../projects/voice-inbox/README.md#use-it-from-your-phone).

## 7. Choose your AI tools

The file `config.yaml` is next to `secrets.env`, and you open it the same way. Each tool has a `priority`. The lowest number is tried first, and the next one takes over when a tool hits its limit or fails.

To see which tools were found, run this in the project folder:

```bash
node pa/dist/bin/pa.js workers
```

To add Antigravity, Devin, OpenCode, Kilo Code or another tool, to pick models, or to block certain actions, read [AI tools, models and limits](WORKERS_GUIDE.md).

## 8. Make it do things regularly

A **skill** is a short text file that tells the assistant what to do and when. This example suggests a dinner every day and posts it in the app.

First install the short `pa` command. The skill uses it to post its result, and you can type `pa` instead of `node pa/dist/bin/pa.js` from now on.

```bash
cd pa && npm install -g . && cd ..
```

If it stops with a permission error (`EACCES`) on Mac or Linux, put `sudo` before `npm` and add `--ignore-scripts` after the dot.

Make a folder for the skill in your `.pa` folder, and an empty file in it:

```bash
# Mac (on Linux, use nano instead of the last line)
mkdir -p ~/.pa/skills/dinner-idea
touch ~/.pa/skills/dinner-idea/skill.md
open -e ~/.pa/skills/dinner-idea/skill.md
```

```powershell
# Windows
mkdir $HOME\.pa\skills\dinner-idea
notepad $HOME\.pa\skills\dinner-idea\skill.md
```

Put this text in the file and save it:

```markdown
---
trigger_description: "Suggest a dinner"
cron: "0 16 * * *"
---

Suggest one simple dinner I can cook in 30 minutes, with ingredients and steps.

Post the suggestion in my app. To do that, pass the text on standard input
to this command:

pa notify --subject "Reminder: dinner idea" --body-stdin
```

Run it once by hand:

```bash
pa run dinner-idea
```

The suggestion appears in the app. Keep the word `Reminder` at the start of the subject. Without it, the app treats the message as a system notice and does not show it.

The `cron` line is the time. `0 16 * * *` means every day at 16:00. Change `16` for another hour. The time is in UTC, not your local time. To write more skills, or to start from one of the samples, see [the skills guide](SKILLS_GUIDE.md).

## 9. Schedule recurring runs

Skills run by themselves only after you turn on the schedule:

```bash
pa schedules sync
```

This adds one entry to your system's own scheduler (Task Scheduler on Windows, crontab on Mac and Linux). It checks every minute for skills that are due. To see what is registered, run `pa schedules list`. To stop it, see [Turn off scheduled runs](TROUBLESHOOTING.md#turn-off-scheduled-runs).

## 10. Connect Gmail (optional)

A skill that reads your mail needs your own Google sign-in file. Follow [the Google setup guide](../examples/oauth/README.md). The sample `daily-mail-brief` shows how such a skill is written, but its scripts are not included, so it does not run as it is.

## Next steps

- [Live mode: talk to your Android phone](LIVE-MODE.md)
- [Saved passwords and login codes](PASSWORDS.md)
- [Everything it can do](FEATURES.md)
- [AI tools, models and limits](WORKERS_GUIDE.md)
- [Write your own skills](SKILLS_GUIDE.md)
- [Keep your own copy up to date](DEPLOYMENT.md)
- [Common problems](TROUBLESHOOTING.md)
- [Every setting](CONFIGURATION.md)
