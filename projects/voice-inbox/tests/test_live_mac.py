"""Live mode on a Mac (mac/live_mac.py), with a made-up Mac, server and Jev: nothing is pressed and nothing leaves."""

import http.server
import importlib.util
import io
import json
import os
import sys
import threading
import time

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "scripts"))


@pytest.fixture()
def mac(monkeypatch):
    import phone_steps
    kept = {name: getattr(phone_steps, name) for name in ("ACTIONS", "CHAT_APPS")}
    spec = importlib.util.spec_from_file_location("live_mac", os.path.join(HERE, "..", "mac", "live_mac.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(module.time, "sleep", lambda s: None)
    yield module
    for name, value in kept.items():
        setattr(phone_steps, name, value)


XML = ('<hierarchy><node class="ViewGroup" package="com.google.Chrome" text="" bounds="[0,0][1440,900]">'
       '<node class="EditText" text="" content-desc="Search" editable="true" bounds="[100,50][500,80]"/>'
       '<node class="Button" text="Send" clickable="true" bounds="[600,50][700,80]"/>'
       '<node class="Button" text="" clickable="true" bounds="[1400,10][1430,40]"/></node>'
       '<node class="Menus" package="com.google.Chrome" text="Menu bar" bounds="[0,0][1440,24]">'
       '<node class="Button" text="File" clickable="true" bounds="[50,0][90,24]"/></node></hierarchy>')


class FakeApp:
    def __init__(self, page="https://example.com/a?token=1", password=False):
        self.did, self.told, self.page, self.password = [], [], page, password

    def ask(self, op, wait=15, **more):
        if op == "look":
            return {"ok": True, "xml": XML, "bundle": "com.google.Chrome", "app": "Google Chrome", "title": "A page", "page": self.page, "password": self.password,
                    "width": 1440, "height": 900}
        if op == "picture":
            return {"ok": True, "data": "aGk=", "width": 720, "height": 450}
        if op in ("peek", "spot", "typing"):
            return {"ok": False, "why": "unknown: " + op}
        self.did.append((op, more))
        return {"ok": True}

    def tell(self, op, **more):
        self.told.append((op, more))


class FakeServer:
    def __init__(self, *replies):
        self.replies, self.sent = list(replies), []

    def post(self, path, body, wait=60):
        self.sent.append((path, json.loads(json.dumps(body))))
        return self.replies.pop(0) if self.replies else {"ok": True, "route": "done", "show": "Done."}


def live(mac, app=None, *replies):
    one = mac.Live(app or FakeApp(), FakeServer(*replies))
    one.take({"ev": "apps", "apps": [{"label": "Google Chrome", "package": "com.google.Chrome", "browser": True, "standard": True},
                                     {"label": "VS Code", "package": "com.microsoft.VS-Code"}]})
    one.round = 1
    return one


def job(*steps, **more):
    return {"goal": "g", "steps": list(steps), "values": {}, "notes": {}, "plain": [], **more}


def answers(kind="tap", target="e2", final=0.0, done=0.0):
    return {"action": {"choice": kind}, "target": {"choice": target, "probabilities": {target: 0.9}}, "irreversible": {"noul": final},
            "step_done": {"noul": done}, "error": {"noul": 0.0}}


class FakeJev:
    script: list = []
    calls, seconds = 0, 0.0

    def __init__(self, home):
        pass

    def ask(self, state, questions, picture=None):
        FakeJev.asked = (state, questions)
        return FakeJev.script.pop(0)


def test_the_window_is_text_with_places_its_page_and_the_menu_bar(mac):
    one = live(mac)
    body = one.seen(one.look())
    assert body["front_app"] == "Google Chrome" and "Web page: https://example.com/a\n" in body["screen"]
    assert "token=1" not in body["screen"]
    assert "[e3] (no label, top right)" in body["screen"] and 'Menus "Menu bar"' in body["screen"]
    assert body["picture_size"] == "720x450" and one.per == (2, 2)


def test_a_page_with_a_password_box_sends_neither_text_nor_picture(mac):
    one = live(mac, FakeApp(password=True))
    body = one.seen(one.look())
    assert body["hidden"] == "password" and body["screen"] == "" and "picture" not in body


def test_places_addresses_and_shortcuts_are_done_directly(mac):
    app = FakeApp()
    one = live(mac, app)
    one.per = (2, 2)
    out = one.run_job(job("Touch 100,50: the video", "Hold 10,20: the row", "Drag 1,2 to 3,4: the bar", "Go to https://www.youtube.com/results?search_query=lofi", "Press the keys cmd+t"), 1)
    assert out["status"] == "done" and len(out["done"]) == 5
    assert app.did == [("click", {"x": 200, "y": 100, "right": False}), ("click", {"x": 20, "y": 40, "right": True}), ("drag", {"x1": 2, "y1": 4, "x2": 6, "y2": 8}),
                       ("go", {"text": "https://www.youtube.com/results?search_query=lofi", "bundle": "com.google.Chrome"}), ("keys", {"text": "cmd+t"})]


@pytest.mark.parametrize("step", ["Press the keys cmd+enter", "Press cmd+return", "Press the keys cmd+shift+delete", "Press cmd+shift+q", "Use the keys cmd+delete"])
def test_a_shortcut_that_sends_deletes_or_signs_out_is_not_pressed(mac, step):
    app = FakeApp()
    out = live(mac, app).run_job(job(step), 1)
    assert out["status"] == "handed_back" and app.did == []


def test_keys_without_a_text_box_go_to_an_app_but_never_to_a_page_or_a_chat(mac):
    app = FakeApp(page="")
    assert live(mac, app).run_job(job("Type with the keyboard: 48*125=", "Press the keys escape"), 1)["status"] == "done"
    assert app.did == [("type", {"text": "48*125=", "bare": True}), ("keys", {"text": "escape"})]
    app = FakeApp()
    assert live(mac, app).run_job(job("Type with the keyboard: x"), 1)["status"] == "handed_back"
    assert live(mac, app).run_job(job("Type with the keyboard: e"), 1)["status"] == "handed_back" and app.did == []


@pytest.mark.parametrize("step", ["Go to file:///etc/passwd", "Go to javascript:alert(1)"])
def test_only_web_addresses_are_opened(mac, step):
    assert not mac.Live.is_direct(step)


def test_a_touch_that_may_be_final_comes_back_as_a_question(mac, monkeypatch):
    monkeypatch.setattr(mac.phone_steps, "Jev", FakeJev)
    FakeJev.script = [{"irreversible": {"noul": 0.9}}]
    app = FakeApp()
    one = live(mac, app)
    out = one.run_job(job("Touch 300,200: the button Pay now"), 1)
    assert (out["status"], out["button"], out["touch"], out["x"], out["y"]) == ("needs_you", "the button Pay now", True, 300, 200) and app.did == []
    assert one.press_it({"touch": True, "x": 300, "y": 200, "label": "x"}, 1) == "" and app.did[0][0] == "click"
    app.page = "https://elsewhere.example"
    assert "another one" in one.press_it({"touch": True, "x": 300, "y": 200, "label": "x"}, 1)


def test_a_final_button_is_named_and_pressed_only_while_it_is_there(mac, monkeypatch):
    monkeypatch.setattr(mac.phone_steps, "Jev", FakeJev)
    FakeJev.script = [answers(target="e2")]
    app = FakeApp()
    one = live(mac, app)
    out = one.run_job(job("Click Send"), 1)
    assert (out["status"], out["button"], out["x"], out["y"]) == ("needs_you", "Send", 650, 65) and app.did == []
    assert one.press_it({"x": 650, "y": 65, "label": "Send"}, 1) == "" and app.did == [("click", {"x": 650, "y": 65})]
    assert "no longer there" in one.press_it({"x": 650, "y": 65, "label": "Post"}, 1)


def test_enter_in_a_web_chat_is_left_for_a_yes(mac, monkeypatch):
    monkeypatch.setattr(mac.phone_steps, "Jev", FakeJev)
    FakeJev.script = [answers(kind="enter", target="none")]
    app = FakeApp(page="https://mail.google.com/chat/u/0")
    out = live(mac, app).run_job(job("Press Enter"), 1)
    assert (out["status"], out.get("key")) == ("needs_you", "enter") and app.did == []


def test_jev_reads_of_a_mac_and_a_one_line_box_is_replaced(mac, monkeypatch):
    monkeypatch.setattr(mac.phone_steps, "Jev", FakeJev)
    typed = {**answers(kind="type", target="e1"), "value": {"choice": "word"}}
    FakeJev.script = [typed, answers(done=0.99)]
    app = FakeApp()
    out = live(mac, app).run_job(job("Type the word in Search", values={"word": "lofi"}, notes={"word": "what to look for"}, plain=["word"]), 1)
    assert out["status"] == "done"
    assert app.did[:2] == [("click", {"x": 300, "y": 65, "right": False}), ("type", {"text": "lofi", "replace": True})]
    assert "phone" not in json.dumps(FakeJev.asked[1]["action"]["criteria"])


NOTE = ('<node class="TextInput" text="Old line" content-desc="Note" editable="true" focused="%s" bounds="[100,100][500,400]"/>')


def typing_after(mac, monkeypatch, *steps, focused="true"):
    monkeypatch.setattr(mac.phone_steps, "Jev", FakeJev)
    typed = {**answers(kind="type", target="e1"), "value": {"choice": "word"}}
    FakeJev.script = [typed, answers(done=0.99)]
    app = Page(NOTE % focused)
    out = live(mac, app).run_job(job(*steps, "Type the word in the note", values={"word": "new"}, notes={"word": "a line"}, plain=["word"]), 1)
    return out, app.did


def test_after_select_all_the_new_text_takes_the_place_of_the_old(mac, monkeypatch):
    out, did = typing_after(mac, monkeypatch, "Press the keys cmd+a")
    assert out["status"] == "done"
    assert did == [("keys", {"text": "cmd+a"}), ("type", {"text": "new", "replace": True})]  # no click: it would undo the choice


def test_select_all_then_delete_empties_the_box(mac, monkeypatch):
    out, did = typing_after(mac, monkeypatch, "Press the keys cmd+a", "Press the key Delete")
    assert out["status"] == "done" and did[:2] == [("keys", {"text": "cmd+a"}), ("keys", {"text": "delete"})]


@pytest.mark.parametrize("steps", [(), ("Press the keys cmd+down",), ("Press the keys cmd+a", "Touch 10,10: the empty side")])
def test_without_a_choice_the_text_goes_after_what_is_there(mac, monkeypatch, steps):
    _, did = typing_after(mac, monkeypatch, *steps)
    assert did[-2:] == [("click", {"x": 300, "y": 250, "right": False}), ("type", {"text": "\nnew", "replace": False})]  # on its own line, as on the phone


def test_a_choice_in_another_place_replaces_nothing(mac, monkeypatch):
    _, did = typing_after(mac, monkeypatch, "Press the keys cmd+a", focused="false")
    assert did[-1] == ("type", {"text": "\nnew", "replace": False})


@pytest.mark.parametrize("held, page, sent", [("Old line ", "", "new"), ("", "", "new"), ("Old line", "https://web.whatsapp.com/", "new")])
def test_an_added_line_gets_a_line_end_only_where_one_is_missing_and_never_in_a_chat(mac, monkeypatch, held, page, sent):
    monkeypatch.setattr(mac.phone_steps, "Jev", FakeJev)
    FakeJev.script = [{**answers(kind="type", target="e1"), "value": {"choice": "word"}}, answers(done=0.99)]
    app = Page((NOTE % "true").replace("Old line", held))
    app.page = page
    live(mac, app).run_job(job("Type the word in the note", values={"word": "new"}, notes={"word": "a line"}, plain=["word"]), 1)
    assert app.did[-1] == ("type", {"text": sent, "replace": False})


def test_delete_alone_is_no_step(mac, monkeypatch):
    out, did = typing_after(mac, monkeypatch, "Press the key Delete")
    assert out["status"] == "handed_back" and did == []


def test_words_about_the_job_stop_it_before_its_next_move(mac):
    app = FakeApp()
    one = live(mac, app)
    one.added.append("no, the other one")
    out = one.run_job(job("Touch 1,2: x"), 1)
    assert out["why"] == mac.SAID and app.did == []


def test_nothing_is_pressed_once_another_request_took_over(mac):
    app = FakeApp()
    one = live(mac, app)
    one.round = 2
    with pytest.raises(mac.Stopped):
        one.run_job(job("Touch 1,2: x"), 1)
    assert app.did == []


def test_a_request_is_worked_through_to_its_answer(mac):
    app = FakeApp()
    one = live(mac, app, {"route": "job", "show": "Next", "job": job("Press the keys cmd+t"), "mission": {"goal": "g", "turns": 1, "trail": []}},
               {"route": "done", "show": "There it is."})
    last = one.work_through({"route": "open_app", "launch": "com.microsoft.VS_Code", "heard": "x", "show": "On it", "mission": {"goal": "g", "turns": 0, "trail": []}}, 1)
    assert last["show"] == "There it is."
    assert app.did == [("open", {"text": "com.microsoft.VS-Code"}), ("keys", {"text": "cmd+t"})]
    path, body = one.server.sent[0]
    assert path == "step" and body["device"] == "mac" and body["status"] == "opened" and body["waits"] is True


def test_typed_words_are_sent_as_meant_for_it(mac):
    one, posted = live(mac), threading.Event()
    one.server.post = lambda path, body, wait=60: (one.server.sent.append((path, body)), posted.set(), {"ok": True, "route": "done", "show": "Done."})[-1]
    one.take({"ev": "say", "text": "The oven is already warm; bake at least 12 of them."})
    threading.Thread(target=one.send_all, daemon=True).start()
    assert posted.wait(10)
    one.on = False
    path, body = one.server.sent[0]
    assert path == "utterance" and body["typed"] is True and "agreed" not in body and body["text"].startswith("The oven is already warm")


def test_a_search_opens_in_the_browser(mac):
    app = FakeApp()
    assert live(mac, app).open("com.google.Chrome", "weather in Pune") == ""
    assert app.did == [("go", {"text": "https://www.google.com/search?q=weather+in+Pune", "bundle": "com.google.Chrome"})]


def test_pieces_said_with_a_pause_are_one_request(mac):
    turn = mac.Turn()
    assert turn.heard(10) == (1, 1) and turn.heard(12) == (2, 1)
    assert turn.answered(1, {"quiet": 2500}) is False and turn.answered(2, {"quiet": 2500}) is True
    assert turn.due(False, 13) is None and turn.due(True, 20) is None
    assert turn.due(False, 13.8) == {"quiet": 2500}
    assert turn.heard(20) == (3, 3)
    turn.answered(3, {"route": "stop_job"})
    assert turn.due(True, 20.1) == {"route": "stop_job"}


def test_a_question_stays_and_the_beep_comes_once(mac):
    one = live(mac)
    one.answer({"route": "ask", "show": "Send it? Say yes or no.", "pending": {"kind": "press"}})
    assert one.asking and one.pending == {"kind": "press"} and one.words.at(time.monotonic() + 50) == "Send it? Say yes or no."
    assert [op for op, _ in one.app.told].count("beep") == 1
    one.heard({"route": "stop_job"})
    assert not one.asking and one.pending is None


def test_the_sign_in_is_renewed_once_and_kept_private(mac, monkeypatch, tmp_path):
    server = mac.Server("http://127.0.0.1:1", str(tmp_path))
    codes = iter(["AAAAAA", "BBBBBB"])
    monkeypatch.setattr(mac.subprocess, "run", lambda *a, **k: type("R", (), {"stdout": f"Pairing code: {next(codes)} (expires in 2 minutes)\n"})())

    def send(path, body, wait, token):
        if path == "pair/exchange":
            return {"session_token": "token-" + body["code"]}
        if token == "token-AAAAAA":
            raise mac.urllib.error.HTTPError(path, 401, "no", {}, io.BytesIO())
        return {"token": token}

    monkeypatch.setattr(server, "send", send)
    assert server.post("ready", {}) == {"token": "token-BBBBBB"}
    assert os.stat(server.file).st_mode & 0o077 == 0


# --- Quick hands -------------------------------------------------------------------------


def node(kind, box, text="", about="", **more):
    attrs = {"class": kind, "package": "com.google.Chrome", "text": text, "content-desc": about, "bounds": "[%d,%d][%d,%d]" % box}
    if kind != "TextView":
        attrs["clickable"] = "true"
    attrs.update({k: str(v).lower() if isinstance(v, bool) else v for k, v in more.items()})
    return "<node " + " ".join(f'{k}="{v}"' for k, v in attrs.items()) + "/>"


def screen(*nodes):
    return '<hierarchy><node class="ViewGroup" package="com.google.Chrome" text="" bounds="[0,0][1440,900]">' + "".join(nodes) + "</node></hierarchy>"


class Page(FakeApp):
    """A FakeApp whose screen, address and bundle a test sets."""

    def __init__(self, *nodes, page="https://www.tickets.example/show", bundle="com.google.Chrome"):
        super().__init__(page=page)
        self.xml, self.bundle, self.shots = screen(*nodes), bundle, []

    def ask(self, op, wait=15, **more):
        if op == "look":
            return {"ok": True, "xml": self.xml, "bundle": self.bundle, "app": "Google Chrome", "title": "A page", "page": self.page,
                    "password": self.password, "width": 1440, "height": 900}
        if op == "picture":
            self.shots.append(more["longest"])
            return {"ok": True, "data": "x" * (more["longest"] * 1000), "width": more["longest"], "height": 10}
        return super().ask(op, wait, **more)


class Channel:
    """The server's end of a job: plays its messages, keeps the posts."""

    def __init__(self, *messages):
        self.messages, self.posts = list(messages), []

    def stream(self):
        return self

    def post(self, path, body, wait=60):
        self.posts.append((path, json.loads(json.dumps(body))))
        message = self.messages.pop(0) if self.messages else {"end": {"status": "done"}}
        if callable(message):
            message = message()
        if isinstance(message, Exception):
            raise message
        return message

    def answers(self):
        return [body["answer"] for _, body in self.posts if "answer" in body]


def start(*approved, app="tickets.example"):
    return {"start": {"run": 1, "app": app, "approved": list(approved)}}


# Every name a test's screens use: what a server that had judged the whole screen would send along.
SEEN = ["Alarm code", "Book now", "Card", "Delete", "Delete account", "Delete note", "Level", "Name", "Note", "Pay", "Pay now", "Promo code", "Send", "Slide to pay"]


NAV, TEXT, UNF = {"free": "nav"}, {"free": "text"}, {"unfocused": True}


def on(role, name):
    return {"on": {"role": role, "name": name}}


def op(name, free=(), how=None, **args):
    """how: the mark a key carries, which says why it may go."""
    args.update(how or {})
    if name in ("press", "type", "key", "drag", "hold"):
        args.setdefault("names", SEEN)
    return {"op": {"id": 7, "name": name, "args": args, **({"free": list(free)} if free else {})}}


def yes(*labels, times=1):
    return {"labels": list(labels), "times": times}


def enter_in(field, times=1):
    return {"key": "enter", "in": field, "times": times}


def channel(mac, app, *messages, lacks=("hold",)):
    server = Channel(*messages)
    one = mac.Live(app, server)
    one.round, one.full, one.lacks = 1, True, list(lacks)
    one.browsers = {"com.google.Chrome": True}
    out = mac.Hands(one, {"job": "h1a2b3c4d", "silence_s": 15}, 1).run()
    return out, server, one


BOOK = node("Button", (100, 100, 200, 140), "Book now")
# A focused password box that reports what it holds, which the Mac app itself leaves out.
SECRET = node("EditText", (100, 200, 600, 230), "hunter2", "Alarm code", editable=True, password=True, focused=True)
PRESS = op("press", x=150, y=120, label="Book now")


def clicks(app):
    return [more for did, more in app.did if did == "click"]


def test_the_server_hears_of_quick_hands_only_with_full_access(mac):
    one = live(mac)
    one.post("ready", {})
    one.full = True
    one.post("ready", {})
    one.take({"ev": "start", "full": True, "hold": True})
    one.post("step", {})
    one.post("answer", {})
    sent = {(path, json.dumps(body.get("hands"))) for path, body in one.server.sent}
    assert one.server.sent[0][1].get("hands") is None
    assert ("ready", '{"v": 1, "lacks": ["hold"], "nameless": true}') in sent and ("step", '{"v": 1, "lacks": [], "nameless": true}') in sent and ("answer", "null") in sent


def test_an_approved_press_goes_once_and_is_then_spent(mac):
    app = Page(BOOK)
    out, server, _ = channel(mac, app, start(yes("book  NOW")), PRESS, PRESS)
    first, second = server.answers()
    assert first["ok"] and first["data"] == {"label": "Book now", "spent": True}
    assert second["refused"] == {"kind": "spent", "button": "Book now", "x": 150, "y": 120} and len(clicks(app)) == 1
    assert out == {"status": "done", "why": "", "hands_job": "h1a2b3c4d"}


def test_a_yes_covers_a_button_whose_name_ends_with_its_id(mac):
    app = Page(node("Button", (100, 100, 200, 140), "Delete note \u2014 note-row_7f3a9c2e1"))
    _, server, _ = channel(mac, app, start(yes("Delete note")), op("elements"), op("press", x=150, y=120, label="Delete note"))
    seen, pressed = server.answers()
    assert seen["data"]["items"][0]["name"] == "Delete note"
    assert pressed["ok"] and pressed["data"] == {"label": "Delete note", "spent": True} and len(clicks(app)) == 1


def test_two_buttons_that_differ_in_the_tail_keep_it_and_a_yes_covers_one(mac):
    beach, hills = "Delete photo \u2014 photo_beach7x2k9", "Delete photo \u2014 photo_hills3m8q1"
    app = Page(node("Button", (100, 100, 200, 140), beach), node("Button", (100, 200, 200, 240), hills))
    _, server, _ = channel(mac, app, start(yes(beach)), op("elements"), op("press", x=150, y=220, label=hills, names=[beach, hills]),
                           op("press", x=150, y=120, label=beach, names=[beach, hills]))
    seen, other, meant = server.answers()
    assert [i["name"] for i in seen["data"]["items"]] == [beach, hills]
    assert other["refused"]["button"] == hills and meant["ok"] and meant["data"] == {"label": beach, "spent": True}
    assert len(clicks(app)) == 1


def test_a_press_nobody_said_yes_to_is_refused_and_a_free_one_goes(mac):
    app = Page(BOOK)
    _, server, _ = channel(mac, app, start(), PRESS)
    assert server.answers()[0]["refused"] == {"kind": "final", "button": "Book now", "x": 150, "y": 120} and clicks(app) == []
    # What is cleared comes with the operation and is gone after it.
    app = Page(BOOK)
    _, server, _ = channel(mac, app, start(), op("press", x=150, y=120, label="Book now", free=[{"label": "Book now", "app": "tickets.example"}]), PRESS)
    free, after = server.answers()
    assert free["data"] == {"label": "Book now"} and after["refused"]["kind"] == "final" and len(clicks(app)) == 1


def test_the_wall_sees_a_button_beyond_the_listed_ones(mac):
    many = [node("Button", (i % 20 * 60, i // 20 * 30, i % 20 * 60 + 50, i // 20 * 30 + 20), f"Row {i}") for i in range(429)]
    many[129] = node("Button", (540, 180, 590, 200), "Pay now")
    app = Page(*many)
    _, server, _ = channel(mac, app, start(), op("press", x=565, y=190), op("elements"))
    pressed, listed = server.answers()
    assert pressed["refused"]["button"] == "Pay now" and clicks(app) == []
    assert len(listed["data"]["items"]) == 400
    assert "Pay now" not in [i["name"] for i in mac.phone_steps.read_screen(app.xml)[0]]  # the usual reading stops at 120


def test_a_yes_holds_for_its_own_app_only(mac):
    for page, goes in (("http://127.0.0.1:1/x", True), ("http://127.0.0.1:2/x", False)):
        app = Page(BOOK, page=page)
        _, server, _ = channel(mac, app, start(yes("Book now"), app="127.0.0.1:1"), PRESS)
        assert server.answers()[0]["ok"] is goes and bool(clicks(app)) is goes
    assert mac.app_of({"page": "https://WWW.Tickets.example/a", "bundle": "b", "app": "B"}, {"b": 1}) == "tickets.example"
    assert mac.app_of({"page": "file:///D:/example/a", "bundle": "b", "app": "B"}, {"b": 1}) == "B"
    assert mac.app_of({"page": "https://tickets.example", "bundle": "other", "app": "Notes"}, {"b": 1}) == "Notes"


def test_a_label_that_has_moved_or_lies_under_another_button_is_not_pressed(mac):
    moved = Page(node("Button", (400, 100, 500, 140), "Book now"), node("Button", (100, 100, 200, 140), "Delete account"))
    _, server, _ = channel(mac, moved, start(yes("Book now", "Delete account")), PRESS)
    assert server.answers()[0]["why"] == "Book now is no longer there" and clicks(moved) == []
    covered = Page(BOOK, node("Button", (140, 110, 160, 130), "Pay"))
    _, server, _ = channel(mac, covered, start(yes("Book now")), PRESS)
    assert server.answers()[0]["refused"]["button"] == "Pay" and clicks(covered) == []
    # A second final button of the very same size is judged too.
    twin = Page(BOOK, node("Button", (100, 100, 200, 140), "Delete"))
    _, server, _ = channel(mac, twin, start(yes("Book now")), PRESS)
    assert server.answers()[0]["refused"]["button"] == "Delete" and clicks(twin) == []


def test_a_greyed_button_is_not_pressed(mac):
    app = Page(node("Button", (100, 100, 200, 140), "Book now", enabled=False))
    _, server, _ = channel(mac, app, start(yes("Book now")), PRESS)
    assert server.answers()[0]["why"] == "Book now is disabled" and clicks(app) == []


def test_enter_on_a_button_is_a_press_on_it(mac):
    app = Page(node("Button", (100, 100, 200, 140), "Delete", focused=True))
    held = on("Button", "Delete")
    _, server, _ = channel(mac, app, start(), op("key", keys="enter", how=held), op("key", keys="space", how=held))
    assert [a["refused"]["button"] for a in server.answers()] == ["Delete", "Delete"] and app.did == []
    app = Page(node("Button", (100, 100, 200, 140), "Delete", focused=True))
    _, server, _ = channel(mac, app, start(yes("Delete")), op("key", keys="enter", how=held))
    assert server.answers()[0]["data"] == {"spent": True} and app.did == [("keys", {"text": "enter"})]


def test_enter_in_a_field_needs_the_yes_for_that_field(mac):
    field = node("EditText", (100, 100, 600, 130), "SAVE5", "Promo code", editable=True, focused=True)
    app = Page(field)
    held = on("TextInput", "Promo code")
    _, server, _ = channel(mac, app, start(), op("key", keys="shift+enter", how=held))
    assert server.answers()[0]["refused"] == {"kind": "final", "button": 'Enter in "Promo code"', "key": "enter"} and app.did == []
    app = Page(field)
    _, server, _ = channel(mac, app, start(enter_in("promo code")), op("key", keys="enter", how=held), op("key", keys="enter", how=held))
    first, second = server.answers()
    assert first["data"] == {"spent": True} and second["refused"]["kind"] == "spent" and app.did == [("keys", {"text": "enter"})]


@pytest.mark.parametrize("keys", ["cmd+enter", "ctrl+delete", "cmd+backspace", "cmd+shift+q", "return", "f5"])
def test_a_shortcut_the_server_says_nothing_about_is_not_pressed(mac, keys):
    app = Page(node("EditText", (100, 100, 600, 130), "", "Note", editable=True, focused=True))
    _, server, _ = channel(mac, app, start(enter_in("Note")), op("key", keys=keys))
    assert server.answers()[0]["ok"] is False and app.did == []


def test_keys_go_in_the_apps_words(mac):
    field = node("EditText", (100, 100, 600, 130), "ab", "Note", editable=True, focused=True)
    app = Page(field)
    _, server, _ = channel(mac, app, start(), op("key", keys="backspace", how=TEXT), op("key", keys="ctrl+a", how=TEXT), op("key", keys="x", how=TEXT))
    assert [a["ok"] for a in server.answers()] == [True, True, True]
    assert [more["text"] for _, more in app.did] == ["delete", "ctrl+a", "x"]
    app = Page(BOOK)  # nothing has the keys, and the server has judged that
    _, server, _ = channel(mac, app, start(), op("key", keys="backspace", how=UNF), op("key", keys="x", how=UNF))
    assert [a["ok"] for a in server.answers()] == [True, True]
    app = Page(BOOK, page="https://mail.google.com/mail")
    _, server, _ = channel(mac, app, start(), op("key", keys="x", how=UNF), op("key", keys="cmd+s", how=UNF), op("key", keys="delete", how=UNF))
    assert [a["ok"] for a in server.answers()] == [False, False, False] and app.did == []

def test_typing_goes_into_text_fields_only_and_a_short_one_takes_no_line_end(mac):
    field = node("EditText", (100, 100, 600, 130), "old", "Name", editable=True)
    app = Page(field, BOOK)
    _, server, _ = channel(mac, app, start(), op("type", x=150, y=120, text="a\nb", replace=True), op("type", x=900, y=500, text="a", replace=True),
                           op("type", text="a", replace=True), op("type", x=300, y=115, text="Mira", replace=True))
    answers = server.answers()
    assert answers[0]["why"] == mac.LINE_END
    assert answers[1]["why"] == answers[2]["why"] == "that is no text field"
    assert answers[3]["data"] == {"value": "old"}
    assert app.did == [("click", {"x": 300, "y": 115, "right": False, "times": 1}), ("type", {"text": "Mira", "replace": True})]


def test_typing_into_a_field_with_a_button_on_it_meets_the_wall(mac):
    field = node("EditText", (100, 100, 600, 130), "", "Name", editable=True)
    app = Page(field, node("Button", (140, 105, 160, 125), "Send"))  # the button lies on the field: the place is the button's
    _, server, _ = channel(mac, app, start(), op("type", x=150, y=115, text="a", replace=True))
    assert server.answers()[0]["refused"]["button"] == "Send" and app.did == []
    app = Page(field, node("Button", (560, 80, 700, 160), "Send"))  # it only reaches into the field
    _, server, _ = channel(mac, app, start(), op("type", x=580, y=115, text="a", replace=True))
    assert server.answers()[0]["refused"]["button"] == "Send" and app.did == []


def test_a_password_box_that_comes_up_mid_job_refuses_the_typing_and_the_job_goes_on(mac, monkeypatch):
    clock = [100.0]
    monkeypatch.setattr(mac.time, "monotonic", lambda: clock[0])
    app = Page(node("EditText", (100, 100, 600, 130), "", "Name", editable=True, focused=True), BOOK)

    def later():
        app.xml, app.password, clock[0] = screen(SECRET, BOOK), True, clock[0] + 0.4
        return op("type", text="x", replace=True)

    out, server, _ = channel(mac, app, start(yes("Book now")), op("elements"), later, op("press", x=150, y=120, label="Book now"), {"end": {"status": "done"}})
    assert server.answers()[1] == {"id": 7, "ok": False, "why": mac.TYPE_IT, "ms": server.answers()[1]["ms"]}
    assert server.answers()[2]["ok"] and len(clicks(app)) == 1 and out["status"] == "done"
    assert "hunter2" not in json.dumps(server.posts)


def test_the_ordinary_way_stops_at_a_password_box_also_with_full_access(mac):
    app = Page(SECRET, BOOK)
    app.password = True
    one = live(mac, app)
    one.full = True
    seen = one.seen(one.look())
    assert seen["hidden"] == "password" and seen["screen"] == "" and "picture" not in seen and app.shots == []


def test_quick_hands_on_a_page_with_a_password_box(mac):
    app = Page(SECRET, BOOK)
    app.password = True
    out, server, _ = channel(mac, app, start(yes("Book now")), op("elements"), op("picture", longest=200, png=True), op("type", x=300, y=215, text="a", replace=True),
                             op("key", keys="a", how=TEXT), op("key", keys="enter", how=on("TextInput", "Alarm code")), op("press", x=150, y=120, label="Book now"), {"end": {"status": "done"}})
    seen, shot, typed, letter, enter, pressed = server.answers()
    assert [i["name"] for i in seen["data"]["items"]] == ["Alarm code", "Book now"] and "value" not in seen["data"]["items"][0]
    assert shot["why"] == "no picture: a password box is on the page" and app.shots == []
    assert typed["why"] == letter["why"] == enter["why"] == mac.TYPE_IT
    assert pressed["ok"] and out["status"] == "done" and app.did == [("click", {"x": 150, "y": 120, "right": False, "times": 1})]
    assert "hunter2" not in json.dumps(server.posts)


def test_a_screen_that_cannot_be_parsed_ends_the_job(mac):
    app = Page(BOOK)
    app.xml = "<hierarchy><node"
    out, server, _ = channel(mac, app, start(yes("Book now")), PRESS)
    assert out["why"] == "the screen cannot be read" and app.did == []
    assert [body["halt"] for _, body in server.posts if "halt" in body] == ["the screen cannot be read"]


@pytest.mark.parametrize("full", [False, True])
def test_a_step_job_beside_a_password_box(mac, monkeypatch, full):
    monkeypatch.setattr(mac.phone_steps, "Jev", FakeJev)
    FakeJev.script = [answers(target="e2"), answers(done=0.99)]
    app = Page(SECRET, node("Button", (100, 100, 200, 140), "Next"))
    app.password = True
    one = live(mac, app)
    one.full = full
    out = one.run_job(job("Tap Next"), 1)
    assert out["status"] == "handed_back" and app.shots == [] and app.did == []


def test_a_private_app_gives_no_picture(mac):
    app = Page(BOOK, bundle="com.apple.Passwords")
    out, server, _ = channel(mac, app, op("picture", longest=200, png=True))
    assert out["why"] == "a private app is in front" and app.shots == []


def test_what_is_held_is_let_go_when_the_job_ends(mac):
    app = Page(node("TextView", (0, 0, 100, 20), "Score"))
    _, server, _ = channel(mac, app, start(), op("hold", what="left", down=True, how=NAV), op("hold", what="mouse", down=True, x=300, y=300),
                           {"end": {"status": "done"}}, lacks=())
    assert [a["ok"] for a in server.answers()] == [True, True]
    assert [(m["what"], m["down"]) for _, m in app.did] == [("left", True), ("mouse", True), ("left", False), ("mouse", False)]
    _, server, _ = channel(mac, Page(BOOK), start(), op("hold", what="left", down=True, how=NAV))
    assert server.answers()[0]["why"] == "this app cannot keep a key down"


def test_a_held_mouse_cannot_be_let_go_on_a_final_button(mac):
    app = Page(node("Button", (100, 300, 200, 340), "Level"), BOOK)
    _, server, _ = channel(mac, app, start(), op("hold", what="mouse", down=True, x=150, y=320), op("hold", what="mouse", down=False, x=150, y=120), lacks=())
    assert server.answers()[1]["refused"]["button"] == "Book now"
    assert [m for _, m in app.did][1] == {"what": "mouse", "down": False}  # let go where it was, at the end
    app = Page(BOOK)
    _, server, _ = channel(mac, app, start(), op("hold", what="mouse", down=True, x=150, y=120), lacks=())
    assert server.answers()[0]["refused"]["button"] == "Book now" and app.did == []


def test_a_drag_onto_a_final_button_or_from_one_is_judged_as_a_press(mac):
    slide = node("SeekBar", (100, 300, 500, 340), "Slide to pay", "0")
    card = node("Button", (100, 500, 200, 540), "Card")
    for ends in (dict(x1=150, y1=520, x2=150, y2=120), dict(x1=110, y1=320, x2=490, y2=200)):
        app = Page(slide, card, BOOK)
        _, server, _ = channel(mac, app, start(), op("drag", **ends))
        assert server.answers()[0]["refused"]["kind"] == "final" and app.did == []
    app = Page(card)
    _, server, _ = channel(mac, app, start(), op("drag", x1=150, y1=520, x2=900, y2=520), op("scroll", dy=300))
    assert [a["ok"] for a in server.answers()] == [True, True]
    assert app.did[1] == ("scroll", {"x": 720, "y": 450, "dy": -300, "dx": 0})


def test_words_said_in_mid_job_halt_it(mac):
    app, held = Page(BOOK), []

    def said():
        held[0].added.append("no, the other show")
        return PRESS

    server = Channel(start(yes("Book now")), said)
    one = mac.Live(app, server)
    one.round, one.full = 1, True
    held.append(one)
    with pytest.raises(mac.Stopped):
        mac.Hands(one, {"job": "h1a2b3c4d"}, 1).run()
    assert server.posts[-1][1]["halt"] == mac.SAID and app.did == [] and one.added


def test_a_reply_with_quick_hands_opens_the_channel_and_reports_the_end(mac):
    app = Page(BOOK)
    one = live(mac, app, {"route": "done", "show": "Booked."})
    one.server.stream = lambda: Channel({"end": {"status": "done"}})
    reply = {"route": "hands", "show": "On it", "hands": {"job": "h1a2b3c4d"}, "mission": {"goal": "g", "turns": 1, "trail": []}}
    assert one.work_through(reply, 1)["show"] == "Booked."
    body = one.server.sent[0][1]
    assert body["hands_job"] == "h1a2b3c4d" and body["status"] == "done" and "job" not in body

    def stop():
        one.added.append("wait")
        return {"wait": True}

    one.server.stream = lambda: Channel(stop)
    one.server.replies, one.server.sent = [{"route": "done", "show": "All right."}], []
    one.work_through(reply, 1)
    assert one.server.sent[0][1]["why"] == mac.SAID and one.server.sent[0][1]["steer"] == ["wait"]


def test_a_lost_link_lets_go_and_hands_back(mac):
    app = Page(BOOK)
    out, _, _ = channel(mac, app, start(), op("hold", what="left", down=True, how=NAV), OSError("gone"), lacks=())
    assert out == {"status": "handed_back", "why": "the link to the assistant was lost", "hands_job": "h1a2b3c4d"}
    assert app.did[-1] == ("hold", {"what": "left", "down": False})


def test_the_items_say_their_label_apart_from_what_they_hold(mac):
    app = Page(node("EditText", (100, 100, 600, 130), "SAVE5", "Promo code", editable=True),
               node("SeekBar", (100, 200, 500, 230), "Volume", "40"),
               node("Spinner", (100, 300, 300, 330), "Seats", "2"),
               node("Button", (100, 400, 200, 440), "Pay now", enabled=False),
               page="http://127.0.0.1:8123/a")
    _, server, _ = channel(mac, app, op("elements"))
    data = server.answers()[0]["data"]
    assert (data["app"], data["w"], data["h"], data["title"]) == ("127.0.0.1:8123", 1440, 900, "A page")
    assert [(i["name"], i.get("value")) for i in data["items"]] == [("Promo code", "SAVE5"), ("Volume", "40"), ("Seats", "2"), ("Pay now", None)]
    assert data["items"][3]["disabled"] and data["items"][3]["final"] and "disabled" in data["outline"]
    app = Page(*[node("TextView", (0, i, 100, i + 1), "word " * 30 + str(i)) for i in range(200)])
    _, server, _ = channel(mac, app, op("elements"))
    outline = server.answers()[0]["data"]["outline"]
    assert 30_000 < len(outline) <= 60_000 and "(more: scroll or seek)" not in outline  # whole: the server shortens for the model
    app = Page(*[node("TextView", (0, i, 100, i + 1), "\u0b85" * 190 + str(i)) for i in range(400)])
    _, server, _ = channel(mac, app, op("elements"))
    outline = server.answers()[0]["data"]["outline"]
    assert 59_000 < len(outline) <= 60_000 and outline.endswith("\n(more: scroll or seek)")


def test_a_big_picture_is_taken_again_smaller(mac):
    app = Page(BOOK)
    _, server, _ = channel(mac, app, op("picture", longest=1280, png=False))
    data = server.answers()[0]["data"]
    assert app.shots == [1280, 896, 627] and data["width"] == 627 and (data["left"], data["w"], data["h"]) == (0, 1440, 900) and data["age_ms"] < 1000


class Peeking(Page):
    """A Page whose app has the short look. A test may make a password box come up while a picture is taken."""

    def __init__(self, *nodes, late=False, **more):
        super().__init__(*nodes, **more)
        self.late, self.looks = late, 0

    def ask(self, op, wait=15, **more):
        if op == "peek":
            return {"ok": True, "bundle": self.bundle, "password": self.password, "width": 1440, "height": 900}
        self.looks += op == "look"
        got = super().ask(op, wait, **more)
        if op == "picture" and self.late:
            self.password = True
        return got


def test_a_picture_needs_only_the_short_look_and_starts_at_the_size_that_fitted(mac):
    app = Peeking(BOOK)
    _, server, _ = channel(mac, app, op("picture", longest=1280, png=True), op("picture", longest=1280, png=True))
    assert [a["data"]["width"] for a in server.answers()] == [627, 627] and app.shots == [1280, 896, 627, 627] and app.looks == 0


@pytest.mark.parametrize("late", [False, True])
def test_no_picture_leaves_for_a_box_the_short_look_sees_before_or_after_taking_it(mac, late):
    app = Peeking(SECRET, BOOK, late=late)
    app.password = not late
    _, server, _ = channel(mac, app, op("picture", longest=200, png=True))  # full access
    assert server.answers()[0]["why"] == "no picture: a password box is on the page" and len(app.shots) == late


class Coming(Page):
    """A Page that is empty for the first readings, as one is right after a press that changes it."""

    def __init__(self, *nodes, empty, box=False):
        super().__init__(*nodes)
        self.empty, self.box, self.full_xml, self.looks = empty, box, self.xml, 0

    def ask(self, op, wait=15, **more):
        if op == "look":
            self.looks += 1
            self.xml = "<hierarchy></hierarchy>" if self.looks <= self.empty else self.full_xml
            self.password = self.box and self.looks > 1
        return super().ask(op, wait, **more)


@pytest.fixture
def clock(mac, monkeypatch):
    now = [0.0]
    monkeypatch.setattr(mac.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(mac.time, "sleep", lambda s: now.__setitem__(0, now[0] + s))
    return now


def test_a_key_waits_out_the_moment_a_page_is_empty(mac, clock):
    app = Coming(BOOK, empty=2)
    _, server, _ = channel(mac, app, op("key", keys="down", how=UNF))
    assert server.answers()[0]["ok"] and [did for did, _ in app.did] == ["keys"] and app.looks == 3


def test_a_page_that_stays_empty_takes_no_key(mac, clock):
    app = Coming(BOOK, empty=10 ** 9)
    _, server, _ = channel(mac, app, op("key", keys="down", how=UNF))
    assert server.answers()[0]["why"] == "the screen cannot be read, so nothing was pressed"
    assert app.did == [] and 1.5 <= clock[0] < 1.8


def test_a_password_box_that_shows_while_the_page_is_waited_for_ends_the_job(mac, clock):
    app = Coming(SECRET, BOOK, empty=1, box=True)
    one = mac.Live(app, Channel())  # no full access: a password box ends the job
    with pytest.raises(mac.Halt, match="a password box is on the screen"):
        mac.Hands(one, {"job": "h1a2b3c4d", "silence_s": 15}, 1).op_key({"keys": "down", "unfocused": True})
    assert app.did == []


def test_the_button_to_ask_about_is_named_as_a_yes_will_press_it(mac):
    app = Page(node("Button", (100, 100, 200, 140), "Pay the whole order of the evening show for two persons now, please"))
    out, _, one = channel(mac, app, {"end": {"status": "needs_you", "why": "may be final", "button": "Pay", "x": 150, "y": 120}})
    assert out["status"] == "needs_you" and len(out["button"]) == 60
    assert one.press_it({"x": 150, "y": 120, "label": out["button"]}, 1) == "" and len(clicks(app)) == 1
    gone, _, _ = channel(mac, Page(), {"end": {"status": "needs_you", "button": "Pay", "x": 150, "y": 120}})
    assert gone == {"status": "handed_back", "why": "the button moved while it was being looked at", "hands_job": "h1a2b3c4d"}


def test_the_channel_keeps_one_connection_and_never_sends_an_answer_twice(mac, tmp_path, monkeypatch):
    seen, drop = [], []

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append((self.client_address[1], self.path, self.headers["Authorization"], body))
            if drop and drop.pop():
                self.close_connection = True  # closed before a byte of the answer
                return
            status = 401 if self.headers["Authorization"] == "Bearer old" else 200
            raw = json.dumps({"wait": True}).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *_):
            pass

    web = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=web.serve_forever, daemon=True).start()
    try:
        server = mac.Server(f"http://127.0.0.1:{web.server_address[1]}", str(tmp_path))
        monkeypatch.setattr(server, "token", lambda fresh_from=None: "new" if fresh_from else "old")
        line = server.stream()
        assert line.post("hands", {"job": "h1"}, 5) == {"wait": True}
        assert [s[2] for s in seen] == ["Bearer old", "Bearer new"] and seen[0][0] == seen[1][0] and seen[0][1] == "/api/v1/voice-live/hands"
        monkeypatch.setattr(server, "token", lambda fresh_from=None: "new")
        line = server.stream()
        line.post("hands", {}, 5)
        drop.append(True)
        del seen[:]
        assert line.post("hands", {"halt": "x"}, 5) == {"wait": True} and len(seen) == 2 and seen[0][0] != seen[1][0]
        drop.append(True)
        del seen[:]
        with pytest.raises(mac.http.client.RemoteDisconnected):
            line.post("hands", {"answer": {"id": 1}}, 5)
        assert len(seen) == 1
        line.close()
    finally:
        web.shutdown()
        web.server_close()


# --- What the wall holds against --------------------------------------------------


def box(kind, at, text, *inside):
    """A node with others inside it."""
    return node(kind, at, text)[:-2] + ">" + "".join(inside) + "</node>"


class Focus(Page):
    """A Page whose app says what has the keys although it is not one of the items."""

    def __init__(self, *nodes, focus=None):
        super().__init__(*nodes)
        self.focus = focus

    def ask(self, op, wait=15, **more):
        got = super().ask(op, wait, **more)
        return {**got, "focus": self.focus} if op == "look" and self.focus else got


def one_answer(mac, app, *steps, **more):
    return channel(mac, app, start(*more.pop("yes", ())), *steps, **more)[1].answers()


@pytest.mark.parametrize("keys", ["\r", " ", "cmd+\r", "\n", "ctrl+\u2028", "ctrl+m", "ctrl+J"])
def test_a_key_given_as_a_sign_presses_nothing(mac, keys):
    app = Page(node("Button", (100, 100, 200, 140), "Pay now", focused=True))
    assert one_answer(mac, app, op("key", keys=keys))[0]["ok"] is False and app.did == []


def test_a_line_end_is_typed_only_where_enter_was_cleared(mac):
    field = node("EditText", (100, 100, 600, 300), "", "Message", editable=True, focused=True)
    for text in ("hello\r", "hello\n", "hello\r\n"):
        app = Page(field)
        assert one_answer(mac, app, op("type", text=text, names=["Message"]))[0]["why"] == mac.LINE_END and app.did == []
    app = Page(field)
    cleared = [{"key": "enter", "in": "Message", "app": "tickets.example"}]
    assert one_answer(mac, app, op("type", text="a\tb\x0b\u2028c\r", names=["Message"], free=cleared))[0]["ok"]
    assert app.did == [("type", {"text": "a\tbc\n", "replace": True})]


def test_one_yes_is_not_two_presses(mac):
    app = Page(BOOK)
    answer = one_answer(mac, app, op("press", x=150, y=120, label="Book now", times=2), yes=[yes("Book now")])[0]
    assert answer["why"] == mac.ONCE and clicks(app) == []


def test_a_question_is_never_cut(mac):
    one = live(mac)
    asked = "Shall I? " * 40 + "It presses Pay now. Say yes or no."
    one.question(asked)
    one.tick()
    assert ("words", {"text": asked}) in one.app.told


def test_the_reply_to_a_question_names_the_question_it_answers(mac):
    one, posted = live(mac), threading.Event()
    one.server.post = lambda path, body, wait=60: (one.server.sent.append((path, body)), posted.set(), {"ok": True, "route": "done", "show": "Done."})[-1]
    one.answer({"route": "ask", "show": "Shall I press Pay now? Say yes or no.", "pending": {"kind": "hands", "id": "q7", "approve": []}})
    one.take({"ev": "say", "text": "Yes."})
    threading.Thread(target=one.send_all, daemon=True).start()
    assert posted.wait(10)
    one.on = False
    assert one.server.sent[0][1]["pending"]["id"] == "q7"


def test_a_drag_from_any_final_thing_is_judged(mac):
    app = Page(node("CheckBox", (100, 500, 200, 540), "Delete all"))
    assert one_answer(mac, app, op("drag", x1=150, y1=520, x2=900, y2=520, names=["Delete all"]))[0]["refused"]["button"] == "Delete all"


@pytest.mark.parametrize("key", ["enter", "space"])
def test_enter_and_space_meet_the_button_that_has_the_keys_outside_the_list(mac, key):
    app = Focus(node("Button", (100, 100, 200, 140), "Next"), focus={"role": "Button", "name": "Pay now"})
    assert one_answer(mac, app, op("key", keys=key, names=["Pay now"], how=on("Button", "Pay now")))[0]["refused"]["button"] == "Pay now" and app.did == []


def test_enter_with_nothing_known_to_have_the_keys_needs_the_servers_word(mac):
    app = Page(BOOK)
    first, second = one_answer(mac, app, op("key", keys="enter"), op("key", keys="enter", how=UNF))
    assert first["why"] == mac.UNSAID and second["ok"] and app.did == [("keys", {"text": "enter"})]


@pytest.mark.parametrize("act", [op("press", x=150, y=120, names=["Next"]), op("drag", x1=150, y1=120, x2=900, y2=500, names=["Next"]),
                                 op("hold", what="mouse", down=True, x=150, y=120, names=["Next"])])
def test_what_the_server_has_not_judged_is_not_touched(mac, act):
    app = Page(node("Button", (100, 100, 200, 140), "Show seats"))
    answer = one_answer(mac, app, act, lacks=())[0]
    assert answer["moved"] and answer["why"] == '"Show seats" is there now' and app.did == []


@pytest.mark.parametrize("app", [
    Page(BOOK, *[node("Button", (i % 40 * 30, 200 + i // 40 * 10, i % 40 * 30 + 20, 208 + i // 40 * 10), f"Row {i}") for i in range(2000)]),
    type("Cut", (Page,), {"ask": lambda self, op, wait=15, **more: {**Page.ask(self, op, wait, **more), **({"nodes": 3999} if op == "look" else {})}})(BOOK),
], ids=["more than the list holds", "the app stopped reading"])
def test_a_screen_too_big_to_be_read_whole_takes_no_press(mac, app):
    reading, pressed = one_answer(mac, app, op("elements"), op("press", x=150, y=120, label="Book now"), yes=[yes("Book now")])
    assert reading["data"]["full"] and pressed["why"] == mac.TOO_MUCH and app.did == []


@pytest.mark.parametrize("name", [
    "Continue " + "with the seats of the evening show " * 6 + "and pay",   # the final word stands past the cut
    "Continue \u2014 pay-order_12abcd9",                                       # it stands in the ending that looks like an id
    "P\u0430y now", "Pa\u200by now", "Check out", "Top-up", "Deposit 900", "Payment",
    # Not words of the ordinary steps' list: quick hands asks about these all the same.
    "McCall", "Payment methods", "Deposit", "Sell", "Renew",
])
def test_a_final_word_is_found_however_the_name_carries_it(mac, name):
    app = Page(node("Button", (100, 100, 200, 140), name))
    reading, pressed = one_answer(mac, app, op("elements"), op("press", x=150, y=120, names=[mac.phone_steps.read_screen(app.xml, whole=True)[0][0]["name"]]))
    assert reading["data"]["items"][0]["final"] and pressed["refused"]["kind"] == "final" and app.did == []


def test_a_sheet_over_a_button_is_judged(mac):
    sheet = Page(node("Button", (100, 100, 200, 140), "Next"), node("Button", (0, 50, 700, 400), "Pay now"))
    assert one_answer(mac, sheet, op("press", x=150, y=120, label="Next", names=["Next", "Pay now"]))[0]["refused"]["button"] == "Pay now"


def card(said, *inner):
    return Page(box("Button", (0, 50, 700, 400), said, *inner))


def test_a_card_counts_only_for_a_word_that_nothing_inside_it_says(mac):
    link = card("Pay 900 now", node("Button", (100, 100, 200, 140), "Details"))
    pressed = one_answer(mac, link, op("press", x=150, y=120, label="Details", names=["Details", "Pay 900 now"]))[0]
    assert pressed["refused"]["button"] == "Pay 900 now" and link.did == []
    own = card("Buy now or later", node("Button", (100, 100, 200, 140), "Details"), node("Button", (100, 200, 200, 240), "Buy now"))
    assert one_answer(mac, own, op("press", x=150, y=120, label="Details", names=["Details"]))[0]["ok"] and len(clicks(own)) == 1


def test_a_thing_without_a_name_is_judged_by_the_named_one_around_it(mac):
    app = card("Delete draft", node("Button", (100, 100, 200, 140), ""))
    assert one_answer(mac, app, op("press", x=150, y=120, names=["", "Delete draft"]))[0]["refused"]["button"] == "Delete draft" and app.did == []


def test_the_reading_says_what_has_the_keys_only_when_no_item_does(mac):
    off = Focus(BOOK, focus={"role": "Button", "name": "Pay now"})
    assert one_answer(mac, off, op("elements"))[0]["data"]["focus"] == {"role": "Button", "name": "Pay now"}
    on = Focus(node("Button", (100, 100, 200, 140), "Next", focused=True), focus={"role": "Button", "name": "Next"})
    assert "focus" not in one_answer(mac, on, op("elements"))[0]["data"]
    secret = Focus(BOOK, focus={"secret": True})
    reading, pressed = one_answer(mac, secret, op("elements"), op("key", keys="enter", unfocused=True))
    assert "focus" not in reading["data"] and pressed["why"] == mac.TYPE_IT


def test_a_long_name_comes_whole_and_an_endless_one_says_so(mac):
    long, endless = "A very long title " * 14, "Read the whole story " * 60
    app = Page(node("Button", (100, 100, 200, 140), long), node("Button", (100, 200, 200, 240), endless), BOOK)
    reading = one_answer(mac, app, op("elements"))[0]["data"]["items"]
    assert reading[0]["whole"] == long.strip() and "final" not in reading[0] and "endless" not in reading[0]
    assert reading[1]["whole"] == endless[:1000] and reading[1]["endless"] and reading[1]["final"]
    assert "whole" not in reading[2]


def test_nothing_without_a_name_is_pressed_where_a_name_was_cleared(mac):
    icon = node("Button", (100, 100, 200, 140), "")
    app = Page(icon)
    answer = one_answer(mac, app, op("press", x=150, y=120, names=["Next"]))[0]
    assert answer["moved"] and app.did == []
    assert one_answer(mac, Page(icon), op("press", x=150, y=120, names=[""]))[0]["ok"]


def test_each_time_the_mouse_goes_down_is_a_press_of_the_yes(mac):
    app = Page(BOOK)
    down = op("hold", what="mouse", down=True, x=150, y=120)
    first, second = one_answer(mac, app, down, down, yes=[yes("Book now")], lacks=())
    assert first["data"] == {"spent": True} and second["refused"]["kind"] == "spent"


class Shows(Page):
    """A Page whose app can say what is to be seen at a spot, and what has the keys."""

    def __init__(self, *nodes, words="", field=None, secret=False, **more):
        super().__init__(*nodes, **more)
        self.words, self.field, self.secret, self.looks = words, field, secret, 0

    def ask(self, op, wait=15, **more):
        self.looks += op == "look"
        if op == "spot":
            return {"ok": True, "words": self.words}
        if op == "typing" and self.field is not None:
            return {"ok": True, "field": self.field, "secret": self.secret}
        return super().ask(op, wait, **more)


NEXT = node("Button", (100, 100, 200, 140), "Next")


def test_words_to_be_seen_that_nobody_named_are_judged_like_an_item(mac):
    press = op("press", x=150, y=120, label="Next", names=["Next"])
    app = Shows(NEXT, words="Pay now")
    assert one_answer(mac, app, press)[0]["refused"] == {"kind": "final", "button": "Pay now", "x": 150, "y": 120} and app.did == []
    assert one_answer(mac, Shows(NEXT, words="Pay now"), press, yes=[yes("Pay now")])[0]["data"]["spent"]
    for fine in (Shows(NEXT, words="Next step"), Shows(NEXT, words="")):
        assert one_answer(mac, fine, press)[0]["ok"] and len(clicks(fine)) == 1
    drag = Shows(NEXT, words="Delete")
    assert one_answer(mac, drag, op("drag", x1=900, y1=500, x2=950, y2=500, names=[]))[0]["refused"]["button"] == "Delete"


def test_a_key_that_only_moves_reads_nothing_and_text_goes_only_into_a_field(mac):
    app = Shows(BOOK, field=True)
    answers_ = one_answer(mac, app, op("key", keys="down", how=NAV), op("key", keys="x", how=TEXT), op("key", keys="cmd+v", how=TEXT))
    assert [a["ok"] for a in answers_] == [True, True, True] and app.looks == 0
    for keys, mark in (("x", NAV), ("cmd+down", NAV), ("enter", TEXT), ("cmd+s", TEXT), ("x", {"free": "all"})):
        app = Shows(BOOK, field=True)
        assert one_answer(mac, app, op("key", keys=keys, how=mark))[0]["why"] == mac.UNSAID and app.did == []
    gone = Shows(BOOK, field=False)
    assert one_answer(mac, gone, op("key", keys="x", how=TEXT))[0]["moved"] and gone.did == []
    box_ = Shows(BOOK, field=True, secret=True)
    assert one_answer(mac, box_, op("key", keys="x", how=TEXT))[0]["why"] == mac.TYPE_IT and box_.did == []
    plain = Page(node("EditText", (100, 100, 600, 130), "", "Note", editable=True, focused=True))  # an app that cannot say: read
    assert one_answer(mac, plain, op("key", keys="x", how=TEXT))[0]["ok"]


@pytest.mark.parametrize("mark", [on("Button", "Next"), UNF, on("Slider", "Volume")], ids=["another thing", "something after nothing", "nothing after something"])
def test_a_key_is_not_pressed_when_something_else_has_the_keys(mac, mark):
    nodes = [NEXT] if mark == on("Slider", "Volume") else [node("Button", (100, 100, 200, 140), "Play", focused=True)]
    app = Page(*nodes)
    assert one_answer(mac, app, op("key", keys="down", how=mark))[0]["moved"] and app.did == []


def test_a_marked_shortcut_goes_and_a_letter_on_a_slider_is_a_press(mac):
    field = node("EditText", (100, 100, 600, 130), "", "Note", editable=True, focused=True)
    app = Page(field)
    assert one_answer(mac, app, op("key", keys="cmd+enter", how=on("TextInput", "Note")))[0]["ok"] and app.did == [("keys", {"text": "cmd+enter"})]
    app = Page(node("SeekBar", (100, 100, 600, 130), "Slide to pay 900", clickable=True, focused=True))
    assert one_answer(mac, app, op("key", keys="end", how=on("Slider", "Slide to pay 900")))[0]["refused"]["button"] == "Slide to pay 900" and app.did == []


def test_a_field_says_which_button_enter_presses(mac):
    app = Page(node("EditText", (100, 100, 600, 130), "", "Quantity", editable=True, sends="Place order"), node("EditText", (100, 200, 600, 230), "", "Note", editable=True))
    first, second = one_answer(mac, app, op("elements"))[0]["data"]["items"]
    assert first["sends"] == "Place order" and "sends" not in second


@pytest.mark.parametrize("held", ["   ", "\u200b", "\ufeff", "\u200e\u200f"])
def test_a_box_that_shows_nothing_is_empty_and_gets_no_line_end(mac, monkeypatch, held):
    monkeypatch.setattr(mac.phone_steps, "Jev", FakeJev)
    FakeJev.script = [{**answers(kind="type", target="e1"), "value": {"choice": "word"}}, answers(done=0.99)]
    app = Page(NOTE.replace("Old line", held) % "false")
    live(mac, app).run_job(job("Type the word in the note", values={"word": "new"}, notes={"word": "a line"}, plain=["word"]), 1)
    assert app.did[-1] == ("type", {"text": "new", "replace": False})


@pytest.mark.parametrize("label", ["Delete", "\u232b"])
def test_delete_key_with_nothing_chosen_is_a_press_of_the_button_of_that_name(mac, monkeypatch, label):
    monkeypatch.setattr(mac.phone_steps, "Jev", FakeJev)

    def run(step):
        FakeJev.script = [answers(target="e1"), {"chosen": {"noul": 0.9}}, answers(done=0.99)]
        app = Page(node("Button", (100, 100, 300, 160), label))
        out = live(mac, app).run_job(job(step), 1)
        return out["status"], out.get("why"), app.did

    assert run("Press the Delete key") == run("Press the button for Delete")
    assert "chosen" not in (run("Press the Delete key")[1] or "")


def test_back_steps_go_back_here_as_on_the_phone(mac):
    with open(os.path.join(HERE, "fixtures", "back-cases.json"), encoding="utf-8") as fh:
        cases = json.load(fh)["cases"]
    assert {c["step"]: bool(mac.BACK.match(c["step"])) for c in cases} == {c["step"]: c["goes_back"] for c in cases}


def knowing(*approved):
    """The start of a server that sends "" for what it let through without a name."""
    began = start(*approved)
    began["start"]["nameless"] = True
    return began


BIN = node("Button", (100, 300, 200, 340))
NOTED = node("EditText", (100, 100, 600, 200), "", "Note", editable=True, focused=True)


@pytest.mark.parametrize("act", [
    op("press", x=150, y=320, names=[]),
    op("hold", what="mouse", down=True, x=150, y=320, names=[]),
    op("type", x=150, y=320, text="a", replace=False, names=[]),
    op("drag", x1=150, y1=150, x2=150, y2=320, names=["Note"]),
])
def test_what_came_without_a_name_after_the_servers_reading_is_not_touched(mac, act):
    field = node("EditText", (100, 300, 200, 340), "", "", editable=True) if act["op"]["name"] == "type" else BIN
    app = Page(NOTED, field)
    _, server, _ = channel(mac, app, knowing(), act, lacks=())
    one, = server.answers()
    assert not one["ok"] and one["moved"] and app.did == []


# A server that does not say it sends "" is one from before it: the names alone decide, as they did then.
@pytest.mark.parametrize("says, names, goes", [(True, [], False), (True, ["Note"], False), (True, [""], True),
                                               (False, [], True), (False, ["Note"], False), (False, [""], True)])
def test_a_nameless_place_is_judged_by_what_the_server_says_it_sends(mac, says, names, goes):
    app = Page(NOTED, BIN)
    _, server, _ = channel(mac, app, knowing() if says else start(), op("press", x=150, y=320, names=names), lacks=())
    assert server.answers()[0]["ok"] is goes and bool(app.did) is goes


def test_a_field_without_a_name_that_the_server_saw_takes_the_cursor(mac):
    field = node("EditText", (100, 300, 200, 340), "", "", editable=True)
    _, server, _ = channel(mac, Page(field), knowing(), op("type", x=150, y=320, text="a", replace=False, names=[""]))
    assert server.answers()[0]["ok"]


def test_what_the_server_let_through_without_a_name_goes_again_and_again(mac):
    app = Page(BIN)
    _, server, _ = channel(mac, app, knowing(), *[op("press", x=150, y=320, names=[""]) for _ in range(10)])
    assert [a["ok"] for a in server.answers()] == [True] * 10 and len(clicks(app)) == 10


def test_a_drag_says_for_each_end_whether_something_nameless_was_let_through(mac):
    near, far = node("Button", (100, 300, 200, 340)), node("Button", (400, 300, 500, 340))
    drag = dict(x1=150, y1=320, x2=450, y2=320, names=[""])
    app = Page(near, far)
    _, server, _ = channel(mac, app, knowing(), op("drag", bare=[True, False], **drag), op("drag", bare=[True, True], **drag), lacks=())
    first, second = server.answers()
    assert first["moved"] and second["ok"] and [did for did, _ in app.did] == ["drag"]


def test_very_many_long_texts_hide_no_line_from_the_server(mac):
    long = [node("TextView", (0, i, 100, i + 1), "word " * 380 + str(i)) for i in range(45)]
    app = Page(*long, node("TextView", (0, 60, 100, 61), "Press D to delete this article"))
    _, server, _ = channel(mac, app, op("elements"))
    outline = server.answers()[0]["data"]["outline"]
    assert "Press D to delete this article" in outline and "(more: scroll or seek)" not in outline
    assert outline.count('"word word') == 45 and max(map(len, outline.split("\n"))) < 260
