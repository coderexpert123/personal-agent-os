# The app

This is the app you use to talk to your assistant. It runs on your own computer and opens in a browser, on your laptop or your phone. You type or say what you need, watch the progress and get the answer in the same place.

New here? Follow [the setup guide](../../docs/QUICKSTART.md). This page explains the app itself.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../docs/images/phones-dark.webp">
    <img src="../../docs/images/phones-light.webp" alt="Three phone screens: a task in progress, a question from the assistant, and a finished answer" width="820">
  </picture>
</p>

## What you can do in it

- **Ask for something** by typing or speaking. You can attach photos and files.
- **Watch the work.** Open the progress line to see each step.
- **Ask while it works,** for example "how far along is it?". The work keeps going.
- **Answer its questions** with a tap, or in your own words.
- **Reply to an answer** to continue the same conversation.
- **Keep a to-do list** above your conversations.

## What happens to a request

1. You send it. A voice note is turned into text first.
2. The app saves it on your computer and passes it to one of your AI tools.
3. The tool works and reports its progress.
4. If it needs something from you, a question appears. Otherwise, you get the answer.

**Passwords.** When the assistant needs a password or a key, it opens a separate field for it. What you type there is saved in a file on your computer and does not appear in the conversation. The AI tool is told never to repeat it.

## Start, check and sign in

Run these in the project's main folder, after [building the project](../../docs/QUICKSTART.md#2-download-and-build).

```bash
node projects/voice-inbox/dist/server.js --check   # checks your settings
node projects/voice-inbox/dist/server.js           # starts the app
node pa/dist/bin/pa.js pair                        # gives you a sign-in code
```

Then open <http://127.0.0.1:8787>. A code works once and lasts 10 minutes. You stay signed in for 7 days.

The app's settings are described in [`docs/voice-inbox-config.md`](../../docs/voice-inbox-config.md).

## Use it from your phone

By default, only your own computer can open the app. The simplest way to use it from your phone, iPhone or Android, is Tailscale: see [the step-by-step guide](../../docs/QUICKSTART.md#6-use-it-from-your-phone).

This section covers the other way: a web address on your own Cloudflare account. Your computer connects out to that address, so you do not open a port on your home network and you do not need to buy a domain.

**You need** a Cloudflare account, and the app built and running. Normal use stays in the free allowance, but Cloudflare can ask for a payment card when you turn on its file storage (R2), which this needs.

Run this in `projects/voice-inbox`:

```bash
node scripts/relay_setup.mjs
```

The command signs you in to Cloudflare, sets everything up there and prints your web address. If it stops halfway, run it again and it continues.

**Keep the connection running:**

- **Windows and Mac:** it starts by itself.
- **Linux:** run `set -a; . ~/.pa/secrets.env; set +a; node scripts/relay_poller.mjs` and leave it running.

**Who can get in.** Anyone with the address can see the sign-in page. Only someone with a sign-in code can go further. For extra protection, you can put Cloudflare Access in front of the address.

How the connection works in detail: [`relay/README.md`](relay/README.md).

### One Cloudflare account? Just log in.

Run the command and let the browser open. Choose the free-plan account the relay
should live on. Setup confirms the login before it deploys anything.

### Multiple accounts? Create a token first.

If this machine uses more than one Cloudflare account, create a scoped API token
before running setup. Dashboard → My Profile → API Tokens → Create Token → Custom,
granting exactly `Workers Scripts Edit`, `Workers R2 Storage Edit`, and
`Account Settings Read`, scoped to the relay account. Put the token and the account
id in `~/.pa/secrets.env`:

```
CF_RELAY_API_TOKEN=<token>
CF_RELAY_ACCOUNT_ID=<account id>
```

Setup verifies the token's account before deploying. Never run
`npx wrangler deploy` yourself. Always deploy through the setup script, which scopes the
credentials and asserts the account.

### If the deploy reports a missing subdomain

A fresh Cloudflare account has no workers.dev subdomain yet — a one-time Cloudflare
requirement with no command-line equivalent. Open dash.cloudflare.com → Workers &
Pages → Your subdomain, pick a name, then re-run setup; it continues where it
stopped.

Expected final output (the URL and limits reflect your config):

```
  Stable URL:  https://voice-inbox-relay.<your-subdomain>.workers.dev

  Limits:      uploads up to 25 MiB; a request must finish within 55 s or the app shows a retryable error.

  Pair your phone: run `node pa/dist/bin/pa.js pair` in the project folder, then open <stable-url> on the phone and enter the code

Setup complete — now pair your phone.
```

Limits: uploads ride the app's `max_upload_mb` (default 25 MiB). A request must
finish within 55 s or the app shows a retryable error. Idle polling uses about 3.5%
per claim loop (three loops by default, about 10%) of Cloudflare's free 100,000
requests/day.

Troubleshooting — setup prints one of these messages and stops; fix the cause and
re-run:

| Message | Fix |
|---|---|
| `Not logged in to Cloudflare. Re-run this command — it will open your browser to log in.` | Re-run; the browser flow completes the login. |
| `If you use more than one Cloudflare account, create a scoped API token with exactly: Workers Scripts Edit, Workers R2 Storage Edit, Account Settings Read — then put CF_RELAY_API_TOKEN and CF_RELAY_ACCOUNT_ID in ~/.pa/secrets.env and re-run. Otherwise just re-run and log in with your browser.` | Multi-account machine: follow the token recipe above. Single account: just re-run. |
| `Your Cloudflare account has no workers.dev subdomain yet (a one-time Cloudflare requirement). Open https://dash.cloudflare.com → Workers & Pages → Your subdomain, pick a name, then re-run this command — it will continue where it stopped.` | Register the subdomain once, re-run. |
| `The worker name "<name>" is taken on your account. Re-run with: node scripts/relay_setup.mjs --name <name>-2` | Re-run with the suggested `--name`. |
| `The relay deployed but is not answering yet (free-tier deploys can lag ~30 s). Wait a minute and re-run — everything else is already done.` | Wait a minute, re-run. |
| `Cannot reach the internet. Check your connection and re-run — setup continues where it stopped.` | Restore connectivity, re-run. |
| `The relay API token did not authenticate. Check CF_RELAY_API_TOKEN in ~/.pa/secrets.env, or re-create it in the Cloudflare dashboard.` | Re-create the token with the recipe above. |
| `That API token belongs to a different Cloudflare account. Point CF_RELAY_ACCOUNT_ID at the token's account, or create the token on the relay account.` | Point `CF_RELAY_ACCOUNT_ID` at the token's account. |
| `The relay API token is missing permissions. It needs exactly: Workers Scripts Edit, Workers R2 Storage Edit, Account Settings Read.` | Edit the token's permission set to the recipe above. |



---

# Reference for developers

## Where data is kept

Everything is in `~/.pa/voice-inbox/`, outside the code:

- `ledger.sqlite`: conversations, tasks, questions, progress and sign-ins
- `answers/<task_id>/`: what you typed into answer fields
- `files/<task_id>/`: recordings and uploaded files
- `pairing-codes.json`: sign-in codes that are not used yet
- `route-queue-pwa.jsonl`: requests on their way to an AI tool
- `logs/`: the app's logs

## API summary

All endpoints live under `/api/v1` and take `Authorization: Bearer` except `/health` and
`/pair/exchange`:

| Method/Path | Purpose |
|---|---|
| `GET /health` | Liveness probe (no auth) |
| `POST /pair/exchange` | Swap a pairing code for a session token |
| `GET /me` | Tenant identity |
| `POST /tasks` | Create a task (JSON text, or multipart audio + files + text) |
| `GET /tasks/:id/attachments/:name` | Download one stored attachment (name must be in the task's listing) |
| `GET /tasks?status=&limit=` | List tasks |
| `GET /tasks/:id` | Task detail with events and input requests |
| `GET /tasks/:id/events?after=` | Incremental event poll |
| `POST /tasks/:id/inputs/:requestId` | Answer one input request |
| `POST /tasks/:id/cancel` | Cancel the task |
| `POST /tasks/:id/reroute` | Move the task to another topic |
| `GET /topics` | Known topic keys and labels |
| `GET`/`POST /commands` | Command palette: list the four git-workflow skills / run one by name (`client_id` dedup, per-tenant rate limit, `command-audit.jsonl`) |

## Tests

`npm test` runs the compiled TS suite: contracts, ledger, API routes, identity, bridge
writer, and the twin-sync pins. `python -m pytest tests -q` runs the worker-script suite,
which also owns the byte-sync pins against `src/ledger.ts`. Scoped runs in a shared tree
use `PA_BUILD_LOCK=0`. Architecture and contracts detail: `CLAUDE.md` in this directory.
To run a compiled test file directly, add the preload, as in
`node --import ./dist/tests/test-env-setup.js --test dist/tests/pwa-unified-engine-e2e.test.js`;
without it, the two packages load separate SQLite driver copies in one process. As the suite
does, it needs a Python on PATH named `python`.
