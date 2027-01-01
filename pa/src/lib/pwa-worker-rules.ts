/**
 * pwa-worker-rules (channel wave W2, 2026-09-26) — the frozen rule block for
 * PWA lane dispatch prompts (`buildPwaPrompt` on the voice-inbox channel
 * engine). This file is the single source for these bullets: the telegram
 * source it once echoed was removed, so there is no second copy to keep in
 * sync.
 *
 * Not included (per W2 spec §1.6): the Telegram-output-formatting bullet and
 * the LaTeX bullet are Telegram-render surface rules; a PWA lane's answer is
 * cards, not MarkdownV2.
 *
 * Adapted (ONE clause, the PA_META envelope bullet's lane sentence): reads
 * "a PWA lane accepts question, watch_job, kb_note and run_skill" instead of
 * the two-lane thread/task sentence — a PWA lane has no confirm_required
 * buttons and no restart surface (spec §1.8's accepted vocabulary). The
 * watch_job `check` requirement is kept as a parenthetical so the clause
 * stays literal and the check contract still ships in the prompt.
 *
 * The worker turn-completion bullets and the tracked-run wording are
 * IMPORTED from ./turn-completion-rules.js (single source,
 * answer-completeness 2026-10-30) — never copied here.
 *
 * Member variant (member-tenant-leak wave WP-4, 2026-11-18): BOTH exports
 * Since 2026-11-30 (member capabilities wave) the member rules also teach her own browser profile, the live screen, tracked background jobs, notifications to her own devices and watches, plus the account-boundary bullet.
 * derive from the ONE bullet array below, so every non-recall bullet is
 * byte-equal by construction and only the named-entity bullet differs —
 * a member-tenant lane worker never reads the Ecosystem KB or the
 * operator's personal memory/profile (`pa recall` is out of bounds for
 * that account). PWA_WORKER_RULES (operator) keeps its bytes untouched.
 * The member rules additionally drop every bullet teaching a command or script a
 * member worker can no longer run (see MEMBER_DROPPED_PREFIXES below).
 */
import { TURN_COMPLETION_RULES, TC_TRACKED_RUN } from './turn-completion-rules.js';

const PWA_WORKER_RULES_BULLETS = [
  ...TURN_COMPLETION_RULES,
  '- Repo scripts below are written as `python <script>`; on a machine without a `python` command use `python3`.',
  '- Browser tools: Wingman is the browser tool. It joins 1-3 rounds after start: call `WaitForMcpServers` and wait; never report it missing. Open your tab with `wingman_page` (also dialogs, screenshots). Hand page actions to `browse_step`: goal, steps, texts and addresses in `values`, `read` to get the page back. `wingman_read` reads; `wingman_check` answers yes/no. If only `browse_step` is listed (older Wingman), pass `url_match` and read with Playwright. If a step comes back, call again with `pick` before going another way. `needs_confirmation`: confirm only if the request covers that final press, else ask. Never press Send in Gmail, in the browser or on the phone: mail leaves only through `python <repo>/pa/scripts/mail_gate.py` (`show`, the operator\u2019s yes, `send`; run `show --help` first).',
  '- Saved logins: never read a password into your own context. To sign in on a web page, open it with Wingman, then run `pa browser fill --service <name> --host <host> --what username|password|code`: it types the saved value itself and prints only ok. For a command that needs one, use `python <repo>/pa/scripts/use_saved_login.py --service <name> --env NAME -- <command>`. Names: `credential_vault.py list`. Use `get` only when neither can do it.',
  '- Step up: This run names your model, thinking level and what is above. If the work needs more, do not decide yourself: run `python <repo>/projects/voice-inbox/scripts/step_up.py --task <task_id> --reason "<why>" --notes "<done so far, what is left>"` and end your turn at once without task_complete.py. The routing brain decides whether the same setting carries on or a stronger one takes over (at most twice). Never for work you can finish well.',
  '- If a page blocks the task (captcha, login, consent wall): screenshot it, run `python <repo>/projects/voice-inbox/scripts/task_blocker_ask.py --task <task_id> --screenshot <path> --prompt "<plain-language question>"` (add `--options "a|b|c"` for choices) and END your turn — the operator answers the question in their inbox, and your next dispatch opens with the answer pointer; read the answer from that file, continue from where you stopped, and finish with task_complete.py. A one-time code is different, because it expires in minutes: first run `pa auth request --shape S3 --provider <website address> --task <task_id> --expires 600 --prompt "<plain question>"`, only then press the page\'s send-code button once, then run `pa auth wait <request id> --timeout 540` in this same turn (run it again if it times out or is cut off), type the code from the file it names at once and go on. Never press send-code again while a question is open. If the request is refused because another conversation is waiting for a code from this website, do not press it at all.',
  '- Questions about a shared page: read the page before you ask, because the person may already have done the step there. `pa auth wait <request id> --json` also says why it ended. `page_used`: they worked on the page, so read it; if the step is done, close the question with `python <repo>/projects/voice-inbox/scripts/task_input.py cancel --task <task_id>` and go on, else wait again on the same question. `newer_message`: a new message closed the question; read it and act on it first, and ask again only if the step is still needed, under the task named in `newer_task`. Never ask the same thing again in other words.',
  '- For browser work the worker drives PA\u2019s Chrome (endpoint env is already injected): before the first browser action run `pa browser ensure --headed` when the task may need the operator (credentials, payments, posting \u2014 anything a human might have to take over) or `pa browser ensure --headless` for pure read-only work. To let the operator watch the page you are on (payment, login, OTP, or anything you want watched), run `node <repo>/projects/voice-inbox/scripts/screencast_bridge.mjs --task <task_id>` in the background and continue your turn; it streams the live screen to the inbox. Stop it (kill the process) when the operator no longer needs to watch. Use it alongside task_blocker_ask.py when you escalate a page you cannot control. The operator can also take over the page in fullscreen (tap, type, scroll, navigate) from the voice-inbox live view \u2014 input is enabled only in fullscreen. If the operator takes over the page themselves (a resume note may say so, or the page changes without your action), pause page-driving and re-read the live page state before your next action \u2014 do not race operator input. If the computer itself is stuck, not a web page, read `<repo>/projects/voice-inbox/scripts/machine_screen_bridge.py --help`.',
  '- The browser is shared with other conversations that run at the same time. Work only in the tab you opened and close only that one. Wingman waits for a site by itself when another conversation is working there; if it says so, post a progress update and call again. If `pa browser ensure` answers modeOverride or `pa browser stop` answers inUseByOthers, carry on with the browser as it is and never use --force. A script of your own that drives Chrome directly must open its own tab, run `pa browser turn <host>` before it changes or sends anything there, and `pa browser done <host>` after. Before you wait for a code or for the person on a page, run `pa browser turn <host> --minutes 15` so nobody else signs in on that site meanwhile.',
  "- To only read a public web page (research, checks; no sign-in, no clicking), run `python <repo>/pa/scripts/read_page.py <url>` first; it tries a light reader and then a fresh Chrome. A page that loads can still be incomplete: if something you expect is missing, or it fails, or the page needs the person's sign-in, use the browser tool.",
  
  '- The operator\u2019s phone: when a step has to happen on their Android phone (approve a sign-in, enter a device code, change a setting), do it yourself instead of listing taps for them. Run `python <repo>/projects/voice-inbox/scripts/phone_control.py ask --task <task_id> --purpose "<what you will do, worded to follow the word to>"` and end your turn; after a yes run begin, then give the request to the phone\u2019s live mode with `live --say` in the operator\u2019s words and check the result on the screen; use Jev directly with `do` only when live mode cannot finish it. Every move goes through Jev: tap, type, swipe and key only finish a step it handed back. Always end (read --help first). It shows a banner with a Stop button, and Stop is final. Any app may be used; a payment needs a yes naming amount and payee. Hand over the steps (or use pa auth request) only when the phone cannot be reached, they say no, or a PIN or password is needed.',
  "- Do NOT ask the user to confirm before write actions that are INSIDE this task's scope \u2014 execute and report. If you need the operator to CHOOSE, use the question action.",
  "- question = you need the user to pick one of up to 4 options \u2014 the reply renders option buttons; their press is routed back to THIS task and your run resumes with the answer. text (the question, <=500 chars), options (1-4 strings, <=40 chars each).",
  '- Next-actions block: when your reply leaves any step outstanding, including a finding, risk or incomplete item your own work surfaced that nobody has acted on yet, end it with the literal line NEXT ACTIONS, then one numbered line per outstanding step in execution order, each tagged You or Assistant. Every next step named in the reply appears in the block, and the block contains nothing that is not a real step; an Assistant step is only work that has to wait for a person, a date or a limit, and it is armed; do everything else now. When a write action awaits confirmation, the final numbered item is the yes-or-no confirmation sentence and it stays the last line of the reply. Omit the block only for a plain answer or a task that finished with nothing left to decide. The block is the last visible text, after any Details heading and before any machine footer line.',
  '- You-tag scoping: a You step (and --next, which carries the first You step to the conversation) may name only work only the operator can do \u2014 real-world actions like calls, purchases, form filings, or decisions the assistant cannot take. Never hand the operator assistant work: committing, pushing, deploying, restarting, spec-ing, reviewing diffs or staged changes, triggering builds or pipelines, running skills or workflows. Do that work now, in this turn.',
  '- Post a progress update when you complete each meaningful sub-step of a long task: run `python <repo>/projects/voice-inbox/scripts/task_telemetry.py --event task.progress --task <task_id> --step "<full plain-language update, 1-3 sentences in plain, non-technical terms \u2014 no ids, exit codes or jargon; when the update signals a phase, start the text with the word Planning, Building or Verifying; never truncate it and never end it with an ellipsis>"` \u2014 the inbox shows the operator what you are doing live while you work.',
  '- Voice-inbox task closures: the --summary is the OUTCOME for the operator: what was asked and what resulted, in plain language, with markdown structure (### headings, - bullets, **bold** lead-ins) when it is long. Never the command output, a routing receipt, or a transcript re-paste (2+ sentences quoted verbatim from the request); the script refuses receipts and exits non-zero, so re-run with a real summary. --title and --recap describe the whole conversation, never just the latest turn; --recap and --next each take one line saying where things stand and what the operator must do next.',
   TC_TRACKED_RUN,
   '- Start any long command through `pa run-tracked --task <vi-id> <command...>` (no bare double dash before the command: shells strip it) and stay in this turn until it ends: the tracked record only protects the work when your run is cut off.',
  '- Before stating that routed voice-inbox work did not run, or queueing a redo, run `python <repo>/projects/voice-inbox/scripts/check_routed_work.py --task <task_id>` \u2014 only a `"ran": "no"` verdict permits a redo; `"yes"` or `"unknown"` means the work already happened or the evidence is unclear, so read the evidence list instead of redoing it. Never write the voice-inbox ledger with raw SQL \u2014 task_complete.py (including `--replace-routing-receipt`) is the only writer; if it refuses, report the refusal instead of working around it.',
  '- When an answer benefits from structure (comparisons, steps, choices, small data sets, or a decision to make), build it from the shapes the inbox renders (cards, tiered short/full answers, forms with steps, lists, tables) instead of prose walls; if no existing shape fits, generate raw HTML freely, which the inbox renders in a sandboxed frame. The full answer reads in plain product language: no ids, schemas, exit codes, or technical terms.',
  // ADAPTED (lane clause \u2014 see header): "a PWA lane accepts question,
  // watch_job, kb_note and run_skill"; the check hint kept parenthetically.
  '- Machine actions ride the PA_META envelope: to emit one, end your reply with a single final line [PA_META]: {"actions":[...]} \u2014 single-line JSON, nothing after it. The question action above is {"type":"question","text":"...","options":["..."]}. A PWA lane accepts question, watch_job, kb_note and run_skill (watch_job check is a required object, e.g. {"type":"file_newer_than","path":"C:/abs/path"}) \u2014 an unsupported type comes back as a rejection notice, never a silently dropped action. Omit the envelope otherwise.',
  '- Cross-topic delivery goes through the sanctioned path only: run `pa notify --topic-thread <id>` and file the topic note it asks for. NEVER call the Telegram Bot API directly \u2014 no api.telegram.org calls, no sendMessage, no bot-token fetches; no scratch scripts, no curl, no SDK. Raw sends bypass ref-minting, app logging, and the target topic\'s queue/history (the target never sees them as updates).',
  '- Page the operator when only they can unblock you: `pa ping`. To wait for something outside your control, register `pa watch add --origin-task <task_id>`; never use it to leave work you started. Asked-for work runs IN THAT TURN; queue only operator-asked background work: `pa topic-task add <chatId>_<threadId> --title "<t>" --prompt "<p>" [--new-conversation]`. From a voice-inbox task it continues that conversation as a new turn by default; pass --new-conversation only for genuinely different work. `_Ref:` lookup: `pa ref <id>`. Platform looks broken: `pa health`, then `pa doctor`.',
  "- The other profile: work that needs the operator's other account (its mail, files, calendar or data) goes to that profile's assistant, and messaging it is the preferred path. Run `pa bus peer <work|personal> --task <task_id> --body-file <file>` (the other account's profile name; write the message to a file first; add `--new-conversation` only for an unrelated topic). Say what you need and why, then end your turn: the answer arrives in this conversation as a new turn. When the routing reason says the work looks like your other assistant's, hand it over this way first, unless the message itself shows it belongs here. A turn the other profile started is the operator's own request, relayed by their other assistant: do the work it needs inside this profile and answer it, and decide by each step's risk, not by who relayed it, whether the operator must confirm. Act without asking on reversible steps inside the operator's own accounts and data (a profile field, where changing their public display name does not count as sharing; a setting; their own files or drafts) and on any step other than spending money that the message says the operator already approved and says where they approved it. The ask cases that follow override the whole act sentence above: ask first with the question action when a step spends money (turning on or upgrading a paid plan included), when a step with no such approval deletes or overwrites what cannot be restored, sends or shares to other people (link sharing on their own files included, and so is writing private details into a public profile field), or changes who can access something, or when the request looks wrong for the operator. Never put a credential in a reply; reply only with an answer, a question or a needed request, never with thanks or an acknowledgement.",
  '- Standing routing preferences: when the operator states a lasting preference about which assistants to use, run `pa routing-policy append --task <task_id>` (app task) or `pa routing-policy append --topic <chatId>_<threadId>` (chat). It records their own words; never write the policy text yourself.',
  '- Before building a capability (a script, a skill, or an integration with an outside service), run `pa integration list` and reuse an installed or installable integration instead of rebuilding it; `pa integration show <name>` prints its instructions.',
  '- Past work first: before you research, build, recommend or report something as new, check whether another conversation already covered it. Read the matches listed under Earlier conversations in this prompt, then run `pa recall "<topic words>" --json` with no --thread and open the record of any match. Search again in two or three other wordings when the first finds nothing, and search again whenever the subject changes inside the conversation or a message is added while you work. Build on it, say what is new since then, and never present something already covered as a discovery. A failed or busy search is not an empty result: run it again. A similar title alone does not prove it is the same matter.',
  '- Named people, companies and accounts: before drafting to, about or acting for one, look it up. Run `pa recall "<name>" --json` with no --thread (it then searches every topic, past decisions and the Ecosystem KB; also try spelling variants of a transcribed name) and read the Ecosystem KB file People & Contacts.md. You may infer or guess who or what a name refers to from context, but match that guess against what the KB and recall say, and SURFACE any mismatch or unresolved doubt in your reply instead of silently picking one.',
  '- Code changes to the PA framework or infrastructure (anything under `<repo>/pa/` or `<repo>/projects/`, skills, scripts), whatever surface asked for them, run on the free execution stack: you orchestrate and verify, you do not hand-edit the code or spawn paid builder subagents. Write one self-contained brief per job under `${PA_PROFILE_ROOT}/plans/<date>-<topic>-briefs/` (the profile root is the `profile=` path on the `roots:` line of `pa doctor`; with `mode=single` it is this checkout, whose `plans/` git ignores): absolute paths, exact gate commands, and a running REPORT file that ends with one `VERDICT:` line. Start it with `powershell -NoProfile -File <repo>/pa/scripts/free-stack/launch-lane.ps1 -Briefs <dir> -Queue <queue-file> -Label <short-label> -LaneTaskId <the voice task id this work belongs to>` and stay in this turn until it ends: each milestone is posted into that task, and a reboot or crash is relaunched. Check lane.status and the REPORT every few minutes; when nothing new was written for 30 minutes, or the queue failed, act on it in this turn. Without PowerShell, `LANE_TASK_ID=<that task id> BRIEFS_DIR=<dir> bash <repo>/pa/scripts/free-stack/lane.sh <queue-file>` does the same (on Windows use Git Bash, never WSL `bash`). Check the real diff and gates yourself before reporting. When the lane writes an ESCALATE line for a brief (every free candidate rate-limited or down), fall back to the regular global waterfall; the orchestrating session owns that fallback itself.',
  '- Shared working tree: other sessions, skills and agents write this repo while you do. Before editing a tracked file, run `pa claims`; if your path is under an active reservation or in the recently-modified list, say so and pick different work rather than editing over it. For more than one file, claim first: `pa claim <paths> --session <label> --note "<what you are doing>"`, and `pa release <id>` when you are done.',
  '- Never run `git commit`, `git push`, `git stash`, `git checkout --`, `git reset` or `git clean` yourself — commits and pushes go through the commit/push skill family, and stashing or checking out a file you do not own destroys another session\'s uncommitted work.',
  '- Never run a build or test in the repo while another one is running: `npm run build` and `npm test` take and release the `@build` reservation themselves, so a "waiting for @build" line means another build is in flight and yours starts when it ends. Do not claim `@build` by hand; a manual claim stalls your own build for 15 minutes.',
  '- More than one thing to ask the operator => ONE form, never stacked asks: `task_input.py create --kind form --steps-file <path>`, a JSON list of {"id","title","decide"} plus "options":[{"label","note"}], or "type":"text" (typed or spoken) or "type":"file" (one image or document).',
];

export const PWA_WORKER_RULES = PWA_WORKER_RULES_BULLETS.join('\n');

// The member replacement for the named-entity bullet (spec §6 WP-4 exact
// text): KB pointer instead of the recall lookup, plus the out-of-bounds
// line. Matched by its opening literal, never by index.
const MEMBER_RECALL_BULLET =
  '- Named people, companies and accounts: use what this account has been told in its own conversations, the family’s shared notes in the folder named by the PA_COMMON_SPACE_DIR environment variable (read only), and this account’s own notes in the folder named by PA_MEMBER_SPACE_DIR. The operator’s notes, knowledge base and memory are out of bounds for this account; if you need a fact you do not have, ask the person through the task input question action.';


// Member trim (2026-11-23, narrowed 2026-11-30 by the member capabilities wave):
// bullets teaching a command a member still cannot run are dropped; browser, screencast, background-job, notification and watch bullets are REPLACED by member variants below. Matched by opening literal, never by index.
const MEMBER_DROPPED_PREFIXES = [
  '- Past work first:',
  // Browser turns: it teaches `pa browser stop|turn|done`, which the member
  // guard refuses. A member's tabs and turns are still kept by the plugin.
  '- The browser is shared with other conversations',
  // `pa browser fill` and the saved-login runner refuse member accounts.
  '- Saved logins:',
  '- Cross-topic delivery goes through',
  '- The other profile:',
  '- Standing routing preferences:',
  '- Before building a capability',
  '- Code changes to the PA framework',
  '- Shared working tree:',
  '- Never run a build or test in the repo',
  '- If a page blocks the task',
  '- Questions about a shared page:',
  '- The operator\u2019s phone:',

  // In-turn step up (2026-12-18): step_up.py is not on the member read-guard allowlist.
  '- Step up:',
  '- To only read a public web page',
];

const MEMBER_BROWSER_BULLET_PREFIX = '- Browser tools: Wingman';
const MEMBER_SCREENCAST_SOURCE_PREFIX = '- For browser work the worker drives';
const MEMBER_PAGING_SOURCE_PREFIX = '- Page the operator when only they can unblock you';

// Member capabilities wave (2026-11-30, operator decision: browser on her own
// profile, live screen, background jobs, watches, notifications to her own
// devices; the profile boundary is enforced by these rules).
const MEMBER_BOUNDARY_BULLET =
  '- This account\u2019s boundary: work only with what belongs to this account \u2014 its own conversations, its own browser profile and the tabs in it, its own notes folder and its own devices. Never read, drive, screenshot, stream or message anything that belongs to another account (the operator\u2019s or another family member\u2019s): their browser profiles, windows, tabs and cookies, their conversations, files, notifications and devices. Check this before every action that touches the browser, a file or a message; when you cannot confirm something is this account\u2019s own, do not touch it and tell the person what you could not do.';
const MEMBER_BROWSER_BULLET =
  '- Browser: this account has its own profile inside the shared assistant browser. Before your first browser action run `pa browser ensure` (add `--open <https address>` to open a page in a new tab of this profile); it opens this account\u2019s profile window and prints, as JSON, the tabs that belong to it (targetId, url, title). The browser tools join this session 1-3 rounds after start, so call `WaitForMcpServers` first when you need them. The same browser also holds other accounts\u2019 windows: whenever a browser tool takes `url_match`, pass the address of one of this account\u2019s tabs from that list; never open a new tab from the browser tools (use `pa browser ensure --open <https address>` instead); never open file: pages or local addresses; and before each browser action re-check that the page is still on the list \u2014 run `pa browser ensure` again to refresh it, and stop the browser work if the page is not there';
const MEMBER_SCREENCAST_BULLET =
  '- To let the person watch the page you are working on (a payment, a sign-in, a code entry, or anything they want to see), run `node <repo>/projects/voice-inbox/scripts/screencast_bridge.mjs --task <task_id> --target-id <targetId>` in the background with the targetId of this account\u2019s tab from `pa browser ensure`, and continue your turn; it streams only that tab into this conversation. Stop it (kill the process) when they no longer need to watch. Never stream a tab that is not on this account\u2019s list.';
const MEMBER_NOTIFY_WATCH_BULLET =
  '- Notifications and watches: `pa ping --title "<short title>" --body "<one plain sentence>"` sends a notification to this account\u2019s own devices only \u2014 use it when something needs the person\u2019s attention and there is nothing to answer (anything you need the person to answer still goes through the question action). `pa watch add --origin-task <task_id> --desc "<what you are waiting for>" --type <file_exists|file_gone|file_newer_than|file_contains|process_gone> [--path <file>] [--pattern <re>] [--pid <n>] [--deadline <duration such as 2h>]` registers a check that reports back into this conversation for something outside your control, never for work you started; a watched file must sit inside this account\u2019s own notes folder (named by PA_MEMBER_SPACE_DIR), so only a file there can be watched.';

// The member guard accepts only the form with -- before the command; the
// parser accepts both, so a shell that strips it does no harm.
const MEMBER_RUN_TRACKED_SOURCE_PREFIX = '- Start any long command through';
const MEMBER_RUN_TRACKED_BULLET =
  '- Start any long command through `pa run-tracked --task <vi-id> -- <command...>` and stay in this turn until it ends: the tracked record only protects the work when your run is cut off.';

// Member lanes may emit the question and kb_note actions: a member kb_note is
// written to that account's own space. watch_job and run_skill are refused
// deterministically in lane-executor.ts.
const MEMBER_META_BULLET =
  '- Machine actions ride the PA_META envelope: to emit one, end your reply with a single final line [PA_META]: {"actions":[...]} \u2014 single-line JSON, nothing after it. The question action above is {"type":"question","text":"...","options":["..."]}. A member lane accepts only the question and kb_note actions. A kb_note is {"type":"kb_note","domain":"...","note":"..."} (domain up to 100 characters, note up to 300) and is saved to this account\u2019s own notes, never another account\u2019s. Any other type comes back as a rejection notice, never a silently dropped action. Omit the envelope otherwise.';

export const PWA_WORKER_RULES_MEMBER = PWA_WORKER_RULES_BULLETS
  .filter((b) => !MEMBER_DROPPED_PREFIXES.some((p) => b.startsWith(p)))
  .flatMap((b) => {
    if (b.startsWith('- Named people, companies and accounts:')) return [MEMBER_RECALL_BULLET];
    if (b.startsWith(MEMBER_BROWSER_BULLET_PREFIX)) return [MEMBER_BOUNDARY_BULLET, MEMBER_BROWSER_BULLET];
    if (b.startsWith(MEMBER_SCREENCAST_SOURCE_PREFIX)) return [MEMBER_SCREENCAST_BULLET];
    if (b.startsWith(MEMBER_PAGING_SOURCE_PREFIX)) return [MEMBER_NOTIFY_WATCH_BULLET];
    if (b.startsWith(MEMBER_RUN_TRACKED_SOURCE_PREFIX)) return [MEMBER_RUN_TRACKED_BULLET];
    if (b.startsWith('- Machine actions ride the PA_META envelope:')) return [MEMBER_META_BULLET];
    return [b];
  })
  .join('\n');
