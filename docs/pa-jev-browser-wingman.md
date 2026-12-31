# jev-browser-wingman and PA

How PA uses `jev-browser-wingman`, its main browser tool. It lives in its own repository and ships as an npm package.

## What it is

`jev-browser-wingman` is an MCP server and CLI. Since 0.5.0 it is the only browser tool a worker needs. It serves four tools:

- `browse_step` acts: a goal, its ordered steps, and the texts and addresses in `values`. It reads the page as text (never a screenshot), asks TypeSafe's Jev which element fits each step, acts over CDP on the running Chrome, and checks the result. With `read` the same call returns the page. When it is unsure it hands the step back with the part of the page around it; the worker calls again with `pick`.
- `wingman_read` returns the page's accessibility tree, whole or only the parts matching `find`. Local: nothing goes to TypeSafe.
- `wingman_check` answers one yes/no question as a probability.
- `wingman_page` does tabs, dialogs, screenshots, dragging, a click at a position and the page's console. The tab a worker opens stays that worker's tab, so two workers can share the browser.

Register it in every CLI:

```
jev-browser-wingman    jev-browser-wingman mcp
```

It starts the shared Chrome itself at the first call. A machine still on 0.4 needs the reader beside it: `jev-browser-wingman with-browser -- npx -y @playwright/mcp@0.0.80 --browser chrome`. Keep the `npx -y @playwright/mcp` form there; started as plain `playwright-mcp` it gets no shared endpoint and opens its own blank browser (seen 2026-12-16).

**What leaves the machine:** for `browse_step` and `wingman_check`, the goal, the step and up to 60,000 characters of the page's text go to TypeSafe (0.4 sent the first 3,000). A longer page is cut on the machine to its opening and the passages about the step. Supplied values do not; only their names do. With `"policy": {"mode": "enforce"}` in the machine's config, pages on the sensitive lists (webmail, banking, sign-in and the hosts added under `sensitive_hosts`) and pages with a password field send nothing and come back for `pick`; the same setting makes a final press return `needs_confirmation` first. The default is off.

## Where it lives and how PA finds it

The package is a separate repository, published to npm. Before publish, an installing agent puts the `jev-browser-wingman` command on PATH (for example `npm link` in a source checkout). PA never imports the package at runtime.

- The plugin module `pa/src/lib/wingman-plugin.ts` is loaded by path through the package's machine-local config. It provides a read-only browser-session lock check and browser turn-taking (below). It injects no TypeSafe client and no logger: PA's logger writes to stdout, which is the MCP server's protocol. It passes no extra sensitive hosts; the config's `sensitive_hosts` is the single source.
- Worker environments carry `PA_BROWSER_SESSION_LOCK_CONTEXT`, so the plugin can tell whether the run holding the browser-session lock is the run asking to act.
- `pa init --provision` adds the wingman MCP entry only when `jev-browser-wingman --version` succeeds; a registration-key collision retries with the existing entry alone.

PA scripts that load package code locate it only through `pa/scripts/wingman_pkg.mjs`. It honours `WINGMAN_PKG_DIR` / `WINGMAN_DIST_DIR` and otherwise resolves the globally installed package. A missing package prints one line naming the env var and exits 3.

## Browser turns

Several conversations use the one shared Chrome at the same time. The rules (rows on the blackboard, `pa/src/lib/browser-turns.ts`):

1. Every caller opens its own Chrome window, so no caller has to come to the front.
2. A caller never acts on, selects or closes a tab another live caller works in.
3. Acting (not reading) on one site is one caller at a time, first come first served. The turn is freed when its process ends or after 3 minutes without an action. Search engines (`OPEN_HOSTS` in the plugin) need no turn.
4. Closing or restarting the shared Chrome is refused while others work in it.
5. The live screen shows the tab of its own conversation, and follows a window that tab opens (a sign-in popup).

Coordination errors fail open: they never stop browser work. The plugin keeps rules 2 and 3 through `takenTabs` and `turn`; a package that does not call them changes nothing.

| Command | What it does |
|---|---|
| `pa browser turn <host> [--wait <seconds>] [--minutes <1-20>]` | Take or wait for the turn on a site; `--minutes` holds it without an action. |
| `pa browser done <host>` | Give the turn back. |
| `pa browser fill --service <name> --host <host> [--what <field>]` | Type a saved login into this conversation's tab without printing it. A new site needs `--new-site`. |
| `pa browser hold` | Keep this conversation's tabs and turns from idling out (the live screen runs it). |
| `pa browser stop [--force]` | Refused while others use the browser, unless forced. |

A caller is `PA_BUS_ADDRESS`, else `PA_WORKER_RESOURCE`, else the worker CLI's process (the first one above the command or the server that is not a shell, `env`, `timeout`, python or `pa`); CLI rows carry that process. A held turn keeps its process while it lives. A row for a tab Chrome no longer lists blocks neither `ensure` nor `stop`.

A script of your own that drives Chrome directly is bound only by the worker rule in `pa/src/lib/pwa-worker-rules.ts`; nothing enforces it. Member accounts are not taught these commands, because their command guard refuses them.

## Machine-local config and the mode gate

The package reads one config file in its own home directory (`~/.jev-browser-wingman/config.json`), created by the installing agent. It is machine-local and never synced, so it may hold absolute paths. It pins the Chrome profile directory, the debug port, sensitive hosts and the window mode. Window modes: `offscreen` (default) places a headed window outside every display with anti-throttling flags; `normal`, `minimized` and `headless` are the other values.

## The staged cutover

Each CLI's Playwright MCP registration moves onto the shared Chrome one CLI at a time. A script prepares and checks every stage; each apply is operator-gated.

```
node pa/scripts/wingman_cutover.mjs preflight|snapshot|print-apply|apply|verify|rollback --client <claude|codex|opencode|agy|devin>
```

- `preflight` checks the entry, the profile and the absence of foreign Chrome holders.
- `snapshot` stores the entry and a cookie count; cookie values and domains are never written.
- `print-apply` shows the exact before/after diff the operator approves.
- `apply` rewrites the registration and refuses without an approval note.
- `verify` re-checks the wrapped entry, the doctor verdict and the default context; `rollback` restores the snapshot.

The wrap rule: the Playwright entry's command becomes `jev-browser-wingman with-chrome -- <original command>`, so the wrapper ensures the shared Chrome on the same profile, then forwards. Cookies survive because a CDP attach uses the browser's default context, and closing a CDP-attached browser only disconnects.

## Eligibility estimate

`node pa/scripts/wingman_eligibility.mjs` reads Chrome history and PA turn traces and prints one JSON object estimating what share of past navigations was sensitive. Output is aggregate counts and shares only; no URL, host or path appears.

## Gotchas

- Chrome 136+ ignores the remote-debugging port on its default user-data dir; the port never binds. Always use a dedicated profile directory.
- The shared Chrome starts at the first browser tool call, from either server, in an off-screen window by default. A `minimized` window stalls Playwright clicks (screenshots still work); keep the default.
- To see the off-screen window, activate it from the taskbar and maximise it (Win+Up). This path is a suggestion, not a verified procedure.
- Chrome saves the window position in the profile, so a later launch without a position flag — PA's own launcher included — can open mostly off-screen.
- While only some CLIs are wrapped, an unwrapped CLI's Playwright MCP cannot launch its own Chrome while the shared Chrome runs: Chrome allows one process per profile.
- `pa browser stop` and PA's headless-mode relaunch sweep every Chrome on the profile, including one that interactive sessions share.

## Related docs

- `docs/WORKERS_GUIDE.md` — the worker-facing bullet and the browser automation section.
