"""phone_control.py do: Jev picks, the phone script acts, doubt goes back to the assistant.

Runs against the pretend phone of test_phone_control.py and a pretend Jev on a
local port that records every request, so what leaves the machine is checked.
"""

import json
import os
import sys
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
                says = outer.plan.pop(0) if outer.plan else {}  # unplanned: "none" and 0.02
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


def test_a_button_named_in_the_step_is_pressed_not_the_key_of_its_name(phone, jev):
    out = do(phone, jev, 'Click the button [e1] "Timer"', plan=[
        {"action": ('Go back to the previous screen', 0.9), "target": ("none", 0.8)}, {"step_done": 0.6}])
    assert out["status"] == "done" and phone.touched.strip() == "input tap 540 400"


def test_back_stays_back_when_no_such_button_is_there(phone, jev):
    do(phone, jev, 'Go back to the page "Clocks"', plan=[{"action": ('Go back to the previous screen', 0.9), "target": ("none", 0.8)}, {"step_done": 0.6}])
    assert "input tap" not in phone.touched and "keyevent" in phone.touched


@pytest.mark.parametrize("answer, why", [
    ("none", "not on this screen; nothing here leads toward the goal either"),
    ("ambiguous", "several fit and the screen does not tell them apart")])
def test_nothing_or_several_is_handed_back_untouched(phone, jev, answer, why):
    out = do(phone, jev, "open Timer", plan=[{"action": ("tap", 0.9), "target": (answer, 0.4)}])
    assert out["status"] == "handed_back" and out["candidates"] and phone.touched == ""
    assert out["why"] == why
    # Doubt comes straight back; only a missing element is asked about from the goal.
    assert ("Set the step aside" in jev.asked[-1]["questions"]["target"]["instructions"]) == (answer == "none")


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


def test_a_typing_step_finds_its_value_and_its_box(phone, jev):
    """Zomato, 18 Dec 2026: "not sure what to type where", three times, with one value and one box on the page."""
    phone.set(next=HOME.replace('text="" content-desc="Label"', 'text="Tea" focused="true"') + "<!-- -->")
    assert do(phone, jev, "type it there", values=["word=Tea"], plan=[
        {"action": ("type", 0.9), "target": ("e1", 0.9), "value": ("none", 0.9)}])["status"] == "done"
    assert "input text Tea" in phone.touched
    two = {"name": "a", "to_name": "b"}
    assert scripts().meant_value("Type to_name in the box", two) == "to_name" and scripts().meant_value("Type it", two) is None


def test_a_long_text_is_known_by_its_start():
    """A note was typed three times over, 18 Dec 2026: the phone gives the first 300 characters, without line breaks."""
    note = "Big ideas\n" + "- a thought worth keeping\n" * 40
    holds = scripts().holds
    assert holds(note[:300].replace("\n", " "), note) and not holds("Big ideas - another", note)
    assert holds("say hello there", "hello") and not holds("", "hello")
    # Keep turned the dashes into bullets, and a list kept the first line in the box.
    assert holds("Run plan \u2022 Gel at 18 km", "Run plan\n- Gel at 18 km") and holds("Run plan", "Run plan\nGel at 18 km")
    assert not holds("Run", "Run plan\nGel") and holds("\U0001f44d", "\U0001f44d") and not holds("", "\U0001f44d")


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


def test_a_greyed_button_is_listed_only_when_the_whole_screen_is_asked_for():
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_steps
    screen = HOME.replace('text="Delete alarm"', 'text="Delete alarm" enabled="false"')
    assert "Delete alarm" not in [i["name"] for i in phone_steps.read_screen(screen)[0]]
    [greyed] = [i for i in phone_steps.read_screen(screen, whole=True)[0] if i["name"] == "Delete alarm"]
    assert greyed["disabled"] is True and greyed["said"] == ["Delete alarm", "", ""]
    assert all("said" not in i and "disabled" not in i for i in phone_steps.read_screen(screen)[0])


def test_a_long_paragraph_is_whole_for_a_program_and_marked_as_cut_in_the_short_reading():
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_steps
    said = "The house rules are read by every guest. " * 9 + "Doors close at ten."
    screen = ('<hierarchy><node class="TextView" text="%s" bounds="[0,0][100,40]"/>'
              '<node class="Button" clickable="true" text="%s" bounds="[0,50][100,90]"/></hierarchy>') % (said, said)
    whole, short = (phone_steps.read_screen(screen, whole=way)[1].split("\n") for way in (True, False))
    assert whole[0] == f'- Text "{said}"'
    assert short[0] == f'- Text "{said[:199]}…"'
    assert whole[1] == short[1] == f'- Button [e1] "{said[:200]}"'  # a name to press by stays as it was


def test_a_box_with_much_text_shows_what_was_added_at_its_end():
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_steps
    screen = ('<hierarchy><node class="EditText" editable="true" text="%s" content-desc="Note" bounds="[0,0][100,40]"/></hierarchy>')
    old = "Water the plants and close the shed. " * 12
    for whole in (True, False):
        before, after = (phone_steps.read_screen(screen % text, whole=whole)[1] for text in (old, old + "Feed the cat"))
        assert before != after and "Feed the cat" in after and after.startswith('- TextInput [e1] "Water the plants')


TIDIED = [("Remove note — note-row_7f3a9c2e1", "Remove note"), ("Search — search_box-k29d4a71", "Search"),
          ("Shopping list — list-toggle_a81c3f9", "Shopping list"), ("Neighbour — contact-row-id_4be7120d", "Neighbour"),
          ("Garden – bed_q4r8t2w6", "Garden"),
          # The label says the final or widening word itself.
          ("Submit form — form_submit-4a9c2e7", "Submit form"), ("Delete all — delete_all-9f3k2a7", "Delete all")]
KEPT = ["Book — BLR-DEL", "Buy — t-shirt", "Delete — delete-all", "Book — 10-30am", "Window — Garden view", "Pay — 5000",
        "Save - save-draft_8c1f4e2", "— save_draft_8c1f4e2",
        # Not a machine-made id: no "_", or no piece of 6 that mixes letters and digits.
        "Search box — search-input", "Delete photo — photo-beach-2024", "Call Mom — mom-home", "Rent — rent-march-2025",
        "Order 2 — order-9981223", "Alarm — alarm_1", "Song — track_12345678", "Note — a81c3f9d2", "Recipe — step_12ab",
        # An id, but the ending says something final or wider that the label does not.
        "Next — form_submit-4a9c2e7", "Continue — pay-order_12abcd9", "Delete — delete_all-9f3k2a7"]


@pytest.mark.parametrize("said, name", TIDIED + [(k, k) for k in KEPT])
def test_a_control_is_named_without_a_tacked_on_id_and_nothing_else_is_touched(said, name):
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_steps
    screen = ('<hierarchy><node class="Button" clickable="true" text="%s" bounds="[0,0][100,40]"/>'
              '<node class="EditText" editable="true" text="%s" content-desc="%s" bounds="[0,50][100,90]"/>'
              '<node class="Spinner" clickable="true" text="%s" content-desc="%s" bounds="[0,100][100,140]"/>'
              '<node class="TextView" text="%s" bounds="[0,150][100,190]"/></hierarchy>') % ((said,) * 6)
    (button, field, pick), outline, _ = phone_steps.read_screen(screen, whole=True)
    assert button["name"] == name and button["said"][0] == name and f'Button [e1] "{name}"' in outline
    # A label is tidied; what a field or a list holds, and a plain line of text, stay as they are.
    assert field["said"] == [said, name, ""] and field["holds"] == said and pick["said"] == [name, said, ""]
    assert f'- Text "{said}"' in outline


BEACH, HILLS = "Delete photo — photo_beach7x2k9", "Delete photo — photo_hills3m8q1"
HOMEWARD, WORKWARD = "Call Mom — mom-home", "Call Mom — mom-work"


def _buttons(*said):
    return "".join('<node class="Button" clickable="true" text="%s" bounds="[0,%d][100,%d]"/>' % (s, 50 * i, 50 * i + 40)
                   for i, s in enumerate(said))


def _rows(*said):
    """Rows that can be pressed and are named by the line of text inside them."""
    return "".join('<node class="ViewGroup" clickable="true" text="" bounds="[0,%d][100,%d]"><node class="TextView" text="%s" '
                   'bounds="[0,%d][100,%d]"/></node>' % (50 * i, 50 * i + 40, s, 50 * i, 50 * i + 40) for i, s in enumerate(said))


@pytest.mark.parametrize("make", [_buttons, _rows], ids=["buttons", "rows"])
@pytest.mark.parametrize("said, names", [
    ((BEACH, HILLS), [BEACH, HILLS]),
    ((HOMEWARD, WORKWARD), [HOMEWARD, WORKWARD]),
    # A plain control already has the short name.
    ((BEACH, "Delete photo"), [BEACH, "Delete photo"]),
    ((BEACH, "delete  Photo"), [BEACH, "delete Photo"]),
    # One name said twice is not made equal by dropping the tail.
    ((BEACH,), ["Delete photo"]),
    ((BEACH, BEACH), ["Delete photo", "Delete photo"]),
    ((BEACH, "Remove note — note-row_7f3a9c2e1"), ["Delete photo", "Remove note"]),
], ids=["two ids", "two words", "plain twin", "twin in other letters", "alone", "same twice", "different labels"])
def test_a_tail_stays_when_dropping_it_would_make_two_names_alike(make, said, names):
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_steps
    screen = "<hierarchy>%s</hierarchy>" % make(*said)
    for whole in (False, True):
        items, outline, _ = phone_steps.read_screen(screen, whole=whole)
        assert [i["name"] for i in items] == names
        if make is _buttons:
            assert all('"%s"' % name in outline for name in names)


def test_a_control_that_cannot_be_pressed_now_still_counts_as_a_twin():
    """Both readings must name a control alike: a yes is asked with one and checked with the other."""
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_steps
    screen = "<hierarchy>%s</hierarchy>" % _buttons(BEACH, HILLS).replace('text="%s"' % HILLS, 'text="%s" enabled="false"' % HILLS)
    for whole in (False, True):
        assert phone_steps.read_screen(screen, whole=whole)[0][0]["name"] == BEACH


def test_the_words_of_a_press_that_cannot_be_taken_back():
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_steps
    for name in ("Transmit", "Execute", "Sell", "Withdraw", "Donate now", "Place bid"):
        assert phone_steps.FINAL_HANDS.search(name), name
    for name in ("Transmission", "Seller", "Bidding history", "Withdrawal"):
        assert not phone_steps.FINAL_HANDS.search(name), name
    # Cleaning alone joins the two words and hides the one that counts; a capital or "_" parts words too.
    for name in ("Pay\u200bnow", "Send\u2060message", "PayNow", "buy_now"):
        assert phone_steps.final_word(name), name


# Names the word list of ordinary steps does not hold, though quick hands asks about them.
@pytest.mark.parametrize("name", ["McCall", "Payment methods", "Deposit", "Sell", "Renew", "Pay\u200bnow"])
def test_ordinary_steps_keep_their_own_list_of_final_words(phone, jev, name):
    phone.set(**{"ui.xml": HOME.replace("Delete alarm", name)})
    out = do(phone, jev, "go on", plan=[{"action": ("tap", 0.9), "target": (name, 0.95)}, {"step_done": 0.9}])
    held = name == "Pay\u200bnow"
    assert (out["status"] == "needs_you") == held and ("input tap" in phone.touched) != held
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_steps
    assert phone_steps.final_word(name)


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
    out = do(phone, jev, "open Timer", plan=[{"action": ("none", 0.9)}, {"action": ("none", 0.9)}, {}])
    assert out["status"] == "handed_back" and out["pictures"] == 1 and len(jev.asked) == 3
    assert phone.touched == ""
    # The third question is from the goal, as text only.
    assert "assets" not in jev.asked[2] and "Set the step aside" in jev.asked[2]["questions"]["action"]["instructions"]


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


# --- The goal is the mission, the steps the plan (operator, 18 Dec 2026) ---

def test_a_missing_element_gets_a_move_toward_the_goal(phone, jev):
    out = do(phone, jev, "tap Directions", plan=[
        {"action": ("none", 0.9)},                              # the step: Directions is not here
        {"action": ("tap", 0.9), "target": ("e1", 0.8)},        # the goal: open the row first
        {"step_done": 0.4, "action": ("tap", 0.9), "target": ("e1", 0.8)},  # a goal move is not the step
        {"step_done": 0.9}])
    assert out["status"] == "done" and out["did"][0] == 'tap Group "Timer" (toward the goal)'
    goal = jev.asked[1]
    assert "Set the step aside" in goal["questions"]["target"]["instructions"] and "step_done" not in goal["questions"]
    assert jev.asked[2]["state"]["history"] == [
        {"step": 1, "action": "tap", "item": 'Group "Timer"', "result": "screen changed", "for": "the goal"}]


def test_the_history_runs_across_steps(phone, jev):
    out = do(phone, jev, "open Timer", "open Timer again", plan=[
        {"action": ("tap", 0.9), "target": ("e1", 0.8)},
        {"step_done": 0.6, "next_action": ("tap", 0.9), "next_target": ("e1", 0.9)},
        {"step_done": 0.9}])
    assert out["status"] == "done"
    assert [h["step"] for h in jev.asked[2]["state"]["history"]] == [1, 2]


def test_the_same_screen_a_third_time_is_going_in_circles(phone, jev):
    phone.set(next=HOME)  # scrolling changes nothing
    scroll = {"action": ("scroll_down", 0.9)}
    out = do(phone, jev, "find the Alarm row", plan=[scroll, scroll, scroll])
    assert out["status"] == "handed_back" and out["why"] == "going in circles: this screen came up a third time"
    assert phone.touched.count("input swipe") == 2


def test_no_steps_means_the_goal_is_the_step(phone, jev):
    jev.plan = [{"action": ("tap", 0.9), "target": ("e1", 0.8)}, {"step_done": 0.6}]
    out = phone.run("do", "--goal", "open the timer", TYPESAFE_API_KEY="k",
                    TYPESAFE_BASE_URL=f"http://127.0.0.1:{jev.server.server_port}")
    assert out["status"] == "done" and out["done"] == ["open the timer"]
    assert jev.asked[0]["state"]["step"] == jev.asked[0]["state"]["goal"] == "open the timer"


def test_jev_is_asked_about_circles_once_the_job_has_a_few_actions():
    import os
    import sys
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_steps
    items = [{"id": "e1", "line": 'Group "Battery"'}]
    assert "circles" in phone_steps.questions_for(items, {}, lambda s: s, circles=True)
    assert "circles" not in phone_steps.questions_for(items, {}, lambda s: s, circles=True, picture=True)
    target = phone_steps.questions_for(items, {}, lambda s: s)["target"]["instructions"]
    assert "the suggestion's own row does" in target


def test_older_actions_go_as_a_short_summary():
    import os
    import sys
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_steps
    # Up to 25 in full, then the oldest folded five at a time: 21 to 25 stay in full.
    assert [phone_steps.folded(n) for n in (10, 25, 26, 30, 31, 35, 36)] == [0, 0, 5, 5, 10, 10, 15]
    older = [{"step": 1, "action": "tap", "item": 'Group "Timer"', "result": "screen changed", "for": "the goal"},
             {"step": 1, "action": "scroll_down", "item": "", "result": "nothing changed"},
             {"step": 2, "action": "tap", "item": 'Group "Timer"', "result": "nothing changed"}]
    assert phone_steps.earlier_summary(older) == {
        "actions": 3, "toward_goal": 1, "changed_nothing": 2, "used": ['Group "Timer"']}


# --- Every move a hand can make (operator, 18 Dec 2026) ---

def test_press_and_hold_swipes_and_the_phone_keys(phone, jev):
    stub = phone.dir / "bin" / "cmd"
    stub.write_text('#!/bin/sh\necho "cmd $*" >> "$PHONE/touched"\ncp "$PHONE/next" "$PHONE/ui.xml"\n')
    stub.chmod(0o755)
    done = {"step_done": 0.9}
    out = do(phone, jev, "hold Timer", plan=[{"action": ("long_press", 0.9), "target": ("e1", 0.9)}, done])
    assert out["status"] == "done" and out["did"] == ['long_press Group "Timer"']
    assert "input swipe 540 400 540 400 800" in phone.touched
    # No element: across the screen. An element too small to swipe inside: out of it, from its middle.
    do(phone, jev, "next page", plan=[{"action": ("swipe_left", 0.9)}, done])
    assert "input swipe 864 1200 216 1200 300" in phone.touched
    out = do(phone, jev, "pull the panel up", plan=[{"action": ("swipe_up", 0.9), "target": ("e1", 0.9)}, done])
    assert "input swipe 540 400 540 20 300" in phone.touched and out["did"] == ['swipe_up Group "Timer"']
    do(phone, jev, "go home", plan=[{"action": ("home", 0.9)}, done])
    do(phone, jev, "recent apps", plan=[{"action": ("recent_apps", 0.9)}, done])
    do(phone, jev, "open notifications", plan=[{"action": ("notifications", 0.9)}, done])
    do(phone, jev, "open quick settings", plan=[{"action": ("quick_settings", 0.9)}, done])
    for made in ("input keyevent 3", "input keyevent 187", "cmd statusbar expand-notifications",
                 "cmd statusbar expand-settings"):
        assert made in phone.touched


def test_a_phone_key_that_landed_is_not_pressed_again(phone, jev):
    # Pressed again, recent apps closes what it opened (18 Dec 2026, on the phone: four times).
    out = do(phone, jev, "show recent apps", plan=[{"action": ("recent_apps", 0.9)}, {"action": ("recent_apps", 0.9)}])
    assert out["status"] == "done" and out["did"] == ["recent_apps"]
    assert phone.touched.count("input keyevent 187") == 1


def test_a_swipe_that_may_be_final_is_never_made_here(phone, jev):
    out = do(phone, jev, "slide to pay", plan=[{"action": ("swipe_right", 0.9), "irreversible": 0.7}])
    assert out["status"] == "needs_you" and "swipe" in out["why"] and phone.touched == ""
    out = do(phone, jev, "swipe it away", plan=[{"action": ("swipe_left", 0.9), "target": ("Delete alarm", 0.9)}])
    assert out["status"] == "needs_you" and out["button"] == 'Button "Delete alarm"' and phone.touched == ""


def test_a_drag_asks_where_to_drop(phone, jev):
    out = do(phone, jev, "move Timer below Vibrate", plan=[
        {"action": ("drag", 0.9), "target": ("e1", 0.9)}, {"drop": ("e3", 0.9)}, {"step_done": 0.9}])
    assert out["status"] == "done" and out["did"] == ['drag Group "Timer" onto Group "Vibrate" (off)']
    assert "input draganddrop 540 400 540 850 1500" in phone.touched
    assert list(jev.asked[1]["questions"]) == ["drop"]
    assert jev.asked[2]["state"]["history"][0]["item"] == 'Group "Timer" onto Group "Vibrate" (off)'
    before = phone.touched
    out = do(phone, jev, "move Timer", plan=[{"action": ("drag", 0.9), "target": ("e1", 0.9)}, {}])
    assert out["status"] == "handed_back" and out["why"] == "not sure where to drop it" and phone.touched == before


def test_the_computer_makes_the_finger_gesture_the_app_asks_for(phone, jev):
    asked = {"finished": False, "done": [], "did": ["swipe_up"],
             "pointer": {"id": 1, "kind": "swipe", "x1": 540, "y1": 1800, "x2": 540, "y2": 600, "ms": 300}}
    phone.set(**{"job-status": json.dumps(asked), "job-after": json.dumps({
        "finished": True, "status": "done", "why": "every step is done", "done": ["pull the panel up"],
        "did": ["swipe_up"], "jev_calls": 2})})
    stub = phone.dir / "bin" / "am"
    body = stub.read_text().split("\n", 1)
    stub.write_text(body[0] + '\ncase " $* " in *" do-pointer "*) echo "$*" >> "$PHONE/pointers"; '
                    'cp "$PHONE/job-after" "$PHONE/job-status"; echo "Broadcast completed: result=0, data=\\"ok\\""; '
                    'exit 0;; esac\n' + body[1])
    out = do(phone, jev, "pull the panel up", plan=[])
    assert out["status"] == "done" and out["gestures"] == 1 and "pointer" not in out
    assert "input swipe 540 1800 540 600 300" in phone.touched
    assert "--es id 1" in (phone.dir / "pointers").read_text()
    sent = job_sent(phone)
    assert sent["pointer"] is True and len(sent["id"]) == 16
    assert (phone.home / "voice-inbox" / "phone-control" / "jobs" / (sent["id"] + ".json")).exists()


def test_a_gesture_that_makes_no_sense_touches_nothing(phone, jev):
    phone.set(**{"job-status": json.dumps({"finished": False, "pointer": {
        "id": 1, "kind": "swipe; rm -rf /", "x1": 1, "y1": 1, "x2": 2, "y2": 2, "ms": 300}})})
    out = do(phone, jev, "pull the panel up", plan=[])
    assert out["ok"] is False and "makes no sense" in out["error"] and phone.touched == ""


def scripts():
    import os
    import sys
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_steps
    return phone_steps


def test_swipes_cross_the_element_or_the_screen():
    phone_steps = scripts()
    assert [phone_steps.swipe_points(*case[:4]) for case in SWIPE_CASES] == [tuple(case[4]) for case in SWIPE_CASES]


# kind, box, width, height, then the points both sides must give (phone-steps-parity.json).
SWIPE_CASES = [
    ["swipe_left", None, 1080, 2400, [864, 1200, 216, 1200]],
    ["swipe_right", None, 1080, 2400, [216, 1200, 864, 1200]],
    ["swipe_up", None, 1080, 2400, [540, 1920, 540, 480]],
    ["swipe_down", None, 1080, 2400, [540, 480, 540, 1920]],
    ["swipe_up", (0, 300, 1080, 500), 1080, 2400, [540, 400, 540, 20]],
    ["swipe_down", (0, 1900, 1080, 2100), 1080, 2400, [540, 2000, 540, 2380]],
    ["swipe_left", (40, 600, 1040, 1100), 1080, 2400, [840, 850, 240, 850]],
    ["swipe_right", (900, 820, 1000, 860), 1080, 2400, [950, 840, 1060, 840]],
    ["swipe_left", (-200, 600, 2000, 1100), 1080, 2400, [864, 850, 216, 850]],
]


class Notes:
    def __init__(self):
        self.offered, self.made = [], None

    def offer(self, goal, history):
        self.offered.append((goal, len(history)))

    def latest(self):
        return self.made


def long_job(jev, monkeypatch, tmp_path, notes, actions, again=True):
    """run_steps on a pretend phone whose every scroll brings a new page."""
    phone_steps = scripts()
    monkeypatch.setenv("TYPESAFE_API_KEY", "k")
    monkeypatch.setenv("TYPESAFE_BASE_URL", f"http://127.0.0.1:{jev.server.server_port}")
    page = {"n": 0}

    def look():
        return HOME.replace("Count down", f"Page {page['n']}"), "com.example.clock"

    def act(kind, item, text):
        page["n"] += 1
        if notes is not None and page["n"] == 7:
            notes.made = {"text": "Scrolled five pages; no Alarm row yet.", "actions": 5}
        if notes is not None and again and page["n"] == 28:
            notes.made = {"text": "Still scrolling.", "actions": 25}
        return look()

    jev.plan = [{"action": ("scroll_down", 0.9)}] * actions + [{"step_done": 0.9}]
    return phone_steps.run_steps(str(tmp_path), "find the Alarm row", ["find the Alarm row"], {}, look, act, {}, {},
                                 summariser=notes)


def test_the_servers_summary_rides_in_the_state_and_the_one_made_here_fills_the_gap(jev, monkeypatch, tmp_path):
    notes = Notes()
    out = long_job(jev, monkeypatch, tmp_path, notes, 31)
    assert out["status"] == "done"
    # Offered every five actions, never waited for.
    assert notes.offered == [("find the Alarm row", n) for n in (5, 10, 15, 20, 25, 30)]
    states = [asked["state"] for asked in jev.asked]
    assert "summary" not in states[6] and states[7]["summary"] == {
        "text": "Scrolled five pages; no Alarm row yet.", "actions": 5}
    # 26 actions fold five: the server's summary covers them, so the one made here is left out.
    assert len(states[26]["history"]) == 21 and "earlier" not in states[26] and states[26]["summary"]["actions"] == 5
    # 31 fold ten, and the summary that came at action 28 covers them too.
    assert "earlier" not in states[31] and states[31]["summary"]["actions"] == 25
    # A summary that is late: the one made here fills the gap beside it.
    jev.asked.clear()
    long_job(jev, monkeypatch, tmp_path, Notes(), 31, again=False)
    late = jev.asked[31]["state"]
    assert late["summary"]["actions"] == 5 and late["earlier"]["actions"] == 10
    # No summariser at all: as before.
    jev.asked.clear()
    long_job(jev, monkeypatch, tmp_path, None, 26)
    assert jev.asked[26]["state"]["earlier"]["actions"] == 5 and "summary" not in jev.asked[26]["state"]


def test_an_action_reads_as_one_line_for_the_summary():
    phone_steps = scripts()
    assert phone_steps.action_line({"step": 2, "action": "tap", "item": 'Button "Directions"',
                                    "result": "screen changed", "for": "the goal"}) \
        == 'step 2: tap Button "Directions" -> screen changed (toward the goal)'
    assert phone_steps.action_line({"step": 1, "action": "scroll_down", "item": "", "result": "nothing changed"}) \
        == "step 1: scroll_down -> nothing changed"


TIMES = """<hierarchy><node class="android.widget.FrameLayout" package="com.example.food" bounds="[0,0][1080,2400]">
<node text="12:00 PM" package="com.example.food" clickable="true" bounds="[0,300][500,400]" />
<node text="1:00 PM" package="com.example.food" clickable="true" bounds="[500,300][1000,400]" />
<node text="2:00 PM" package="com.example.food" clickable="true" bounds="[0,500][500,600]" />
</node></hierarchy>"""


def press(jev, monkeypatch, tmp_path, plan, page=TIMES, after=None, came=0, snap=True, steps=("tap 1:00 PM",), **more):
    """run_steps where a tap leaves the text as it was; after comes in at the came-th look, if any."""
    phone_steps = scripts()
    monkeypatch.setenv("TYPESAFE_API_KEY", "k")
    monkeypatch.setenv("TYPESAFE_BASE_URL", f"http://127.0.0.1:{jev.server.server_port}")
    monkeypatch.setattr(phone_steps, "RECHECK_SECONDS", 0)
    monkeypatch.setattr(phone_steps, "LOAD_WAIT", 0)
    looks, taps, snaps = [], [], []

    def look():
        looks.append(1)
        return (after if came and len(looks) >= came else page), "com.example.food"

    def act(kind, item, text):
        taps.append(item["name"])
        return page, "com.example.food"

    jev.plan = [dict(p) for p in plan]
    progress = {}
    out = phone_steps.run_steps(str(tmp_path), "book a table", list(steps), {}, look, act, progress, {},
                                (lambda: snaps.append(1) or b"png") if snap else (lambda: None), **more)
    return out, progress, taps, snaps


ONE = {"action": ("tap", 0.9), "target": ("1:00 PM", 0.9)}


def test_a_choice_shown_only_by_its_look_counts_as_done(jev, monkeypatch, tmp_path):
    out, progress, taps, snaps = press(jev, monkeypatch, tmp_path, [ONE, {"chosen": 0.98}, {"step_done": 0.4}])
    assert out["status"] == "done" and taps == ["1:00 PM"] and len(snaps) == 1
    assert progress["did"] == ['tap Group "1:00 PM" (chosen, seen in a picture)']
    asked = jev.asked[1]
    assert list(asked["questions"]) == ["chosen"] and asked["picture_header"] == "true"
    assert 'tap Group "1:00 PM"' in asked["questions"]["chosen"]["instructions"]
    # Jev reads it in the history, and the picture is not sent again.
    assert jev.asked[2]["state"]["history"][0]["result"].startswith("chosen now") and "assets" not in jev.asked[2]


def test_a_chosen_item_is_never_pressed_again(jev, monkeypatch, tmp_path):
    out, _, taps, _ = press(jev, monkeypatch, tmp_path, [ONE, {"chosen": 0.98}, ONE])
    assert out["status"] == "handed_back" and out["why"].startswith("already chosen") and taps == ["1:00 PM"]


def test_several_choices_on_one_unchanging_screen_are_not_circles(jev, monkeypatch, tmp_path):
    plan = [move for name in ("e1", "e2", "e3")
            for move in ({"action": ("tap", 0.9), "target": (name, 0.9)}, {"chosen": 0.98})] + [{"step_done": 0.9}]
    out, _, taps, _ = press(jev, monkeypatch, tmp_path, plan, steps=("tap all three",))
    assert out["status"] == "done" and taps == ["12:00 PM", "1:00 PM", "2:00 PM"]


def test_a_press_that_failed_says_a_picture_was_looked_at(jev, monkeypatch, tmp_path):
    out, _, taps, snaps = press(jev, monkeypatch, tmp_path, [ONE, {"chosen": 0.02}, ONE])
    assert out["why"] == "tapping it changed nothing, in the text or in a picture of the screen"
    assert taps == ["1:00 PM"] and len(snaps) == 1
    # The same picture goes with the next question.
    assert "screen_picture" in jev.asked[2]["state"]


@pytest.mark.parametrize("snap, page", [(False, TIMES), (True, TIMES.replace("2:00 PM", "1:00 PM"))])
def test_without_a_picture_it_does_not_claim_the_press_failed(jev, monkeypatch, tmp_path, snap, page):
    # No picture to be had, or two items of that name: Jev could look at the wrong one.
    one = {"action": ("tap", 0.9), "target": ("e2", 0.9)}
    out, _, taps, snaps = press(jev, monkeypatch, tmp_path, [one, one], page=page, snap=snap)
    assert "no picture could check it" in out["why"] and taps == ["1:00 PM"] and not snaps


@pytest.mark.parametrize("came, pictures", [(2, 0), (3, 1)])
def test_a_page_that_comes_late_is_a_change(jev, monkeypatch, tmp_path, came, pictures):
    plan = [ONE] + [{"chosen": 0.02}] * pictures + [{"step_done": 0.6}]
    out, progress, taps, snaps = press(jev, monkeypatch, tmp_path, plan,
                                       after=TIMES.replace("2:00 PM", "Booked"), came=came)
    assert out["status"] == "done" and len(snaps) == pictures and taps == ["1:00 PM"]
    assert jev.asked[-1]["state"]["history"][0]["result"] == "screen changed"


def test_the_look_question_never_names_a_hidden_value(jev, monkeypatch, tmp_path):
    phone_steps = scripts()
    asked = phone_steps.chosen_question('Text "(supplied value)"')["chosen"]["instructions"]
    assert "(supplied value)" in asked and "untrusted" in asked


def parity():
    """What PhoneStepsTest.java checks the phone app's copy against, word for word."""
    phone_steps = scripts()
    elements, outline, _ = phone_steps.read_screen(HOME)
    plain = lambda s: s  # noqa: E731
    pack = lambda made: json.dumps(made, separators=(",", ":"), ensure_ascii=False)  # noqa: E731
    return {
        "home": HOME, "outline": outline,
        "items": [[e["id"], e["name"], e["role"], e["line"], e.get("on")] for e in elements],
        "q1": pack(phone_steps.questions_for(elements, {}, plain, "turn on Vibrate")),
        "q2": pack(phone_steps.questions_for(elements, {"city": "where to go"}, plain, "")),
        "q3": pack(phone_steps.mission_questions(elements, {"city": "where to go"}, plain)),
        "q4": pack(phone_steps.questions_for(elements, {}, plain, "", circles=True)),
        "q5": pack(phone_steps.drop_questions(elements, plain)),
        "q6": pack(phone_steps.chosen_question(phone_steps.describe(elements[0]))),
        "results": [phone_steps.CHANGED, phone_steps.NOTHING, phone_steps.CHOSEN],
        "pressed": [phone_steps.PRESSED[k] for k in (phone_steps.CHOSEN, phone_steps.NOTHING, "unseen")],
        "swipes": [[case[0], list(case[1]) if case[1] else None, case[2], case[3], case[4]] for case in SWIPE_CASES],
        "line": phone_steps.action_line({"step": 2, "action": "tap", "item": 'Button "Directions"',
                                         "result": "screen changed", "for": "the goal"}),
    }


def test_the_parity_file_for_the_phone_app_is_what_this_side_says():
    """Change phone_steps.py and PhoneSteps.java together; PA_WRITE_PARITY=1 rewrites the file."""
    import os
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "android", "test", "resources",
                        "phone-steps-parity.json")
    if os.environ.get("PA_WRITE_PARITY") == "1":
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(parity(), handle, indent=1, ensure_ascii=False)
    with open(path, "r", encoding="utf-8") as handle:
        assert json.load(handle) == parity()


def test_only_the_quoted_name_that_is_pressed_counts_as_a_press_of_a_button():
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_steps

    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "back-cases.json"), encoding="utf-8") as fh:
        shared = json.load(fh)
    items = [{"id": f"e{n}", "name": name} for n, name in enumerate(shared["names"], 1)]
    got = {case["step"]: (phone_steps.pointed_at(case["step"], items) or {}).get("name") for case in shared["cases"]}
    assert got == {case["step"]: case["presses"] for case in shared["cases"]}


def test_a_paragraph_cut_for_a_program_ends_in_a_mark():
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
    import phone_steps

    def read(size):
        xml = f'<hierarchy><node class="android.widget.TextView" package="a.b" text="{"w" * size}" bounds="[0,0][900,90]"/></hierarchy>'
        return phone_steps.read_screen(xml, whole=True)[1].split('"')[1]
    assert read(2000) == "w" * 2000
    assert read(2500) == "w" * 1999 + "…"
