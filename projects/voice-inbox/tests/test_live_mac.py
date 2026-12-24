"""Live mode on a Mac (mac/live_mac.py), with a made-up Mac, server and Jev: nothing is pressed and nothing leaves."""

import importlib.util
import io
import json
import os
import sys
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
