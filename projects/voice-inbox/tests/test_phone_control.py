"""phone_control.py against a pretend phone.

The pretend adb decodes the script the tool would run on the phone and runs it
in a real shell with stand-ins for am, dumpsys, input and friends, so the
"nothing is touched without a live banner" rule is tested as it executes.
"""

import base64
import gzip
import json
import os
import re
import shlex
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta, timezone

import pytest

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts", "phone_control.py")
TASK = "vi-aaaaaaaaaaaa"
OTHER = "vi-bbbbbbbbbbbb"
REQUEST = "ir-cccccccccccc"

pytestmark = pytest.mark.skipif(
    os.name == "nt" or not shutil.which("sh"), reason="the pretend phone needs a POSIX shell")

STUBS = {
    # mode: ok | stopped | none | no-app; "banner" exists while the banner is up.
    "am": """
[ "$1" = start ] && { echo "am $*" >> "$PHONE/touched"; exit 0; }
mode=$(cat "$PHONE/mode"); op=""; prev=""; look=""
for a in "$@"; do [ "$prev" = for ] && look=$a; [ "$prev" = op ] && op=$a; [ "$prev" = sid ] && sid=$a; [ "$prev" = edge ] && echo "$a" > "$PHONE/edge"; [ "$prev" = text ] && printf '%s' "$a" > "$PHONE/live-text"; prev=$a; done
echo "$op $look" >> "$PHONE/broadcasts"
# While paused the app reads and starts nothing; "do" and the live ops look for themselves, so look-first does not hold them.
if [ "$mode" = ok ]; then
  held=""
  case "$op" in
    read) held=$("$PHONE/line" peek "$sid" "$PHONE" "$look");;
    do|live-start|live-say|live-status) held=$("$PHONE/line" peek "$sid" "$PHONE" look);;
  esac
  case "$held" in paused|look-first|pause-over)
    [ "$op" = live-status ] && held="$held | "
    echo "Broadcast completed: result=0, data=\\"$held\\""; exit 0;; esac
fi
# The app's own step runner (PhoneJobRunner): "do" starts a job, "do-status" reports it.
[ "$op" = do ] && [ "$(cat "$PHONE/do-answer")" = started ] && "$PHONE/line" looked "$sid" "$PHONE" >/dev/null
if [ "$op" = do ]; then echo "$*" >> "$PHONE/jobs"; echo "Broadcast completed: result=0, data=\\"$(cat "$PHONE/do-answer")\\""; exit 0; fi
if [ "$op" = do-status ]; then echo "Broadcast completed: result=0, data=\\"job:$(base64 < "$PHONE/job-status" | tr -d '\n')\\""; exit 0; fi
if [ "$op" = jev-key ]; then echo "$*" >> "$PHONE/keys"; echo "Broadcast completed: result=0, data=\\"stored\\""; exit 0; fi
# The app's live mode (LiveModeService.overAdb): start, say (text), status, end.
if [ "$op" = live-start ]; then echo "$op" >> "$PHONE/live"; touch "$PHONE/live-on"; echo 'Broadcast completed: result=0, data="ok"'; exit 0; fi
[ "$op" = live-say ] && "$PHONE/line" looked "$sid" "$PHONE" >/dev/null
if [ "$op" = live-say ]; then echo "$op" >> "$PHONE/live"; cp "$PHONE/live-text" "$PHONE/live-said"; echo 'Broadcast completed: result=0, data="ok"'; exit 0; fi
if [ "$op" = live-end ]; then echo "$op" >> "$PHONE/live"; rm -f "$PHONE/live-on"; echo 'Broadcast completed: result=0, data="ok"'; exit 0; fi
if [ "$op" = live-status ]; then
  echo "$op" >> "$PHONE/live"
  if [ -e "$PHONE/live-on" ]; then
    if [ -s "$PHONE/live-answer" ]; then a=$(cat "$PHONE/live-answer"); else a="working | "; fi
  else a="off"; fi
  echo "Broadcast completed: result=0, data=\\"$a\\""; exit 0
fi
if [ "$op" = read ] && [ "$mode" = ok ]; then
  touch "$PHONE/read"
  if [ -s "$PHONE/no-tree" ]; then d="tree-none:$(cat "$PHONE/no-tree")"; else
    n=$(grep -oE '(text|content-desc|hint)="[^"]' "$PHONE/ui.xml" | wc -l | tr -d ' ')
    d="tree:$n:$(gzip -c "$PHONE/ui.xml" | base64 | tr -d '\\n')"; fi
  # "on-read" holds what happens on the phone right after a reading was answered.
  if [ -s "$PHONE/on-read" ]; then for o in $(cat "$PHONE/on-read"); do "$PHONE/line" "$o" x "$PHONE" >/dev/null; done; rm "$PHONE/on-read"; fi
  echo "Broadcast completed: result=0, data=\\"$d\\""; exit 0
fi
[ "$mode" = no-app ] && { echo "Broadcast completed: result=0"; exit 0; }
state=active
if [ "$mode" = stuck ]; then state=not-moved
elif [ "$mode" = stopped ]; then state=stopped; rm -f "$PHONE/banner"
elif [ "$mode" = old ] && [ "$op" = queue ]; then state=none
else state=$("$PHONE/line" "$op" "$sid" "$PHONE" "$look"); fi
echo "Broadcast completed: result=0, data=\\"$state\\""
""",
    "dumpsys": """
if [ "$2" = windows ]; then
  # "pause-at-guard" holds "N OP...": the line does OP... at the Nth look for the banner's layers,
  # which is after a guard's beat and before the touch.
  if [ -s "$PHONE/pause-at-guard" ]; then
    read n ops < "$PHONE/pause-at-guard"
    if [ "$n" -le 1 ]; then rm "$PHONE/pause-at-guard"; for o in $ops; do "$PHONE/line" "$o" x "$PHONE" >/dev/null; done
    else echo "$((n - 1)) $ops" > "$PHONE/pause-at-guard"; fi
  fi
  [ -e "$PHONE/banner" ] || exit 0
  # hide: none (both layers seen) | base (a protected screen) | all
  hide=$(cat "$PHONE/hide"); base=true; top=true
  [ "$hide" = none ] || base=false
  [ "$hide" = all ] && top=false
  echo "  Window #1 Window{a1 u0 PaPhoneControlBannerTop}:"; echo "    isVisible=$top"
  echo "  Window #2 Window{b2 u0 PaPhoneControlBanner}:"; echo "    isVisible=$base"
  echo "  Window #3 Window{c3 u0 StatusBar}:"; echo "    isVisible=true"; exit 0
fi
if [ "$2" = displays ]; then echo "    init=1080x2400 420dpi cur=$(cat "$PHONE/size") app=1x1"; exit 0; fi
front=$(cat "$PHONE/front")
if [ "$front" = none ]; then echo "mCurrentFocus=null"; else echo "mCurrentFocus=Window{1 u0 $front/x.Main}"; fi
cat "$PHONE/lock"
""",
    # "on-input" holds what happens on the phone right after the next touch.
    "input": """
echo "input $*" >> "$PHONE/touched"
if [ -s "$PHONE/on-input" ]; then for o in $(cat "$PHONE/on-input"); do "$PHONE/line" "$o" x "$PHONE" >/dev/null; done; rm "$PHONE/on-input"; fi
""",
    "cmd": """
case "$*" in *"resolve-activity --brief"*com.no.such*) echo "No activity found";;
*"resolve-activity --brief"*) for a in "$@"; do last=$a; done; echo "priority=0"; echo "$last/.Home";; esac
""",
    "monkey": 'echo "monkey $*" >> "$PHONE/touched"',
    "sleep": "exit 0",
    # "on-shot" holds what happens on the phone while the picture is being taken.
    "screencap": """
echo shot >> "$PHONE/shots"
if [ -s "$PHONE/on-shot" ]; then for o in $(cat "$PHONE/on-shot"); do "$PHONE/line" "$o" x "$PHONE" >/dev/null; done; rm "$PHONE/on-shot"; fi
printf '\\211PNG rest'
""",
}

# Who has the phone and who waits, by the rules of PhoneControlSession: "banner" is there
# while the holder's lease runs. Both links and every pretend computer ask this one.
# PAUSE, GOON and OVER are the person's taps and the 30 minutes; "peek" asks what holds a step.
LINE = """#!{python}
import fcntl, json, os, sys, time
op, sid, home = sys.argv[1:4]
looks = sys.argv[4:5] == ["look"]
lock = open(home + "/line.lock", "w"); fcntl.flock(lock, fcntl.LOCK_EX)
path, banner = home + "/line.json", home + "/banner"
s = json.load(open(path)) if os.path.exists(path) else {"holder": "", "line": [], "stopped": []}
for key, empty in (("paused", 0), ("paused_s", 0), ("over", []), ("look", [])):
    s.setdefault(key, empty)
now, held = time.time(), os.path.exists(banner)
def first():
    s["line"] = [e for e in s["line"] if now - e[1] < 120]
    return next((e[0] for e in s["line"] if now - e[1] <= 15), "")
def take():
    s["holder"] = sid; s["line"] = [e for e in s["line"] if e[0] != sid]
    open(banner, "w").close()
    return "active"
def decide():
    if op == "STOP":
        s["stopped"] += [s["holder"]] + [e[0] for e in s["line"]]
        s["line"] = []
        s["paused"] = 0
        if held: os.remove(banner)
        return ""
    if op == "PAUSE":
        s["paused"] = now; s["look"].append(s["holder"])
        return ""
    if op == "GOON":
        s["paused_s"] += now - s["paused"]; s["paused"] = 0
        return ""
    if op == "OVER":
        s["over"].append(s["holder"]); s["paused"] = 0
        if held: os.remove(banner)
        return ""
    if op == "paused-for" and os.path.exists(home + "/paused-for"):
        return open(home + "/paused-for").read()
    if op == "end":
        s["line"] = [e for e in s["line"] if e[0] != sid]
        if s["paused"] and s["holder"] == sid:  # the pause outlives the assistant's end
            s["holder"] = "(nobody)"
            return "busy"
        if held and s["holder"] != sid: return "busy"
        if held: os.remove(banner)
        return "none"
    if sid in s["stopped"]: return "stopped"
    if sid in s["over"]: return "pause-over"
    mine = held and s["holder"] == sid
    said = lambda a: "look-first" if a == "active" and not looks and sid in s["look"] else a
    if op == "paused-for" and mine:
        return str(int(s["paused_s"] + (now - s["paused"] if s["paused"] else 0)))
    if s["paused"]:
        if mine: return "paused"
        if op == "start": return "busy"
        if op != "queue": return "none"
    if op == "peek": return said("active")
    if op == "looked" and mine:
        s["look"] = [e for e in s["look"] if e != sid]
        return "looked"
    if op == "start":
        return said(take()) if mine or not held and first() in ("", sid) else "busy"
    if op == "queue":
        place = next((e for e in s["line"] if e[0] == sid), None)
        if "=true" in open(home + "/lock").read():
            if place: place[1] = now
            return "locked"
        if mine: return take()
        first()
        if place in s["line"]: place[1] = now
        else: s["line"].append([sid, now])
        if not held and first() == sid: return take()
        return "waiting-%d" % ([e[0] for e in s["line"]].index(sid) + 1)
    return said("active") if mine else "none"
print(decide())
json.dump(s, open(path, "w"))
"""

ADB = """#!{python}
import os, subprocess, sys
a = sys.argv[1:]
if a[:1] == ["devices"]:
    print("List of devices attached\\n" + os.environ["PHONE_ONLINE"])
elif a[:1] == ["-s"]:
    env = dict(os.environ, PATH=os.environ["PHONE"] + "/bin:" + os.environ["PATH"])
    sys.exit(subprocess.run(["sh", "-c", a[3]], env=env).returncode)
"""

UI = """<?xml version='1.0'?><hierarchy rotation="0">
<node text="Authorize" clickable="false" bounds="[0,100][200,160]" />
<node text="Authorize" clickable="true" bounds="[0,2000][1080,2100]" />
<node text="Copy" clickable="true" bounds="[0,300][100,400]" />
<node text="Copy" clickable="true" bounds="[0,500][100,600]" />
<node text="hunter2" password="true" clickable="true" bounds="[0,700][100,800]" />
</hierarchy>"""


def stamp(minutes_ago=0):
    when = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
    return when.strftime("%Y-%m-%dT%H:%M:%S.000Z")


class Phone:
    def __init__(self, tmp_path):
        self.home = tmp_path / "pa"
        self.dir = tmp_path / "phone"
        (self.dir / "bin").mkdir(parents=True)
        (self.home / "voice-inbox").mkdir(parents=True)
        for name, body in STUBS.items():
            path = self.dir / "bin" / name
            path.write_text("#!/bin/sh\n" + body.strip() + "\n")
            path.chmod(0o755)
        (self.dir / "line").write_text(LINE.replace("{python}", sys.executable))
        (self.dir / "line").chmod(0o755)
        adb = tmp_path / "adb"
        adb.write_text(ADB.replace("{python}", sys.executable))
        adb.chmod(0o755)
        self.set(mode="ok", hide="none", size="1080x2400", front="com.android.chrome", lock="isKeyguardShowing=false")
        # By default the app hands every job straight back as one a picture may help with,
        # so the steps go on from the Mac (mac_steps), as the tests of phone_steps.py expect.
        self.set(**{"do-answer": "started", "job-status": json.dumps({
            "finished": True, "status": "handed_back", "why": "nothing on this screen fits the step",
            "picture_may_help": True, "done": [], "did": []})})
        (self.dir / "ui.xml").write_text(UI)
        self.online = "1.2.3.4:5555\tdevice"
        (self.home / "voice-inbox" / "phone-control.json").write_text(
            json.dumps({"adb": str(adb), "devices": ["1.2.3.4:5555"]}))
        self.answer = tmp_path / "answer.txt"
        self.answer.write_text("true")
        self.db = sqlite3.connect(str(self.home / "voice-inbox" / "ledger.sqlite"))
        self.db.executescript("""
            CREATE TABLE tasks (task_id TEXT, conversation_id TEXT, tenant_id TEXT);
            CREATE TABLE input_requests (request_id TEXT, task_id TEXT, tenant_id TEXT, kind TEXT,
              prompt TEXT, status TEXT, answer_pointer TEXT, answered_at TEXT);
        """)
        self.db.execute("INSERT INTO tasks VALUES (?, 'conv-1', 'op')", (TASK,))
        self.db.execute("INSERT INTO tasks VALUES (?, 'conv-2', 'op')", (OTHER,))
        self.db.commit()
        self.question()

    def set(self, **files):
        for name, text in files.items():
            (self.dir / name).write_text(text)

    def question(self, request=REQUEST, by=TASK, **over):
        sys.path.insert(0, os.path.dirname(SCRIPT))
        import phone_control as pc
        row = {"kind": "confirm", "status": "answered", "answered_at": stamp(),
               "prompt": pc.PROMPT_HEAD + "approve the sign-in" + pc.PROMPT_TAIL, **over}
        self.db.execute("DELETE FROM input_requests WHERE request_id = ?", (request,))
        self.db.execute(
            "INSERT INTO input_requests VALUES (?, ?, 'op', ?, ?, ?, ?, ?)",
            (request, by, row["kind"], row["prompt"], row["status"], str(self.answer),
             row["answered_at"]))
        self.db.commit()

    def run(self, command, *args, task=TASK, **env):
        done = subprocess.run(
            [sys.executable, SCRIPT, command, "--task", task, *args], capture_output=True, text=True,
            env={**os.environ, "PA_HOME": str(self.home), "PHONE": str(self.dir),
                 "PHONE_ONLINE": self.online, "PA_WORKER_TENANT_ROLE": "", **env})
        self.code = done.returncode
        line = done.stdout.strip().splitlines()[-1] if done.stdout.strip() else "{}"
        return json.loads(line)

    def begin(self, request=REQUEST, task=TASK, handed_back=True):
        opened = self.run("begin", "--request", request, task=task)
        if handed_back and opened.get("ok"):
            # Most tests drive the moves themselves, as after live mode could not finish
            # the job and Jev handed a step back. handed_back=False is a session as begin leaves it.
            self.hand_back(True)
            self.patch_session(live_given=True)
        return opened

    def hand_back(self, value):
        self.patch_session(jev_handed_back=value)

    def patch_session(self, **values):
        path = self.home / "voice-inbox" / "phone-control" / "session.json"
        path.write_text(json.dumps({**json.loads(path.read_text()), **values}))

    def pause(self):
        self.ask_line("PAUSE")

    def go_on(self):
        self.ask_line("GOON")

    @property
    def broadcasts(self):
        path = self.dir / "broadcasts"
        return path.read_text().splitlines() if path.exists() else []

    def ask_line(self, op, sid="", look=""):
        return subprocess.run([str(self.dir / "line"), op, sid, str(self.dir), look],
                              capture_output=True, text=True, check=True).stdout.strip()

    def lapse(self):
        (self.dir / "banner").unlink()

    @property
    def line(self):
        return json.loads((self.dir / "line.json").read_text())

    @property
    def session(self):
        return json.loads((self.home / "voice-inbox" / "phone-control" / "session.json").read_text())

    def place(self, task):
        return self.home / "voice-inbox" / "phone-control" / f"waiting-{task}.json"

    @property
    def touched(self):
        path = self.dir / "touched"
        return path.read_text() if path.exists() else ""

    @property
    def banner(self):
        return (self.dir / "banner").exists()


@pytest.fixture()
def phone(tmp_path):
    return Phone(tmp_path)


def controlled(phone, value="personal"):
    path = phone.home / "voice-inbox" / "phone-control.json"
    path.write_text(json.dumps({**json.loads(path.read_text()), "controlled_by": value}))


@pytest.mark.parametrize("command,args", [
    ("ask", ("--purpose", "approve the sign-in")), ("begin", ("--request", REQUEST)),
    ("live", ("--say", "open the mail")), ("do", ("--goal", "open the mail")), ("screen", ()), ("tap", ("--x", "5", "--y", "5")),
    ("type", ("--text", "a")), ("swipe", ("--from", "1,2", "--to", "3,4")), ("key", ("--name", "home")),
    ("open", ("--url", "https://example.com")), ("launch", ("--package", "com.android.chrome")), ("jev-key", ())])
def test_a_profile_without_the_phone_hands_the_step_over(phone, command, args):
    controlled(phone)
    said = phone.run(command, *args)
    assert phone.code == 1 and not said["ok"]
    assert said["error"] == (
        "this profile does not use the phone; the personal profile does. Hand the step over: write what to do, "
        "in which app, what it needs to know from here and what counts as done into a file, run: "
        f"pa bus peer personal --task {TASK} --body-file <file>  and end your turn. "
        "Its answer arrives in this conversation.")
    assert not phone.touched and not phone.banner


@pytest.mark.parametrize("value", ["Personal", "my_work", "two words", ""])
def test_a_value_the_server_does_not_read_as_a_name_is_no_setting_here_either(phone, value):
    # phone-home.ts takes only such a name; refusing here while the worker rules still say to use the phone would be both.
    controlled(phone, value)
    assert phone.begin()["ok"] and phone.banner


def test_an_open_session_can_still_be_ended(phone):
    assert phone.begin()["ok"] and phone.banner
    controlled(phone)
    assert phone.run("tap", "--x", "5", "--y", "5")["ok"] is False
    assert phone.run("end")["ok"] and not phone.banner


@pytest.mark.parametrize("value", ["", 7, None])
def test_no_name_means_the_phone_is_this_profiles(phone, value):
    controlled(phone, value)
    assert phone.begin()["ok"] and phone.banner


def test_begin_act_end(phone):
    opened = phone.begin()
    assert opened["ok"] and phone.banner and "live --task" in opened["next"]
    assert phone.run("tap", "--x", "5", "--y", "2000")["ok"]
    assert "input tap 5 2000" in phone.touched
    assert phone.run("type", "--text", "it's a test")["ok"]
    assert "input text it's%sa%stest" in phone.touched
    seen = phone.run("screen", "--only", "both")
    assert os.path.exists(seen["image"])
    assert "hunter2" not in json.dumps(seen)
    assert phone.run("end")["banner"] == "gone"
    assert not phone.banner and not os.path.exists(seen["image"])
    before = phone.touched
    assert not phone.run("tap", "--x", "1", "--y", "1")["ok"]
    assert phone.touched == before


def test_every_move_goes_through_jev_first(phone):
    assert phone.begin(handed_back=False)["ok"]
    for move in (("tap", "--x", "5", "--y", "5"), ("type", "--text", "hi"),
                 ("swipe", "--from", "1,2", "--to", "3,4"), ("key", "--name", "back")):
        assert "through Jev" in phone.run(*move)["error"]
    assert phone.touched == ""
    assert phone.run("live", "--say", "open settings", "--wait", "0")["ok"]
    phone.set(**{"job-status": json.dumps({"finished": True, "status": "handed_back",
                                            "why": "several fit", "done": [], "did": []})})
    assert phone.run("do", "--goal", "open settings")["status"] == "handed_back"
    assert phone.run("tap", "--x", "5", "--y", "5")["ok"]
    phone.set(**{"job-status": json.dumps({"finished": True, "status": "done", "why": "every step is done",
                                            "done": ["open settings"], "did": ["tap"]})})
    assert phone.run("do", "--goal", "open settings")["status"] == "done"
    assert "through Jev" in phone.run("tap", "--x", "5", "--y", "5")["error"]


def test_tap_by_label_prefers_the_button_and_refuses_a_guess(phone):
    phone.begin()
    assert phone.run("tap", "--text", "authorize")["tapped"] == [540, 2050]
    before = phone.touched
    assert not phone.run("tap", "--text", "Copy")["ok"]
    assert not phone.run("tap", "--text", "Missing")["ok"]
    assert phone.touched == before


@pytest.mark.parametrize("over", [
    {"status": "pending"}, {"status": "cancelled"}, {"kind": "text"},
    {"prompt": "Shall I delete the old files?"}, {"answered_at": stamp(31)}])
def test_no_valid_yes_no_phone(phone, over):
    phone.question(**over)
    assert not phone.begin()["ok"] and not phone.banner


def test_a_no_is_a_no(phone):
    phone.answer.write_text("false")
    assert not phone.begin()["ok"] and not phone.banner


def test_a_yes_stays_in_its_conversation_and_works_once(phone):
    assert not phone.begin(task=OTHER)["ok"]
    assert phone.begin()["ok"]
    phone.run("end")
    assert not phone.begin()["ok"] and not phone.banner


def test_stop_is_final(phone):
    phone.begin()
    phone.set(mode="stopped")
    assert "stopped" in phone.run("tap", "--x", "1", "--y", "1")["error"]
    phone.set(mode="ok")
    assert not phone.run("tap", "--x", "1", "--y", "1")["ok"]
    assert phone.touched == ""


def test_lapsed_banner_comes_back_before_the_tap(phone):
    phone.begin()
    (phone.dir / "banner").unlink()
    assert phone.run("tap", "--x", "1", "--y", "1")["ok"] and phone.banner


def test_no_banner_no_tap(phone):
    phone.set(mode="no-app")
    assert not phone.begin()["ok"]
    phone.set(mode="ok")
    phone.begin()
    phone.set(mode="no-app")
    assert not phone.run("tap", "--x", "1", "--y", "1")["ok"]
    assert phone.touched == ""


def test_a_banner_still_in_the_way_means_no_touch(phone):
    phone.begin()
    phone.set(mode="stuck")
    assert "did not move" in phone.run("tap", "--x", "5", "--y", "100")["error"]
    assert phone.touched == ""
    phone.set(mode="ok")
    assert phone.run("tap", "--x", "5", "--y", "100")["ok"]


def test_a_banner_nobody_can_see_means_no_touch(phone):
    phone.set(hide="all")
    assert not phone.begin()["ok"] and not phone.banner
    phone.question("ir-dddddddddddd")
    phone.set(hide="none")
    assert phone.begin("ir-dddddddddddd")["ok"]
    phone.set(hide="all")
    assert "hides the banner" in phone.run("tap", "--x", "1", "--y", "1")["error"]
    assert not phone.run("screen")["ok"]
    assert phone.touched == ""


def test_a_protected_screen_gives_text_too(phone):
    phone.begin()
    phone.set(hide="base")
    seen = phone.run("screen")
    assert seen["items"] and "image" not in seen
    assert phone.run("tap", "--text", "Authorize")["tapped"] == [540, 2050]


@pytest.mark.parametrize("why", ["no-service", "no-window", "failed"])
def test_no_text_means_a_picture(phone, why):
    phone.begin()
    phone.set(**{"no-tree": why})
    seen = phone.run("screen")
    assert seen["ok"] and os.path.exists(seen["image"]) and seen["items"] == []
    assert "by position" in phone.run("tap", "--text", "Authorize")["error"]
    # What a press does there can only be told from the picture, so the assistant says it.
    assert "--shows" in phone.run("tap", "--x", "5", "--y", "9")["error"]
    assert "payment" in phone.run("tap", "--x", "5", "--y", "9", "--shows", "Pay Rs 450")["error"]
    assert phone.touched == "" and phone.run("tap", "--x", "5", "--y", "9", "--shows", "Next level")["ok"]


def test_an_older_app_that_says_denied_still_gives_a_picture(phone):
    phone.begin()
    phone.set(**{"no-tree": "denied"})
    seen = phone.run("screen")
    assert seen["ok"] and os.path.exists(seen["image"]) and seen["items"] == []


@pytest.mark.parametrize("size, y, edge", [
    ("1080x2400", 900, "bottom"), ("1080x2400", 1500, "top"),
    ("2400x1080", 900, "top"), ("2400x1080", 200, "bottom")])
def test_the_banner_moves_off_the_spot_however_the_phone_is_held(phone, size, y, edge):
    phone.begin()
    phone.set(size=size)
    assert phone.run("tap", "--x", "5", "--y", str(y))["ok"]
    assert (phone.dir / "edge").read_text().strip() == edge


def test_a_picture_is_taken_only_when_the_text_is_not_enough(phone):
    phone.begin()
    assert "image" in phone.run("screen", "--only", "image")
    plain = phone.run("screen")
    assert plain["items"] and "image" not in plain
    # The earlier picture is gone, so it cannot be mistaken for this screen.
    assert not (phone.home / "voice-inbox" / "phone-control" / "screen.png").exists()
    (phone.dir / "ui.xml").write_text('<hierarchy><node text="" bounds="[0,0][9,9]" /></hierarchy>')
    assert "image" in phone.run("screen")


def test_an_action_can_bring_back_the_new_screen(phone):
    phone.begin()
    done = phone.run("tap", "--x", "5", "--y", "2000", "--then", "both")
    assert done["tapped"] == [5, 2000] and done["items"] and os.path.exists(done["image"])
    only = phone.run("key", "--name", "back", "--then", "text")
    assert only["items"] and "image" not in only
    assert "items" not in phone.run("screen", "--only", "image")


def test_nothing_is_read_after_stop(phone):
    phone.begin()
    stub = phone.dir / "bin" / "input"
    # The screen is read once before the tap, to tell a payment; only a read after it counts here.
    stub.write_text(stub.read_text() + 'echo stopped > "$PHONE/mode"; rm -f "$PHONE/read"' + "\n")
    done = phone.run("tap", "--x", "1", "--y", "1", "--then", "both")
    assert "items" not in done and "image" not in done
    assert not (phone.dir / "read").exists()
    assert "stopped" in done.get("error", "")


def test_no_app_in_front_means_no_touch(phone):
    phone.begin()
    phone.set(front="none")
    assert "in front" in phone.run("tap", "--x", "1", "--y", "1")["error"]
    assert phone.touched == ""


def test_a_locked_phone_does_not_use_up_the_yes(phone):
    phone.set(lock="isKeyguardShowing=true")
    assert "locked" in phone.begin()["error"] and not phone.banner
    phone.set(lock="isKeyguardShowing=false")
    assert phone.begin()["ok"]


def test_a_locked_phone_is_left_alone(phone):
    phone.begin()
    phone.set(lock="isKeyguardShowing=true")
    assert "locked" in phone.run("tap", "--x", "1", "--y", "1")["error"]
    assert phone.touched == ""


def test_every_app_may_be_used_banks_and_password_apps_too(phone):
    phone.begin()
    phone.set(front="com.phonepe.app")  # pii-scan:ignore-line (public app package id)
    assert phone.run("tap", "--x", "1", "--y", "1")["ok"]
    assert phone.run("screen")["items"]
    assert phone.run("launch", "--package", "com.x8bit.bitwarden")["ok"]  # pii-scan:ignore-line (public app package id)


def test_an_app_is_opened_without_switching_auto_rotate_on(phone):
    phone.begin()
    assert phone.run("launch", "--package", "com.example.maps")["launched"] == "com.example.maps"
    assert "monkey" not in phone.touched  # it leaves auto-rotate on behind it
    assert "-f 0x10200000 -n com.example.maps/.Home" in phone.touched
    assert "not on the phone" in phone.run("launch", "--package", "com.no.such")["error"]


def test_time_runs_out(phone):
    phone.begin()
    path = phone.home / "voice-inbox" / "phone-control" / "session.json"
    state = json.loads(path.read_text())
    state["began"] -= 16 * 60
    path.write_text(json.dumps(state))
    assert "15 minutes" in phone.run("tap", "--x", "1", "--y", "1")["error"]
    assert phone.touched == "" and not phone.banner


def test_unreachable_phone_is_never_asked_about(phone):
    phone.online = ""
    assert "not reachable" in phone.run("ask", "--purpose", "approve the sign-in")["error"]


class App:
    """The phone app on its own link: answers the queued steps while adb is down."""

    def __init__(self, phone, **answers):
        self.phone = phone
        self.dir = phone.home / "voice-inbox" / "phone-control" / "remote"
        self.answers = {"ping": "pong", **answers}
        self.seen = []
        self.on = True
        self.thread = threading.Thread(target=self.serve, daemon=True)
        self.thread.start()

    def answer(self, name, sid, look=""):
        if name in ("queue", "end", "status", "paused-for") and name not in self.answers:
            return self.phone.ask_line(name, sid, look)
        if name not in ("queue", "end", "ping", "live-end", "status", "paused-for"):
            if self.phone.ask_line("beat", sid) == "none" and self.phone.ask_line("start", sid) == "busy":
                return "phone-busy"
            # PhoneRemote's "must-look": do and the live ops look for themselves.
            own = name == "do" or name.startswith("live-")
            held = self.phone.ask_line("peek", sid, "look" if own else look)
            if held in ("paused", "look-first", "pause-over"):
                return held
        value = self.answers.get(name, "done")
        if isinstance(value, list):
            value = value.pop(0) if len(value) > 1 else value[0]
        if (name == "do" and value.startswith("job:") or name == "live-say" and value == "ok"
                or look and (name == "read" and value.startswith("tree:")
                             or name == "picture" and value.startswith("jpeg:"))):
            self.phone.ask_line("looked", sid)
        return value

    def serve(self):
        while self.on:
            for path in self.dir.glob("*.op.json") if self.dir.exists() else []:
                op = json.loads(path.read_text())
                path.unlink()
                self.seen.append(op)
                (self.dir / (op["id"] + ".result.json")).write_text(
                    json.dumps({"id": op["id"], "result": self.answer(op["op"], op["sid"], op.get("for", ""))}))
            time.sleep(0.02)


@pytest.fixture()
def app(phone):
    phone.online = ""
    tree = "tree:5:" + base64.b64encode(gzip.compress(UI.encode())).decode()
    pretend = App(phone, read=tree, picture="jpeg:" + base64.b64encode(b"\xff\xd8pic").decode())
    yield pretend
    pretend.on = False
    pretend.thread.join()


def test_every_move_works_over_the_apps_own_link(phone, app):
    opened = phone.begin()
    assert opened["ok"] and opened["via"] == "app"
    assert phone.run("tap", "--text", "Authorize")["tapped"] == [540, 2050]
    assert phone.run("type", "--text", "hello")["typed"] == 5
    assert phone.run("key", "--name", "back")["key"] == "back"
    assert phone.run("swipe", "--from", "500,1800", "--to", "500,600")["via"] == "app"
    made = [{k: v for k, v in op.items() if k not in ("id", "sid")} for op in app.seen
            if op["op"] in ("tap", "type", "key", "swipe")]
    assert made == [
        {"op": "tap", "x": "540", "y": "2050", "label": "Authorize"},
        {"op": "type", "text": "hello"},
        {"op": "key", "name": "back"},
        {"op": "swipe", "x": "500", "y": "1800", "x2": "500", "y2": "600"}]
    assert phone.touched == ""
    assert phone.run("end")["session"] == "closed"


def test_the_phone_is_found_on_a_new_wireless_debugging_port(phone):
    phone.online = "9.9.9.9:41000\tdevice\n1.2.3.4:40557\tdevice"
    opened = phone.begin()
    assert opened["ok"] and "via" not in opened
    assert phone.session["serial"] == "1.2.3.4:40557"


def test_the_key_moves_an_app_session_to_adb_once_adb_is_back(phone, app):
    assert phone.begin()["via"] == "app"
    assert "adb only" in phone.run("jev-key", TYPESAFE_API_KEY="k-123")["error"]
    assert phone.session["via"] == "app"
    phone.online = "1.2.3.4:40557\tdevice"
    assert phone.run("jev-key", TYPESAFE_API_KEY="k-123")["ok"]
    assert "via" not in phone.session and phone.session["serial"] == "1.2.3.4:40557"
    assert phone.run("end")["session"] == "closed"


def test_the_apps_link_gives_a_picture_when_asked_or_when_there_is_no_text(phone, app):
    phone.begin()
    assert "image" not in phone.run("screen")
    seen = phone.run("screen", "--only", "image")
    assert seen["image"].endswith("screen.jpg") and "items" not in seen
    assert os.path.exists(seen["image"])
    app.answers["read"] = "tree-none:no window"
    assert phone.run("screen")["image"].endswith("screen.jpg")
    assert "items" in phone.run("key", "--name", "back", "--then", "text")


def test_a_move_the_app_could_not_make_is_an_error_and_jev_still_goes_first(phone, app):
    phone.begin(handed_back=False)
    assert "go through Jev" in phone.run("tap", "--x", "1", "--y", "1")["error"]
    phone.hand_back(True)
    for answer, words in (("nothing-there", "nothing to press"), ("needs-adb", "needs adb"), ("bad-op", "2.1.36")):
        app.answers["tap"] = answer
        assert words in phone.run("tap", "--x", "1", "--y", "1")["error"]
    app.answers["tap"] = "stopped"
    assert "pressed Stop" in phone.run("tap", "--x", "1", "--y", "1")["error"]
    assert "no phone session" in phone.run("tap", "--x", "1", "--y", "1")["error"]


def test_member_is_refused(phone):
    assert phone.run("begin", "--request", REQUEST, PA_WORKER_TENANT_ROLE="member") == {}
    assert not phone.banner


def test_live_starts_says_and_reports(phone):
    assert phone.begin()["ok"]
    out = phone.run("live", "--say", "turn on the café light", "--wait", "0")
    assert out["ok"] and out["state"] == "working"
    assert (phone.dir / "live-said").read_text() == "turn on the café light"
    lines = (phone.dir / "live").read_text().splitlines()
    assert lines[:2] == ["live-status", "live-start"]
    assert lines.index("live-start") < lines.index("live-say")
    state = json.loads((phone.home / "voice-inbox" / "phone-control" / "session.json").read_text())
    assert state["live"] is True


def test_live_asking_state(phone):
    phone.begin()
    phone.set(**{"live-on": "1", "live-answer": "asking | Which option do you want?"})
    out = phone.run("live", "--wait", "5")
    assert out["ok"] and out["state"] == "asking" and out["said"] == "Which option do you want?"
    assert "asking a question" in out["note"] and "screen" in out["note"]


def test_live_stopped_banner_sends_nothing(phone):
    phone.begin()
    phone.set(mode="stopped")
    out = phone.run("live", "--say", "do the thing", "--wait", "0")
    assert not out["ok"] and "stopped" in out["error"]
    assert not (phone.dir / "live").exists()
    assert not (phone.dir / "live-on").exists()
    assert not (phone.dir / "live-said").exists()
    assert not phone.banner


def test_live_over_the_apps_link_starts_says_and_reports(phone, app):
    opened = phone.begin()
    assert opened["ok"] and opened["via"] == "app"
    app.answers.update({"live-start": "ok", "live-say": "ok",
                        "live-status": ["off", "off", "working | turn on the light"]})
    out = phone.run("live", "--say", "turn on the café light", "--wait", "0")
    assert out["ok"] and out["state"] == "working" and out["said"] == "turn on the light"
    live = [{k: v for k, v in op.items() if k not in ("id", "sid")}
            for op in app.seen if op["op"].startswith("live-")]
    assert live == [
        {"op": "live-status"},
        {"op": "live-start"},
        {"op": "live-status"},
        {"op": "live-status"},
        {"op": "live-say", "text": "turn on the café light"},
        {"op": "live-status"}]
    state = json.loads((phone.home / "voice-inbox" / "phone-control" / "session.json").read_text())
    assert state["live"] is True
    assert all(op["sid"] == state["sid"] for op in app.seen if op["op"].startswith("live-"))
    assert phone.touched == ""


def test_live_asking_over_the_apps_link(phone, app):
    assert phone.begin()["ok"]
    app.answers["live-status"] = "asking | Which option do you want?"
    out = phone.run("live", "--wait", "5")
    assert out["ok"] and out["state"] == "asking" and out["said"] == "Which option do you want?"
    assert "asking a question" in out["note"] and "screen" in out["note"]
    assert [op["op"] for op in app.seen if op["op"].startswith("live-")] == ["live-status"]


def test_live_stopped_over_the_apps_link_sends_nothing_more(phone, app):
    assert phone.begin()["ok"]
    app.answers["live-status"] = "stopped"
    out = phone.run("live", "--say", "open settings", "--wait", "0")
    assert not out["ok"] and "stopped" in out["error"]
    ops = [op["op"] for op in app.seen]
    assert "live-start" not in ops and "live-say" not in ops and "end" in ops
    assert "no phone session" in phone.run("live", "--wait", "0")["error"]


def test_end_over_the_apps_link_turns_live_mode_off(phone, app):
    assert phone.begin()["ok"]
    app.answers.update({"live-start": "ok", "live-say": "ok",
                        "live-status": ["off", "working | "]})
    assert phone.run("live", "--say", "open the clock", "--wait", "0")["ok"]
    done = phone.run("end")
    assert done["ok"] and done["session"] == "closed"
    ops = [op["op"] for op in app.seen]
    assert "live-end" in ops and ops.index("live-end") < ops.index("end")
    state = json.loads((phone.home / "voice-inbox" / "phone-control" / "session.json").read_text())
    assert "live" not in state


def test_live_over_an_old_app_says_to_use_do(phone, app):
    assert phone.begin()["ok"]
    app.answers["live-status"] = "bad-op"
    out = phone.run("live", "--say", "open settings", "--wait", "0")
    assert not out["ok"] and "old" in out["error"] and "do" in out["error"]
    assert not any(op["op"] in ("live-start", "live-say") for op in app.seen)


def test_end_turns_live_mode_off(phone):
    phone.begin()
    out = phone.run("live", "--say", "open the clock", "--wait", "0")
    assert out["ok"] and (phone.dir / "live-on").exists()
    done = phone.run("end")
    assert done["ok"] and done["banner"] == "gone"
    assert not (phone.dir / "live-on").exists()
    assert (phone.dir / "live").read_text().splitlines()[-1] == "live-end"
    state = json.loads((phone.home / "voice-inbox" / "phone-control" / "session.json").read_text())
    assert "live" not in state


# --- Live mode first (31 Dec 2026) -----------------------------------------------

DONE = {"finished": True, "status": "done", "why": "every step is done", "done": ["open settings"], "did": ["tap"]}
REASON = "live mode stopped half way through"


def assert_live_first(text):
    assert 'live --task T --say "..."' in text and "screen" in text and "do" in text
    assert "every move goes through Jev: do --goal" not in text


def jobs(phone):
    path = phone.dir / "jobs"
    return path.read_text().splitlines() if path.exists() else []


def job_done(app):
    app.answers["do"] = "job:" + base64.b64encode(json.dumps(DONE).encode()).decode()


def test_begin_says_to_give_the_request_to_live_mode(phone):
    opened = phone.begin(handed_back=False)
    assert_live_first(opened["next"])
    assert "link" in opened["next"] and "names" in opened["next"]


def test_begin_says_it_over_the_apps_link_too(phone, app):
    assert_live_first(phone.begin(handed_back=False)["next"])


def test_do_waits_for_live_mode_and_the_refusal_costs_nothing(phone):
    phone.set(**{"job-status": json.dumps(DONE)})
    phone.begin(handed_back=False)
    before = phone.session
    refused = phone.run("do", "--goal", "open settings")
    assert not refused["ok"] and "--not-live" in refused["error"]
    assert_live_first(refused["error"])
    assert phone.touched == "" and jobs(phone) == [] and not (phone.dir / "live").exists()
    assert phone.banner and phone.session == before
    # The same session, no new yes.
    assert phone.run("live", "--say", "open settings", "--wait", "0")["ok"]
    assert phone.run("do", "--goal", "open settings")["status"] == "done"
    assert len(jobs(phone)) == 1


def test_asking_how_live_mode_is_does_not_open_do(phone):
    phone.begin(handed_back=False)
    assert phone.run("live", "--wait", "0")["ok"]
    assert "--not-live" in phone.run("do", "--goal", "open settings")["error"] and jobs(phone) == []


def test_words_live_mode_did_not_take_do_not_open_do(phone, app):
    phone.begin(handed_back=False)
    app.answers.update({"live-status": "listening | ", "live-say": "not-done"})
    assert "did not take" in phone.run("live", "--say", "open settings", "--wait", "0")["error"]
    assert "--not-live" in phone.run("do", "--goal", "open settings")["error"]
    assert not any(op["op"] == "do" for op in app.seen)


def test_a_new_session_waits_for_live_mode_again(phone):
    phone.begin(handed_back=False)
    assert phone.run("live", "--say", "open settings", "--wait", "0")["ok"]
    phone.question("ir-dddddddddddd")
    phone.begin("ir-dddddddddddd", handed_back=False)
    assert "--not-live" in phone.run("do", "--goal", "open settings")["error"] and jobs(phone) == []


def test_do_goes_with_a_reason_why_live_mode_cannot(phone):
    phone.set(**{"job-status": json.dumps(DONE)})
    phone.begin(handed_back=False)
    out = phone.run("do", "--goal", "open settings", "--not-live", REASON)
    assert out["status"] == "done" and out["not_live"] == REASON
    assert phone.session["not_live"] == REASON
    # The reason is for that call only; it does not stand in for live mode.
    assert "--not-live" in phone.run("do", "--goal", "open settings")["error"] and len(jobs(phone)) == 1


def test_do_goes_with_a_reason_over_the_apps_link(phone, app):
    job_done(app)
    phone.begin(handed_back=False)
    assert "--not-live" in phone.run("do", "--goal", "open settings")["error"]
    assert not any(op["op"] == "do" for op in app.seen)
    out = phone.run("do", "--goal", "open settings", "--not-live", REASON)
    assert out["via"] == "app" and out["not_live"] == REASON and phone.session["not_live"] == REASON


@pytest.mark.parametrize("reason", ["", "no", "   too short    ", "123456789"])
def test_a_reason_too_short_is_refused(phone, reason):
    phone.set(**{"job-status": json.dumps(DONE)})
    phone.begin(handed_back=False)
    refused = phone.run("do", "--goal", "open settings", "--not-live", reason)
    assert not refused["ok"] and "at least 10 characters" in refused["error"]
    assert jobs(phone) == [] and phone.touched == "" and phone.banner and "not_live" not in phone.session


def test_a_phone_app_too_old_for_live_mode_opens_do(phone, app):
    job_done(app)
    phone.begin(handed_back=False)
    app.answers["live-status"] = "bad-op"
    assert "use do instead" in phone.run("live", "--say", "open settings", "--wait", "0")["error"]
    assert phone.run("do", "--goal", "open settings")["status"] == "done"


def test_the_documented_sign_in_command_is_taken_right_after_begin(phone):
    with open(os.path.join(os.path.dirname(SCRIPT), "..", "..", "..", "docs", "assistant-signin.md"),
              encoding="utf-8") as handle:
        line = re.search(r"`phone_control\.py (do --task [^`]+)`", handle.read()).group(1)
    words = shlex.split(line.replace("<this task>", TASK))
    assert words[:3] == ["do", "--task", TASK]
    phone.set(**{"job-status": json.dumps(DONE)})
    handed_over(phone)
    assert phone.run("begin", "--signin", "claude")["ok"]
    out = phone.run("do", *words[3:])
    assert out["status"] == "done" and "secret code" in out["not_live"]


def test_the_help_says_live_mode_first(phone):
    for args in (["--help"], ["do", "--help"]):
        said = subprocess.run([sys.executable, SCRIPT, *args], capture_output=True, text=True, check=True).stdout
        said = " ".join(said.split())
        assert "--not-live" in said and "live mode" in said
        assert "Use this first for every job" not in said


# --- Payments (27 Dec 2026) ------------------------------------------------------

PAY_UI = """<hierarchy>
<node text="To pay Rs 450 to Ravi Kumar" package="com.personalagentos.voiceinbox" bounds="[0,0][1080,90]" />
<node text="{payee}" bounds="[0,300][1080,400]" />
<node clickable="true" bounds="[0,2000][1080,2100]"><node text="Pay {amount}" bounds="[400,2020][600,2080]" /></node>
<node text="Help" clickable="true" bounds="[0,500][100,600]" />
</hierarchy>"""


def pay_screen(phone, payee="Ravi Kumar", amount="₹450", purpose="pay Rs 450 to Ravi Kumar"):
    import phone_control as pc
    (phone.dir / "ui.xml").write_text(PAY_UI.format(payee=payee, amount=amount), encoding="utf-8")
    phone.question(prompt=pc.PROMPT_HEAD + purpose + pc.PROMPT_TAIL)
    assert phone.begin()["ok"]


BUTTON = ("--x", "500", "--y", "2050")
SLIDE = ("swipe", "--from", "500,2050", "--to", "1000,2060")


def test_the_approved_payment_is_pressed(phone):
    pay_screen(phone)
    assert phone.run("tap", *BUTTON)["ok"] and "input tap 500 2050" in phone.touched
    assert phone.run(*SLIDE)["ok"]


@pytest.mark.parametrize("over", [
    {"amount": "₹4,500"}, {"payee": "Ravi Sharma"}, {"purpose": "open the payment app"}, {"purpose": "approve the sign-in"}])
def test_a_payment_the_yes_does_not_cover_is_not_pressed(phone, over):
    # Our own banner repeats the approved words; they must not count as the screen's.
    pay_screen(phone, **over)
    for press in (("tap", *BUTTON), SLIDE):
        assert "looks like a payment" in phone.run(*press)["error"]
    if "amount" not in over:
        assert "looks like a payment" in phone.run("key", "--name", "enter")["error"]
    assert phone.touched == ""
    assert phone.run("tap", "--text", "Help")["ok"] and phone.run("key", "--name", "back")["ok"]
    assert phone.run("swipe", "--from", "500,2050", "--to", "500,600")["ok"]


def test_payments_over_the_apps_link_too(phone, app):
    tree = PAY_UI.format(payee="Ravi Kumar", amount="₹900")
    app.answers["read"] = "tree:5:" + base64.b64encode(gzip.compress(tree.encode())).decode()
    pay_screen(phone)
    assert "looks like a payment" in phone.run("tap", *BUTTON)["error"]
    assert not [op for op in app.seen if op["op"] == "tap"]


def test_live_mode_gets_no_yes_to_another_payment(phone):
    pay_screen(phone, amount="₹900")
    (phone.dir / "live-on").touch()
    phone.set(**{"live-answer": "asking | Ravi Kumar, ₹900 in GPay. Pay? Say yes or no."})
    assert "looks like a payment" in phone.run("live", "--say", "yes", "--wait", "0")["error"]
    assert not (phone.dir / "live-said").exists()
    assert phone.run("live", "--say", "No.", "--wait", "0")["ok"]
    (phone.dir / "ui.xml").write_text(PAY_UI.format(payee="Ravi Kumar", amount="₹450"), encoding="utf-8")
    phone.set(**{"live-answer": "asking | Ravi Kumar, ₹450 in GPay. Pay? Say yes or no."})
    assert phone.run("live", "--say", "yes", "--wait", "0")["ok"]


def test_a_payment_question_must_name_amount_and_payee(phone):
    for vague in ("pay Ravi", "buy the shoes", "send Rs 450"):
        assert "about money" in phone.run("ask", "--purpose", vague)["error"]


def test_one_yes_opens_one_session_however_many_begin_at_once(phone):
    """Both have looked at the yes and stand in line when the first one gets the phone."""
    phone.db.execute("INSERT INTO tasks VALUES ('vi-eeeeeeeeeeee', 'conv-1', 'op')")
    phone.db.commit()
    phone.question(SECOND, by=OTHER)
    assert phone.begin(SECOND, task=OTHER)["ok"]
    said = []
    env = {**os.environ, "PA_HOME": str(phone.home), "PHONE": str(phone.dir), "PHONE_ONLINE": phone.online,
           "PA_WORKER_TENANT_ROLE": ""}
    runs = [subprocess.Popen([sys.executable, SCRIPT, "begin", "--task", task, "--request", REQUEST, "--wait", "40"],
                             stdout=subprocess.PIPE, text=True, env=env) for task in (TASK, "vi-eeeeeeeeeeee")]
    deadline = time.time() + 30
    while len(phone.line["line"]) < 2 and time.time() < deadline:
        time.sleep(0.2)
    assert phone.run("end", task=OTHER)["ok"]
    while all(run.poll() is None for run in runs) and time.time() < deadline + 20:
        time.sleep(0.2)
    first = next(run for run in runs if run.poll() is not None)
    said.append(json.loads(first.communicate()[0].splitlines()[-1]))
    assert said[0]["session"] == "open"
    phone.ask_line("end", phone.session["sid"])
    other = next(run for run in runs if run is not first)
    said.append(json.loads(other.communicate(timeout=60)[0].splitlines()[-1]))
    assert "already used" in said[1]["error"] and not phone.banner


# --- One line for everyone who wants the phone (25 Dec 2026) -------------------

SECOND = "ir-dddddddddddd"


@pytest.fixture()
def two(phone):
    """The other task on the same machine has a yes of its own."""
    phone.question(SECOND, by=OTHER)
    return phone


@pytest.fixture()
def elsewhere(phone, tmp_path):
    """Another computer or profile: its own PA_HOME, the same phone."""
    (tmp_path / "two").mkdir()
    second = Phone(tmp_path / "two")
    second.dir = phone.dir
    return second


def test_a_second_task_waits_and_gets_the_phone_with_the_same_yes(two):
    assert two.begin()["ok"]
    first = two.line["holder"]
    out = two.run("begin", "--request", SECOND, "--wait", "0", task=OTHER)
    assert out["ok"] and out["session"] == "waiting" and out["place"] == 1 and "same --request" in out["next"]
    assert two.code == 0 and two.line["holder"] == first and two.banner
    sid = json.loads(two.place(OTHER).read_text())["sid"]
    assert two.run("tap", "--x", "1", "--y", "1")["ok"]  # the holder goes on
    assert two.run("end")["ok"]
    assert two.run("begin", "--request", SECOND, "--wait", "0", task=OTHER)["session"] == "open"
    assert two.line["holder"] == sid == two.session["sid"] and not two.place(OTHER).exists()
    assert "no phone session" in two.run("tap", "--x", "1", "--y", "1")["error"]
    assert "already used" in two.run("begin", "--request", REQUEST)["error"]
    assert two.run("end", task=OTHER)["ok"] and not two.banner
    assert "already used" in two.run("begin", "--request", SECOND, task=OTHER)["error"]


def test_a_waiting_begin_goes_on_by_itself_when_the_phone_is_free(two):
    two.begin()
    timer = threading.Timer(1.5, lambda: two.ask_line("end", two.line["holder"]))
    timer.start()
    began = time.time()
    assert two.run("begin", "--request", SECOND, "--wait", "30", task=OTHER)["session"] == "open"
    timer.join()
    assert time.time() - began < 20


def test_another_computer_waits_and_a_lapsed_holder_cannot_take_the_phone_back(phone, elsewhere):
    phone.begin()
    assert elsewhere.run("begin", "--request", REQUEST, "--wait", "0")["place"] == 1
    phone.lapse()
    # Next in line comes before the old holder's own restart, and once on, it stays on.
    assert elsewhere.begin()["session"] == "open"
    holder = phone.line["holder"]
    assert "another request has the phone" in phone.run("tap", "--x", "1", "--y", "1")["error"]
    assert phone.touched == "" and phone.session["closed"] == "busy"
    assert phone.line["holder"] == holder and phone.banner
    assert elsewhere.run("tap", "--x", "2", "--y", "2")["ok"]


def test_a_lapsed_holder_gives_way_to_whoever_is_next(phone, elsewhere):
    phone.begin()
    elsewhere.run("begin", "--request", REQUEST, "--wait", "0")
    phone.lapse()
    assert "another request has the phone" in phone.run("tap", "--x", "1", "--y", "1")["error"]
    assert phone.touched == ""


def test_first_come_first_served(two, elsewhere):
    two.begin()
    assert two.run("begin", "--request", SECOND, "--wait", "0", task=OTHER)["place"] == 1
    assert elsewhere.run("begin", "--request", REQUEST, "--wait", "0")["place"] == 2
    two.run("end")
    assert elsewhere.run("begin", "--request", REQUEST, "--wait", "0")["session"] == "waiting"
    assert two.run("begin", "--request", SECOND, "--wait", "0", task=OTHER)["session"] == "open"


def test_stop_is_final_for_those_waiting_too(phone, elsewhere):
    phone.begin()
    elsewhere.run("begin", "--request", REQUEST, "--wait", "0")
    phone.ask_line("STOP")
    out = elsewhere.run("begin", "--request", REQUEST, "--wait", "0")
    assert "pressed Stop" in out["error"] and elsewhere.code == 3
    assert not elsewhere.place(TASK).exists() and not phone.banner
    assert "already used" in elsewhere.run("begin", "--request", REQUEST)["error"]
    assert not phone.banner
    assert "pressed Stop" in phone.run("tap", "--x", "1", "--y", "1")["error"] and phone.code == 3


def test_a_yes_that_runs_out_leaves_the_line(phone, elsewhere):
    phone.begin()
    elsewhere.run("begin", "--request", REQUEST, "--wait", "0")
    assert len(phone.line["line"]) == 1
    elsewhere.question(answered_at=stamp(31))
    assert "ask again" in elsewhere.run("begin", "--request", REQUEST)["error"]
    assert phone.line["line"] == [] and not elsewhere.place(TASK).exists() and phone.banner
    elsewhere.question(SECOND, answered_at=stamp(30 - 2 / 60))  # two seconds left
    assert "ran out" in elsewhere.run("begin", "--request", SECOND, "--wait", "20")["error"]
    assert phone.line["line"] == [] and not elsewhere.place(TASK).exists() and phone.banner


def test_a_locked_phone_keeps_the_place(two):
    two.begin()
    two.run("begin", "--request", SECOND, "--wait", "0", task=OTHER)
    sid = json.loads(two.place(OTHER).read_text())["sid"]
    two.set(lock="isKeyguardShowing=true")
    assert "locked" in two.run("begin", "--request", SECOND, "--wait", "0", task=OTHER)["error"]
    assert [e[0] for e in two.line["line"]] == [sid]
    two.set(lock="isKeyguardShowing=false")
    two.run("end")
    assert two.run("begin", "--request", SECOND, task=OTHER)["session"] == "open"
    assert two.session["sid"] == sid


def test_end_gives_up_the_place(two):
    two.begin()
    two.run("begin", "--request", SECOND, "--wait", "0", task=OTHER)
    assert two.run("end", task=OTHER)["ok"]
    assert two.line["line"] == [] and two.banner and not two.place(OTHER).exists()


def test_end_is_sure_even_when_the_next_banner_is_up(phone, elsewhere):
    phone.begin()
    phone.lapse()
    assert elsewhere.begin()["ok"]
    assert phone.run("end")["ok"] and phone.banner


def test_a_new_yes_replaces_the_tasks_own_session_without_waiting(phone):
    phone.begin()
    phone.question(SECOND)
    assert phone.run("begin", "--request", SECOND, "--wait", "0")["session"] == "open"


def test_the_line_is_the_same_over_the_apps_link(phone, app, elsewhere):
    assert elsewhere.begin()["ok"]  # this one over adb
    assert phone.run("begin", "--request", REQUEST, "--wait", "0")["place"] == 1
    assert elsewhere.run("end")["ok"]
    opened = phone.begin()
    assert opened["session"] == "open" and opened["via"] == "app"
    assert [op["op"] for op in app.seen] == ["queue", "queue"] and app.seen[0]["sid"] == app.seen[1]["sid"]
    phone.lapse()
    elsewhere.question(SECOND)
    assert elsewhere.begin(SECOND)["ok"]
    assert "another request has the phone" in phone.run("tap", "--x", "1", "--y", "1")["error"]
    assert phone.session["closed"] == "busy" and phone.banner


def test_an_old_phone_app_is_named(phone):
    phone.set(mode="old")
    assert "too old" in phone.begin()["error"] and not phone.banner and not phone.place(TASK).exists()


def test_an_old_phone_app_is_named_over_its_link_and_let_go(phone, app):
    app.answers["queue"] = "bad-op"
    assert "too old" in phone.begin()["error"] and not phone.place(TASK).exists()
    assert app.seen[-1]["op"] == "end"  # its banner came up on the way


def test_an_assistant_the_phone_does_not_allow_is_told_so_and_keeps_its_yes(phone, app):
    app.answers["queue"] = "not-allowed"
    said = phone.begin()["error"]
    assert "not allowed to control this phone" in said and "Phone control" in said
    assert not phone.place(TASK).exists()
    del app.answers["queue"]
    assert phone.begin()["ok"]  # the same yes, once the operator allowed it
    app.answers["tap"] = app.answers["read"] = "not-allowed"
    assert "not allowed" in phone.run("screen")["error"]


def test_a_phone_that_does_not_allow_it_is_never_asked_about(phone, app):
    app.answers["ping"] = "not-allowed"
    assert "not allowed to control this phone" in phone.run("ask", "--purpose", "read one line")["error"]


def test_a_private_app_on_the_screen_is_left_to_the_operator(phone, app):
    assert phone.begin()["ok"]
    for name in ("read", "picture", "tap", "key"):
        app.answers[name] = "private-app"
    for command in (["screen"], ["screen", "--only", "image"], ["tap", "--x", "5", "--y", "6"], ["key", "--name", "back"]):
        answer = phone.run(*command)
        assert not answer["ok"] and "full access is off" in answer["error"], command
    assert phone.run("end")["session"] == "closed"


def control(phone, monkeypatch):
    sys.path.insert(0, os.path.dirname(SCRIPT))
    import phone_control as pc
    for name, value in (("PA_HOME", phone.home), ("PHONE", phone.dir), ("PHONE_ONLINE", phone.online)):
        monkeypatch.setenv(name, str(value))
    return pc


def test_a_task_still_running_never_writes_over_the_next_ones_session(two, monkeypatch):
    two.begin()
    old = two.session
    two.lapse()
    two.begin(SECOND, task=OTHER)
    seen = two.run("screen", "--only", "image", task=OTHER)["image"]
    new = two.session
    pc = control(two, monkeypatch)
    assert not pc.save_state(dict(old, live=True))
    assert pc.close(pc.load_config(), dict(old), "done")
    with pytest.raises(SystemExit):
        pc.seen_screen("", "text", TASK)
    with pytest.raises(SystemExit):
        pc.lost_phone(dict(old))
    assert two.session == new and os.path.exists(seen) and two.banner


def test_the_wait_is_told_once_and_never_breaks_the_command(two, monkeypatch, capsys):
    two.begin()
    pc = control(two, monkeypatch)
    ran = []
    real = subprocess.run

    def run(command, **how):
        if "task_telemetry.py" in str(command):
            ran.append(command)
            raise OSError("no telemetry")
        return real(command, **how)
    monkeypatch.setattr(pc.subprocess, "run", run)
    for _ in range(2):
        pc.main(["begin", "--task", OTHER, "--request", SECOND, "--wait", "1"])
        assert json.loads(capsys.readouterr().out)["session"] == "waiting"
    assert len(ran) == 1 and ran[0][-1] == "Waiting for the phone: another request is using it."


def test_the_place_is_read_from_the_phones_answer():
    sys.path.insert(0, os.path.dirname(SCRIPT))
    import phone_control as pc
    assert pc.banner_state('Broadcast completed: result=0, data="waiting-2"') == "waiting-2"


def handed_over(phone, minutes_ago=0):
    folder = phone.home / "auth"
    folder.mkdir(exist_ok=True)
    (folder / "assistant-signin-claude").write_text(stamp(minutes_ago))
    (folder / "standing.json").write_text(json.dumps({"t": {"conversation_id": "conv-1"}}))


def test_a_sign_in_handed_to_the_assistant_needs_no_question_and_opens_once(phone):
    handed_over(phone)
    opened = phone.run("begin", "--signin", "claude")
    assert opened["ok"] and phone.banner
    assert opened["purpose"] == "To approve your assistant's own Claude sign-in"
    assert phone.run("end")["ok"]
    assert "already used" in phone.run("begin", "--signin", "claude")["error"] and not phone.banner


@pytest.mark.parametrize("minutes,task,provider", [
    (None, TASK, "claude"), (241, TASK, "claude"), (0, OTHER, "claude"), (0, TASK, "codex")])
def test_only_the_sign_in_that_was_handed_over_opens_the_phone(phone, minutes, task, provider):
    if minutes is not None:
        handed_over(phone, minutes)
    refused = phone.run("begin", "--signin", provider, task=task)
    assert not refused["ok"] and "use ask" in refused["error"]
    assert not phone.touched and not phone.banner


def test_a_handed_over_sign_in_does_not_open_a_locked_phone(phone):
    handed_over(phone)
    phone.set(lock="isKeyguardShowing=true")
    assert "locked" in phone.run("begin", "--signin", "claude")["error"] and not phone.banner
    phone.set(lock="isKeyguardShowing=false")
    assert phone.run("begin", "--signin", "claude")["ok"]


# --- Pause (31 Dec 2026, app 2.1.85) ---------------------------------------------

P = ("paused: the operator paused this and is using the phone; nothing more is touched. Run wait --task T "
     "(up to 240 s, may be repeated), then screen before anything else.")
L = ("the operator paused this and used the phone themselves; nothing more was touched. Run screen before "
     "anything else, then go on with the request from what it shows.")
O = ("the pause ended without a go on (after 30 minutes, or the phone app was restarted), so this session is "
     "over; ask again if more is needed")
N1 = "run screen before anything else, then go on with the request from what it shows"
N2 = "run wait again, or end to give up"
DONE_MOVE = "the move before it was done; "

MOVES = {
    "screen": ("screen",), "tap": ("tap", "--x", "5", "--y", "2000"), "type": ("type", "--text", "hi"),
    "swipe": ("swipe", "--from", "500,1800", "--to", "500,600"), "key": ("key", "--name", "back"),
    "open": ("open", "--url", "https://example.com"), "launch": ("launch", "--package", "com.example.maps"),
    "do": ("do", "--goal", "open settings"), "live": ("live", "--say", "open settings", "--wait", "0")}


def assert_held(phone, out, error, code=4):
    assert (phone.code, out.get("error")) == (code, error)
    assert out["ok"] is False


@pytest.mark.parametrize("move", sorted(MOVES))
def test_paused_nothing_is_touched(phone, move):
    assert phone.begin()["ok"]
    phone.pause()
    assert_held(phone, phone.run(*MOVES[move]), P)
    assert phone.touched == "" and jobs(phone) == [] and not (phone.dir / "live-said").exists()
    assert not (phone.dir / "shots").exists() and not (phone.dir / "read").exists()


@pytest.mark.parametrize("move", sorted(MOVES))
def test_paused_nothing_is_touched_over_the_apps_link(phone, app, move):
    assert phone.begin()["ok"]
    phone.pause()
    before = len(app.seen)
    assert_held(phone, phone.run(*MOVES[move]), P)
    assert phone.touched == "" and len(app.seen) == before + 1


@pytest.mark.parametrize("guard,move", [
    (2, "tap"), (1, "type"), (1, "swipe"), (1, "key"), (1, "open"), (1, "launch")])
def test_a_pause_between_the_guard_and_the_touch_stops_it(phone, guard, move):
    assert phone.begin()["ok"]
    phone.set(**{"pause-at-guard": f"{guard} PAUSE"})
    assert_held(phone, phone.run(*MOVES[move]), P)
    assert phone.touched == ""


def test_long_text_stops_between_its_parts(phone):
    assert phone.begin()["ok"]
    text = "a" * 39 + " " + "b" * 60
    assert phone.run("type", "--text", text)["typed"] == 100
    assert phone.touched.splitlines() == [
        "input text " + "a" * 39 + "%s", "input text " + "b" * 40, "input text " + "b" * 20]
    (phone.dir / "touched").unlink()
    phone.set(**{"on-input": "PAUSE"})
    assert_held(phone, phone.run("type", "--text", text), P)
    assert phone.touched.splitlines() == ["input text " + "a" * 39 + "%s"]


def test_after_go_on_the_screen_is_looked_at_first(phone):
    assert phone.begin()["ok"]
    phone.pause()
    phone.go_on()
    assert_held(phone, phone.run("tap", "--x", "5", "--y", "2000"), L)
    assert phone.touched == "" and "looked " not in phone.broadcasts
    assert phone.run("screen")["items"]
    assert "read look" in phone.broadcasts and "looked " in phone.broadcasts
    assert phone.run("tap", "--x", "5", "--y", "2000")["ok"]
    assert "input tap 5 2000" in phone.touched


def test_go_on_between_the_payment_reading_and_the_tap_refuses_the_tap(phone):
    assert phone.begin()["ok"]
    phone.set(**{"pause-at-guard": "2 PAUSE GOON"})
    assert_held(phone, phone.run("tap", "--x", "5", "--y", "2000"), L)
    assert phone.touched == ""


def test_a_screen_that_was_not_read_is_not_looked_at(phone):
    assert phone.begin()["ok"]
    phone.pause()
    phone.go_on()
    phone.set(**{"no-tree": "no-window"})
    assert phone.run("screen", "--only", "text")["ok"]
    assert "looked " not in phone.broadcasts
    assert_held(phone, phone.run("tap", "--x", "5", "--y", "9", "--shows", "Next level"), L)
    assert phone.run("screen", "--only", "image")["image"]
    assert "looked " in phone.broadcasts


@pytest.mark.parametrize("only", ["auto", "both"])
def test_a_refused_reading_takes_no_picture(phone, only):
    assert phone.begin()["ok"]
    phone.set(**{"pause-at-guard": "1 PAUSE"})
    assert_held(phone, phone.run("screen", "--only", only), P)
    assert not (phone.dir / "shots").exists() and "looked " not in phone.broadcasts


def test_only_screen_reads_as_a_look(phone):
    assert phone.begin()["ok"]
    assert phone.run("tap", "--text", "Authorize", "--then", "text")["ok"]
    assert set(line for line in phone.broadcasts if line.startswith("read")) == {"read "}
    assert "looked " not in phone.broadcasts


def test_over_the_apps_link_for_look_goes_only_from_screen(phone, app):
    assert phone.begin()["ok"]
    assert phone.run("tap", "--text", "Authorize", "--then", "both")["ok"]
    assert not [op for op in app.seen if op["op"] in ("read", "picture") and "for" in op]
    before = len(app.seen)
    assert phone.run("screen", "--only", "both")["image"]
    assert [(op["op"], op.get("for")) for op in app.seen[before:]] == [("read", "look"), ("picture", "look")]


@pytest.mark.parametrize("move", ["do", "live"])
def test_after_go_on_do_and_live_need_no_screen_first(phone, move):
    phone.set(**{"job-status": json.dumps(DONE)})
    assert phone.begin()["ok"]
    phone.pause()
    phone.go_on()
    assert phone.run(*MOVES[move])["ok"]
    assert phone.run("tap", "--x", "5", "--y", "2000")["ok"] is (move == "live")


@pytest.mark.parametrize("move", ["do", "live"])
def test_after_go_on_do_and_live_need_no_screen_over_the_link(phone, app, move):
    job_done(app)
    app.answers.update({"live-start": "ok", "live-say": "ok", "live-status": ["off", "working | "]})
    assert phone.begin()["ok"]
    phone.pause()
    phone.go_on()
    assert phone.run(*MOVES[move])["ok"]


def test_a_do_the_app_answers_with_paused(phone):
    assert phone.begin()["ok"]
    phone.set(**{"do-answer": "paused"})
    assert_held(phone, phone.run("do", "--goal", "open settings"), P)


def test_live_status_saying_paused_is_a_pause(phone, app):
    assert phone.begin()["ok"]
    app.answers["live-status"] = "paused | opening the settings"
    assert_held(phone, phone.run("live", "--say", "open settings", "--wait", "0"), P)
    assert_held(phone, phone.run("live", "--wait", "0"), P)
    assert not [op for op in app.seen if op["op"] in ("live-start", "live-say")]


@pytest.mark.parametrize("after,words", [("PAUSE GOON", L), ("PAUSE", P)])
def test_a_move_done_before_the_pause_is_told(phone, after, words):
    assert phone.begin()["ok"]
    phone.set(**{"on-input": after})
    assert_held(phone, phone.run("tap", "--x", "5", "--y", "2000", "--then", "text"), DONE_MOVE + words)
    assert phone.touched.splitlines() == ["input tap 5 2000"]


def test_a_gesture_a_job_asks_for_is_not_made_during_a_pause(phone):
    assert phone.begin()["ok"]
    phone.set(**{"job-status": json.dumps({"finished": False, "pointer": {
        "id": 1, "kind": "swipe", "x1": 540, "y1": 1800, "x2": 540, "y2": 600, "ms": 300}})})
    phone.set(**{"pause-at-guard": "3 PAUSE"})
    assert_held(phone, phone.run("do", "--goal", "pull the panel up"), P)
    assert phone.touched == ""


# --- Waiting for go on -----------------------------------------------------------


def after(seconds, act):
    timer = threading.Timer(seconds, act)
    timer.start()
    return timer


def test_wait_returns_at_go_on_and_the_screen_is_still_to_be_looked_at(phone):
    assert phone.begin()["ok"]
    phone.pause()
    timer = after(1.5, phone.go_on)
    out = phone.run("wait", "--wait", "30")
    timer.join()
    assert (phone.code, out) == (0, {"ok": True, "session": "open", "next": N1})
    assert "status look" in phone.broadcasts
    assert_held(phone, phone.run("tap", "--x", "5", "--y", "2000"), L)
    assert phone.touched == ""


def test_end_during_a_pause_closes_this_side_and_the_pause_stays(phone):
    assert phone.begin()["ok"]
    phone.pause()
    assert phone.run("end")["ok"] and phone.session["closed"] == "done"
    assert phone.banner and phone.line["paused"]


def test_wait_and_stop(phone):
    assert phone.begin()["ok"]
    phone.pause()
    phone.ask_line("STOP")
    out = phone.run("wait")
    assert phone.code == 3 and "pressed Stop" in out["error"] and phone.session["closed"] == "stopped"


@pytest.mark.parametrize("command", [("wait",), ("tap", "--x", "5", "--y", "2000"), ("screen",)])
def test_a_pause_that_ran_out_ends_the_session(phone, command):
    assert phone.begin()["ok"]
    phone.pause()
    phone.ask_line("OVER")
    assert_held(phone, phone.run(*command), O, 1)
    assert phone.session["closed"] == "pause" and phone.touched == ""


def test_wait_gives_up_after_its_time_and_the_session_stays(phone):
    assert phone.begin()["ok"]
    phone.pause()
    phone.patch_session(began=time.time() - 1700)  # waiting itself never closes for time
    out = phone.run("wait", "--wait", "0")
    assert (phone.code, out) == (0, {"ok": True, "session": "paused", "next": N2})
    assert "closed" not in phone.session and phone.banner


def test_wait_with_nothing_paused(phone):
    assert phone.begin()["ok"]
    assert phone.run("wait") == {"ok": True, "session": "open", "next": N1}


def test_wait_over_the_apps_link(phone, app):
    assert phone.begin()["ok"]
    phone.pause()
    assert phone.run("wait", "--wait", "0")["session"] == "paused"
    app.answers["status"] = ["locked", "paused", "active"]
    assert phone.run("wait", "--wait", "30") == {"ok": True, "session": "open", "next": N1}
    assert [op.get("for") for op in app.seen if op["op"] == "status"] == ["look"] * 4
    app.answers["status"] = "bad-op"
    assert "bad-op" in phone.run("wait")["error"] and phone.code == 1


def test_wait_with_a_phone_that_does_not_answer(phone):
    assert phone.begin()["ok"]
    phone.set(mode="no-app")
    assert "missing" in phone.run("wait")["error"] and phone.code == 1


# --- A pause is outside the 15 minutes -------------------------------------------


def aged(phone, monkeypatch, seconds, paused_for):
    pc = control(phone, monkeypatch)
    phone.set(**{"paused-for": paused_for})
    phone.patch_session(began=time.time() - seconds)
    return pc


@pytest.mark.parametrize("seconds,paused_for,open_", [
    (1499, "600", True), (1501, "600", False), (901, "active", False), (901, "pause-over", False)])
def test_the_pause_does_not_count_into_the_15_minutes(phone, monkeypatch, seconds, paused_for, open_):
    assert phone.begin()["ok"]
    pc = aged(phone, monkeypatch, seconds, paused_for)
    if open_:
        assert pc.live_session(TASK)["paused_s"] == 600 == phone.session["paused_s"]
        phone.set(**{"paused-for": "none"})  # the largest answer is kept
        assert pc.live_session(TASK)["paused_s"] == 600
    else:
        with pytest.raises(SystemExit):
            pc.live_session(TASK)
        assert phone.session["closed"] == "time" and not phone.banner


def test_the_pause_is_asked_for_over_the_apps_link_too(phone, app, monkeypatch):
    assert phone.begin()["ok"]
    app.answers["paused-for"] = "600"
    pc = aged(phone, monkeypatch, 1499, "0")
    assert pc.live_session(TASK)["paused_s"] == 600


def test_a_phone_that_cannot_be_asked_counts_no_pause(phone, monkeypatch):
    assert phone.begin()["ok"]
    pc = aged(phone, monkeypatch, 901, "600")
    real = pc.phone_sh
    monkeypatch.setattr(pc, "phone_sh", lambda config, serial, script: pc.fail("the phone did not answer in time")
                        if "paused-for" in script else real(config, serial, script))
    with pytest.raises(SystemExit):
        pc.live_session(TASK)
    assert phone.session["closed"] == "time"


def test_the_help_names_the_wait_and_exit_code_4():
    said = " ".join(subprocess.run([sys.executable, SCRIPT, "--help"], capture_output=True, text=True,
                                   check=True).stdout.split())
    assert "wait --task T [--wait 240]" in said and "exit code 4" in said
    assert "after a pause only screen, do or live go through" in said.lower()


# --- No picture of a paused phone ------------------------------------------------


def kept_pictures(phone):
    return list((phone.home / "voice-inbox" / "phone-control").glob("screen.*"))


@pytest.mark.parametrize("only,tree", [("image", ""), ("both", ""), ("auto", "no-window")])
def test_a_pause_before_the_picture_stops_it(phone, only, tree):
    assert phone.begin()["ok"]
    phone.set(**{"no-tree": tree, "pause-at-guard": "1 PAUSE"} if only == "image" else {"no-tree": tree})
    if only != "image":
        phone.set(**{"on-read": "PAUSE"})
    assert_held(phone, phone.run("screen", "--only", only), P)
    assert not (phone.dir / "shots").exists() and "looked " not in phone.broadcasts


def test_a_pause_before_the_picture_of_a_move_stops_it(phone):
    assert phone.begin()["ok"]
    phone.set(**{"pause-at-guard": "3 PAUSE"})
    assert_held(phone, phone.run("tap", "--x", "5", "--y", "2000", "--then", "image"), DONE_MOVE + P)
    assert not (phone.dir / "shots").exists()


def test_a_pause_before_the_jobs_picture_stops_it(phone, monkeypatch, capsys):
    assert phone.begin()["ok"]
    pc = control(phone, monkeypatch)
    phone.set(**{"pause-at-guard": "1 PAUSE"})
    with pytest.raises(SystemExit) as stopped:
        pc.act(TASK, pc.RAW)
    assert stopped.value.code == 4 and json.loads(capsys.readouterr().out)["error"] == P
    assert not (phone.dir / "shots").exists()


@pytest.mark.parametrize("during,words", [("PAUSE", P), ("PAUSE GOON", L)])
@pytest.mark.parametrize("only,tree,before", [
    ("image", "", ""), ("image", "", "PAUSE GOON"), ("both", "", "PAUSE GOON"), ("auto", "no-window", "")])
def test_a_picture_with_a_pause_in_it_is_not_kept_and_is_no_look(phone, only, tree, before, during, words):
    assert phone.begin()["ok"]
    for op in before.split():
        phone.ask_line(op)
    phone.set(**{"no-tree": tree, "on-shot": during})
    assert_held(phone, phone.run("screen", "--only", only), words)
    assert not kept_pictures(phone)
    phone.go_on() if during == "PAUSE" else None
    assert_held(phone, phone.run("tap", "--x", "5", "--y", "9", "--shows", "Next level"), L)
    assert phone.touched == ""


@pytest.mark.parametrize("during,words", [("PAUSE", P), ("PAUSE GOON", L)])
def test_a_picture_after_a_move_with_a_pause_in_it_is_not_kept(phone, during, words):
    assert phone.begin()["ok"]
    phone.set(**{"on-shot": during})
    assert_held(phone, phone.run("tap", "--x", "5", "--y", "2000", "--then", "image"), DONE_MOVE + words)
    assert not kept_pictures(phone)


def test_a_pause_between_the_reading_and_looked_is_told(phone):
    assert phone.begin()["ok"]
    phone.set(**{"on-read": "PAUSE"})
    assert_held(phone, phone.run("screen", "--only", "text"), P)
    assert "looked " not in phone.broadcasts


@pytest.mark.parametrize("answer,words,code", [("paused", P, 4), ("look-first", L, 4), ("pause-over", O, 1)])
@pytest.mark.parametrize("then,step", [("text", "read"), ("image", "picture")])
def test_over_the_link_a_done_move_is_told_when_the_reading_is_held(phone, app, then, step, answer, words, code):
    assert phone.begin()["ok"]
    app.answers[step] = answer
    assert_held(phone, phone.run("key", "--name", "back", "--then", then), DONE_MOVE + words, code)
    assert [op["op"] for op in app.seen if op["op"] == "key"] == ["key"]
