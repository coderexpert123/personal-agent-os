<h1 align="center">Personal Agent OS</h1>

<p align="center">
  <b>Your own personal AI agent. Open source, on your own computer, with the AI you choose.</b><br>
  Say or type what you need. Your laptop does the work, using the AI subscriptions you already pay for.
</p>

<p align="center">
  <a href="#get-started"><b>Get started</b></a> ·
  <a href="#what-makes-it-different">What makes it different</a> ·
  <a href="#which-ai-tools-work">Which AI tools work</a> ·
  <a href="#it-works-on-its-own">It works on its own</a> ·
  <a href="#use-it-from-your-phone">Use it from your phone</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.webp">
    <img src="docs/images/hero-light.webp" alt="The app on a laptop, showing a finished trip plan, and on a phone, asking what to do with duplicate files" width="900">
  </picture>
</p>

## What it is

You may already pay for Claude, ChatGPT or another AI service. Many of them come with a tool that can work on your computer: read files, write code, search the web, run programs. Each one lives in its own terminal window, and each one has its own usage limit.

Personal Agent OS puts them behind **one simple inbox**:

- **Ask once.** Type a request, or say it. You do not choose a tool unless you want to.
- **Run several jobs at once.** Each request is its own conversation.
- **Keep going when a limit is hit.** If one AI tool runs out of allowance, the next one on your list takes the task.
- **Use it from your laptop or your phone.**

It is free and open source. You only pay for the AI tools you use, and their own limits and terms still apply.

## What makes it different

Personal agents such as Meta's Muse and Instinct run as a service. The company chooses the AI and runs the agent for you. Here, both are in your hands.

- **You choose the AI.** Use Claude Code, Codex or another AI tool, with any model that tool offers. Change your mind whenever you like.
- **It runs on your own laptop.** You do not need to rent a computer in the cloud or upload your folders to a new service first. It works with the files and programs you already have, and your conversations are stored there too.
- **You can open it up.** All the code is here, under the MIT license. Read it, change it, or build on it.
- **It uses what you already pay for.** There is no extra subscription for this app.
- **The inbox is made for handing work over.** Speak or type, follow several jobs at once, and answer questions with a tap. It works the same on your laptop and your phone.

| | Personal Agent OS | Muse | Instinct |
| --- | --- | --- | --- |
| **Runs on** | Your computer | Meta's cloud | The company's service |
| **The AI** | Your choice | Meta's Muse Spark | Chosen for you |
| **To start** | Install it yourself | Sign up | Sign up |
| **With your laptop off** | Waits | Keeps working | Keeps working |

**What about Perplexity?** Perplexity Computer runs in the cloud. Its desktop app, Personal Computer, can also work with the files and apps on your own machine, and on powerful machines it can run a whole task there. You need a Perplexity plan, and the code is Perplexity's own. Here, you use the AI tools you already have, and all the code is open.

**When one of those suits you better:** you want nothing to install, or you mainly want help with shopping and bookings. This project suits you if you want to own the setup and pick the AI yourself.

<sub>Checked in December 2026 on the [Muse](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/) and [Instinct](https://www.instinct.com/) sites, and in [Perplexity's help center](https://www.perplexity.ai/help-center/en/articles/14659663-what-is-personal-computer). All three change quickly.</sub>

## What using it looks like

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/phones-dark.webp">
    <img src="docs/images/phones-light.webp" alt="Three phone screens: a task in progress, a question from the assistant, and a finished answer" width="820">
  </picture>
</p>

1. **You ask, and it shows its progress.** You can ask "how far along is it?" while it works.
2. **It asks when it needs you.** You tap an answer, and it carries on.
3. **You get a clear answer.** You can reply to it and continue.

## Which AI tools work

An AI tool that runs in a terminal and can act on your computer is often called a **harness**. Claude Code is one. You can use **any harness you like, with any model that harness offers**.

**Work without extra setup, once you have installed them and signed in**

- Claude Code
- OpenAI Codex

**Ready-made settings included, which you copy into one file**

- Antigravity
- Devin CLI
- OpenCode and Kilo Code (these run only when you pick them)

**Any other one**

You can add any tool that takes a request in the terminal and prints its answer. That takes a few lines in one settings file: [add your own AI tool](docs/WORKERS_GUIDE.md#add-another-ai-tool).

**Choosing a model.** Leave it on automatic, or pick a model for a message in the app. If a tool gets a new model, you use it through that tool.

## It works on its own

This runs in **autonomous mode**. Once you send a request, the AI tool does the whole job without stopping to ask permission for each step. That is what makes it useful while you are away. It also means you should know what you are switching on.

> [!WARNING]
> The AI tools start with their own permission prompts **turned off**. They can read, change and delete files, run programs and use the internet, with the same access your user account has. Keep a backup of anything you cannot afford to lose.

- **It still asks you some things.** It is told to ask when it needs a choice, a password or a file. This is an instruction to the AI, not a lock.
- **You can block specific actions.** For example, you can stop Claude Code from running a certain command. See [set limits](docs/WORKERS_GUIDE.md#set-limits-on-what-it-can-do).
- **You can keep it apart.** The safest setup is a separate user account or a spare computer that holds only what you want it to reach.
- **You can stop it.** Press stop on the task in the app, then close the window the app runs in. No new task starts until you open it again.

Nothing runs on a schedule until you set that up.

## Get started

**You need**

- a Mac, Windows or Linux computer
- [Node.js](https://nodejs.org/en/download) 22 or newer, [Git](https://git-scm.com/downloads) and [Python 3](https://www.python.org/downloads/)
- at least one AI tool from the list above, installed and signed in

### The easy way: let your AI tool install it

Open Claude Code, Codex or a similar tool and paste this. It installs software on your computer, so read what it asks before you agree.

```text
Install https://github.com/coderexpert123/personal-agent-os on this computer.
Follow docs/INSTALL.md in that repository step by step,
ask me before changing anything I already have,
and explain each step in plain language.
```

### Or do it yourself

Type these commands in a terminal: the Terminal app on a Mac, or [PowerShell 7](https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows) on Windows. The [step-by-step guide](docs/QUICKSTART.md) explains each one.

**1. Download and build it**

```bash
git clone https://github.com/coderexpert123/personal-agent-os.git
cd personal-agent-os

cd pa && npm install && npm run build && cd ..
cd projects/voice-inbox && npm install && npm run build && cd ../..
```

**2. Set it up**

```bash
node pa/dist/bin/pa.js init
```

This creates a folder called `.pa` in your home folder. Folders that start with a dot are often hidden, so open the settings file with a command:

```bash
open -e ~/.pa/secrets.env          # Mac
notepad $HOME\.pa\secrets.env      # Windows
nano ~/.pa/secrets.env             # Linux
```

Add this line and save. It is your name inside the app, and any short name works.

```text
PA_OPERATOR_USER_ID=me
```

**3. Start the app**

```bash
node projects/voice-inbox/dist/server.js
```

Leave this window open. The app runs as long as the window does.

**4. Sign in**

Open a second terminal window and ask for a sign-in code. If you downloaded the project somewhere other than your home folder, use that path in the first line.

```bash
cd ~/personal-agent-os
node pa/dist/bin/pa.js pair
```

Open <http://127.0.0.1:8787> in your browser. This address works only on your own computer. Enter the code and send your first request. Try: *"What are the five biggest files in my Downloads folder?"*

Something not working? See [the step-by-step guide](docs/QUICKSTART.md) or [common problems](docs/TROUBLESHOOTING.md).

## Use it from your phone

It works on iPhone and Android, in the phone's browser. Put it on your home screen and it opens like an app.

The simplest way uses [Tailscale](https://tailscale.com/download), a free app that privately links your phone and your laptop. You can also give the inbox its own web address on Cloudflare. Both are in the guide: [use it from your phone](docs/QUICKSTART.md#6-use-it-from-your-phone).

Your laptop must be on and awake, because that is where the work happens.

### Live mode on Android and Mac

Talk to your Android phone, and your assistant uses your apps for you: it opens them, reads the screens and presses the buttons. It is built to ask before a press that sends, pays, books or deletes, but that check can miss. The same live mode works the apps on a Mac, with less to set up. There is no Windows or Linux version.

On Android it needs Google sign-in, Tailscale, Cloudflare and an app you build on your own computer. Two services it uses charge by use: hearing (Deepgram, with free credit to start) and the small model that picks what to press (TypeSafe, a few cents per million tokens). All the steps are in one guide: [set up live mode](docs/LIVE-MODE.md).

## Good to know

- **Your data.** Conversations are stored on your computer, in the `.pa` folder. What you ask is sent to the AI tool that does the work, the same as when you use that tool directly.
- **Voice.** Typing works straight away. Speaking needs a key from a speech-to-text service, which can be free: [turn on voice](docs/QUICKSTART.md#4-configure-secrets).
- **Windows, Mac and Linux.** It is tested on all three. Linux has the least everyday use so far.
- **Passwords.** You can keep logins and six-digit login codes in an encrypted store on your computer. It takes a short setup: [saved passwords](docs/PASSWORDS.md).
- **It is young.** Expect rough edges.

## Learn more

- [Step-by-step setup](docs/QUICKSTART.md)
- [Live mode on Android and Mac](docs/LIVE-MODE.md)
- [Saved passwords and login codes](docs/PASSWORDS.md)
- [Everything it can do](docs/FEATURES.md)
- [AI tools, models and limits](docs/WORKERS_GUIDE.md)
- [Make it do something every day](docs/SKILLS_GUIDE.md)
- [Common problems](docs/TROUBLESHOOTING.md)
- For developers: [how it is built](docs/ARCHITECTURE.md), [all settings](docs/CONFIGURATION.md), [working on the code](docs/DEVELOPMENT.md)

## License

[MIT](LICENSE). Free to use, change and share.
