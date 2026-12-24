"""phone_control.py against a pretend phone.

The pretend adb decodes the script the tool would run on the phone and runs it
in a real shell with stand-ins for am, dumpsys, input and friends, so the
"nothing is touched without a live banner" rule is tested as it executes.
"""

import base64
import gzip
import json
import os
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
mode=$(cat "$PHONE/mode"); op=""; prev=""
for a in "$@"; do [ "$prev" = op ] && op=$a; [ "$prev" = edge ] && echo "$a" > "$PHONE/edge"; [ "$prev" = text ] && printf '%s' "$a" > "$PHONE/live-text"; prev=$a; done
# The app's own step runner (PhoneJobRunner): "do" starts a job, "do-status" reports it.
if [ "$op" = do ]; then echo "$*" >> "$PHONE/jobs"; echo "Broadcast completed: result=0, data=\\"$(cat "$PHONE/do-answer")\\""; exit 0; fi
if [ "$op" = do-status ]; then echo "Broadcast completed: result=0, data=\\"job:$(base64 < "$PHONE/job-status" | tr -d '\n')\\""; exit 0; fi
if [ "$op" = jev-key ]; then echo "$*" >> "$PHONE/keys"; echo "Broadcast completed: result=0, data=\\"stored\\""; exit 0; fi
# The app's live mode (LiveModeService.overAdb): start, say (text), status, end.
if [ "$op" = live-start ]; then echo "$op" >> "$PHONE/live"; touch "$PHONE/live-on"; echo 'Broadcast completed: result=0, data="ok"'; exit 0; fi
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
  echo "Broadcast completed: result=0, data=\\"$d\\""; exit 0
fi
[ "$mode" = no-app ] && { echo "Broadcast completed: result=0"; exit 0; }
state=active
if [ "$mode" = stuck ]; then state=not-moved
elif [ "$mode" = stopped ]; then state=stopped; rm -f "$PHONE/banner"
elif [ "$op" = end ]; then state=none; rm -f "$PHONE/banner"
elif [ "$op" = start ]; then touch "$PHONE/banner"
elif [ ! -e "$PHONE/banner" ]; then state=none; fi
echo "Broadcast completed: result=0, data=\\"$state\\""
""",
    "dumpsys": """
if [ "$2" = windows ]; then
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
    "input": 'echo "input $*" >> "$PHONE/touched"',
    "cmd": """
case "$*" in *"resolve-activity --brief"*com.no.such*) echo "No activity found";;
*"resolve-activity --brief"*) for a in "$@"; do last=$a; done; echo "priority=0"; echo "$last/.Home";; esac
""",
    "monkey": 'echo "monkey $*" >> "$PHONE/touched"',
    "sleep": "exit 0",
    "screencap": "printf '\\211PNG rest'",
}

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

    def question(self, request=REQUEST, **over):
        sys.path.insert(0, os.path.dirname(SCRIPT))
        import phone_control as pc
        row = {"kind": "confirm", "status": "answered", "answered_at": stamp(),
               "prompt": pc.PROMPT_HEAD + "approve the sign-in" + pc.PROMPT_TAIL, **over}
        self.db.execute("DELETE FROM input_requests WHERE request_id = ?", (request,))
        self.db.execute(
            "INSERT INTO input_requests VALUES (?, ?, 'op', ?, ?, ?, ?, ?)",
            (request, TASK, row["kind"], row["prompt"], row["status"], str(self.answer),
             row["answered_at"]))
        self.db.commit()

    def run(self, command, *args, task=TASK, **env):
        done = subprocess.run(
            [sys.executable, SCRIPT, command, "--task", task, *args], capture_output=True, text=True,
            env={**os.environ, "PA_HOME": str(self.home), "PHONE": str(self.dir),
                 "PHONE_ONLINE": self.online, "PA_WORKER_TENANT_ROLE": "", **env})
        line = done.stdout.strip().splitlines()[-1] if done.stdout.strip() else "{}"
        return json.loads(line)

    def begin(self, request=REQUEST, task=TASK, handed_back=True):
        opened = self.run("begin", "--request", request, task=task)
        if handed_back and opened.get("ok"):
            # Most tests drive the moves themselves, as after a step Jev handed back.
            self.hand_back(True)
        return opened

    def hand_back(self, value):
        path = self.home / "voice-inbox" / "phone-control" / "session.json"
        state = json.loads(path.read_text())
        state["jev_handed_back"] = value
        path.write_text(json.dumps(state))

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


def test_begin_act_end(phone):
    opened = phone.begin()
    assert opened["ok"] and phone.banner and "do --goal" in opened["next"]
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
    assert phone.touched == "" and phone.run("tap", "--x", "5", "--y", "9")["ok"]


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
    stub.write_text(stub.read_text() + 'echo stopped > "$PHONE/mode"' + "\n")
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
        self.dir = phone.home / "voice-inbox" / "phone-control" / "remote"
        self.answers = {"start": "active", "end": "none", "ping": "pong", **answers}
        self.seen = []
        self.on = True
        self.thread = threading.Thread(target=self.serve, daemon=True)
        self.thread.start()

    def answer(self, name):
        value = self.answers.get(name, "done")
        if isinstance(value, list):
            return value.pop(0) if len(value) > 1 else value[0]
        return value

    def serve(self):
        while self.on:
            for path in self.dir.glob("*.op.json") if self.dir.exists() else []:
                op = json.loads(path.read_text())
                path.unlink()
                self.seen.append(op)
                (self.dir / (op["id"] + ".result.json")).write_text(
                    json.dumps({"id": op["id"], "result": self.answer(op["op"])}))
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
