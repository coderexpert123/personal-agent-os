#!/usr/bin/env python3
"""Use the operator's Android phone for them, with permission and a banner.

The operator's order (2026-12-16): do the phone step yourself instead of
handing it over; ask first, show a banner while the phone is in use, and take
it down at the end.

  1. ask    --task T --purpose "approve the GitHub sign-in"
            One yes/no question in the app. END YOUR TURN; the answer resumes it.
  2. begin  --task T --request ir-...      checks the yes, raises the banner
  3. screen --task T                       screenshot path + what is on screen
     open   --task T --url URL [--package com.android.chrome]
     launch --task T --package NAME
     tap    --task T (--text "Authorize" | --x N --y N)
     type   --task T --text "..."          plain ASCII text
     swipe  --task T --from X,Y --to X,Y
     key    --task T --name back|home|enter|tab|delete|recents
  4. end    --task T                       always, also after a failure

Every step re-checks the session on the phone in the same shell call as the
action, so nothing is touched once the operator pressed Stop, or on a screen
where the banner cannot be seen. Settings and other protected screens give a
picture but no text: tap there by position. A yes covers one
session of 15 minutes for the stated purpose. If a step exits non-zero, read
the error: "stopped" is final - do not ask again, tell the operator.

Never for payments, banking apps, password managers, PINs or passwords, and
never to approve anything the purpose did not name. A locked phone cannot be
opened from here: ask the operator to unlock it.

This machine's way to the phone is PA_HOME/voice-inbox/phone-control.json:
  {"ssh": "<host, omit when adb is local>", "adb": "<path to adb>",
   "devices": ["<serial or ip:port>", ...]}
"""

from __future__ import annotations

import argparse
import base64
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
LEASE_SECONDS = 120
PURPOSE_MAX = 160
PROMPT_HEAD = "May I use your phone for a few minutes to "
PROMPT_TAIL = ("? A red banner with a Stop button shows while I do, and goes away when I finish. "
               "Please keep the phone unlocked and don't touch it until then.")
KEYS = {"back": 4, "home": 3, "enter": 66, "tab": 61, "delete": 67, "recents": 187}
DENYLIST_JAVA = os.path.join(
    SCRIPT_DIR, "..", "android", "app", "src", "main", "java", "com",
    "personalagentos", "voiceinbox", "BubbleDenylist.java")


def pa_home() -> str:
    return os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")


def emit(result: dict) -> None:
    print(json.dumps({"ok": True, **result}))


def fail(message: str, code: int = 1) -> NoReturn:
    print(json.dumps({"ok": False, "error": message}))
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


def run_adb(config: dict, args: list[str], timeout: int = 45) -> str:
    adb = config.get("adb") or "adb"
    if config.get("ssh"):
        # The far shell is cmd.exe or sh: every argument here is plain
        # (serials, "shell", a base64 line), so double quotes are enough.
        line = " ".join([adb] + [f'"{a}"' if re.search(r"[\s|&]", a) else a for a in args])
        command = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", config["ssh"], line]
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
    fail("the phone is not reachable. Wireless debugging needs to be on, with the phone on "
         "home Wi-Fi or Tailscale.")


def phone_sh(config: dict, serial: str, script: str) -> str:
    """Run a script in the phone's shell. Base64 keeps two shells' quoting out of it."""
    # The braces make sh read the whole script before running it: it arrives on
    # stdin, which am and uiautomator would otherwise swallow.
    script = "{\n" + script + "\n} </dev/null"
    blob = base64.b64encode(script.encode("utf-8")).decode("ascii")
    return run_adb(config, ["-s", serial, "shell", f"echo {blob} | base64 -d | sh"])


def banner_call(op: str, sid: str, purpose: str = "", edge: str = "top") -> str:
    words = ["am", "broadcast", "--user", "0", "--include-stopped-packages",
             "-n", f"{APP}/.PhoneControlReceiver", "--es", "op", op, "--es", "sid", sid,
             "--es", "edge", edge]
    if purpose:
        words += ["--es", "purpose", purpose]
    return " ".join(shlex.quote(w) for w in words)


def banner_state(output: str) -> str:
    match = re.search(r'Broadcast completed: result=-?\d+, data="([a-z-]+)"', output)
    return match.group(1) if match else "missing"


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


def approved_purpose(task_id: str, request_id: str) -> str:
    """The purpose the operator said yes to; refuses anything short of that."""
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
    return prompt[len(PROMPT_HEAD):-len(PROMPT_TAIL)]


# --- The session on this side --------------------------------------------------


def state_dir() -> str:
    path = os.path.join(pa_home(), "voice-inbox", "phone-control")
    os.makedirs(path, mode=0o700, exist_ok=True)
    return path


def load_state() -> dict:
    try:
        with open(os.path.join(state_dir(), "session.json"), "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, json.JSONDecodeError):
        return {}


def save_state(state: dict) -> None:
    path = os.path.join(state_dir(), "session.json")
    with open(path + ".tmp", "w", encoding="utf-8") as handle:
        json.dump(state, handle)
    os.replace(path + ".tmp", path)


def drop_screens() -> None:
    for name in os.listdir(state_dir()):
        if name.endswith(".png"):
            os.remove(os.path.join(state_dir(), name))


def live_session(task_id: str) -> dict:
    state = load_state()
    if state.get("task") != task_id or state.get("closed"):
        fail("no phone session is open for this task; run begin first")
    if time.time() - state["began"] > SESSION_SECONDS:
        close(load_config(), state, "time")
        fail("the 15 minutes are over and the banner is down; ask again if more is needed")
    return state


def close(config: dict, state: dict, why: str) -> bool:
    """Take the banner down and close this yes for good. True when it is gone."""
    state["closed"] = why
    save_state(state)
    drop_screens()
    out = phone_sh(config, state["serial"], "\n".join([
        banner_call("end", state["sid"]),
        "rm -f /data/local/tmp/pa_ui.xml",
        f"dumpsys window windows | grep -c {BANNER_TITLE}"]))
    return banner_state(out) == "none" and re.search(r"^0$", out, re.M) is not None


def denied_packages() -> list[str]:
    """Banks, payment apps and password managers: the app's own list, one source."""
    try:
        with open(DENYLIST_JAVA, "r", encoding="utf-8") as handle:
            found = re.findall(r'^\s+"([a-z][\w.]+)",', handle.read(), re.M)
    except OSError:
        found = []
    if not found:
        fail("the list of apps that must not be touched is missing")
    return [p for p in found if p not in (APP, "com.android.systemui")]


def act(task_id: str, action: str, edge: str = "top", check_front: bool = True) -> str:
    """Renew the banner and, only while it is active, run one action."""
    config = load_config()
    state = live_session(task_id)
    front = ""
    if check_front:
        # Between two screens no app is in front; wait until the phone names one.
        cases = "|".join(f"*\" {p}/\"*" for p in denied_packages())
        # dumpsys prints "mCurrentFocus=Window{hash u0 package/activity}".
        front = ("focus() { dumpsys window | grep mCurrentFocus; }\n"
                 "f=$(focus); for n in 1 2 3 4; do case \"$f\" in *Window\\{*) break;; esac; "
                 "sleep 0.5; f=$(focus); done\n"
                 "case \"$f\" in *Window\\{*) ;; *) echo PA_NO_FRONT; exit 0;; esac\n"
                 f"case \"$f\" in {cases}) echo PA_DENIED; exit 0;; esac\n")
    start = banner_call("start", state["sid"], state["purpose"], edge)
    beat = banner_call("beat", state["sid"], edge=edge)
    out = phone_sh(config, state["serial"], "\n".join([
        f"r=$({beat})",
        # A slow step can outlast the lease; only Stop is final.
        f"case \"$r\" in *'data=\"none\"'*) r=$({start});; esac",
        "echo \"$r\"",
        "case \"$r\" in *'data=\"active\"'*) ;; *) exit 0;; esac",
        LOCKED,
        # The top layer needs a moment to return after a screen read.
        VISIBLE,
        "seen=$(pa_vis); for n in 1 2 3 4; do [ -n \"$seen\" ] && break; sleep 0.5; seen=$(pa_vis); done",
        "[ -n \"$seen\" ] || { echo PA_HIDDEN; exit 0; }",
        front + action,
        "echo PA_DONE"]))
    status = banner_state(out)
    if status == "stopped":
        close(config, state, "stopped")
        fail("stopped: the operator pressed Stop. The session is closed; do not continue.", 3)
    if status != "active":
        fail(f"the banner is not up ({status}), so nothing was touched")
    if "PA_LOCKED" in out:
        fail("the phone is locked; ask the operator to unlock it")
    if "PA_HIDDEN" in out:
        fail("this screen hides the banner, so nothing was touched. Run end; if the dictation "
             "service is off in the phone's accessibility settings, protected screens stay out of reach", 5)
    if "PA_NO_FRONT" in out:
        fail("the phone did not say which app is in front, so nothing was touched; try again")
    if "PA_DENIED" in out:
        fail("a bank, payment or password app is in front; that stays with the operator", 4)
    if "PA_DONE" not in out:
        fail("the phone did not finish that step")
    return out


# --- Reading the screen --------------------------------------------------------


# Reading the text drops the top layer for a moment, so where that is the only
# visible one the text is not read and the picture has to do.
UI_DUMP = (f"case \"$seen\" in *'{BANNER_TITLE}}}'*) ;; *) echo PA_NO_TEXT; echo PA_DONE; exit 0;; esac\n"
           "rm -f /data/local/tmp/pa_ui.xml\n"
           "uiautomator dump /data/local/tmp/pa_ui.xml >/dev/null 2>&1\n"
           "echo PA_UI_BEGIN; cat /data/local/tmp/pa_ui.xml 2>/dev/null; echo; echo PA_UI_END\n"
           "rm -f /data/local/tmp/pa_ui.xml")


def parse_ui(output: str) -> list[dict]:
    match = re.search(r"PA_UI_BEGIN\n(.*?)\nPA_UI_END", output, re.S)
    if not match or "<hierarchy" not in match.group(1):
        return []
    try:
        root = ET.fromstring(match.group(1).strip())
    except ET.ParseError:
        return []
    items = []
    for node in root.iter("node"):
        if node.get("package") == APP and "Assistant is using your phone" in (node.get("text") or ""):
            continue
        text = (node.get("text") or node.get("content-desc") or "").strip()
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


def banner_edge(task_id: str, y: int) -> str:
    """Keep the banner, and its Stop button, away from the spot being touched."""
    state = live_session(task_id)
    height = screen_size(phone_sh(load_config(), state["serial"], SCREEN_SIZE))[1]
    return "bottom" if y < height / 2 else "top"


# --- Commands ------------------------------------------------------------------


def cmd_ask(args: argparse.Namespace) -> None:
    purpose = " ".join(args.purpose.split()).rstrip(".?!")
    if not purpose or len(purpose) > PURPOSE_MAX or not purpose.isascii():
        fail(f"--purpose must be 1..{PURPOSE_MAX} plain characters, worded to follow 'to'")
    find_phone(load_config())  # never ask for a phone that cannot be reached
    command = [sys.executable, os.path.join(SCRIPT_DIR, "task_input.py"), "create",
               "--task", args.task, "--kind", "confirm",
               "--prompt", PROMPT_HEAD + purpose + PROMPT_TAIL]
    for flag in ("title", "recap", "next"):
        if getattr(args, flag):
            command += [f"--{flag}", getattr(args, flag)]
    raise SystemExit(subprocess.run(command).returncode)


def cmd_begin(args: argparse.Namespace) -> None:
    purpose = approved_purpose(args.task, args.request)
    old = load_state()
    if old.get("request") == args.request:
        fail("that yes was already used; ask again")
    if old and not old.get("closed") and time.time() - old["began"] < SESSION_SECONDS \
            and old.get("task") != args.task:
        fail("another task is using the phone right now")
    config = load_config()
    serial = find_phone(config)
    state = {"task": args.task, "request": args.request, "sid": secrets.token_hex(8),
             "serial": serial, "purpose": "To " + purpose, "began": time.time()}
    out = phone_sh(config, serial, "\n".join([
        # Checked before the banner goes up, so a locked phone does not use up the yes.
        LOCKED, VISIBLE, banner_call("start", state["sid"], state["purpose"]), "sleep 1",
        "pa_vis", SCREEN_SIZE]))
    if "PA_LOCKED" in out:
        fail("the phone is locked; ask the operator to unlock it, then run begin again with the same yes")
    status = banner_state(out)
    seen = re.search(rf"^{BANNER_TITLE}(Top)?\}}", out, re.M)
    if status != "active" or not seen:
        phone_sh(config, serial, banner_call("end", state["sid"]))
        fail(f"the banner did not come up ({status}), so the phone was not touched")
    save_state(state)
    width, height = screen_size(out)
    emit({"session": "open", "purpose": state["purpose"], "seconds": SESSION_SECONDS,
          "width": width, "height": height})


def cmd_screen(args: argparse.Namespace) -> None:
    # Image first: reading the screen's text can take a second or two.
    out = act(args.task, "echo PA_PNG_BEGIN; screencap -p | base64; echo PA_PNG_END\n" + UI_DUMP,
              check_front=True)
    match = re.search(r"PA_PNG_BEGIN\n(.*?)\nPA_PNG_END", out, re.S)
    result: dict = {"items": parse_ui(out)}
    if match:
        image = base64.b64decode("".join(match.group(1).split()))
        if image.startswith(b"\x89PNG"):
            path = os.path.join(state_dir(), "screen.png")
            descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(descriptor, "wb") as handle:
                handle.write(image)
            result["image"] = path
    if not result["items"]:
        result["note"] = "the screen text could not be read; look at the image and tap by position"
    emit(result)


def cmd_tap(args: argparse.Namespace) -> None:
    if args.text is not None:
        out = act(args.task, UI_DUMP)
        if "PA_NO_TEXT" in out:
            fail("this protected screen can only be read as a picture; run screen and tap by position")
        spot = pick(parse_ui(out), args.text)
        x, y = spot["x"], spot["y"]
    elif args.x is not None and args.y is not None:
        x, y = args.x, args.y
    else:
        fail("tap needs --text, or --x and --y")
    act(args.task, f"sleep 0.3; input tap {x} {y}; sleep 1", banner_edge(args.task, y))
    emit({"tapped": [x, y]})


def cmd_type(args: argparse.Namespace) -> None:
    if not args.text or not args.text.isascii() or not args.text.isprintable():
        fail("--text must be one line of plain ASCII")
    # "input text" reads %s as a space.
    if "%s" in args.text:
        fail("--text cannot hold the pair %s")
    act(args.task, "input text " + shlex.quote(args.text.replace(" ", "%s")) + "; sleep 0.5")
    emit({"typed": len(args.text)})


def point(raw: str) -> tuple[int, int]:
    match = re.fullmatch(r"(\d+),(\d+)", raw)
    if not match:
        raise argparse.ArgumentTypeError("expected X,Y")
    return int(match.group(1)), int(match.group(2))


def cmd_swipe(args: argparse.Namespace) -> None:
    (x1, y1), (x2, y2) = args.start, args.to
    act(args.task, f"sleep 0.3; input swipe {x1} {y1} {x2} {y2} 400; sleep 1",
        banner_edge(args.task, y1))
    emit({"swiped": [x1, y1, x2, y2]})


def cmd_key(args: argparse.Namespace) -> None:
    act(args.task, f"input keyevent {KEYS[args.name]}; sleep 1")
    emit({"key": args.name})


def check_package(name: str) -> str:
    if not re.fullmatch(r"[A-Za-z][\w]*(\.[A-Za-z][\w]*)+", name):
        fail("--package is not an app name")
    if name in denied_packages():
        fail("bank, payment and password apps stay with the operator", 4)
    return name


def cmd_open(args: argparse.Namespace) -> None:
    if not re.match(r"https?://", args.url):
        fail("--url must be a web address")
    action = "am start -a android.intent.action.VIEW -d " + shlex.quote(args.url)
    if args.package:
        action += " -p " + check_package(args.package)
    act(args.task, action + "; sleep 3", check_front=False)
    emit({"opened": True})


def cmd_launch(args: argparse.Namespace) -> None:
    name = check_package(args.package)
    act(args.task, f"monkey -p {name} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1; sleep 2",
        check_front=False)
    emit({"launched": name})


def cmd_end(args: argparse.Namespace) -> None:
    state = load_state()
    if state.get("task") != args.task:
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
    begin.add_argument("--request", required=True, help="the answered question (ir-...)")
    command("screen", cmd_screen, "screenshot and readable items with their positions")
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
    opened = command("open", cmd_open, "open a web address")
    opened.add_argument("--url", required=True)
    opened.add_argument("--package", help="the app that should open it")
    launch = command("launch", cmd_launch, "open an app")
    launch.add_argument("--package", required=True)
    command("end", cmd_end, "take the banner down and close the session")

    args = parser.parse_args(argv)
    if _member_tenant_guard.is_member():
        _member_tenant_guard.refuse("the phone belongs to the operator")
    args.func(args)


if __name__ == "__main__":
    main()
