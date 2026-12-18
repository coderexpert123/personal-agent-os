"""phone_control.py do: Jev picks, the phone script acts, doubt goes back to the assistant.

Runs against the pretend phone of test_phone_control.py and a pretend Jev on a
local port that records every request, so what leaves the machine is checked.
"""

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from test_phone_control import Phone, pytestmark  # noqa: F401

HOME = """<hierarchy><node class="android.widget.FrameLayout" package="com.example.clock" bounds="[0,0][1080,2400]">
<node class="android.widget.LinearLayout" package="com.example.clock" clickable="true" bounds="[0,300][1080,500]">
  <node text="Timer" package="com.example.clock" bounds="[40,320][400,380]" />
  <node text="Count down" package="com.example.clock" bounds="[40,400][400,460]" /></node>
<node class="android.widget.Button" text="Delete alarm" package="com.example.clock" clickable="true" bounds="[0,600][1080,700]" />
<node class="android.widget.LinearLayout" package="com.example.clock" clickable="true" bounds="[0,800][1080,900]">
  <node text="Vibrate" package="com.example.clock" bounds="[40,820][400,860]" />
  <node class="android.widget.Switch" checkable="true" checked="false" package="com.example.clock" bounds="[900,820][1000,860]" /></node>
<node class="android.widget.EditText" text="" content-desc="Label" package="com.example.clock" clickable="true" bounds="[0,1000][1080,1100]" />
</node></hierarchy>"""
NEXT = HOME.replace("Count down", "Running").replace('checked="false"', 'checked="true"')


class Jev:
    def __init__(self):
        self.asked, self.plan = [], []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                body["picture_header"] = self.headers.get("TypeSafe-Danger-Zone-Images")
                outer.asked.append(body)
                says = outer.plan.pop(0)
                answers = {}
                for name, question in body["questions"].items():
                    if question["type"] == "noul":
                        answers[name] = {"type": "noul", "noul": says.get(name, 0.02)}
                    else:
                        pick, odds = says.get(name, ("none", 0.9))
                        ids = [i for i, text in question["criteria"].items() if i == pick or pick in text]
                        answers[name] = {"type": "choice", "choice": ids[0], "confidence": odds,
                                         "probabilities": {ids[0]: odds}}
                raw = json.dumps({"answers": answers}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, *_):
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


@pytest.fixture()
def jev():
    pretend = Jev()
    yield pretend
    pretend.server.shutdown()


@pytest.fixture()
def phone(tmp_path):
    made = Phone(tmp_path)
    made.set(front="com.example.clock", **{"ui.xml": HOME})
    # Touching anything brings up the next screen.
    made.set(next=NEXT)
    stub = made.dir / "bin" / "input"
    stub.write_text(stub.read_text() + 'cp "$PHONE/next" "$PHONE/ui.xml"\n')
    made.begin()
    return made


def do(phone, jev, *steps, values=(), plan=()):
    jev.plan = list(plan)
    args = [a for s in steps for a in ("--step", s)] + [a for v in values for a in ("--value", v)]
    return phone.run("do", "--goal", "use the clock", *args, TYPESAFE_API_KEY="k",
                     TYPESAFE_BASE_URL=f"http://127.0.0.1:{jev.server.server_port}")


def test_a_row_is_found_by_the_words_inside_it_and_tapped(phone, jev):
    out = do(phone, jev, "open Timer", plan=[
        {"action": ("tap", 0.9), "target": ("e1", 0.8)}, {"step_done": 0.6}])
    assert out["status"] == "done" and out["done"] == ["open Timer"]
    assert "input tap 540 400" in phone.touched
    assert not (phone.home / "voice-inbox" / "phone-control" / "screen.png").exists()


def test_the_best_answer_is_enough_however_low(phone, jev):
    out = do(phone, jev, "open Timer", plan=[
        {"action": ("tap", 0.9), "target": ("e1", 0.3)}, {"step_done": 0.6}])
    assert out["status"] == "done" and out["odds"][0][2] == [['Group "Timer"', 0.3]]


@pytest.mark.parametrize("answer", ["none", "ambiguous"])
def test_nothing_or_several_is_handed_back_untouched(phone, jev, answer):
    out = do(phone, jev, "open Timer", plan=[{"action": ("tap", 0.9), "target": (answer, 0.4)}])
    assert out["status"] == "handed_back" and out["candidates"] and phone.touched == ""


@pytest.mark.parametrize("app, step, final, pressed", [
    ("com.example.clock", "press Enter to show the search results", 0.7, True),
    ("com.example.clock", "press Enter to show the search results", 0.8, False),
    ("com.example.clock", "press Enter", 0.6, False),
    ("com.whatsapp", "press Enter to show the search results", 0.1, False)])
def test_enter_goes_through_for_a_search_never_in_a_chat(phone, jev, app, step, final, pressed):
    phone.set(front=app)
    out = do(phone, jev, step, plan=[{"action": ("enter", 0.9), "irreversible": final}, {"step_done": 0.9}])
    assert out["status"] == ("done" if pressed else "needs_you")
    assert ("input keyevent 66" in phone.touched) == pressed


@pytest.mark.parametrize("answer", [
    {"target": ("Delete alarm", 0.95)}, {"target": ("e1", 0.95), "irreversible": 0.7}])
def test_a_final_press_is_never_made_here(phone, jev, answer):
    out = do(phone, jev, "go on", plan=[{"action": ("tap", 0.9), **answer}])
    assert out["status"] == "needs_you" and phone.touched == ""


def test_a_switch_is_set_once_and_left_alone_when_right(phone, jev):
    flip = {"action": ("turn_on", 0.9), "target": ("e3", 0.9)}
    assert do(phone, jev, "turn on Vibrate", plan=[flip])["status"] == "done"
    assert phone.touched.count("input tap") == 1
    assert do(phone, jev, "turn on Vibrate", plan=[flip])["status"] == "done"
    assert phone.touched.count("input tap") == 1


def test_a_typed_value_never_leaves_the_machine(phone, jev):
    phone.set(next=HOME.replace('text="" content-desc="Label"', 'text="Blue Heron" focused="true"')
              + "<!-- -->")
    out = do(phone, jev, "type the value named label, Blue Heron", "type it again",
             values=["label=Blue Heron"], plan=[
                 {"action": ("type", 0.9), "target": ("Label", 0.9), "value": ("label", 0.9)},
                 {"step_done": 0.95}])
    assert out["status"] == "done" and "input text Blue%sHeron" in phone.touched
    assert len(jev.asked) == 2 and "Blue Heron" not in json.dumps(jev.asked)


@pytest.mark.parametrize("change", [
    {"ui.xml": HOME.replace('content-desc="Label"', 'password="true"')}, {"no-tree": "no-service"}])
def test_password_and_unreadable_screens_are_not_sent(phone, jev, change):
    phone.set(**change)
    out = do(phone, jev, "open Timer")
    assert out["status"] == "handed_back" and jev.asked == [] and phone.touched == ""


def test_chat_apps_are_worked_like_any_other(phone, jev):
    phone.set(front="org.telegram.messenger")
    out = do(phone, jev, "open Timer", plan=[
        {"action": ("tap", 0.9), "target": ("e1", 0.9)}, {"step_done": 0.9}])
    assert out["status"] == "done" and len(jev.asked) == 2


def test_stop_midway_reports_what_was_done(phone, jev):
    stub = phone.dir / "bin" / "input"
    stub.write_text(stub.read_text() + 'echo stopped > "$PHONE/mode"\n')
    out = do(phone, jev, "open Timer", "go on", plan=[{"action": ("tap", 0.9), "target": ("e1", 0.9)}])
    assert not out["ok"] and "stopped" in out["error"] and len(out["did"]) == 1 and len(jev.asked) == 1


def test_no_key_means_hand_back(phone, jev):
    out = phone.run("do", "--goal", "g", "--step", "s", TYPESAFE_API_KEY="")
    assert out["status"] == "handed_back" and "key" in out["why"]


def test_text_that_landed_in_another_box_is_reported(phone, jev):
    phone.set(next=HOME.replace('text="" content-desc="Label"', 'text="Blue Heron" focused="false"'))
    out = do(phone, jev, "type the value named label", values=["label:name of the alarm=Blue Heron"], plan=[
        {"action": ("type", 0.9), "target": ("Label", 0.9), "value": ("label", 0.9)}])
    assert out["status"] == "handed_back" and "another box" in out["why"]
    assert "name of the alarm" in json.dumps(jev.asked)


def test_a_preview_line_is_not_a_final_press(phone, jev):
    phone.set(**{"ui.xml": HOME.replace("Count down", "We share the samples")})
    out = do(phone, jev, "open Timer", plan=[
        {"action": ("tap", 0.9), "target": ("e1", 0.9)}, {"step_done": 0.9}])
    assert out["status"] == "done"


def test_a_photo_inside_a_row_does_not_split_the_vote(phone, jev):
    import phone_steps
    photo = ('<node class="android.widget.FrameLayout" clickable="true" bounds="[0,300][90,390]">'
             '<node class="android.widget.ImageView" content-desc="Timer picture" clickable="true" '
             'bounds="[0,300][90,390]" /></node>')
    elements, _, _ = phone_steps.read_screen(HOME.replace('  <node text="Timer"', photo + '<node text="Timer"', 1))
    assert [e["name"] for e in elements[:2]] == ["Timer", "Timer picture"]


# As the phone printed them on 18 Dec 2026, shortened: another app's floating
# button, its invisible strip that lets touches through, and the keyboard.
WINDOWS = """
  Window #1 Window{98 u0 com.other.dictation}:
    mOwnerUid=10163 package=com.other.dictation appop=SYSTEM_ALERT_WINDOW
      fl=NOT_FOCUSABLE LAYOUT_IN_SCREEN
    Frames: parent=[0,0][1080,2337] display=[-100000,-100000][100000,100000] frame=[BUTTON] last=[0,0][1,1]
    isVisible=true
  Window #2 Window{a1 u0 com.other.dictation}:
    mOwnerUid=10163 package=com.other.dictation appop=SYSTEM_ALERT_WINDOW
      fl=NOT_FOCUSABLE NOT_TOUCHABLE LAYOUT_IN_SCREEN
    Frames: parent=[0,0][1080,2337] display=[0,136][1080,2337] frame=[0,0][1080,2337] last=[0,0][1,1]
    isVisible=true
  Window #3 Window{5e u0 InputMethod}:
    mOwnerUid=10140 package=com.keys appop=NONE
    touchable region=SkRegion((0,1517,1080,2400))
    Frames: parent=[0,136][1080,2400] display=[0,136][1080,2400] frame=[0,136][1080,2400] last=[0,0][1,1]
    isVisible=KEYS
"""


def float_over(phone, button, keys="true"):
    stub = phone.dir / "bin" / "dumpsys"
    phone.set(windows=WINDOWS.replace("[BUTTON]", button).replace("KEYS", keys))
    stub.write_text(stub.read_text().replace(
        'echo "  Window #3 Window{c3 u0 StatusBar}:"; echo "    isVisible=true"; exit 0', 'cat "$PHONE/windows"; exit 0'))


@pytest.mark.parametrize("keys, swipe, board", [
    ("true", "input swipe 540 1061 540 455 300", "(0,1517,1080,2400)"),
    ("false", "input swipe 540 1680 540 720 300", "(0,1517,1080,2400)"),
    # Sideways the keyboard floats in the middle: swipe beside it, full height.
    ("true", "input swipe 297 1680 297 720 300", "(300,1200,900,2000)")])
def test_a_scroll_never_crosses_the_open_keyboard(phone, jev, keys, swipe, board):
    float_over(phone, "[900,0][1000,100]", keys)
    phone.set(windows=(phone.dir / "windows").read_text().replace("(0,1517,1080,2400)", board))
    do(phone, jev, "scroll down", plan=[{"action": ("scroll_down", 0.9)}, {"action": ("none", 0.9)}])
    assert swipe in phone.touched


def test_a_tap_lands_beside_a_floating_button(phone, jev):
    float_over(phone, "[500,300][600,500]")
    out = do(phone, jev, "open Timer", plan=[{"action": ("tap", 0.9), "target": ("e1", 0.9)}, {"step_done": 0.9}])
    assert out["status"] == "done" and "input tap 486 400" in phone.touched


def test_a_button_wholly_covered_is_handed_back_untouched(phone, jev):
    float_over(phone, "[0,250][1080,550]")
    out = do(phone, jev, "open Timer", plan=[{"action": ("tap", 0.9), "target": ("e1", 0.9)}])
    assert out["status"] == "handed_back" and "com.other.dictation covers it" in out["why"]
    assert out["did"] == [] and "input tap" not in phone.touched


# --- Second tries before a hand-back, and the next step's answers carried over (18 Dec 2026) ---

LOADED = HOME.replace("Count down", "Loaded")


def later(phone, screen):
    """The screen turns into this one after it was first read: results still coming in."""
    phone.set(later=screen)
    stub = phone.dir / "bin" / "am"
    body = stub.read_text().split("\n", 1)
    stub.write_text(body[0] + '\n[ -s "$PHONE/later" ] && [ -e "$PHONE/read" ] && mv "$PHONE/later" "$PHONE/ui.xml"\n'
                    + body[1])


def raw_screen(phone, width=600, height=1300):
    import struct
    pixels = bytes([200, 10, 20, 255]) * (width * height)
    (phone.dir / "raw").write_bytes(struct.pack("<IIII", width, height, 1, 0) + pixels)
    stub = phone.dir / "bin" / "screencap"
    stub.write_text('#!/bin/sh\ncat "$PHONE/raw"\n')


def test_a_screen_still_loading_is_read_again_before_handing_back(phone, jev):
    later(phone, LOADED)
    out = do(phone, jev, "open Timer", plan=[
        {"action": ("none", 0.9)}, {"action": ("tap", 0.9), "target": ("e1", 0.8)}, {"step_done": 0.6}])
    assert out["status"] == "done" and out["load_waits"] == 1 and "pictures" not in out
    assert "Loaded" in jev.asked[1]["state"]["text"] and "input tap 540 400" in phone.touched


def test_a_settled_screen_gets_one_half_size_picture_before_handing_back(phone, jev):
    import base64
    import struct
    raw_screen(phone)
    out = do(phone, jev, "open Timer", plan=[
        {"action": ("none", 0.9)}, {"action": ("tap", 0.9), "target": ("e1", 0.8)}, {"step_done": 0.6}])
    assert out["status"] == "done" and out["pictures"] == 1 and out["odds"][1][-1] == "picture"
    first, second, third = jev.asked
    assert "assets" not in first and first["picture_header"] is None and "assets" not in third
    name = second["state"]["screen_picture"]
    sent = base64.b64decode(second["assets"][name]["data_base64"])
    assert second["picture_header"] == "true" and second["assets"][name]["format"] == "png"
    assert sent.startswith(b"\x89PNG") and struct.unpack(">II", sent[16:24]) == (300, 650)
    assert "screen_picture" in second["questions"]["target"]["instructions"]


def test_a_picture_that_does_not_help_still_hands_back_once(phone, jev):
    raw_screen(phone)
    out = do(phone, jev, "open Timer", plan=[{"action": ("none", 0.9)}, {"action": ("none", 0.9)}])
    assert out["status"] == "handed_back" and out["pictures"] == 1 and len(jev.asked) == 2
    assert phone.touched == ""


def test_no_picture_leaves_while_a_supplied_value_is_on_screen(phone, jev):
    raw_screen(phone)
    phone.set(**{"ui.xml": HOME.replace('text="" content-desc="Label"', 'text="Pune" content-desc="Label"')})
    out = do(phone, jev, "open Timer", values=["city=Pune"], plan=[{"action": ("none", 0.9)}])
    assert out["status"] == "handed_back" and "pictures" not in out
    assert all("assets" not in asked for asked in jev.asked)


def test_a_finished_step_hands_its_next_answers_on(phone, jev):
    out = do(phone, jev, "open Timer", "turn on Vibrate", plan=[
        {"action": ("tap", 0.9), "target": ("e1", 0.8)},
        {"step_done": 0.6, "next_action": ("turn_on", 0.9), "next_target": ("e3", 0.9)}])
    assert out["status"] == "done" and out["done"] == ["open Timer", "turn on Vibrate"]
    assert len(jev.asked) == 2 and out["carried"] == 1
    first, second = jev.asked
    assert "next_action" not in first["questions"] and "next_step" not in second["state"]
    # Named only in its own questions: in the state it pulled the current step's answers toward it.
    assert '"turn on Vibrate"' in second["questions"]["next_target"]["instructions"]
    assert "Vibrate" not in second["questions"]["target"]["instructions"]


def test_the_raw_screen_shrinks_to_a_third_as_a_png():
    import os
    import struct
    import sys
    import zlib
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_control
    pixels = bytearray([1, 2, 3, 255]) * (1080 * 2400)
    pixels[4:8] = bytes([9, 9, 9, 255])  # the second pixel is dropped
    made = phone_control.small_png(struct.pack("<IIII", 1080, 2400, 1, 0) + bytes(pixels))
    assert struct.unpack(">II", made[16:24]) == (360, 800)  # Jev's token limit, 18 Dec 2026
    data = zlib.decompress(made[made.index(b"IDAT") + 4:made.index(b"IEND") - 8])
    assert data[:7] == b"\0" + bytes([1, 2, 3, 1, 2, 3])
    assert phone_control.small_png(b"\0" * 40) is None


def test_with_a_picture_the_later_step_is_not_asked():
    """Jev counts the picture once per question; eleven questions with one were refused."""
    import os
    import sys
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_steps
    items = [{"id": "e1", "line": 'Group "Battery"'}]
    plain = phone_steps.questions_for(items, {}, lambda s: s, "open Battery")
    seen = phone_steps.questions_for(items, {}, lambda s: s, "open Battery", picture=True)
    assert any(k.startswith("next_") for k in plain)
    assert not any(k.startswith("next_") for k in seen) and "target" in seen


def test_a_search_word_stays_readable_in_the_results(phone, jev):
    jev.plan = [{"action": ("tap", 0.9), "target": ("e1", 0.8)}, {"step_done": 0.6}]
    out = phone.run("do", "--goal", "use the clock", "--step", "open Timer", "--plain-value", "q:the search word=timer",
                    "--value", "city=Pune", TYPESAFE_API_KEY="k",
                    TYPESAFE_BASE_URL=f"http://127.0.0.1:{jev.server.server_port}")
    assert out["status"] == "done" and '"Timer"' in jev.asked[0]["state"]["text"]
    assert "q: the search word" in jev.asked[0]["questions"]["value"]["criteria"]["q"]


# --- The phone app runs the job itself (PhoneJobRunner, 18 Dec 2026) ---

def job_sent(phone):
    import base64
    line = (phone.dir / "jobs").read_text().splitlines()[-1].split()
    return json.loads(base64.b64decode(line[line.index("job") + 1]))


def test_the_phone_app_runs_the_job_and_the_mac_only_watches(phone, jev):
    phone.set(**{"job-status": json.dumps({"finished": True, "status": "done", "why": "every step is done",
                                          "done": ["open Timer"], "did": ["tap Group \"Timer\""], "jev_calls": 2})})
    out = do(phone, jev, "open Timer", values=["city:where to go=Pune"], plan=[])
    assert out["status"] == "done" and out["done"] == ["open Timer"] and out["jev_calls"] == 2
    assert jev.asked == [] and phone.touched == ""
    sent = job_sent(phone)
    assert sent["goal"] == "use the clock" and sent["steps"] == ["open Timer"]
    assert sent["values"] == {"city": "Pune"} and sent["notes"] == {"city": "where to go"} and sent["plain"] == []


def test_a_hand_back_without_picture_hope_stays_handed_back(phone, jev):
    phone.set(**{"job-status": json.dumps({"finished": True, "status": "needs_you", "why": "this press may be final",
                                          "done": [], "did": []})})
    out = do(phone, jev, "open Timer", plan=[])
    assert out["status"] == "needs_you" and jev.asked == []


def test_the_mac_goes_on_from_the_step_the_app_stopped_at(phone, jev):
    phone.set(**{"job-status": json.dumps({"finished": True, "status": "handed_back", "why": "nothing fits",
                                          "picture_may_help": True, "done": ["open Timer"], "did": ["tap x"]})})
    out = do(phone, jev, "open Timer", "turn on Vibrate", plan=[{"action": ("turn_on", 0.9), "target": ("e3", 0.9)}])
    assert out["status"] == "done" and out["done"] == ["open Timer", "turn on Vibrate"]
    assert out["did"][0] == "tap x" and jev.asked[0]["state"]["step"] == "turn on Vibrate"
    assert out["on_phone"]["why"] == "nothing fits"


def test_an_app_without_its_key_says_so(phone, jev):
    phone.set(**{"do-answer": "no-key"})
    out = do(phone, jev, "open Timer", plan=[])
    assert out["ok"] is False and "jev-key" in out["error"]


def test_the_key_goes_to_the_app_once(phone):
    out = phone.run("jev-key", TYPESAFE_API_KEY="k-123")
    assert out == {"ok": True, "key": "stored on the phone"} and "k-123" in (phone.dir / "keys").read_text()
