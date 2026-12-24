"""Live mode on a Mac: what the app (LiveMac.swift) hears goes to the assistant's server, and what comes back is done here.

The Mac's LiveModeService.java. The server's routes and rules are the phone's (src/live-mode.ts, src/live-mac.ts); this keeps
the turn-taking (LiveTurn), the words on the screen (LiveWords), and works through jobs with Jev. A step goes to phone_steps.py,
the same machinery the assistant uses on the phone, with the Mac's own moves in place of the phone's; places in the picture,
web addresses and shortcuts are done directly. One JSON object per line goes to and from the app.
"""

from __future__ import annotations

import base64
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
import phone_steps  # noqa: E402

HOME = os.environ.get("PA_HOME") or os.path.expanduser("~/.pa")
SERVER = "http://127.0.0.1:" + os.environ.get("LIVE_MAC_PORT", "8787")

IDLE, AWAY, LAST_WORDS = 180, 600, 20
QUESTION, NEWS_EVERY, DOING = 60, 5, 180
SLOW, SLOWER = 45, 120
HEAR_OUT, JUDGE_HOLD = 15, 9
CUT, MOST = 0.8, 45
SCREEN_CHARS = 4000
LOST = "Could not reach your assistant. Say it again in a moment."
SLOW_LINE = "This takes longer than usual. Shall I go on?"
SAID = "the person said something about it"

# --- The Mac's own moves for phone_steps -------------------------------------------------

phone_steps.ACTIONS = {
    "tap": "Click a button, link, tab, list item, menu or menu item",
    "type": "Type one of the supplied values into a text field",
    "turn_on": "Turn on a switch or checkbox that is off",
    "turn_off": "Turn off a switch or checkbox that is on",
    "scroll_down": "Scroll down to reveal more of the window",
    "scroll_up": "Scroll up to reveal an earlier part of the window",
    "long_press": "Right-click an element, to open its menu",
    "drag": "Drag one element onto another, to move or reorder it",
    "back": "Go back to the previous page or folder",
    "escape": "Press Escape, to close a menu, a pop-up or a dialog without choosing anything",
    "enter": "Press Enter to search or go, after typing",
    "wait": "Wait, because the window is still loading",
    "none": "No action is needed or possible",
}
# Enter can send a message in these, so it is never pressed without a yes.
CHAT = {"net.whatsapp.WhatsApp", "com.tinyspeck.slackmacgap", "com.apple.MobileSMS", "ru.keepcoder.Telegram", "org.telegram.desktop",
        "com.microsoft.teams2", "com.microsoft.teams", "com.hnc.Discord", "com.apple.mail", "com.microsoft.Outlook", "us.zoom.xos",
        "org.whispersystems.signal-desktop", "com.amazon.Amazon-Chime", "chat.page"}
phone_steps.CHAT_APPS = CHAT
CHAT_SITES = re.compile(r"^https?://(?:[\w-]+\.)*(?:web\.whatsapp\.com|chat\.google\.com|mail\.google\.com|messages\.google\.com|web\.telegram\.org|"
                        r"app\.slack\.com|discord\.com|teams\.microsoft\.com|teams\.live\.com|outlook\.\w+\.com|messenger\.com|linkedin\.com/messaging|"
                        r"instagram\.com/direct|x\.com/messages)")
PRIVATE = {"com.apple.Passwords", "com.apple.keychainaccess", "com.1password.1password", "com.bitwarden.desktop", "com.dashlane.dashlanephonefinal",
           "com.lastpass.LastPass", "in.sinew.Enpass-Desktop"}

# --- Steps that are done without Jev -----------------------------------------------------

SPOT = r"\(?(\d{1,5})\s*,\s*(\d{1,5})\)?"
TOUCH = re.compile(r"^\s*(?:touch|click)\s+" + SPOT + r"\s*:?\s*(.*)$", re.I | re.S)
HOLD = re.compile(r"^\s*(?:touch and hold|press and hold|long[- ]?press|right[- ]?click|hold)\s+(?:at\s+)?" + SPOT + r"\s*:?\s*(.*)$", re.I | re.S)
DRAG = re.compile(r"^\s*drag\s+(?:from\s+)?" + SPOT + r"\s+to\s+" + SPOT + r"\s*:?\s*(.*)$", re.I | re.S)
GO = re.compile(r"^\s*(?:go to|open|visit)\s+(?:the\s+)?(?:(?:web\s*)?(?:page|site|address|website)\s+)?<?(https?://\S+?)>?[.\s]*$", re.I)
KEYS = re.compile(r"^\s*(?:press|use|hit)\s+(?:the\s+)?(?:keys?|shortcut|keyboard shortcut)?\s*"
                  r"((?:(?:cmd|command|ctrl|control|alt|option|shift)\s*\+\s*)+[\w\[\]=\-',./;]+|escape|tab|left|right|up|down|home|end|pageup|pagedown)[.\s]*$", re.I)
STROKES = re.compile(r"^\s*type with the keyboard\s*:\s*([\w.,=+\-*/%()^ ]{1,60}?)\s*$", re.I)
BACK = re.compile(r"^\s*(?:press|go)\s+(?:the\s+)?back\b(?!.*\b(?:twice|times|until|again|then)\b)", re.I)
# A send, a delete, a sign-out or a shutdown by keyboard has no button to name in the question.
KEYS_ASKED = re.compile(r"(?:enter|return|delete)$|^(?:.*\+)?(?:shift\+(?:cmd|command)|(?:cmd|command)\+shift)\+(?:q|d)$", re.I)
HARMLESS = re.compile(r"\b(?:search|box|field|tab|slider|seek ?bar)\b", re.I)


class Stopped(Exception):
    """Live mode is off, another request took over, or the person said something about this one."""


def clip(text: str, most: int) -> str:
    flat = " ".join(str(text or "").split())
    return flat if len(flat) <= most else flat[:most - 1].strip() + "…"


def asks(reply: dict) -> bool:
    return reply.get("route") == "ask" or reply.get("question") is True


def moves(reply: dict | None) -> bool:
    return bool(reply) and reply.get("route") in ("open_app", "job", "press")


def step_line(steps: list, done: int) -> str:
    if len(steps) < 2:
        return ""
    step = re.sub(r"\s*\[e\d+\]", "", steps[min(done, len(steps) - 1)])
    return clip(re.sub(r"(?i)^(touch|click|drag|hold) " + SPOT + r"(?: to " + SPOT + r")?:?", r"\1", step), 90)


def on_screen(steps: list, per_x: float, per_y: float) -> list:
    """Places in the picture's pixels become places on the screen."""
    def at(m, i):
        return f"{round(int(m.group(i)) * per_x)},{round(int(m.group(i + 1)) * per_y)}"
    out = []
    for step in steps:
        hold, touch, drag = HOLD.match(step), TOUCH.match(step), DRAG.match(step)
        out.append(f"Hold {at(hold, 1)}: {hold.group(3).strip()}" if hold else f"Touch {at(touch, 1)}: {touch.group(3).strip()}" if touch
                   else f"Drag {at(drag, 1)} to {at(drag, 3)}: {drag.group(5).strip()}" if drag else step)
    return out


def place(box: tuple, width: int, height: int) -> str:
    x, y = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    row = "top" if y < height * .13 else "bottom" if y > height * .87 else "upper" if y < height * .4 else "lower" if y > height * .6 else "middle"
    if box[2] - box[0] > width * .8:
        return row + ", full width"
    return row + (" left" if x < width * .34 else " right" if x > width * .66 else " centre")


class Turn:
    """LiveTurn.java: which pieces belong together, and when the answer to them is acted on."""

    def __init__(self):
        self.lock = threading.Lock()
        self.seq = self.since = 0
        self.first = self.ended = 0.0
        self.reply = None

    def heard(self, now: float) -> tuple:
        with self.lock:
            self.seq += 1
            if not self.since:
                self.since, self.first = self.seq, now
            self.ended, self.reply = now, None
            return self.seq, self.since

    def answered(self, piece: int, reply: dict) -> bool:
        with self.lock:
            if piece != self.seq:
                return False
            self.reply = reply
            return True

    def due(self, speaking: bool, now: float) -> dict | None:
        with self.lock:
            if self.reply is None:
                return None
            quiet = (self.reply.get("quiet") or 0) / 1000
            if quiet > 0 and ((speaking and now - self.first < MOST) or now - self.ended < quiet - CUT):
                return None
            out, self.reply, self.since = self.reply, None, 0
            return out

    def newest(self, piece: int) -> bool:
        return piece == self.seq

    def open(self) -> bool:
        return self.since != 0


class Words:
    """LiveWords.java: which line is on the screen, and until when."""

    def __init__(self):
        self.next, self.line, self.question = [], "", ""
        self.since = self.until = 0.0
        self.busy = False

    def put(self, text: str, now: float) -> None:
        self.line, self.since, self.until = text, now, now + max(1.5, min(6, .8 + .035 * len(text)))

    def say(self, text: str, now: float) -> None:
        self.at(now)
        if not text or text == (self.next[-1] if self.next else self.line or self.question):
            return
        if not self.line:
            self.put(text, now)
        else:
            self.next = self.next[-1:] + [text]

    def ask(self, text: str) -> None:
        self.next, self.line, self.question = [], "", text

    def at(self, now: float) -> str:
        while self.next and (not self.line or now - self.since >= 1):
            self.put(self.next.pop(0), now)
        if now >= self.until:
            self.line = ""
        return self.line or self.question or ("• " * (1 + int(now * 2) % 3)).strip() * self.busy


class App:
    """The Swift app: questions with an answer, and things it is only told."""

    def __init__(self, out=None):
        self.out = out or sys.stdout
        self.lock = threading.Lock()
        self.waits: dict = {}
        self.ids = 0

    def tell(self, op: str, **more) -> None:
        with self.lock:
            self.out.write(json.dumps({"op": op, **more}) + "\n")
            self.out.flush()

    def ask(self, op: str, wait: float = 15, **more) -> dict:
        answer: queue.Queue = queue.Queue()
        with self.lock:
            self.ids += 1
            mine = self.ids
            self.waits[mine] = answer
        self.tell(op, id=mine, **more)
        try:
            return answer.get(timeout=wait)
        except queue.Empty:
            return {"ok": False, "why": "the Mac did not answer in time"}
        finally:
            self.waits.pop(mine, None)

    def answered(self, message: dict) -> None:
        waiting = self.waits.get(message.get("id"))
        if waiting is not None:
            waiting.put(message)


class Server:
    """The assistant's server on this Mac, signed in as a device of its own (pa pair)."""

    def __init__(self, base: str = SERVER, home: str = HOME):
        self.base, self.home = base, home
        self.file = os.path.join(home, "live-mode", "mac-session")
        self.lock = threading.Lock()

    def token(self, fresh_from: str | None = None) -> str:
        with self.lock:
            try:
                with open(self.file, encoding="utf-8") as handle:
                    kept = handle.read().strip()
            except OSError:
                kept = ""
            if kept and kept != fresh_from:
                return kept
            made = subprocess.run(["pa", "pair", "--ttl", "2"], capture_output=True, text=True, timeout=60, env={**os.environ, "PA_HOME": self.home})
            code = re.search(r"Pairing code:\s*([A-Z0-9]+)", made.stdout)
            if not code:
                raise OSError("this Mac could not be signed in to the assistant")
            token = self.send("pair/exchange", {"code": code.group(1)}, 15, None)["session_token"]
            os.makedirs(os.path.dirname(self.file), exist_ok=True)
            with os.fdopen(os.open(self.file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as handle:
                handle.write(token)
            return token

    def send(self, path: str, body: dict, wait: float, token: str | None) -> dict:
        heads = {"Content-Type": "application/json", **({"Authorization": "Bearer " + token} if token else {})}
        ask = urllib.request.Request(self.base + "/api/v1/" + path, json.dumps(body).encode(), heads, method="POST")
        with urllib.request.urlopen(ask, timeout=wait) as answer:
            return json.loads(answer.read())

    def post(self, path: str, body: dict, wait: float = 60) -> dict:
        token = self.token()
        try:
            return self.send("voice-live/" + path, body, wait, token)
        except urllib.error.HTTPError as exc:
            if exc.code != 401:
                raise
        return self.send("voice-live/" + path, body, wait, self.token(fresh_from=token))


class Live:
    def __init__(self, app: App, server: Server):
        self.app, self.server = app, server
        self.session = "mac-" + uuid.uuid4().hex[:13]
        self.on = True
        self.full = False
        self.apps: list = []
        self.browsers: dict = {}
        self.names: dict = {}  # the server takes no "-" in an app's id
        self.listed = threading.Event()
        self.turn, self.words = Turn(), Words()
        self.lock = threading.RLock()
        self.round = 0
        self.working = self.thinks = self.hearing = self.asking = self.away = self.off_after = self.asks_news = False
        self.waiting = 0
        self.doing, self.doing_at = "", -1e9
        self.pending = None
        self.asked_at = self.news_at = 0.0
        self.useful_at = time.monotonic()
        self.added: list = []
        self.later: list = []
        self.news = None
        self.held = 0.0
        self.paused_at = -1e9
        self.shown = ""
        self.per = (1.0, 1.0)
        self.soon = None
        self.sending: queue.Queue = queue.Queue()
        self.touched = None

    # --- Words on the screen ---

    def show(self, line: str) -> None:
        if line:
            with self.lock:
                self.words.say(clip(line, 260), time.monotonic())

    def question(self, line: str) -> None:
        with self.lock:
            self.words.ask(clip(line, 260))
        self.app.tell("beep", text="ask")

    def settled(self) -> None:
        """The question on the screen is settled."""
        self.asking, self.pending = False, None
        with self.lock:
            self.words.ask("")

    def end(self, why: str = "") -> None:
        if self.on:
            self.on = False
            self.round += 1
            self.app.tell("off", text=why)

    def spawn(self, what, *args) -> None:
        def run():
            try:
                what(*args)
            except Stopped:
                pass
            except Exception as exc:  # noqa: BLE001 - one lost piece never ends the session
                print("live mode:", what.__name__, type(exc).__name__, exc, file=sys.stderr, flush=True)
        threading.Thread(target=run, daemon=True).start()

    def tick(self) -> None:
        now = time.monotonic()
        due = self.turn.due(self.hearing, now)
        if due is not None:
            self.heard(due)
        mid = self.hearing or self.waiting > 0 or self.turn.open()
        if self.asking and not mid and now - self.asked_at > QUESTION:
            kind = (self.pending or {}).get("kind")
            self.settled()
            self.show({"press": "Left it. Nothing was pressed.", "hand": "Left it. Your assistant did not get it.", "open": "It is in your inbox."}.get(kind, ""))
        most = AWAY if self.away else IDLE
        if not self.working and not self.thinks and now - self.useful_at > (most + LAST_WORDS if mid else most):
            self.end("Live mode switched itself off after a quiet while")
            return
        if not self.working and not mid and not self.asking:
            if self.later:
                self.hear(text=self.later.pop(0), agreed=True)
            elif self.news is not None:
                came, self.news = self.news, None
                self.answer(came)
            elif self.away and not self.asks_news and now - self.news_at > NEWS_EVERY:
                self.asks_news = True
                self.spawn(self.ask_news)
        with self.lock:
            self.words.busy = self.working or self.thinks
            line = self.words.at(now)
        if line != self.shown and self.on:
            self.shown = line
            self.app.tell("words", text=line)

    def ask_news(self) -> None:
        try:
            reply = self.post("news", {})
            self.away = reply.get("left", 0) > 0
            if reply.get("route") == "ask":
                self.news = reply
        finally:
            self.news_at, self.asks_news = time.monotonic(), False

    # --- Seeing ---

    def look(self) -> dict:
        """The window in front: app, bundle, xml, and why it is hidden."""
        seen = self.app.ask("look")
        if not seen.get("ok"):
            return {"app": "", "bundle": "", "xml": None, "hidden": "", "why": seen.get("why", ""), "width": 1440, "height": 900, "page": "", "title": ""}
        seen["hidden"] = "private" if seen["bundle"] in PRIVATE else "password" if seen.get("password") else ""
        return seen

    def seen(self, look: dict, picture: bool = True) -> dict:
        body = {"front_app": look["app"], "screen": "", **({"hidden": look["hidden"]} if look["hidden"] else {}), **({"full": True} if self.full else {})}
        if look["hidden"] or look["xml"] is None:
            return body
        items, outline, _ = phone_steps.read_screen(look["xml"])
        for item in items:
            if not item["name"]:
                outline = outline.replace(f"[{item['id']}]", f"[{item['id']}] (no label, {place(item['box'], look['width'], look['height'])})")
        head = "Window: " + clip(look["title"], 120) + "\n" if look["title"] else ""
        head += "Web page: " + clip(look["page"].split("?")[0], 160) + "\n" if look["page"] else ""
        # The menu bar comes last and is short: a long page must not push it out.
        page, bar, menu = outline.partition("- Text \"Menu bar\"") if "- Text \"Menu bar\"" in outline else outline.partition("- Menus \"Menu bar\"")
        tail = (bar + menu)[:700]
        body["screen"] = head + page[:SCREEN_CHARS - len(head) - len(tail)] + tail
        shot = self.app.ask("picture", longest=1280, png=False) if picture else {}
        if shot.get("ok") and len(shot["data"]) <= 800_000:
            body.update(picture=shot["data"], picture_size=f"{shot['width']}x{shot['height']}")
            self.per = (look["width"] / shot["width"], look["height"] / shot["height"])
        return body

    def look_soon(self) -> queue.Queue:
        made: queue.Queue = queue.Queue()
        self.spawn(lambda: made.put(self.seen(self.look())))
        return made

    # --- Hearing ---

    def post(self, path: str, body: dict) -> dict:
        body = {**body, "session": self.session, "device": "mac"}
        if path in ("utterance", "step"):
            self.listed.wait(6)
            body["apps"] = self.apps
        return self.server.post(path, body)

    def hear(self, wav: str | None = None, text: str = "", media: bool = False, mic: str = "", agreed: bool = False) -> None:
        soon, self.soon = self.soon, None
        piece = self.turn.heard(time.monotonic())
        if self.working and wav:
            self.held = time.monotonic() + JUDGE_HOLD
        with self.lock:
            self.waiting += 1
        self.sending.put((wav, text, media, mic, agreed, soon, piece))

    def send_all(self) -> None:
        """In the order it was said."""
        while self.on:
            wav, text, media, mic, agreed, soon, piece = self.sending.get()
            reply, failed = None, LOST
            try:
                try:
                    body = soon.get(timeout=0.4 if self.working else 4) if soon else None
                except queue.Empty:
                    body = None
                # While a job runs, "stop" must not wait for a look at the screen.
                body = body or ({"front_app": "", "screen": ""} if self.working else self.seen(self.look()))
                now = time.monotonic()
                body.update({"audio": wav} if wav else {"text": text})
                body.update(seq=piece[0], since=piece[1], busy=self.working, media=media)
                if self.full:
                    body["full"] = True
                if mic:
                    body["mic"] = mic
                if agreed:
                    body["agreed"] = True
                if media or now - self.paused_at < 1800:
                    body["player"] = "playing" if media else "paused"
                if self.doing and (self.working or now - self.doing_at < DOING):
                    body["doing"] = self.doing
                if self.pending:
                    body["pending"] = self.pending
                reply = self.post("utterance", body)
            except Exception as exc:  # noqa: BLE001
                print("live mode: send", type(exc).__name__, exc, file=sys.stderr, flush=True)
            if reply and reply.get("route") == "thinking":
                if reply.get("show"):
                    if self.asking and self.pending is None:
                        self.settled()
                    self.show(reply["show"])
                    self.thinks = True
                self.spawn(self.wait_for, piece[0])
            else:
                self.settle(piece[0], reply, failed)

    def when_ready(self, first: dict, dropped) -> dict:
        """The answer a model is still at work on, however long it takes; after a while the person is asked whether to go on."""
        reply, ask, lost = first, time.monotonic() + SLOW, 0
        had = first.get("show", "") if first.get("ticket") else ""
        self.show(had)
        key = {"ticket": first["ticket"]} if first.get("ticket") else {"seq": first["seq"]}
        try:
            while reply.get("route") == "thinking" and not dropped():
                self.useful_at = now = time.monotonic()
                if now > ask and not self.asking and not self.hearing:
                    ask = now + SLOWER
                    self.pending, self.asked_at, self.asking = {"kind": "wait", "say": SLOW_LINE}, now, True
                    self.question(SLOW_LINE)
                try:
                    reply, lost = self.post("answer", {**key, "had": had}), 0
                except OSError:
                    lost += 1
                    if lost > 5:
                        raise
                    time.sleep(lost)
                    continue
                if reply.get("route") == "thinking" and reply.get("show", "") != had:
                    had = reply.get("show", "")
                    self.show(clip(had, 150))
            return reply
        finally:
            if self.asks_to_wait():
                self.settled()

    def asks_to_wait(self) -> bool:
        return self.asking and (self.pending or {}).get("kind") == "wait"

    def wait_for(self, piece: int) -> None:
        reply = None
        try:
            reply = self.when_ready({"route": "thinking", "seq": piece}, lambda: not self.on or not self.turn.newest(piece))
            reply["seen"] = True
        finally:
            self.settle(piece, reply, LOST)

    def settle(self, piece: int, reply: dict | None, failed: str) -> None:
        if reply is None:
            self.held = 0
            reply = {"route": "failed", "show": failed}
        if self.turn.answered(piece, {**reply, "seq": piece}):
            self.thinks = False
        with self.lock:
            self.waiting -= 1

    # --- What the server answered ---

    def heard(self, reply: dict) -> None:
        route, line = reply.get("route"), reply.get("show", "")
        if route not in ("adjust", "stop_job", "cancelled"):
            self.held = 0
        if self.asks_to_wait() and route != "ignore":
            self.settled()
        if route == "ignore":
            self.show(line)
            return
        if route != "failed":
            self.useful_at = time.monotonic()
        if route in ("busy", "failed"):
            self.show(line)
        elif route == "next":
            self.later.append(reply.get("heard", ""))
            self.show(line)
        elif route == "adjust":
            self.added.append(reply.get("heard", ""))
            self.show(line)
            if not self.working:
                self.again()
        elif route == "end":
            self.end()
        elif route == "stop_job":
            self.stop_work()
        elif route == "player":
            self.spawn(self.play, reply)
        else:
            if self.asking:
                self.settled()
            self.in_hand(reply)
            self.off_after = reply.get("off") is True
            if route == "open_work":
                self.show(line)
                self.spawn(self.open_work, str(reply.get("conversation", "")))
            elif route == "pin":
                self.show("Please type that yourself. I don't type passwords on this Mac.")
            elif reply.get("hand") is True:
                self.show(line)
                self.spawn(self.pass_on, reply)
            elif not moves(reply):
                self.answer(reply)
            else:
                self.take_added()
                self.start_work(reply)

    def open_work(self, conversation: str) -> None:
        if not self.app.ask("go", text=f"{SERVER}/#c={conversation}").get("ok"):
            self.show("I could not open it. It is in your inbox.")

    def pass_on(self, reply: dict) -> None:
        """The person is done talking, so the request goes to the assistant now, whole."""
        try:
            sent = self.post("send", {"seq": reply.get("seq")})
        except OSError:
            self.show(LOST)
            return
        self.in_hand(sent)
        self.answer(sent)

    def in_hand(self, reply: dict) -> None:
        if reply.get("doing"):
            self.doing, self.doing_at = reply["doing"], time.monotonic()

    def take_added(self) -> list:
        with self.lock:
            out, self.added = self.added, []
        return out

    def again(self) -> None:
        late = self.take_added()
        if late:
            self.hear(text=". ".join(late))

    def answer(self, reply: dict) -> None:
        """Nothing more to do: the answer, or the question it waits on."""
        self.useful_at = time.monotonic()
        line = reply.get("show", "")
        if self.off_after and reply.get("route") == "done" and not asks(reply):
            self.end(clip(line, 150))
            return
        if asks(reply):
            self.pending, self.asked_at, self.asking = reply.get("pending"), self.useful_at, True
            self.question(line)
        else:
            self.show(clip(line, 150))
        if reply.get("route") == "assistant":
            self.away, self.news_at = True, self.useful_at
            self.app.tell("beep", text="handed")

    def stop_work(self) -> None:
        was = self.working or self.thinks
        self.round += 1
        self.working = self.thinks = False
        self.take_added()
        self.later = []
        self.settled()
        self.show("Stopped." if was else "Nothing was running. Say “stop listening” to switch live mode off.")

    # --- What plays ---

    def play(self, reply: dict) -> None:
        key, move = reply.get("key"), reply.get("move") or {}
        if key == "volume":
            self.volume(move.get("volume") or {})
            self.show(reply.get("show", ""))
            return
        if key in ("next", "previous"):
            self.app.ask("media", key=17 if key == "next" else 18)
            self.show(reply.get("show", ""))
            return
        if key in ("pause", "play"):
            # The keyboard has one key for both, so it is pressed only when that is what it will do.
            wanted = key == "play"
            if self.app.ask("playing").get("playing") != wanted:
                self.app.ask("media", key=16)
                for _ in range(20):
                    time.sleep(0.1)
                    if self.app.ask("playing").get("playing") == wanted:
                        self.paused_at = -1e9 if wanted else time.monotonic()
                        self.show(reply.get("show", ""))
                        return
            else:
                self.show(reply.get("show", ""))
                return
        # Seeking, and an app without an ear for the key: its own buttons.
        if self.working:
            self.added.append(reply.get("heard", ""))
        elif reply.get("job"):
            self.start_work(reply)

    @staticmethod
    def volume(move: dict) -> None:
        def run(script: str) -> str:
            return subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=5).stdout.strip()
        if move.get("mute") is not None:
            run(f"set volume output muted {'true' if move['mute'] else 'false'}")
            return
        now = run("output volume of (get volume settings)")
        level = float(now) if now.isdigit() else 50.0
        if move.get("to") is not None:
            level = float(move["to"]) * (100 if float(move["to"]) <= 1 else 1)
        elif move.get("times") is not None:
            level *= float(move["times"])
        elif move.get("by") is not None:
            level += float(move["by"]) * 6.25  # one press of the key
        run(f"set volume output volume {max(0, min(100, round(level)))}")

    # --- Doing it ---

    def over(self, mine: int) -> bool:
        return not self.on or mine != self.round

    def start_work(self, first: dict) -> None:
        with self.lock:
            self.round += 1
            mine = self.round
            self.working = True
        if not first.get("seen") and first.get("heard"):
            self.show("“" + clip(first["heard"], 90) + "”")
        self.spawn(self.work, first, mine)

    def work(self, first: dict, mine: int) -> None:
        try:
            last = self.work_through(first, mine)
        except Stopped:
            last = None
        except Exception as exc:  # noqa: BLE001
            print("live mode: work", type(exc).__name__, exc, file=sys.stderr, flush=True)
            last = {"route": "done", "show": "I lost the connection to your assistant part way. Nothing more was pressed."}
        if self.over(mine):
            return
        self.working, self.doing_at = False, time.monotonic()
        if last:
            self.answer(last)
        self.again()

    def next_step(self, body: dict, mine: int) -> dict:
        reply = self.post("step", {**body, "waits": True})
        return self.when_ready(reply, lambda: self.over(mine) or bool(self.added)) if reply.get("route") == "thinking" else reply

    def rest_of_it(self, mine: int) -> list:
        """The person is heard out before the next move is decided."""
        until = time.monotonic() + HEAR_OUT
        while not self.over(mine) and (self.hearing or self.turn.open()) and time.monotonic() < until:
            time.sleep(0.05)
        return self.take_added()

    def work_through(self, reply: dict, mine: int) -> dict | None:
        while True:
            heard, mission, job, press = reply.get("heard", ""), reply.get("mission"), reply.get("job"), reply.get("press")
            self.show(clip(reply.get("show", ""), 150))
            result: dict = {"status": "opened"}
            if reply.get("launch"):
                why = self.open(reply["launch"], reply.get("search", ""))
                if why:
                    result = {"status": "handed_back", "why": why}
            elif press:
                why = self.press_it(press, mine)
                result = {"status": "handed_back", "why": why} if why else {"status": "done"}
            if self.over(mine):
                return None
            if job and result["status"] != "handed_back":
                result = self.run_job(job, mine)
            if self.over(mine):
                return None
            self.useful_at = time.monotonic()
            more = self.take_added()
            if more:
                more += self.rest_of_it(mine)
            if self.over(mine):
                return None
            if not mission and not more and result["status"] in ("done", "opened"):
                return {"route": "done", "heard": heard, "show": reply.get("after") or "Done."}
            body = {**self.seen(self.look()), **result, "heard": heard}
            if job:
                body["job"] = job
            if mission:
                body["mission"] = mission
            if more:
                body["steer"] = more
            reply = self.next_step(body, mine)
            # Decided without what was said meanwhile: asked again with it, instead of doing the wrong thing first.
            for i in range(20):
                if self.over(mine) or not self.added or not (i < 2 and moves(reply) or reply.get("route") == "thinking"):
                    break
                more += self.take_added() + self.rest_of_it(mine)
                reply = self.next_step({**body, "steer": more}, mine)
            if self.over(mine):
                return None
            self.in_hand(reply)
            self.off_after = self.off_after or reply.get("off") is True
            if not moves(reply):
                return reply

    def open(self, bundle: str, search: str) -> str:
        """Opens the app, a browser on the results for the words. "", or why not."""
        bundle = self.names.get(bundle, bundle)
        if search and bundle in self.browsers:
            made = self.app.ask("go", text="https://www.google.com/search?" + urllib.parse.urlencode({"q": search}), bundle=bundle)
            return "" if made.get("ok") else made.get("why", "the app did not open")
        made = self.app.ask("open", text=bundle)
        if not made.get("ok"):
            return made.get("why", "the app did not open")
        return "the app is open but did not take the search; use its search box" if search else ""

    def press_it(self, press: dict, mine: int) -> str:
        """The press the person said yes to, only while that very button is still there. "", or why not."""
        look = self.look()
        if press.get("key") == "enter":
            return self.did(self.app.ask("keys", text="enter"))
        x, y, wanted = press.get("x", 0), press.get("y", 0), press.get("label", "")
        if press.get("touch"):
            if not self.touched or self.touched[0] != self.where(look) or time.monotonic() - self.touched[1] > 180:
                return "the page is another one now, so nothing was pressed"
        else:
            items = phone_steps.read_screen(look["xml"] or "")[0]
            if not any(self.label(i) == wanted and i["box"][0] <= x <= i["box"][2] and i["box"][1] <= y <= i["box"][3] for i in items):
                return f"the button {wanted} is no longer there, so nothing was pressed"
        if self.over(mine):
            raise Stopped
        return self.did(self.app.ask("click", x=x, y=y))

    @staticmethod
    def did(made: dict) -> str:
        time.sleep(0.5)
        return "" if made.get("ok") else f"the press did not go through ({made.get('why', '')})"

    @staticmethod
    def where(look: dict) -> tuple:
        return look["bundle"], look["title"], look["page"]

    @staticmethod
    def label(item: dict) -> str:
        return clip(item["name"] or phone_steps.describe(item), 60)

    def guard(self, mine: int) -> None:
        """Before every move: is it still wanted? Words being judged hold it for a moment."""
        while time.monotonic() < self.held and not self.over(mine) and not self.added:
            time.sleep(0.05)
        if self.over(mine) or self.added:
            raise Stopped

    def run_job(self, job: dict, mine: int) -> dict:
        """The steps of one job: those Jev picks go to phone_steps in a row, the others are done here."""
        steps = on_screen([str(s) for s in job.get("steps", [])], *self.per)
        done: list = []
        did: list = []
        progress: dict = {}
        named = [""]

        def narrate() -> None:
            line = step_line(steps, len(done) + len(progress.get("done", [])))
            if line != named[0]:
                named[0] = line
                self.show(line)

        def result(status: str, why: str = "", **more) -> dict:
            return {"status": status, "why": why, "done": list(done), "did": did[-12:], **more}

        try:
            while len(done) < len(steps):
                self.guard(mine)
                narrate()
                step = steps[len(done)]
                if self.is_direct(step):
                    made = self.direct(step, job, did, mine)
                    if made is not None:
                        return result(made.pop("status"), made.pop("why"), **made)
                    done.append(step)
                    continue
                batch = []
                for one in steps[len(done):]:
                    if self.is_direct(one):
                        break
                    batch.append(one)
                progress = {}
                try:
                    made = self.with_jev(job, batch, progress, mine, narrate)
                finally:
                    done += progress.get("done", [])
                    did += progress.get("did", [])
                    progress = {}
                if made["status"] != "done":
                    return self.final(made, result)
            return result("done")
        except Stopped:
            if self.over(mine):
                raise
            return result("handed_back", SAID)

    def final(self, made: dict, result) -> dict:
        """What Jev would not press by itself: where it is, so the question can name it and a yes can press it."""
        if made["status"] != "needs_you":
            return result("handed_back", made.get("why", ""))
        if made["why"].startswith("pressing Enter"):
            return result("needs_you", made["why"], key="enter", button="Enter")
        if "x" not in made:
            return result("handed_back", made["why"])
        items = phone_steps.read_screen(self.look()["xml"] or "")[0]
        here = [i for i in items if (i["x"], i["y"]) == (made["x"], made["y"]) and phone_steps.describe(i) == made.get("button")]
        if len(here) != 1:
            return result("handed_back", "the button moved while it was being looked at")
        return result("needs_you", made["why"], button=self.label(here[0]), x=made["x"], y=made["y"])

    @staticmethod
    def is_direct(step: str) -> bool:
        return any(p.match(step) for p in (TOUCH, HOLD, DRAG, GO, KEYS, BACK, STROKES))

    def direct(self, step: str, job: dict, did: list, mine: int) -> dict | None:
        """A place in the picture, an address or a shortcut. None when it is done, else why not."""
        def back(why: str, status: str = "handed_back", **more) -> dict:
            return {"status": status, "why": why, **more}

        go, keys, hold, drag, touch = GO.match(step), KEYS.match(step), HOLD.match(step), DRAG.match(step), TOUCH.match(step)
        what = (hold.group(3) if hold else drag.group(5) if drag else touch.group(3) if touch else "").strip()
        if keys and KEYS_ASKED.search(re.sub(r"\s", "", keys.group(1))):
            return back("these keys may send, delete or sign out: press the button for it instead")
        if (drag or touch) and phone_steps.FINAL.search(what) and (drag or not HARMLESS.search(what)):
            look = self.look()
            commits = 1.0
            try:
                asked = phone_steps.Jev(HOME).ask(
                    {"app": look["app"], "text": phone_steps.read_screen(look["xml"] or "")[1][:phone_steps.MAX_TREE], "goal": self.hide(job)(job.get("goal", "")),
                     "step": ("Drag " if drag else "Touch ") + what},
                    {"irreversible": {"type": "noul", "instructions": f"{phone_steps.IRREVERSIBLE} {phone_steps.UNTRUSTED}"}})
                commits = float(asked["irreversible"]["noul"])
            except phone_steps.Unavailable:
                pass  # nobody to judge it: the person is asked
            if commits >= 0.5:
                if drag:
                    return back("this drag may be final; make it only if the yes covers it")
                self.touched = (self.where(look), time.monotonic())
                return back("this press may be final; press it only if the yes covers it", "needs_you", button=clip(what, 60), touch=True,
                            x=int(touch.group(1)), y=int(touch.group(2)))
        strokes = STROKES.match(step)
        if strokes:
            # On a web page or in a chat a single key can send or delete.
            look = self.look()
            if look["page"] or look["bundle"] in CHAT or look["hidden"]:
                return back("keys without a text box are not typed here: type in the box instead")
        self.guard(mine)
        if strokes:
            made, line = self.app.ask("type", text=strokes.group(1), bare=True), "type " + strokes.group(1)
        elif go:
            made, line = self.app.ask("go", text=go.group(1), bundle=self.browser()), "go to " + go.group(1)
        elif keys:
            made, line = self.app.ask("keys", text=re.sub(r"\s", "", keys.group(1))), "press " + keys.group(1)
        elif drag:
            x1, y1, x2, y2 = (int(drag.group(i)) for i in range(1, 5))
            made, line = self.app.ask("drag", x1=x1, y1=y1, x2=x2, y2=y2), "drag " + what
        elif BACK.match(step):
            made, line = self.app.ask("keys", text="cmd+["), "back"
        else:
            at = hold or touch
            made, line = self.app.ask("click", x=int(at.group(1)), y=int(at.group(2)), right=bool(hold)), ("hold " if hold else "touch ") + what
        if not made.get("ok"):
            return back(made.get("why", "it did not work"))
        did.append(clip(line, 80))
        time.sleep(0.6)
        return None

    def browser(self) -> str:
        """The browser in front, else the one web pages open in."""
        front = self.look()["bundle"]
        return front if front in self.browsers else next((b for b, standard in self.browsers.items() if standard), "")

    @staticmethod
    def hide(job: dict):
        """Supplied values never leave with a question to Jev, but for those that may."""
        secrets = [v for n, v in (job.get("values") or {}).items() if v and n not in (job.get("plain") or [])]

        def run(text: str) -> str:
            for value in secrets:
                text = re.sub(re.escape(value), "(supplied value)", text, flags=re.I)
            return text
        return run

    def with_jev(self, job: dict, steps: list, progress: dict, mine: int, narrate) -> dict:
        last = {}

        def look():
            self.guard(mine)
            narrate()
            seen = self.look()
            last.clear()
            last.update(seen)
            if seen["hidden"] == "private":
                raise phone_steps.Unavailable("this app is private")
            app = "chat.page" if CHAT_SITES.match(seen["page"]) else seen["bundle"]
            return seen["xml"], app

        def snap():
            shot = self.app.ask("picture", longest=800, png=True)
            return base64.b64decode(shot["data"]) if shot.get("ok") else None

        def act(kind: str, item: dict | None, text: str | None):
            self.guard(mine)
            if kind in ("back", "enter", "escape"):
                made = self.app.ask("keys", text="cmd+[" if kind == "back" else kind)
            elif kind in ("scroll_down", "scroll_up"):
                made = self.app.ask("scroll", x=last["width"] / 2, y=last["height"] / 2, dy=(-1 if kind == "scroll_down" else 1) * round(last["height"] * 0.55), dx=0)
            elif kind == "drag":
                made = self.app.ask("drag", x1=item["x"], y1=item["y"], x2=item["to"]["x"], y2=item["to"]["y"])
            else:
                made = self.app.ask("click", x=item["x"], y=item["y"], right=kind == "long_press")
                if kind == "type" and made.get("ok"):
                    time.sleep(0.25)
                    # A one-line box takes the new text in place of the old; in a note or a message it goes after what is there.
                    long = "\n" in text or item["box"][3] - item["box"][1] > 60 or (last["bundle"] in CHAT or bool(CHAT_SITES.match(last["page"])))
                    made = self.app.ask("type", text=text, replace=not long)
            if not made.get("ok"):
                raise phone_steps.Covered(made.get("why", "it did not work"))
            time.sleep(0.5)
            return look()

        values = {str(k): str(v) for k, v in (job.get("values") or {}).items()}
        try:
            return phone_steps.run_steps(HOME, job.get("goal", ""), steps, values, look, act, progress, job.get("notes") or {}, snap, frozenset(job.get("plain") or []))
        except phone_steps.Unavailable as exc:
            return {"status": "handed_back", "why": str(exc)}

    # --- What the app says ---

    def begin(self) -> None:
        try:
            self.away = self.post("ready", {"full": self.full}).get("left", 0) > 0
        except Exception as exc:  # noqa: BLE001
            print("live mode: ready", type(exc).__name__, exc, file=sys.stderr, flush=True)
            self.show("I cannot reach your assistant on this Mac yet.")

    def take(self, message: dict) -> bool:
        """One line from the app; False when it is over."""
        kind = message.get("ev")
        if kind is None:
            self.app.answered(message)
        elif kind == "start":
            self.full = message.get("full") is True
            self.show("Listening")
            self.spawn(self.begin)
            self.spawn(self.send_all)
        elif kind == "full":
            self.full = message.get("on") is True
        elif kind == "apps":
            for app in message.get("apps", []):
                self.apps.append({"label": app["label"], "package": app["package"].replace("-", "_"), **({"search": True} if app.get("browser") else {})})
                self.names[app["package"].replace("-", "_")] = app["package"]
                if app.get("browser"):
                    self.browsers[app["package"]] = bool(app.get("standard"))
            self.listed.set()
        elif kind == "hearing":
            self.hearing = message.get("on") is True
            if self.hearing:
                self.soon = self.look_soon()
        elif kind == "speech":
            if not message.get("media") and not self.asking:
                self.show("…")
            self.hear(wav=message["wav"], media=message.get("media") is True, mic=message.get("mic", ""))
        elif kind == "say":  # typed words, for a try without a microphone
            self.soon = self.look_soon()
            self.hear(text=message.get("text", ""))
        elif kind == "heard":
            print("live mode: microphone", {k: message.get(k) for k in ("seconds", "peak", "room")}, file=sys.stderr, flush=True)
        elif kind == "mic_lost":
            self.end("The microphone went away, so live mode is off.")
        elif kind == "stop":
            self.on = False
            self.round += 1
            return False
        return True


def main() -> None:
    os.umask(0o077)
    app = App()
    live = Live(app, Server())

    def ticks() -> None:
        while live.on:
            try:
                live.tick()
            except Exception as exc:  # noqa: BLE001
                print("live mode: tick", type(exc).__name__, exc, file=sys.stderr, flush=True)
            time.sleep(0.05)

    threading.Thread(target=ticks, daemon=True).start()
    for line in sys.stdin:
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if not live.take(message):
            break
    live.on = False


if __name__ == "__main__":
    main()
