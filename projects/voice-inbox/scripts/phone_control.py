#!/usr/bin/env python3
"""Use the operator's Android phone for them, with permission and a banner.

The operator's order (2026-12-16): do the phone step yourself instead of
handing it over; ask first, show a banner while the phone is in use, and take
it down at the end.

  1. ask    --task T --purpose "approve the GitHub sign-in"
            One yes/no question in the app. END YOUR TURN; the answer resumes it.
  2. begin  --task T --request ir-... [--wait SECONDS (default 90, max 240)]
                                         checks the yes, raises the banner. One
            request has the phone at a time, whatever profile or computer asks; the
            phone keeps the line. "session": "waiting" with your place means: run
            begin again with the same --request, soon, to keep the place (the yes is
            not used up, but is still good for 30 minutes only); end gives it up.
            --signin claude|agy|codex in place of --request: your own sign-in, handed to
            you by pa, needs no question (docs/assistant-signin.md).
   * live   --task T [--say "the operator's words"] [--wait SECONDS (default 90, max 240)]
            ALWAYS FIRST: give the whole request to live mode with --say, with the
            facts it needs (link, names), then check with `screen`. The phone app's own
            live mode does the job, listening and looking at the screen itself. --say
            sends the operator's words (UTF-8 fine) and starts live mode when it is
            off; then waits until it is asking, listening (two polls after 4 s), or
            off, or the wait runs out. Check the result with `screen`; answer an
            asking question with --say only if the operator's yes covers it.
            Works over both links: the direct link (adb) and the app's own link
            when adb is down. Use `do` (Jev) only when live mode could not finish it:
            do is refused until live mode has been given something in this session
            (or the phone app is too old for live mode), unless --not-live says why.
  3. screen --task T                       what is on screen as text; a picture only where
                                         there is no usable text (--only both for both)
     Past live mode, every move goes through Jev (operator, 18 Dec 2026): tap, type,
     swipe and key are refused until a do hands a step back or leaves a final press to you, and they
     only finish that step; the next do locks them again.
     (tap, type, swipe, key, open and launch take --then auto to
     return the new screen in the same trip: use it, it halves the waiting)
     open   --task T --url URL [--package com.android.chrome]
     launch --task T --package NAME
     tap    --task T (--text "Authorize" | --x N --y N)
     type   --task T --text "..."          plain ASCII text
     swipe  --task T --from X,Y --to X,Y
     key    --task T --name back|home|enter|tab|delete|recents
     do     --task T --goal "..." --step "open the search box" \
            --step "type the value named city into the search box" --value "city:where to go=Pune" \
            [--not-live "why live mode cannot do this"]
            (--plain-value instead of --value for a search word: it may be sent out,
            and results that repeat it stay readable)
            Only after live mode (above): before it, do needs --not-live with the reason
            (at least 10 characters), each time. In any app Jev finds each item and
            acts, all in one call. Name controls as
            the app shows them, one action to a step. The goal is the mission and
            the steps are your plan: when a step's control is not on screen, Jev
            makes its own moves toward the goal, any number, never a final press.
            Jev can also press and hold, swipe any way across an element or the
            screen, drag one element onto another, and open home, recent apps,
            notifications and quick settings; a swipe that may be final comes back.
            With no --step at all, the goal is the only step. "needs_you" is a press
            that may be final (send, pay, delete): make it yourself only if the yes
            covers it. "handed_back" means doubt, nothing leading toward the goal,
            going in circles, or the three-minute check-in: read "why" and "did",
            then look with screen and send it on with do, or do the step yourself.
  4. end    --task T                       always, also after a failure; turns
                                          live mode off when live was started
     wait --task T [--wait 240]           when a step ends with "paused" (exit code 4): the
            operator tapped Pause and is using the phone. It returns at their Go on; run it
            again while it answers "paused". After a pause only screen, do or live go through,
            until the screen has been looked at.

Every step re-checks the session on the phone in the same shell call as the
action, so nothing is touched once the operator pressed Stop, or on a screen
where the banner cannot be seen. The phone app reads the screen's text through
its dictation service; where that gives none (games, the service switched off)
there is a picture: tap there by position. A yes covers one
session of 15 minutes for the stated purpose. If a step exits non-zero, read
the error: "stopped" is final - do not ask again, tell the operator. Stop also
clears the line. "another request has the phone now" ends only this session.

Every app may be used, banks, payment and password apps included (operator,
2026-12-17). A payment or transfer needs a yes whose purpose reads "pay Rs 450 to
Ravi Kumar": without it, or when the screen shows another amount or not that name,
a press that looks like a payment is refused (phone_payment.py). Where the screen
gives no text, tap, swipe and key enter need --shows "the words on the button and
the amount and name around it, as in the picture". PINs and passwords are typed by the operator: text typed here
ends up in the assistant's logs. Never approve anything the purpose did not
name. A locked phone cannot be opened from here: ask the operator to unlock it.

This machine's way to the phone is PA_HOME/voice-inbox/phone-control.json:
  {"ssh": "<host, omit when adb is local>", "adb": "<path to adb>",
   "devices": ["<serial or ip:port>", ...]}

With "controlled_by": "<profile>" there, this profile does not use the phone: it
hands phone steps over to that profile (operator, 27 Dec 2026), and every command
but end refuses with how to do it.

On the profile that has the phone: a step handed over by the operator's other
profile (a turn that came by `pa bus peer`) carries its context. Ask back for what
is missing with `pa bus peer` BEFORE ask, put the facts live mode needs into the
--say words, and answer that profile with the outcome.
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import gzip
import json
import os
import re
import secrets
import shlex
import sqlite3
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from typing import NoReturn

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPT_DIR)
import _member_tenant_guard  # noqa: E402  (member-tenant fence, C32)
import phone_payment  # noqa: E402

APP = "com.personalagentos.voiceinbox"
BANNER_TITLE = "PaPhoneControlBanner"
LOCKED = ("case \"$(dumpsys window)\" in *mDreamingLockscreen=true*|*isKeyguardShowing=true*) "
          "echo PA_LOCKED; exit 0;; esac")
# Prints the banner layers a person can really see, as "PaPhoneControlBanner}" (the
# app's layer) and "PaPhoneControlBannerTop}" (the one Settings cannot hide).
# A window can exist and still be hidden, so its presence alone proves nothing.
VISIBLE = ("pa_vis() { dumpsys window windows | awk '/Window #/ { w = $NF } "
           "/isVisible=true/ { if (w ~ /" + BANNER_TITLE + "/) print w }'; }")
SESSION_SECONDS = 15 * 60
ANSWER_FRESH_SECONDS = 30 * 60
SIGNIN_NAMES = {"claude": "Claude", "agy": "Antigravity", "codex": "Codex"}
SIGNIN_SECONDS = 3 * 3600  # ASSISTANT_SIGNIN_MS in pa/src/lib/auth/assistant-signin.ts
LEASE_SECONDS = 120
POLL_SECONDS = 3  # the phone skips a waiting request that has not asked for 15 s
PURPOSE_MAX = 110  # what the banner can show in two lines
PROMPT_HEAD = "May I use your phone for a few minutes to "
PROMPT_TAIL = ("? A red banner with a Stop button shows while I do, and goes away when I finish. "
               "Please keep the phone unlocked and don't touch it until then.")
# What the phone app answers while the operator has the phone to themselves (PhoneControlSession).
HELD = ("paused", "look-first", "pause-over")
PAUSED_ERROR = ("paused: the operator paused this and is using the phone; nothing more is touched. Run wait --task T "
                "(up to 240 s, may be repeated), then screen before anything else.")
LOOK_FIRST_ERROR = ("the operator paused this and used the phone themselves; nothing more was touched. Run screen "
                    "before anything else, then go on with the request from what it shows.")
PAUSE_OVER_ERROR = ("the pause ended without a go on (after 30 minutes, or the phone app was restarted), so this "
                    "session is over; ask again if more is needed")
MOVED = "the move before it was done; "
KEYS = {"back": 4, "home": 3, "enter": 66, "tab": 61, "delete": 67, "recents": 187}


def pa_home() -> str:
    return os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")


def emit(result: dict) -> None:
    print(json.dumps({"ok": True, **result}))


PROGRESS: dict = {}  # what `do` had finished when something stopped it


def fail(message: str, code: int = 1) -> NoReturn:
    print(json.dumps({"ok": False, "error": message, **PROGRESS}))
    raise SystemExit(code)


# --- The way to the phone ----------------------------------------------------


def load_config() -> dict:
    path = os.path.join(pa_home(), "voice-inbox", "phone-control.json")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            config = json.load(handle)
    except FileNotFoundError:
        config = {}
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"phone-control.json cannot be read: {exc}")
    if not isinstance(config, dict):
        fail("phone-control.json must hold an object")
    return config


def ssh_reuse() -> list[str]:
    """Keep one login open between steps: a fresh one costs about 0.4 s every time."""
    if os.name == "nt":  # Windows ssh has no connection sharing
        return []
    folder = os.path.join(os.path.expanduser("~"), ".ssh")
    if not os.path.isdir(folder):
        return []
    return ["-o", "ControlMaster=auto", "-o", "ControlPersist=120",
            "-o", "ControlPath=" + os.path.join(folder, "pa-phone-%C")]


def run_adb(config: dict, args: list[str], timeout: int = 45) -> str:
    adb = config.get("adb") or "adb"
    if config.get("ssh"):
        # The far shell is cmd.exe or sh: every argument here is plain
        # (serials, "shell", a base64 line), so double quotes are enough.
        line = " ".join([adb] + [f'"{a}"' if re.search(r"[\s|&]", a) else a for a in args])
        command = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", *ssh_reuse(),
                   config["ssh"], line]
    else:
        command = [adb] + args
    try:
        done = subprocess.run(command, capture_output=True, timeout=timeout)
    except FileNotFoundError:
        fail("adb was not found; set its path in phone-control.json")
    except subprocess.TimeoutExpired:
        fail("the phone did not answer in time")
    return (done.stdout + b"\n" + done.stderr).decode("utf-8", "replace").replace("\r", "")


def connected(config: dict) -> list[str]:
    return re.findall(r"^(\S+)\s+device\b", run_adb(config, ["devices"]), re.M)


def find_phone(config: dict) -> str:
    wanted = [str(d) for d in config.get("devices") or []]
    for attempt in range(2):
        online = connected(config)
        for serial in wanted:
            if serial in online:
                return serial
        if not wanted and len(online) == 1:
            return online[0]
        if attempt == 0:
            for serial in wanted:
                if ":" in serial:
                    run_adb(config, ["connect", serial])
    # Same phone under its Wi-Fi name; never guess between several phones.
    if len(online) == 1 and online[0].startswith("adb-"):
        return online[0]
    # Same address, another port: Wireless debugging picks a new one each time.
    hosts = {s.rsplit(":", 1)[0] for s in wanted if ":" in s}
    for serial in online:
        if ":" in serial and serial.rsplit(":", 1)[0] in hosts:
            return serial
    reconnected = reported_port(config, wanted)
    if reconnected:
        return reconnected
    fail("the phone is not reachable. Wireless debugging needs to be on, with the phone on "
         "home Wi-Fi or Tailscale.")


def reported_port(config: dict, wanted: list[str]) -> str | None:
    """After a restart or a Wi-Fi change Wireless debugging is on a new port the
    computer cannot find off the home network; the phone app reports it to the
    server (adb-port.json, phone-remote-route.ts). Connect to it over Tailscale
    and pin the fixed port again."""
    try:
        with open(os.path.join(state_dir(), "adb-port.json"), "r", encoding="utf-8") as handle:
            port = int(json.load(handle)["port"])
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError):
        return None
    hosts = [s.rsplit(":", 1)[0] for s in wanted if re.fullmatch(r"\d+\.\d+\.\d+\.\d+:\d+", s)]
    for host in hosts:
        run_adb(config, ["connect", f"{host}:{port}"])
        if f"{host}:{port}" not in connected(config):
            continue
        run_adb(config, ["-s", f"{host}:{port}", "tcpip", "5555"])
        time.sleep(2)
        run_adb(config, ["connect", f"{host}:5555"])
        online = connected(config)
        for serial in (f"{host}:5555", f"{host}:{port}"):
            if serial in online:
                return serial
    return None


def reach(config: dict) -> str | None:
    """The phone's adb serial, or None when adb cannot reach it (then the app's own link is the backup)."""
    import io
    if os.environ.get("PA_PHONE_VIA") == "app":  # try the backup on purpose
        return None
    try:
        with contextlib.redirect_stdout(io.StringIO()):  # find_phone's own failure line is not the answer
            return find_phone(config)
    except SystemExit:
        return None


# --- The backup: the app's own link to this machine's server --------------------
# When adb cannot reach the phone (its debugging port closes on every restart),
# each step is queued for the phone app, which takes it over the same link it
# uses for the inbox: direct, or the Cloudflare gateway (phone-remote-route.ts,
# PhoneRemote.java). Operator, 18 Dec 2026: "keep it as backup".


def remote_dir() -> str:
    path = os.path.join(state_dir(), "remote")
    os.makedirs(path, mode=0o700, exist_ok=True)
    return path


def remote_call(op: str, sid: str = "", wait: float = 25, **extras: str) -> str | None:
    """One step through the app; its answer, or None when the app did not answer in time."""
    rid = secrets.token_hex(8)
    base = os.path.join(remote_dir(), rid)
    with open(base + ".tmp", "w", encoding="utf-8") as handle:
        json.dump({"id": rid, "op": op, "sid": sid, **extras}, handle)
    os.replace(base + ".tmp", base + ".op.json")
    deadline = time.time() + wait
    while time.time() < deadline:
        time.sleep(0.15)
        try:
            with open(base + ".result.json", "r", encoding="utf-8") as handle:
                answer = json.load(handle).get("result")
        except (OSError, json.JSONDecodeError):
            continue
        os.remove(base + ".result.json")
        return str(answer)
    for leftover in (".op.json", ".taken.json"):
        try:
            os.remove(base + leftover)
        except OSError:
            pass
    return None


def via_app(state: dict) -> bool:
    return state.get("via") == "app"


# The app's own refusals, whatever the step (PhoneLinkPolicy.java).
APP_NEVER = {
    "not-allowed": "this assistant is not allowed to control this phone. The operator can allow it in the phone "
                   "app: Settings, This app, Phone control (with several profiles: Switch profile, then Phone control)"
                   ". If that page says Phone control is not in this version of the app, do not send them to a "
                   "switch: the full version is added once by cable from the computer",
    "private-app": "a bank, payment or password app is on the screen (or the phone cannot tell which app is), and "
                   "full access is off, so the app reads and presses nothing there. Leave this part to the operator, "
                   "or ask them to turn on Live mode: full access in the phone app (Settings, This app)",
}


def remote_step(state: dict, op: str, wait: float = 25, moved: bool = False, **extras: str) -> str:
    """A step in a session held through the app: Stop and a lock end it as over adb."""
    answer = remote_call(op, state["sid"], wait, **extras)
    if answer is None:
        fail("the phone did not answer through the app; it may be offline or the app closed")
    if answer == "stopped":
        close(load_config(), state, "stopped")
        fail("stopped: the operator pressed Stop. The session is closed; do not continue.", 3)
    if answer in HELD:
        hold(load_config(), state, answer, moved)
    if answer == "phone-busy":
        lost_phone(state)
    if answer == "locked":
        fail("the phone is locked; ask the operator to unlock it")
    if answer in APP_NEVER:
        fail(APP_NEVER[answer])
    return answer


# The first move of every session (operator, 31 Dec 2026): what begin answers, and what do says until then.
LIVE_FIRST = ('give the whole request to live mode: live --task T --say "...", with the facts it needs (link, names), '
              "then check with screen; use do only when live mode could not finish it")
APP_ONLY = ("the phone is reached through the app right now (adb is down): everything works, live mode too, except "
            "that a swipe only scrolls what can scroll by itself, and drag, pinch, tab and delete need adb")


def phone_sh(config: dict, serial: str, script: str) -> str:
    """Run a script in the phone's shell. Base64 keeps two shells' quoting out of it."""
    # The braces make sh read the whole script before running it: it arrives on
    # stdin, which am would otherwise swallow.
    script = "{\n" + script + "\n} </dev/null"
    blob = base64.b64encode(script.encode("utf-8")).decode("ascii")
    return run_adb(config, ["-s", serial, "shell", f"echo {blob} | base64 -d | sh"])


def banner_call(op: str, sid: str, purpose: str = "", edge: str = "top", look: bool = False) -> str:
    """`look` marks a call that itself looks at the screen afresh, which a go on does not hold up."""
    words = ["am", "broadcast", "--user", "0", "--include-stopped-packages",
             "-n", f"{APP}/.PhoneControlReceiver", "--es", "op", op, "--es", "sid", sid,
             "--es", "edge", edge]
    if purpose:
        words += ["--es", "purpose", purpose]
    if look:
        words += ["--es", "for", "look"]
    return " ".join(shlex.quote(w) for w in words)


def banner_state(output: str, last: bool = False) -> str:
    found = re.findall(r'Broadcast completed: result=-?\d+, data="([a-z0-9-]+)"', output)
    return found[-1 if last else 0] if found else "missing"


# --- Permission ----------------------------------------------------------------


def open_ledger_ro() -> sqlite3.Connection:
    path = os.path.join(pa_home(), "voice-inbox", "ledger.sqlite")
    if not os.path.exists(path):
        fail("the inbox ledger is missing")
    # mode=rw for the WAL sidecars (see _member_tenant_guard); SELECT only.
    conn = sqlite3.connect(f"file:{path}?mode=rw", uri=True, timeout=5)
    conn.row_factory = sqlite3.Row
    return conn


def seconds_since(stamp: str) -> float:
    then = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    return (datetime.now(timezone.utc) - then).total_seconds()


def approved_purpose(task_id: str, request_id: str) -> tuple[str, str]:
    """The purpose the operator said yes to, and when; refuses anything short of that."""
    conn = open_ledger_ro()
    try:
        row = conn.execute(
            "SELECT r.*, a.conversation_id AS asked_in FROM input_requests r"
            " JOIN tasks a ON a.task_id = r.task_id WHERE r.request_id = ?",
            (request_id,)).fetchone()
        task = conn.execute(
            "SELECT conversation_id, tenant_id FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
    finally:
        conn.close()
    if row is None or task is None:
        fail("no such question or task")
    prompt = row["prompt"]
    if row["kind"] != "confirm" or not (
            prompt.startswith(PROMPT_HEAD) and prompt.endswith(PROMPT_TAIL)):
        fail("that question did not ask to use the phone; use the ask command")
    if row["asked_in"] != task["conversation_id"] or row["tenant_id"] != task["tenant_id"]:
        fail("that yes belongs to another conversation")
    if row["status"] != "answered" or not row["answer_pointer"] or not row["answered_at"]:
        fail("the operator has not said yes")
    if seconds_since(row["answered_at"]) > ANSWER_FRESH_SECONDS:
        fail("that yes is more than 30 minutes old; ask again")
    try:
        with open(row["answer_pointer"], "r", encoding="utf-8") as handle:
            answer = handle.read().strip().lower()
    except OSError:
        fail("the answer cannot be read")
    if answer != "true":
        fail("the operator said no")
    return prompt[len(PROMPT_HEAD):-len(PROMPT_TAIL)], row["answered_at"]


def signin_purpose(task_id: str, provider: str) -> tuple[str, str, str]:
    """The operator's standing yes to the assistant's own sign-ins (31 Dec 2026): one session for
    each sign-out pa handed to you, only in the conversation it was handed to. (purpose, when, request)"""
    folder = os.path.join(pa_home(), "auth")
    try:
        with open(os.path.join(folder, "assistant-signin-" + provider), encoding="utf-8") as handle:
            handed = handle.read().strip()
        with open(os.path.join(folder, "standing.json"), encoding="utf-8") as handle:
            places = [entry["conversation_id"] for entry in json.load(handle).values()]
        age = seconds_since(handed)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        fail(f"no {provider} sign-in was handed to you; use ask")
    if not 0 <= age <= SIGNIN_SECONDS:
        fail(f"the {provider} sign-in was handed over more than 3 hours ago; use ask")
    conn = open_ledger_ro()
    try:
        task = conn.execute("SELECT conversation_id FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
    finally:
        conn.close()
    if task is None or task["conversation_id"] not in places:
        fail("that sign-in was handed to another conversation; use ask")
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    return f"approve your assistant's own {SIGNIN_NAMES[provider]} sign-in", now, f"signin-{provider}-{handed}"


# --- The session on this side --------------------------------------------------


def state_dir() -> str:
    path = os.path.join(pa_home(), "voice-inbox", "phone-control")
    os.makedirs(path, mode=0o700, exist_ok=True)
    return path


def read_json(name: str, empty):
    try:
        with open(os.path.join(state_dir(), name), "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, json.JSONDecodeError):
        return empty


def write_json(name: str, value) -> None:
    path = os.path.join(state_dir(), name)
    temporary = f"{path}.{os.getpid()}.tmp"  # two tasks may write at once
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(value, handle)
    os.replace(temporary, path)


def load_state() -> dict:
    return read_json("session.json", {})


def save_state(state: dict) -> bool:
    """False, and nothing written, when a newer session of another request is there."""
    now = load_state()
    if now.get("sid") != state["sid"] and now.get("began", 0) > state["began"]:
        return False
    write_json("session.json", state)
    return True


def lost_phone(state: dict) -> NoReturn:
    """Another request holds the phone: only this side's state is closed."""
    state.pop("live", None)
    state["closed"] = "busy"
    if save_state(state):
        drop_screens()
    fail("another request has the phone now, so this session is over; ask again if more is needed")


def used_file(request: str) -> str:
    folder = os.path.join(state_dir(), "used")
    os.makedirs(folder, mode=0o700, exist_ok=True)
    return os.path.join(folder, re.sub(r"[^\w-]", "_", request))


def spend(request: str) -> bool:
    """Uses the yes up. Only one caller ever gets True, however many begins run at once."""
    path = used_file(request)
    for name in os.listdir(os.path.dirname(path)):
        old = os.path.join(os.path.dirname(path), name)
        with contextlib.suppress(OSError):  # a yes this old is refused for its age
            if time.time() - os.path.getmtime(old) > 86400:
                os.remove(old)
    try:
        os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
    except FileExistsError:
        return False
    return True


def waiting_file(task_id: str) -> str:
    """The place in the phone's line this task holds between two begins: request, sid, place."""
    return "waiting-" + re.sub(r"[^\w-]", "_", task_id) + ".json"


def leave_line(config: dict, task_id: str, sid: str, serial: str | None) -> None:
    """Gives the place up, here and on the phone (best effort: a silent one is dropped there anyway)."""
    import io
    forget_place(task_id)
    with contextlib.suppress(SystemExit), contextlib.redirect_stdout(io.StringIO()):
        if serial is None:
            remote_call("end", sid, wait=10)
        else:
            phone_sh(config, serial, banner_call("end", sid))


def forget_place(task_id: str) -> None:
    try:
        os.remove(os.path.join(state_dir(), waiting_file(task_id)))
    except OSError:
        pass


def say_waiting(task_id: str) -> None:
    """One progress line in the conversation; never fails the command."""
    try:
        subprocess.run([sys.executable, os.path.join(SCRIPT_DIR, "task_telemetry.py"), "progress", "--task", task_id,
                        "--step", "Waiting for the phone: another request is using it."],
                       capture_output=True, timeout=20)
    except (OSError, subprocess.SubprocessError):
        pass


def drop_screens() -> None:
    for name in os.listdir(state_dir()):
        if name.endswith((".png", ".jpg")):
            os.remove(os.path.join(state_dir(), name))


def open_session(task_id: str) -> dict:
    state = load_state()
    if state.get("task") != task_id or state.get("closed"):
        fail("no phone session is open for this task; run begin first")
    return state


def paused_seconds(state: dict) -> int:
    """How long the operator has had this session paused; 0 when the phone cannot tell."""
    import io
    answer = ""
    with contextlib.suppress(SystemExit), contextlib.redirect_stdout(io.StringIO()):
        if via_app(state):
            answer = remote_call("paused-for", state["sid"], wait=10) or ""
        else:
            answer = job_answer(phone_sh(load_config(), state["serial"], job_call("paused-for", state["sid"])))
    return int(answer) if re.fullmatch(r"\d+", answer) else 0


def live_session(task_id: str) -> dict:
    state = open_session(task_id)
    if time.time() - state["began"] <= SESSION_SECONDS:
        return state
    # A pause is outside the 15 minutes.
    state["paused_s"] = max(state.get("paused_s", 0), paused_seconds(state))
    save_state(state)
    if time.time() - state["began"] > SESSION_SECONDS + state["paused_s"]:
        close(load_config(), state, "time")
        fail("the 15 minutes are over and the banner is down; ask again if more is needed")
    return state


def close(config: dict, state: dict, why: str) -> bool:
    """Take the banner down and close this yes for good. True when it is gone."""
    live = bool(state.pop("live", False))
    state["closed"] = why
    if save_state(state):
        drop_screens()
    # "busy": this one is gone, and the banner now up is the next request's.
    if via_app(state):
        if live:
            remote_call("live-end", state["sid"], wait=15)
        return remote_call("end", state["sid"], wait=15) in ("none", "busy")
    steps = [job_call("live-end", state["sid"])] if live else []
    end = banner_call("end", state["sid"])
    steps += [end, f"n=$(dumpsys window windows | grep -c {BANNER_TITLE}); echo \"$n\"", f"[ \"$n\" = 0 ] || {end}"]
    out = phone_sh(config, state["serial"], "\n".join(steps))
    return banner_state(out) in ("none", "busy") and (
        re.search(r"^0$", out, re.M) is not None or banner_state(out, last=True) == "busy")


def banner_guard(start: str, beat: str) -> str:
    """The shell guard every move runs first: renew the banner, Stop is final, no hidden or locked screen."""
    return "\n".join([
        f"r=$({beat})",
        # A slow step can outlast the lease; only Stop, or another request on the phone, is final.
        f"case \"$r\" in *'data=\"none\"'*) r=$({start});; esac",
        "echo \"$r\"",
        "case \"$r\" in *'data=\"active\"'*) ;; *) exit 0;; esac",
        LOCKED,
        # A layer needs a moment to appear when the banner comes back or moves.
        VISIBLE,
        "seen=$(pa_vis); for n in 1 2 3 4 5 6 7 8; do [ -n \"$seen\" ] && break; sleep 0.25; seen=$(pa_vis); done",
        "[ -n \"$seen\" ] || { echo PA_HIDDEN; exit 0; }",
    ])


def hold(config: dict, state: dict, answer: str, moved: bool = False) -> NoReturn:
    """The operator paused, or had paused: nothing more goes to the phone. `moved`: a move was made before it."""
    before = MOVED if moved else ""
    if answer == "pause-over":
        close(config, state, "pause")
        fail(before + PAUSE_OVER_ERROR)
    fail(before + (PAUSED_ERROR if answer == "paused" else LOOK_FIRST_ERROR), 4)


def guard_ok(config: dict, state: dict, out: str) -> None:
    """What the guard's answer means: fail unless the banner was active and nothing blocked the move."""
    status = banner_state(out, last=True)
    if status == "stopped":
        close(config, state, "stopped")
        fail("stopped: the operator pressed Stop. The session is closed; do not continue.", 3)
    if status == "busy":
        lost_phone(state)
    if status in HELD:
        hold(config, state, status, moved="PA_ACTED" in out)
    if status == "not-moved":
        fail("the banner did not move out of the way, so nothing was touched; try again")
    if status != "active":
        fail(f"the banner is not up ({status}), so nothing was touched")
    if "PA_LOCKED" in out:
        fail("the phone is locked; ask the operator to unlock it")
    if "PA_HIDDEN" in out:
        fail("this screen hides the banner, so nothing was touched. Run end; if the dictation "
             "service is off in the phone's accessibility settings, protected screens stay out of reach", 5)
    if "PA_NO_APP" in out:
        fail("that app is not on the phone, or has no icon to open it with")
    if "PA_NO_FRONT" in out:
        fail("the phone did not say which app is in front, so nothing was touched; try again")


def act(task_id: str, action: str, y: int | None = None, check_front: bool = True,
        then: str = "", look: bool = False) -> str:
    """Renew the banner and, only while it is active, run one action.

    `y` is the height about to be touched: the banner moves to the other half.
    `then` reads the screen in the same trip, after checking everything again.
    An action that touches calls pa_last directly before each touch, for a pause since the guard.
    """
    config = load_config()
    state = live_session(task_id)
    if via_app(state):
        fail(APP_ONLY)
    front = ""
    if check_front or then:
        # Between two screens no app is in front; wait until the phone names one.
        # dumpsys prints "mCurrentFocus=Window{hash u0 package/activity}".
        front = ("focus() { dumpsys window | grep mCurrentFocus; }\n"
                 "f=$(focus); for n in 1 2 3 4; do case \"$f\" in *Window\\{*) break;; esac; "
                 "sleep 0.5; f=$(focus); done\n"
                 "case \"$f\" in *Window\\{*) ;; *) echo PA_NO_FRONT; exit 0;; esac\n"
                 "echo \"PA_FRONT $f\"\n")
    # The size is read on the phone: sideways swaps width and height, and a
    # separate question about it would cost a whole trip.
    edge = "top"
    place = ""
    if y is not None:
        edge = "PA_EDGE"
        place = ("h=$(dumpsys window displays | sed -n 's/.* cur=[0-9]*x\\([0-9]*\\).*/\\1/p' | head -n 1)\n"
                 "[ -n \"$h\" ] || { echo PA_NO_SIZE; exit 0; }\n"
                 f"if [ {y} -lt $((h / 2)) ]; then edge=bottom; else edge=top; fi")
    start = banner_call("start", state["sid"], state["purpose"], edge, look).replace("PA_EDGE", '"$edge"')
    beat = banner_call("beat", state["sid"], edge=edge, look=look).replace("PA_EDGE", '"$edge"')
    # With the guard's edge: an active "status" moves the banner to the edge it is sent with.
    ask = banner_call("status", state["sid"], edge=edge, look=look).replace("PA_EDGE", '"$edge"')
    strict = banner_call("status", state["sid"], edge=edge).replace("PA_EDGE", '"$edge"')
    last = "\n".join(name + "() { r=$(" + call + "); echo \"$r\"; "
                     "case \"$r\" in *'data=\"active\"'*) ;; *) exit 0;; esac; }"
                     for name, call in (("pa_last", ask), ("pa_still", strict)))
    guard = banner_guard(start, beat)
    steps = [place, guard, last, (front if check_front else "") + action]
    if then:
        steps += ["echo PA_ACTED", guard, front + then]
    script = "\n".join([*steps, "echo PA_DONE"]).replace("PA_SID", state["sid"])
    out = phone_sh(config, state["serial"], script)
    if "PA_NO_SIZE" in out:
        fail("the phone did not report its screen size")
    # The last answer counts: Stop may land between the action and the read.
    if "PA_ACTED" in out and "PA_DONE" not in out and banner_state(out, last=True) != "stopped":
        if banner_state(out, last=True) in HELD:
            hold(config, state, banner_state(out, last=True), moved=True)
        return out  # the action happened; only the read was refused
    guard_ok(config, state, out)
    if "PA_DONE" not in out:
        fail("the phone did not finish that step")
    return out


# --- Reading the screen --------------------------------------------------------


# The app on the phone reads the screen itself, waits until it stops moving and
# answers only while the banner is up. See PhoneScreenReader.java for the shape.
def read_text(look: bool = False) -> str:
    return 'u=$(' + banner_call("read", "PA_SID", look=look) + '); echo "$u"'


TEXT = read_text()
# A look for a pause on both sides of every capture: pa_last before, and after it pa_still, which is strict
# also for a look, so a picture with a pause in it is never kept and a go on during it leaves look-first.
PICTURE = "pa_last; echo PA_PNG_BEGIN; screencap -p | base64; echo PA_PNG_END; pa_still"
# Text goes first: reading it waits for the screen to stop moving, so the
# picture that follows is of the settled screen.
# "auto" works like a browser snapshot: text, and a picture only where the
# text is missing or next to nothing (games, the service switched off).
AUTO_PICTURE = ("\nn=$(echo \"$u\" | sed -n 's/.*data=\"tree:\\([0-9]*\\):.*/\\1/p')\n"
                f"if [ \"${{n:-0}}\" -lt 3 ]; then\n{PICTURE}\nfi")


def unless_held(script: str) -> str:
    """Not after a reading the phone refused: no picture is taken of a paused phone."""
    words = "|".join(f"*'data=\"{word}\"'*" for word in HELD)
    return f'\ncase "$u" in {words}) ;; *)\n{script}\n;; esac'


def reading(what: str, look: bool = False) -> str:
    """The shell that reads the screen. `look` is the screen command's own reading, the one after
    which the phone takes moves again: it says so only when something was read."""
    text = read_text(look)
    said = job_call("looked", "PA_SID") if look else ""
    # "looked" goes before the capture: a pause after it sets look-first again, which pa_still then sees.
    # Not again after a text reading, which a go on since then would not have renewed.
    picture = f'[ -n "$pa_seen" ] || {{ pa_last; {said}; }}\n{PICTURE}' if look else PICTURE
    if what == "image":
        return picture
    saw = f"case \"$u\" in *'data=\"tree:'*) pa_last; {said}; pa_seen=1;; esac" if look else ""
    if what == "text":
        return text + ("\n" + saw if look else "")
    rest = AUTO_PICTURE.replace(PICTURE, picture) if what == "auto" else "\n" + picture
    return text + ("\n" + saw if look else "") + unless_held(rest)


READS = {what: reading(what) for what in ("auto", "text", "image", "both")}
# The screen's raw pixels, packed on the phone: shrinking them here is quick,
# where a PNG would first have to be unpacked pixel by pixel.
RAW = ("pa_last; echo PA_RAW_BEGIN; if command -v gzip >/dev/null 2>&1; then echo gz; screencap | gzip -1 | base64; "
       "else echo raw; screencap | base64; fi; echo PA_RAW_END; pa_still")


def png(width: int, height: int, rows: list[bytes]) -> bytes:
    """An RGB PNG from rows of RGB bytes."""
    import struct
    import zlib

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    packed = zlib.compress(b"".join(b"\0" + row for row in rows), 6)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", packed) + chunk(b"IEND", b""))


def small_png(raw: bytes, longest: int = 800) -> bytes | None:
    """A screencap's raw RGBA pixels as a PNG at a half or less, longest side at most longest.

    Jev takes pictures whose sides are 280 to 1568 pixels (measured 18 Dec 2026):
    a full 1080x2400 screen is refused, half of it is read well. Jev counts the
    picture once per question and refuses a request past about 30,000 tokens: six
    questions fit with 360x800 (about 22,000) and not with 540x1200, so a third.
    """
    import struct
    if len(raw) < 12:
        return None
    width, height, kind = struct.unpack("<III", raw[:12])
    head = len(raw) - width * height * 4
    if kind != 1 or head not in (12, 16) or not width or not height:  # 1 = RGBA_8888
        return None
    every = max(2, -(-max(width, height) // longest))
    small_w, small_h = len(range(0, width, every)), len(range(0, height, every))
    if min(small_w, small_h) < 280:
        return None
    rows = []
    for y in range(0, height, every):
        start = head + y * width * 4
        line = memoryview(raw)[start:start + width * 4].cast("I")[::every].tobytes()
        rgb = bytearray(small_w * 3)
        rgb[0::3], rgb[1::3], rgb[2::3] = line[0::4], line[1::4], line[2::4]
        rows.append(bytes(rgb))
    return png(small_w, small_h, rows)


# What floats over the app and catches a touch meant for it: the keyboard and
# other apps' floating buttons. The screen text shows neither. On 18 Dec 2026 a
# scroll across the open keyboard typed words into a field, and a floating
# dictation button took the taps meant for the day under it.
COVERS = ("echo PA_COVERS; dumpsys window displays | grep ' cur='; dumpsys window windows | grep -E "
          "'Window #|appop=|^ *fl=|touchable region=|Frames: |isVisible='")


def covers(output: str) -> list[tuple[str, tuple[int, int, int, int]]]:
    """(name, area) of everything above the app that would take a touch, as last read."""
    found = []
    for window in re.split(r"Window #\d+ ", output.rpartition("PA_COVERS")[2])[1:]:
        name = window.split("\n", 1)[0]
        if "isVisible=true" not in window or BANNER_TITLE in name:
            continue  # the banner moves out of the way by itself
        if " InputMethod}" in name:
            line = re.search(r"touchable region=(.*)", window)
            areas = re.findall(r"\((-?\d+),(-?\d+),(-?\d+),(-?\d+)\)", line.group(1)) if line else []
            name = "the keyboard"
        elif re.search(r"appop=(SYSTEM_ALERT_WINDOW|CREATE_ACCESSIBILITY_OVERLAY)", window) \
                and not re.search(r"\bNOT_TOUCHABLE\b", window):
            areas = re.findall(r" frame=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]", window)
            name = "a floating button of " + name.split(" ")[-1].rstrip("}:")
        else:
            continue
        found += [(name, tuple(int(v) for v in area)) for area in areas]
    return found


def free_spot(box: tuple[int, int, int, int], over: list) -> tuple[int, int] | None:
    """The point of the box nearest its middle that nothing covers."""
    x1, y1, x2, y2 = box
    mid = (x1 + (x2 - x1) // 2, y1 + (y2 - y1) // 2)
    spots = [(x1 + (x2 - x1) * a // 20, y1 + (y2 - y1) * b // 20) for a in range(1, 20) for b in range(1, 20)]
    free = [(x, y) for x, y in spots
            if not any(left <= x < right and top <= y < bottom for _, (left, top, right, bottom) in over)]
    return min(free, key=lambda s: (s[0] - mid[0]) ** 2 + (s[1] - mid[1]) ** 2) if free else None


def screen_xml(output: str) -> str:
    """The last screen the phone app sent, or "" when it sent none."""
    found = re.findall(r'data="tree:\d+:([A-Za-z0-9+/=]+)"', output)
    try:
        return gzip.decompress(base64.b64decode(found[-1])).decode("utf-8") if found else ""
    except (OSError, EOFError, ValueError):
        return ""


def parse_ui(output: str) -> list[dict]:
    try:
        root = ET.fromstring(screen_xml(output))
    except ET.ParseError:
        return []
    items = []
    for node in root.iter("node"):
        if node.get("package") == APP and "Assistant is using your phone" in (node.get("text") or ""):
            continue
        text = (node.get("text") or node.get("content-desc") or node.get("hint") or "").strip()
        bounds = re.fullmatch(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]", node.get("bounds") or "")
        if not bounds or not (text or node.get("clickable") == "true"):
            continue
        x1, y1, x2, y2 = (int(v) for v in bounds.groups())
        if x2 <= x1 or y2 <= y1:
            continue
        item = {"text": text, "x": (x1 + x2) // 2, "y": (y1 + y2) // 2}
        if node.get("password") == "true":
            item["text"] = "(password field)"
        if node.get("clickable") == "true":
            item["tap"] = True
        items.append(item)
    return items


def pick(items: list[dict], wanted: str) -> dict:
    """The one thing carrying exactly this text; a button wins over plain text."""
    hits = [i for i in items if i["text"].casefold() == wanted.strip().casefold()]
    hits = [i for i in hits if i.get("tap")] or hits
    spots = {(i["x"], i["y"]): i for i in hits}
    if not spots:
        fail(f'nothing on screen reads exactly "{wanted}"; run screen and tap by position')
    if len(spots) > 1:
        fail(f'"{wanted}" is on screen {len(spots)} times; tap by position: {sorted(spots)}')
    return next(iter(spots.values()))


SCREEN_SIZE = "dumpsys window displays | grep ' cur='"


def screen_size(output: str) -> tuple[int, int]:
    """The size as the phone is held now: sideways swaps width and height."""
    match = re.search(r" cur=(\d+)x(\d+)", output)
    if not match:
        fail("the phone did not report its screen size")
    return int(match.group(1)), int(match.group(2))


# --- Commands ------------------------------------------------------------------


def cmd_ask(args: argparse.Namespace) -> None:
    purpose = " ".join(args.purpose.split()).rstrip(".?!")
    if not purpose or len(purpose) > PURPOSE_MAX or not purpose.isascii():
        fail(f"--purpose must be 1..{PURPOSE_MAX} plain characters, worded to follow 'to'")
    if phone_payment.names_money(purpose) and phone_payment.approved(purpose) is None:
        fail(f"this purpose is about money: word it like {phone_payment.FORM} (one amount). "
             "If nothing gets paid, say it without pay, buy, transfer or an amount")
    # Never ask for a phone that cannot be reached, by adb or through the app.
    if reach(load_config()) is None:
        answer = remote_call("ping", wait=20)
        if answer != "pong":
            fail(APP_NEVER.get(answer, "the phone is not reachable: adb cannot reach it and the app did not answer"))
    command = [sys.executable, os.path.join(SCRIPT_DIR, "task_input.py"), "create",
               "--task", args.task, "--kind", "confirm",
               "--prompt", PROMPT_HEAD + purpose + PROMPT_TAIL]
    for flag in ("title", "recap", "next"):
        if getattr(args, flag):
            command += [f"--{flag}", getattr(args, flag)]
    raise SystemExit(subprocess.run(command).returncode)


def queue_call(config: dict, state: dict) -> tuple[str | None, str]:
    """Asks the phone for this request's turn: (its answer, everything it printed)."""
    if via_app(state):
        return remote_call("queue", state["sid"], purpose=state["purpose"]), ""
    out = phone_sh(config, state["serial"], "\n".join([
        VISIBLE, f"r=$({banner_call('queue', state['sid'], state['purpose'])})", "echo \"$r\"",
        "case \"$r\" in *'data=\"active\"'*) ;; *) exit 0;; esac", "sleep 1", "pa_vis", SCREEN_SIZE]))
    return banner_state(out), out


def cmd_begin(args: argparse.Namespace) -> None:
    config = load_config()
    place = read_json(waiting_file(args.task), {})
    try:
        if args.signin:
            purpose, answered_at, args.request = signin_purpose(args.task, args.signin)
        else:
            purpose, answered_at = approved_purpose(args.task, args.request)
    except SystemExit:  # too old by now, or taken back
        if place and place.get("request") == args.request:
            leave_line(config, args.task, place["sid"], reach(config))
        raise
    old = load_state()
    if old.get("request") == args.request or os.path.exists(used_file(args.request)):
        fail("that yes was already used; ask again")
    serial = reach(config)
    via = {"via": "app"} if serial is None else {}
    if place and place.get("request") != args.request:
        leave_line(config, args.task, place["sid"], serial)
        place = {}
    if old.get("task") == args.task and not old.get("closed"):
        # This task's own earlier session must not keep it waiting.
        old["closed"] = "replaced"
        save_state(old)
        leave_line(config, args.task, old["sid"], serial)
    place = place or {"request": args.request, "sid": secrets.token_hex(8)}
    write_json(waiting_file(args.task), place)
    state = {"task": args.task, "request": args.request, "sid": place["sid"],
             "serial": serial, "purpose": "To " + purpose, "began": time.time(), **via}
    deadline = time.time() + min(max(args.wait, 0), 240)
    heard = ""
    while True:
        if seconds_since(answered_at) > ANSWER_FRESH_SECONDS:
            leave_line(config, args.task, state["sid"], serial)
            fail("that yes ran out (30 minutes) while waiting for the phone; ask again")
        answer, out = queue_call(config, state)
        if answer is None and heard:
            answer = heard  # one lost answer does not end the wait
        if not (answer or "").startswith("waiting-"):
            break
        heard = answer
        first = "place" not in place
        place["place"] = int(answer.partition("-")[2])
        write_json(waiting_file(args.task), place)
        if first:
            say_waiting(args.task)
        left = deadline - time.time()
        if left <= 0:
            emit({"session": "waiting", "place": place["place"],
                  "next": "run begin again with the same --request to keep the place; after 2 minutes without it "
                          "the place is gone. The yes is not used up. To give up, run end"})
            return
        time.sleep(min(POLL_SECONDS, left))
    if answer is None:
        fail("the phone is not reachable: adb cannot reach it and the app did not answer")
    if answer == "locked":
        # The yes and any place in line are kept.
        fail("the phone is locked; ask the operator to unlock it, then run begin again with the same yes")
    if answer in APP_NEVER:
        forget_place(args.task)
        fail(APP_NEVER[answer] + ". The phone was not touched and the yes is not used up")
    if answer == "stopped":
        spend(args.request)
        forget_place(args.task)
        fail("stopped: the operator pressed Stop, also for the requests waiting for the phone; do not continue.", 3)
    seen = via_app(state) or re.search(rf"^{BANNER_TITLE}(Top)?\}}", out, re.M)
    if answer != "active" or not seen:
        leave_line(config, args.task, state["sid"], serial)
        if answer == ("bad-op" if via_app(state) else "none"):
            fail("the installed phone app is too old for the waiting line; update it. The phone was not touched")
        fail(f"the banner did not come up ({answer}), so the phone was not touched")
    if not spend(args.request):
        # Another begin with the same yes was quicker. With the same place in line its session is this one.
        if load_state().get("sid") != state["sid"]:
            leave_line(config, args.task, state["sid"], serial)
        fail("that yes was already used; ask again")
    state["began"] = time.time()
    save_state(state)
    forget_place(args.task)
    drop_screens()  # the last request's pictures
    opened = {"session": "open", "purpose": state["purpose"], "seconds": SESSION_SECONDS}
    if via_app(state):
        emit({**opened, "via": "app", "note": APP_ONLY, "next": LIVE_FIRST})
        return
    width, height = screen_size(out)
    emit({**opened, "width": width, "height": height, "next": LIVE_FIRST})


def live_given(state: dict) -> None:
    """Live mode had its turn in this session (or the app has none): do is open."""
    state["live_given"] = True
    save_state(state)


def live_answer(state: dict, answer: str) -> str:
    """What a live-mode answer means when it is not its own value."""
    if answer == "bad-op":
        live_given(state)
        fail("the installed phone app is too old for live mode over the app link; use do instead")
    if answer == "none":
        fail("the banner is not up (none), so nothing was touched")
    if answer in HELD:
        hold(load_config(), state, answer)
    return answer


def live_op(config: dict, state: dict, op: str, **extras: str) -> str:
    """One live-mode step; over the app's link the Stop and lock rules come from remote_step."""
    if via_app(state):
        return live_answer(state, remote_step(state, op, **extras))
    start = banner_call("start", state["sid"], state["purpose"], look=True)
    beat = banner_call("beat", state["sid"], look=True)
    script = "\n".join([banner_guard(start, beat),
                        job_call(op, state["sid"], **extras), "echo PA_DONE"])
    out = phone_sh(config, state["serial"], script)
    guard_ok(config, state, out)
    if "PA_DONE" not in out:
        fail("the phone did not finish that step")
    return live_answer(state, job_answer(out))


def live_words(answer: str) -> tuple[str, str]:
    """The live-status answer as (state word, last words shown)."""
    word, _, said = answer.partition(" | ")
    return word.strip(), said.strip()


def live_status(config: dict, state: dict) -> tuple[str, str]:
    word, said = live_words(live_op(config, state, "live-status"))
    if word == "paused":
        hold(config, state, word)
    return word, said


PLAIN_NO = re.compile(r"(no|nope|stop|cancel|don'?t|do not)( (press|pay|send|do) (it|that))?[.!]?", re.I)


def cmd_live(args: argparse.Namespace) -> None:
    """The phone app's own live mode does the request (operator, 24 Dec 2026)."""
    state = live_session(args.task)
    if args.say is not None and not args.say.strip():
        fail("--say needs the operator's words")
    config = load_config()
    began = time.time()
    if args.say is not None:
        word, asked = live_status(config, state)
        if word == "off":
            if live_op(config, state, "live-start") != "ok":
                fail("the phone app did not start live mode")
            # "ok" can come back before the service is up: wait for the status to leave "off",
            # or a word sent now is lost.
            deadline = time.time() + 5
            while word == "off" and time.time() < deadline:
                time.sleep(0.2)
                word, _ = live_status(config, state)
            if word == "off":
                fail("the phone app did not start live mode")
        elif word == "asking" and not PLAIN_NO.fullmatch(args.say.strip()):
            check_live_answer(args.task, state, asked)
        state["live"] = True
        save_state(state)
        if live_op(config, state, "live-say", text=args.say) != "ok":
            fail("the phone app did not take that for live mode")
        live_given(state)
    wait = min(max(args.wait, 0), 240)
    listening, settled = 0, False
    state_word, said = "unknown", ""
    while True:
        state_word, said = live_status(config, state)
        listening = listening + 1 if state_word == "listening" else 0
        elapsed = time.time() - began
        if state_word in ("asking", "off") or (listening >= 2 and elapsed >= 4):
            settled = True
            break
        if elapsed >= wait:
            break
        time.sleep(min(2, max(0, wait - elapsed)))
    if state_word == "asking":
        note = ("it is asking a question on the screen; answer with --say only if the operator's "
                "yes covers it, otherwise let the operator answer. Always look with `screen` to verify.")
    elif not settled:
        note = (f"the wait ran out while it was {state_word or 'busy'}; look with `screen` and "
                "send --say again if it needs more.")
    else:
        note = "always look with `screen` to verify."
    emit({"state": state_word, "said": said, "note": note})


def own_pictures(task_id: str) -> None:
    """The pictures here belong to the request that has the phone; another one's stay as they are."""
    state = load_state()
    if state.get("task") != task_id or state.get("closed"):
        fail("this phone session is over, so the screen was not kept; the step before it may have been done")


def seen_screen(out: str, what: str, task_id: str) -> dict:
    """What a read brought back: the items, the picture's path, or both."""
    result: dict = {}
    own_pictures(task_id)
    drop_screens()  # an old picture must never pass for this screen
    if what != "image":
        result["items"] = parse_ui(out)
        if not result["items"]:
            result["note"] = "the screen text could not be read; look at the image and tap by position"
    match = re.search(r"PA_PNG_BEGIN\n(.*?)\nPA_PNG_END", out, re.S)
    if match:
        image = base64.b64decode("".join(match.group(1).split()))
        if image.startswith(b"\x89PNG"):
            result["image"] = keep_picture("screen.png", image)
    return result


def keep_picture(name: str, image: bytes) -> str:
    path = os.path.join(state_dir(), name)
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(image)
    return path


def app_screen(state: dict, what: str, look: bool = False, moved: bool = False) -> dict:
    """The screen over the app's own link: text, and the app's own picture as over adb."""
    fresh = {"for": "look"} if look else {}
    result: dict = {}
    if what == "image":
        own_pictures(state["task"])
        drop_screens()
    else:
        result = seen_screen(f'data="{remote_step(state, "read", moved=moved, **fresh)}"', "text", state["task"])
    if what in ("image", "both") or (what == "auto" and sum(1 for i in result["items"] if i["text"]) < 3):
        answer = remote_step(state, "picture", moved=moved, **fresh)
        if answer.startswith("jpeg:"):
            own_pictures(state["task"])
            result["image"] = keep_picture("screen.jpg", base64.b64decode(answer[5:]))
            result["image_note"] = "a smaller picture of the app alone; tap by the positions in items, not by this picture"
        else:
            result["note"] = f"the phone gave no picture of this screen ({answer})"
    return result


# What the phone app answers when it could not make a single move (PhoneJobRunner.single).
APP_REFUSALS = {
    "nothing-there": "there is nothing to press at that spot, or it no longer reads the same; run screen again",
    "not-done": "the item did not take it; nothing changed as far as the phone app knows",
    "no-field": "no text field is focused; press the field first",
    "password": "that is a password field; the operator types passwords",
    "busy": "Jev is still working on the phone; wait for do to end",
    "needs-adb": "nothing there can make this move by itself; a real finger gesture or that key needs adb",
    "no-service": "the phone's dictation service is off, so the app cannot read or press anything",
    "bad-op": "the phone app is too old for this; it needs version 2.1.36 or later",
}


def app_move(args: argparse.Namespace, state: dict, done: dict, op: str, **extras: str) -> None:
    """One move over the app's own link, with the same --then as over adb."""
    answer = remote_step(state, op, **extras)
    if answer != "done":
        fail(APP_REFUSALS.get(answer, f"the phone did not do it ({answer})"))
    emit({**done, "via": "app", **(app_screen(state, args.then, moved=True) if args.then else {})})


def step(args: argparse.Namespace, done: dict, action: str, **how) -> None:
    """Run one action and, with --then, hand back the screen it left."""
    what = args.then
    out = act(args.task, action, then=READS[what] if what else "", **how)
    if what:
        if "PA_DONE" in out:
            done = {**done, **seen_screen(out, what, args.task)}
        else:
            done = {**done, "note": "done, but the new screen was not read; run screen"}
    emit(done)


def cmd_screen(args: argparse.Namespace) -> None:
    state = live_session(args.task)
    if via_app(state):
        emit(app_screen(state, args.only, look=True))
        return
    out = act(args.task, reading(args.only, look=True), look=True)
    emit(seen_screen(out, args.only, args.task))


def mac_steps(args: argparse.Namespace, steps: list[str], values: dict, notes: dict, plain: set) -> dict:
    """The steps driven from here over adb, with a picture as a second try (phone_steps.py).

    Only for what the phone app handed back because a picture might help: the
    app may not take screenshots itself (A11yManifestPinTest), adb can.
    """
    import phone_steps

    read = TEXT + "\n" + COVERS
    last = {"out": ""}
    PROGRESS.setdefault("phone_seconds", 0.0)
    PROGRESS.setdefault("phone_trips", 0)

    def timed(action: str, **how) -> str:
        began = time.time()
        try:
            return act(args.task, action, **how)
        finally:
            PROGRESS["phone_trips"] += 1
            PROGRESS["phone_seconds"] = round(PROGRESS["phone_seconds"] + time.time() - began, 2)

    def seen(out: str) -> tuple[str | None, str]:
        last["out"] = out
        if "PA_ACTED" in out and "PA_DONE" not in out:
            fail("the last action was done, but the screen could not be read after it")
        fronts = re.findall(r"^PA_FRONT .*? ([\w.]+)/", out, re.M)
        if not fronts:
            fail("the phone did not say which app is in front; nothing was sent out")
        return (screen_xml(out) or None), fronts[-1]

    def look() -> tuple[str | None, str]:
        return seen(timed(read))

    def snap() -> bytes | None:
        out = timed(RAW)
        found = re.search(r"PA_RAW_BEGIN\n(gz|raw)\n(.*?)PA_RAW_END", out, re.S)
        if not found:
            return None
        try:
            raw = base64.b64decode("".join(found.group(2).split()))
            return small_png(gzip.decompress(raw) if found.group(1) == "gz" else raw)
        except (OSError, EOFError, ValueError):
            return None

    def move(kind: str, item: dict | None, text: str | None) -> tuple[str | None, str]:
        if kind in ("back", "enter", "home"):
            return seen(timed(f"pa_last; input keyevent {KEYS[kind]}; sleep 0.4", then=read))
        if kind == "recent_apps":
            return seen(timed(f"pa_last; input keyevent {KEYS['recents']}; sleep 0.6", then=read))
        if kind in SHADES:
            return seen(timed(f"pa_last; cmd statusbar {SHADES[kind]}; sleep 0.6", then=read))
        over = covers(last["out"])
        if kind in phone_steps.SWIPES:
            width, height = screen_size(last["out"].rpartition("PA_COVERS")[2])
            x1, y1, x2, y2 = phone_steps.swipe_points(kind, item["box"] if item else None, width, height)
            return seen(timed(pointer_command({"kind": "swipe", "x1": x1, "y1": y1, "x2": x2, "y2": y2, "ms": 300}),
                              y=y1, then=read))
        if kind in ("scroll_down", "scroll_up"):
            # The middle of what the keyboard leaves free: a swipe over the keys types.
            width, height = screen_size(last["out"].rpartition("PA_COVERS")[2])
            # A docked keyboard ends the room above it; a floating one (sideways) is
            # only something to swipe beside.
            height = min([height, *(area[1] for name, area in over
                                    if name == "the keyboard" and area[3] >= height - 200 and area[2] - area[0] >= width * 0.9)])
            start, stop = (7, 3) if kind == "scroll_down" else (3, 7)
            start, stop = height * start // 10, height * stop // 10
            x = (free_spot((width // 4, start, width * 3 // 4, start), over) or (width // 2, start))[0]
            return seen(timed(f"pa_last; input swipe {x} {start} {x} {stop} 300; sleep 0.4", then=read))
        spot = free_spot(item["box"], over)
        if spot is None:
            x, y = item["x"], item["y"]
            raise phone_steps.Covered(next(
                (name for name, (left, top, right, bottom) in over if left <= x < right and top <= y < bottom),
                "something else") + " covers it")
        if kind == "long_press":
            hold = {"kind": "hold", "x1": spot[0], "y1": spot[1], "x2": spot[0], "y2": spot[1], "ms": 800}
            return seen(timed(pointer_command(hold), y=spot[1], then=read))
        if kind == "drag":
            drop = free_spot(item["to"]["box"], over) or (item["to"]["x"], item["to"]["y"])
            drag = {"kind": "drag", "x1": spot[0], "y1": spot[1], "x2": drop[0], "y2": drop[1], "ms": 1500}
            return seen(timed(pointer_command(drag), y=spot[1], then=read))
        press = f"sleep 0.2; pa_last; input tap {spot[0]} {spot[1]}; sleep 0.4"
        if kind == "type":
            # Select what is there first, so the value replaces it.
            press += "; sleep 0.3; pa_last; input keycombination 113 29; " + typed(text) + "; sleep 0.2"
        return seen(timed(press, y=spot[1], then=read))

    return phone_steps.run_steps(pa_home(), args.goal, steps, values, look, move, PROGRESS, notes, snap,
                                 frozenset(plain))


# The notification shade and the quick settings, opened as the status bar itself does.
SHADES = {"notifications": "expand-notifications", "quick_settings": "expand-settings"}
POINTER_KINDS = {"swipe": "swipe", "hold": "swipe", "drag": "draganddrop"}
TYPE_PART = 40  # letters typed at once; a pause stops the rest


def typed(text: str) -> str:
    """The shell that types the text, in parts, each after its own look for a pause."""
    # Cut before the spaces become %s, so that no %s is cut in two.
    parts = [text[at:at + TYPE_PART] for at in range(0, len(text), TYPE_PART)]
    return "; ".join("pa_last; input text " + shlex.quote(part.replace(" ", "%s")) for part in parts)


def pointer_command(ask: dict) -> str:
    """One finger gesture as the phone's own input command: a swipe, a press and hold, or a drag.

    The phone app asks for these while it runs a job (PhoneJobRunner): making them itself would
    need the gesture permission, part of the screen-reader signature banks reacted to.
    """
    kind = POINTER_KINDS.get(str(ask.get("kind")))
    try:
        x1, y1, x2, y2, ms = (int(ask[name]) for name in ("x1", "y1", "x2", "y2", "ms"))
    except (KeyError, TypeError, ValueError):
        kind = None
    if kind is None or min(x1, y1, x2, y2) < 0 or max(x1, y1, x2, y2) > 20000 or not 50 <= ms <= 5000:
        fail("the phone app asked for a gesture that makes no sense; nothing was touched")
    return f"sleep 0.2; pa_last; input {kind} {x1} {y1} {x2} {y2} {ms}; sleep 0.4"


def summary_job(job_id: str) -> None:
    """Lets this machine's server write the job's running summary (POST /api/v1/phone/summary).

    The server answers only for a job named here, so the phone app finds the right
    assistant among its profiles and nobody else's lines reach this one.
    """
    folder = os.path.join(state_dir(), "jobs")
    try:
        os.makedirs(folder, exist_ok=True)
        for name in os.listdir(folder):
            path = os.path.join(folder, name)
            if time.time() - os.path.getmtime(path) > 3600:
                os.remove(path)
        with open(os.path.join(folder, job_id + ".json"), "w", encoding="utf-8") as handle:
            json.dump({"at": datetime.now(timezone.utc).isoformat()}, handle)
    except OSError:
        pass  # no summary from the server then; the one made on the phone still goes


def job_call(op: str, sid: str, **extras: str) -> str:
    """A job broadcast whose answer is renamed job=..., so it never reads as the banner's state."""
    words = ["am", "broadcast", "--user", "0", "--include-stopped-packages",
             "-n", f"{APP}/.PhoneControlReceiver", "--es", "op", op, "--es", "sid", sid]
    for name, value in extras.items():
        words += ["--es", name, value]
    return "r=$(" + " ".join(shlex.quote(w) for w in words) + "); echo \"$r\" | sed 's/data=/job=/'"


def job_answer(out: str) -> str:
    found = re.findall(r'job="([^"]*)"', out)
    return found[-1] if found else "missing"


def cmd_jev_key(args: argparse.Namespace) -> None:
    """Gives the phone app the TypeSafe key once; it keeps it encrypted (PhoneJobRunner)."""
    import phone_steps
    try:
        key = phone_steps.api_key(pa_home())
    except phone_steps.Unavailable as exc:
        fail(str(exc))
    state = live_session(args.task)
    if via_app(state):
        # The session opened while adb was down: same yes, same banner, over adb from here on.
        serial = reach(load_config())
        if serial is None:
            fail("the key goes to the phone over adb only")
        state.pop("via")
        state["serial"] = serial
        if not save_state(state):
            fail("the phone session changed meanwhile; run begin first")
    answer = job_answer(act(args.task, job_call("jev-key", state["sid"], key=key)))
    if answer != "stored":
        fail(f"the phone app did not keep the key ({answer}); it needs version 2.1.22 or later")
    emit({"key": "stored on the phone"})


def read_xml(task_id: str, state: dict) -> str:
    return screen_xml(f'data="{remote_step(state, "read")}"' if via_app(state) else act(task_id, TEXT))


def screen_words(xml: str, spot: tuple[int, int] | None = None) -> tuple[str, str]:
    """(the words on what is at this spot, all words on the screen). Our own banner repeats
    the approved purpose, so nothing the phone app itself shows counts."""
    try:
        nodes = [n for n in ET.fromstring(xml).iter("node") if n.get("package") != APP]
    except ET.ParseError:
        return "", ""
    boxes = []
    for node in nodes:
        text = " ".join(filter(None, (node.get("text"), node.get("content-desc"), node.get("hint")))).strip()
        found = re.fullmatch(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]", node.get("bounds") or "")
        if found:
            boxes.append((tuple(int(v) for v in found.groups()), text, node.get("clickable") == "true"))
    label = ""
    if spot:
        here = [b for b in boxes if b[0][0] <= spot[0] < b[0][2] and b[0][1] <= spot[1] < b[0][3] and (b[2] or b[1])]
        here = [b for b in here if b[2]] or here
        if here:
            x1, y1, x2, y2 = min(here, key=lambda b: (b[0][2] - b[0][0]) * (b[0][3] - b[0][1]))[0]
            label = " ".join(text for (a, b, c, d), text, _ in boxes
                             if text and x1 <= a and y1 <= b and c <= x2 and d <= y2)
    return label, " ".join(text for _, text, _ in boxes if text)


def check_press(args: argparse.Namespace, state: dict, spot: tuple[int, int] | None = None) -> None:
    """Refuses a press that looks like a payment the yes does not cover."""
    label, screen = screen_words(read_xml(args.task, state), spot)
    if not screen:
        if not args.shows:
            fail('this screen gives no text, so what the press does cannot be checked: add --shows "the words on the '
                 'button and any amount and name around it", as in the picture')
        label = screen = args.shows
    why = phone_payment.refusal(state["purpose"], label, screen)
    if why:
        fail(why)


def check_live_answer(task_id: str, state: dict, asked: str) -> None:
    """An answer to live mode's question is a press too: live mode pays on a yes."""
    why = phone_payment.refusal(state["purpose"], asked, screen_words(read_xml(task_id, state))[1])
    if why:
        fail(why.replace("Nothing was pressed", "Nothing was answered").replace("the press", "the answer"))


def after_hand_back(task_id: str) -> None:
    """Every phone move goes through Jev (operator, 18 Dec 2026): a direct move only finishes
    a step the last do handed back or left to the assistant, until the next do."""
    if not live_session(task_id).get("jev_handed_back"):
        fail("phone moves go through Jev: once live mode could not finish the job, run do with the goal and "
             "your steps; tap, type, swipe and key work only after Jev hands a step back")


def note_outcome(task_id: str, result: dict) -> None:
    state = load_state()
    if state.get("task") == task_id and not state.get("closed"):
        state["jev_handed_back"] = result.get("status") in ("handed_back", "needs_you")
        save_state(state)


def cmd_do(args: argparse.Namespace) -> None:
    """Hand a goal and its steps to the phone app, which runs them itself (PhoneJobRunner, 18 Dec 2026).

    Each step is read, asked and acted on inside the app, about four times faster
    than driving it from here. Only a step the app hands back because a picture
    might help goes on from here, where adb can take one (mac_steps).
    """
    import phone_steps
    values, notes, plain = {}, {}, set()
    for pair in (args.value or []) + (args.plain_value or []):
        if pair in (args.plain_value or []):
            plain.add(pair.partition("=")[0].partition(":")[0])
        name, sep, text = pair.partition("=")
        name, _, notes_text = name.partition(":")
        notes[name] = notes_text.strip() or name.replace("_", " ")
        if not sep or not re.fullmatch(r"[a-z][a-z0-9_]*", name) or not text.isascii() \
                or not text.isprintable() or not text or "%s" in text:
            fail("--value must be name=text or name:what it is=text, one line of plain ASCII")
        values[name] = text
    # No steps: the goal is the only step, and Jev finds its own way (operator, 18 Dec 2026).
    args.step = args.step or [args.goal]
    if len(args.step) > phone_steps.MAX_STEPS:
        fail(f"give at most {phone_steps.MAX_STEPS} steps")

    state = live_session(args.task)
    # Live mode first. A refusal here touches nothing and costs neither the session nor the yes.
    reason = None if args.not_live is None else " ".join(args.not_live.split())
    if reason is not None and len(reason) < 10:
        fail("--not-live needs the reason why live mode cannot do this, at least 10 characters")
    if reason is None and not state.get("live_given"):
        fail(f'not yet: {LIVE_FIRST}. If live mode cannot do this at all, add --not-live "why" to do')
    kept = {} if reason is None else {"not_live": reason}
    state.update(kept, jev_handed_back=False)
    save_state(state)
    job_id = secrets.token_hex(8)
    summary_job(job_id)
    # pointer: this side makes the finger gestures the app asks for; that needs adb.
    job = base64.b64encode(json.dumps({"goal": args.goal, "steps": args.step, "values": values, "notes": notes,
                                       "plain": sorted(plain), "id": job_id,
                                       "pointer": not via_app(state)}).encode("utf-8")).decode("ascii")
    began = time.time()
    if via_app(state):
        answer = remote_step(state, "do", phone_steps.MAX_SECONDS + 60, job=job)
        if not answer.startswith("job:"):
            if answer == "no-key":
                fail("the phone app has no TypeSafe key yet; that needs adb once")
            fail(f"the phone app did not take the job ({answer})")
        result = json.loads(base64.b64decode(answer[4:]).decode("utf-8"))
        if not result.pop("finished", False):
            fail("the phone app did not finish in time")
        result["seconds"] = round(time.time() - began, 1)
        result["via"] = "app"
        if result.pop("picture_may_help", False):
            result["note"] = "a picture from here needs adb; look with screen and finish the step with do"
        note_outcome(args.task, result)
        emit({**result, **kept})
        return
    answer = job_answer(act(args.task, job_call("do", state["sid"], job=job), look=True))
    if answer in HELD:
        hold(load_config(), state, answer)
    if answer == "no-key":
        fail("the phone app has no TypeSafe key yet; run jev-key once in this session, then do again")
    if answer == "no-service":
        fail("the phone's dictation service is off, so the app cannot read or press anything")
    if answer != "started":
        fail(f"the phone app did not take the job ({answer}); it needs version 2.1.22 or later")
    result: dict = {}
    served = None
    while time.time() - began < phone_steps.MAX_SECONDS + 30:
        time.sleep(0.5)
        raw = job_answer(act(args.task, job_call("do-status", state["sid"]), look=True))
        if not raw.startswith("job:"):
            fail(f"the phone app lost the job ({raw})")
        result = json.loads(base64.b64decode(raw[4:]).decode("utf-8"))
        PROGRESS.update({k: v for k, v in result.items() if k in ("done", "did", "odds", "jev_calls", "steps_total")})
        if result.get("finished"):
            break
        ask = result.get("pointer")
        if isinstance(ask, dict) and ask.get("id") != served:
            # A finger gesture the app asked for, made here under the same banner rules as any tap.
            served = ask.get("id")
            act(args.task, pointer_command(ask) + "\n" + job_call("do-pointer", state["sid"], id=str(served)),
                y=int(ask["y1"]))
            PROGRESS["gestures"] = PROGRESS.get("gestures", 0) + 1
    else:
        fail("the phone app did not finish in time")
    result.pop("finished", None)
    result.pop("pointer", None)
    result["seconds"] = round(time.time() - began, 1)
    if result.get("status") == "handed_back" and result.pop("picture_may_help", False):
        # Go on from here with a picture, from the step the app stopped at.
        rest = args.step[len(result.get("done", [])):]
        here = mac_steps(args, rest, values, notes, plain)
        PROGRESS["done"] = result.get("done", []) + PROGRESS.get("done", [])
        PROGRESS["did"] = result.get("did", []) + PROGRESS.get("did", [])
        result = {**result, **here, "on_phone": {k: result[k] for k in ("why", "jev_calls", "phone_ms") if k in result}}
    note_outcome(args.task, result)
    emit({**result, **{k: v for k, v in PROGRESS.items() if k not in result or k in ("done", "did")}, **kept})


def cmd_tap(args: argparse.Namespace) -> None:
    after_hand_back(args.task)
    state = live_session(args.task)
    if args.text is not None:
        items = (app_screen(state, "text")["items"] if via_app(state) else parse_ui(act(args.task, TEXT)))
        if not items:
            fail("this screen can only be read as a picture; run screen and tap by position")
        spot = pick(items, args.text)
        x, y = spot["x"], spot["y"]
    elif args.x is not None and args.y is not None:
        x, y = args.x, args.y
    else:
        fail("tap needs --text, or --x and --y")
    check_press(args, state, (x, y))
    if via_app(state):
        app_move(args, state, {"tapped": [x, y]}, "tap", x=str(x), y=str(y), label=args.text or "")
        return
    step(args, {"tapped": [x, y]}, f"sleep 0.2; pa_last; input tap {x} {y}; sleep 0.4", y=y)


def cmd_type(args: argparse.Namespace) -> None:
    after_hand_back(args.task)
    if not args.text or not args.text.isascii() or not args.text.isprintable():
        fail("--text must be one line of plain ASCII")
    # "input text" reads %s as a space.
    if "%s" in args.text:
        fail("--text cannot hold the pair %s")
    state = live_session(args.task)
    if via_app(state):
        app_move(args, state, {"typed": len(args.text)}, "type", text=args.text)
        return
    step(args, {"typed": len(args.text)}, typed(args.text) + "; sleep 0.2")


def point(raw: str) -> tuple[int, int]:
    match = re.fullmatch(r"(\d+),(\d+)", raw)
    if not match:
        raise argparse.ArgumentTypeError("expected X,Y")
    return int(match.group(1)), int(match.group(2))


def cmd_swipe(args: argparse.Namespace) -> None:
    after_hand_back(args.task)
    (x1, y1), (x2, y2) = args.start, args.to
    state = live_session(args.task)
    if abs(x2 - x1) > abs(y2 - y1):  # "slide to pay"; up and down only scrolls
        check_press(args, state, (x1, y1))
    if via_app(state):
        app_move(args, state, {"swiped": [x1, y1, x2, y2]}, "swipe",
                 x=str(x1), y=str(y1), x2=str(x2), y2=str(y2))
        return
    step(args, {"swiped": [x1, y1, x2, y2]},
         f"sleep 0.2; pa_last; input swipe {x1} {y1} {x2} {y2} 300; sleep 0.4", y=y1)


def cmd_key(args: argparse.Namespace) -> None:
    after_hand_back(args.task)
    state = live_session(args.task)
    if args.name == "enter":
        check_press(args, state)
    if via_app(state):
        app_move(args, state, {"key": args.name}, "key", name=args.name)
        return
    step(args, {"key": args.name}, f"pa_last; input keyevent {KEYS[args.name]}; sleep 0.4")


def check_package(name: str) -> str:
    if not re.fullmatch(r"[A-Za-z][\w]*(\.[A-Za-z][\w]*)+", name):
        fail("--package is not an app name")
    return name


def cmd_open(args: argparse.Namespace) -> None:
    if not re.match(r"https?://", args.url):
        fail("--url must be a web address")
    state = live_session(args.task)
    if via_app(state):
        extras = {"url": args.url, **({"package": check_package(args.package)} if args.package else {})}
        answer = remote_step(state, "open", **extras)
        if answer != "done":
            fail(f"the phone did not open it ({answer})")
        emit({"opened": True, "via": "app"})
        return
    action = "pa_last; am start -a android.intent.action.VIEW -d " + shlex.quote(args.url)
    if args.package:
        action += " -p " + check_package(args.package)
    step(args, {"opened": True}, action + "; sleep 2", check_front=False)


def cmd_launch(args: argparse.Namespace) -> None:
    name = check_package(args.package)
    state = live_session(args.task)
    if via_app(state):
        answer = remote_step(state, "launch", package=name)
        if answer != "done":
            fail(f"the phone did not open {name} ({answer})")
        emit({"launched": name, "via": "app"})
        return
    # As the home screen opens it. Not with "monkey": that switches the phone's auto-rotate on
    # every time it ends (operator, 18 Dec 2026: "I don't want rotation").
    home = "-a android.intent.action.MAIN -c android.intent.category.LAUNCHER"
    step(args, {"launched": name},
         f"c=$(cmd package resolve-activity --brief {home} {name} | tail -n 1)\n"
         "case \"$c\" in */*) ;; *) echo PA_NO_APP; exit 0;; esac\n"
         f"pa_last; am start {home} -f 0x10200000 -n \"$c\" >/dev/null 2>&1; sleep 1.5",
         check_front=False)


def cmd_wait(args: argparse.Namespace) -> None:
    """Waits for the operator's Go on. Only asks: no guard, so nothing on the phone is renewed or touched."""
    state = open_session(args.task)  # not live_session: a pause is outside the 15 minutes
    config = load_config()
    deadline = time.time() + min(max(args.wait, 0), 240)
    while True:
        if via_app(state):
            answer = remote_call("status", state["sid"], **{"for": "look"})
        else:
            answer = banner_state(phone_sh(config, state["serial"],
                                           banner_call("status", state["sid"], look=True)))
        if answer not in ("paused", "locked"):
            break
        left = deadline - time.time()
        if left <= 0:
            emit({"session": "paused", "next": "run wait again, or end to give up"})
            return
        time.sleep(min(POLL_SECONDS, left))
    if answer in ("active", "none"):
        emit({"session": "open",
              "next": "run screen before anything else, then go on with the request from what it shows"})
        return
    if answer == "stopped":
        close(config, state, "stopped")
        fail("stopped: the operator pressed Stop. The session is closed; do not continue.", 3)
    if answer == "pause-over":
        hold(config, state, answer)
    fail(APP_NEVER.get(answer) or f"the phone did not say whether the pause is over ({answer or 'no answer'})")


def cmd_end(args: argparse.Namespace) -> None:
    state = load_state()
    place = read_json(waiting_file(args.task), {})
    if place:
        config = load_config()
        leave_line(config, args.task, place["sid"], reach(config))
    if state.get("task") != args.task:
        if place:
            emit({"session": "closed", "banner": "never shown; the place in line is given up"})
            return
        fail("this task has no phone session")
    if not close(load_config(), state, state.get("closed") or "done"):
        fail(f"could not confirm the banner is gone; it removes itself within {LEASE_SECONDS} seconds")
    emit({"session": "closed", "banner": "gone"})


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)

    def command(name: str, func, text: str) -> argparse.ArgumentParser:
        sub = commands.add_parser(name, help=text)
        sub.add_argument("--task", required=True, help="task id (vi-...)")
        sub.set_defaults(func=func)
        return sub

    ask = command("ask", cmd_ask, "ask the operator for a yes; then end your turn")
    ask.add_argument("--purpose", required=True, help='follows "to", e.g. "approve the GitHub sign-in"')
    for flag in ("--title", "--recap", "--next"):
        ask.add_argument(flag, help="passed on to the question")
    begin = command("begin", cmd_begin, "check the yes and raise the banner")
    group = begin.add_mutually_exclusive_group(required=True)
    group.add_argument("--request", help="the answered question (ir-...)")
    group.add_argument("--signin", choices=sorted(SIGNIN_NAMES),
                       help="instead of --request: a sign-in pa handed to you (docs/assistant-signin.md)")
    begin.add_argument("--wait", type=int, default=90,
                       help="seconds to wait while another request has the phone (default 90, max 240)")
    live = command("live", cmd_live, "always first: the phone app's own live mode does the request")
    live.add_argument("--say", help="the operator's words for live mode (UTF-8); starts live mode when off")
    live.add_argument("--wait", type=int, default=90,
                      help="seconds to wait for asking or listening (default 90, max 240)")
    screen = command("screen", cmd_screen, "screenshot and readable items with their positions")
    screen.add_argument("--only", choices=sorted(READS), default="auto",
                        help="auto (default): text, and a picture only where there is no usable text")
    tap = command("tap", cmd_tap, "tap a label or a position")
    tap.add_argument("--text")
    tap.add_argument("--x", type=int)
    tap.add_argument("--y", type=int)
    typed = command("type", cmd_type, "type into the focused field")
    typed.add_argument("--text", required=True)
    swipe = command("swipe", cmd_swipe, "drag from one point to another")
    swipe.add_argument("--from", dest="start", type=point, required=True)
    swipe.add_argument("--to", type=point, required=True)
    key = command("key", cmd_key, "press a system key")
    key.add_argument("--name", choices=sorted(KEYS), required=True)
    for press in (tap, swipe, key):
        press.add_argument("--shows", help="only where the screen gives no text: the words on the button, and any "
                                           "amount and name around it, as in the picture")
    opened = command("open", cmd_open, "open a web address")
    opened.add_argument("--url", required=True)
    opened.add_argument("--package", help="the app that should open it")
    launch = command("launch", cmd_launch, "open an app")
    launch.add_argument("--package", required=True)
    steps = command("do", cmd_do, "only when live mode could not finish: hand Jev a goal and its steps")
    steps.description = ("Only after live mode was given the request in this session (live --say) and could not finish "
                         "it; otherwise --not-live is needed. Jev picks each element.")
    steps.add_argument("--not-live", help="why live mode cannot do this (at least 10 characters), "
                                          "to use do without giving it to live mode first")
    steps.add_argument("--goal", required=True)
    steps.add_argument("--step", action="append",
                       help="one action, naming the control as shown; repeat; leave out to give only the goal")
    steps.add_argument("--value", action="append",
                       help="text to type, as name:what it is=text; only name and description are sent out; repeat")
    steps.add_argument("--plain-value", action="append",
                       help="the same for text that may be sent out as it is, such as a search word, so results "
                            "that repeat it stay readable; repeat")
    command("jev-key", cmd_jev_key, "give the phone app the TypeSafe key once (kept encrypted there)")
    command("end", cmd_end, "take the banner down and close the session")
    waiting = command("wait", cmd_wait, "after \"paused\": wait for the operator's Go on")
    waiting.add_argument("--wait", type=int, default=240, help="seconds to wait (default and max 240)")

    for sub in (tap, typed, swipe, key, opened, launch):
        sub.add_argument("--then", choices=sorted(READS),
                         help="also return the new screen, in the same trip")

    args = parser.parse_args(argv)
    if _member_tenant_guard.is_member():
        _member_tenant_guard.refuse("the phone belongs to the operator")
    # One profile has the phone (operator, 27 Dec 2026). "end" still works, so that an open session can be closed.
    if args.command != "end":
        by = load_config().get("controlled_by")
        # The same names phone-home.ts takes, so that the worker rules and this script never disagree.
        if isinstance(by, str) and re.fullmatch(r"[a-z][a-z0-9-]{0,30}", by):
            fail(f"this profile does not use the phone; the {by} profile does. Hand the step over: write what to do, "
                 "in which app, what it needs to know from here and what counts as done into a file, run: "
                 f"pa bus peer {by} --task {args.task} --body-file <file>  and end your turn. "
                 "Its answer arrives in this conversation.")
    args.func(args)


if __name__ == "__main__":
    main()