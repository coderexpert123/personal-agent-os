# Everything it can do

A plain list of what Personal Agent OS does today, with a link to the guide for each part. New here? Start with [the front page](../README.md) and [the setup guide](QUICKSTART.md).

## Your AI tools

- **Use several AI tools together.** Claude Code and Codex are set up for you. Settings for Antigravity, Devin CLI, OpenCode and Kilo Code are included, and you can add others. → [AI tools, models and limits](WORKERS_GUIDE.md)
- **Switch when one runs out.** When a tool hits its usage limit or fails, the next one on your list takes the task. → [How switching works](WORKERS_GUIDE.md#what-happens-when-a-tool-hits-its-limit)
- **Pick a model, or leave it on automatic.** Choose any model the tool offers, and how hard it should think if the tool supports that. → [Choose a model](WORKERS_GUIDE.md#choose-a-model)
- **Set rules in plain language.** For example: "Use the fastest one for quick questions." You can undo a rule. → [Routing policy](routing-policy.md)
- **Watch your remaining allowance.** For tools that report it, a tool that is running low is used later. → [Remaining allowance](routing-policy.md#remaining-allowance)

## The app

- **Type or speak a request,** and attach photos or files. → [The app's guide](../projects/voice-inbox/README.md)
- **See progress while it works.** Ask how far along it is, add to the request, or stop it.
- **Answer questions with a tap.** Passwords go into a separate field, not into the chat.
- **Keep a to-do list** next to your conversations.
- **Search old conversations** and continue them.
- **Use it on your iPhone or Android phone,** from the home screen. → [Set up phone access](QUICKSTART.md#6-use-it-from-your-phone)
- **Turn speech into text** with an online service or fully on your computer. → [Voice settings](CONFIGURATION.md#voice-transcription-env-vars)

- **Share a conversation** as a read-only link. Others can open it only if your app has a public web address.
- **Let others in.** Each person you add has separate conversations. It keeps things tidy; it is not a strong privacy wall. → [Add someone](LIVE-MODE.md#2-google-sign-in)

## Live mode, by voice

- **Talk to your Android phone** and it uses your apps: it opens them, reads the screens and presses the buttons. It is built to ask before a press that sends, pays, books or deletes, but that check can miss. → [Set up live mode](LIVE-MODE.md)
- **Do the same on a Mac,** with less to set up. There is no Windows or Linux version. → [On a Mac](LIVE-MODE.md#9-on-a-mac)
- **Dictate into most other Android apps** with a floating microphone button. It comes with the Android app and stays out of password boxes. → [Build the app](LIVE-MODE.md#6-build-and-install-the-app)

## Fast work on a web page

- **Hand it one timed task on a web page.** Live mode reads the page and writes short programs that watch it and react in a fraction of a second. It asks before a press that sends, pays, books or deletes. → [Page command](../projects/voice-inbox/scripts/live-page/README.md)

## Passwords and login codes

- **Keep logins in an encrypted store** on your computer, and see six-digit login codes in the app. It takes a short setup. → [Saved passwords and login codes](PASSWORDS.md)

## Things it can do on a schedule

These are sample **skills**: short text files that say what to do and when. None is switched on until you copy it. → [Make your first one](QUICKSTART.md#8-make-it-do-things-regularly) · [Use a sample](SKILLS_GUIDE.md#use-a-sample)

**For everyday use**

- [reminders](../examples/skills/reminders/skill.md): reminders at times you set
- [daily-digest](../examples/skills/daily-digest/skill.md): an end-of-day summary of what your assistant did

**To remember more**

- [topic-brain-distill](../examples/skills/topic-brain-distill/skill.md): saves the main facts and decisions from each topic every night
- [update-brain](../examples/skills/update-brain/skill.md): keeps the notes about your projects up to date
- [brain-recheck](../examples/skills/brain-recheck/skill.md): looks for notes that are out of date

**To look after itself**

- [self-improver](../examples/skills/self-improver/skill.md): studies failed runs, then suggests and applies fixes
- [worker-capability-watch](../examples/skills/worker-capability-watch/skill.md): tells you when an AI tool disappears or changes version
- [human-gated-blocker-watch](../examples/skills/human-gated-blocker-watch/skill.md): reminds you about problems only you can fix, such as an expired sign-in
- [injection-redteam](../examples/skills/injection-redteam/skill.md): checks whether instructions hidden in a text can trick your AI tools

**Ready-made connections.** `pa integration list` shows what you can add, such as a WhatsApp message drafter. → [Integrations](integrations.md)

## Checks and control

- **Health check.** `pa health` shows what works and what needs fixing. → [Common problems](TROUBLESHOOTING.md)
- **Usage and cost.** `pa costs` shows use by tool and model.
- **Search everything.** `pa recall "words"` looks through past conversations and notes. → [How search works](WORKERS_GUIDE.md#searching-past-context)
- **Hidden keys.** Known keys and passwords are removed from logs.
- **No surprise commits.** The included skills do not save or publish code with Git until you turn that on. → [Git settings](CONFIGURATION.md#gitworkflowconfig)
- **More than one setup.** Keep separate home and work assistants on one computer. → [Profiles](INSTALL.md#multiple-installs-on-one-machine-profiles)
