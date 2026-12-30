"""Live mode on a Mac: what the app (LiveMac.swift) hears goes to the assistant's server, and what comes back is done here.

The Mac's LiveModeService.java. The server's routes and rules are the phone's (src/live-mode.ts, src/live-mac.ts); this keeps
the turn-taking (LiveTurn), the words on the screen (LiveWords), and works through jobs with Jev. A step goes to phone_steps.py,
the same machinery the assistant uses on the phone, with the Mac's own moves in place of the phone's; places in the picture,
web addresses and shortcuts are done directly. One JSON object per line goes to and from the app.
"""

from __future__ import annotations

import base64
import http.client
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
import urllib.error
import unicodedata
import urllib.parse
import urllib.request
import uuid
import xml.etree.ElementTree as ET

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
# Quick hands: items and characters sent, a wall reading's life, a picture's most characters.
HANDS_ITEMS, HANDS_OUTLINE, WALL_AGE, PICTURE_MOST = 400, 60_000, 0.3, 800_000
# The server closes a connection nobody uses; after this long a new one is opened before the post.
IDLE_LINE = 4
EMPTY_WAIT = 1.5  # seconds an empty screen is read again before it counts as unreadable
TYPE_IT = "that is a password box: the person types it themselves"
TOO_MUCH = "there is too much on this screen to check it: scroll or open a smaller part"
ONCE = "a button like this is pressed once, not twice"
LINE_END = "a line end may send it here: type it without"
UNSAID = "it was not said why this key may go"
MOVED_KEYS = "something else has the keys now"
ONLY_MOVE = {"tab", "escape", "left", "right", "up", "down", "home", "end", "pageup", "pagedown"}
KEYED = {"Slider", "Radio", "CheckBox", "Switch"}  # on these a letter or an arrow does what a press would
ON_KEYED = ONLY_MOVE - {"tab", "escape"} | {"space", "delete", "backspace"}
MOST_WHOLE = 1000  # characters of a name that can still be judged whole
# The Mac app stops reading at 4,000 parts and reads the menu bar with up to 400 more: from here a reading may be cut.
MOST_PARTS = 3_600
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
# Only what was just chosen in a text box: "key" has to be said, for "Press Delete" names a button.
ERASE = re.compile(r"^\s*(?:press|hit|use)\s+(?:the\s+)?(?:key\s+(?:delete|backspace)|(?:delete|backspace)\s+key)[.\s]*$", re.I)
SELECT_ALL = re.compile(r"(?:cmd|command)\+a$", re.I)
STROKES = re.compile(r"^\s*type with the keyboard\s*:\s*([\w.,=+\-*/%()^ ]{1,60}?)\s*$", re.I)
BACK = re.compile(r"^\s*(?:press|go)\s+(?:the\s+)?back\b(?!.*\b(?:twice|times|until|again|then)\b)", re.I)
# A send, a delete, a sign-out or a shutdown by keyboard has no button to name in the question.
KEYS_ASKED = re.compile(r"(?:enter|return|delete)$|^(?:.*\+)?(?:shift\+(?:cmd|command)|(?:cmd|command)\+shift)\+(?:q|d)$", re.I)
HARMLESS = re.compile(r"\b(?:search|box|field|tab|slider|seek ?bar)\b", re.I)
NAMED_KEYS = {"enter", "escape", "tab", "space", "backspace", "delete", "left", "right", "up", "down", "home", "end", "pageup", "pagedown"}
COMBO = re.compile(r"((?:(?:cmd|ctrl|alt|shift)\+)*)(.+)")
MODIFIERS = ("cmd", "ctrl", "alt", "shift")


class Stopped(Exception):
    """Live mode is off, another request took over, or the person said something about this one."""


def clip(text: str, most: int) -> str:
    flat = " ".join(str(text or "").split())
    return flat if len(flat) <= most else flat[:most - 1].strip() + "…"


def asks(reply: dict) -> bool:
    return reply.get("route") == "ask" or reply.get("question") is True


def moves(reply: dict | None) -> bool:
    return bool(reply) and reply.get("route") in ("open_app", "job", "press", "hands")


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

    def stream(self) -> "Stream":
        return Stream(self)


class Stream:
    """One connection kept open for the posts of a channel, with the same sign-in."""

    def __init__(self, server: Server):
        self.server = server
        where = urllib.parse.urlsplit(server.base)
        self.kind = http.client.HTTPSConnection if where.scheme == "https" else http.client.HTTPConnection
        self.host, self.prefix = where.netloc, where.path
        self.line: http.client.HTTPConnection | None = None
        self.used = 0.0

    def close(self) -> None:
        if self.line is not None:
            self.line.close()
            self.line = None

    def once(self, path: str, data: bytes, wait: float, token: str) -> tuple[int, bytes]:
        if time.monotonic() - self.used > IDLE_LINE:
            self.close()
        if self.line is None:
            self.line = self.kind(self.host, timeout=wait)
        if self.line.sock is not None:
            self.line.sock.settimeout(wait)
        try:
            self.line.request("POST", self.prefix + "/api/v1/voice-live/" + path, data,
                              {"Content-Type": "application/json", "Authorization": "Bearer " + token})
            answer = self.line.getresponse()
            got = answer.read()
            self.used = time.monotonic()
            return answer.status, got
        except Exception:
            self.close()
            raise

    def post(self, path: str, body: dict, wait: float) -> dict:
        data = json.dumps(body).encode()
        token = self.server.token()
        renewed = reopened = False
        while True:
            try:
                status, got = self.once(path, data, wait, token)
            except (http.client.RemoteDisconnected, ConnectionResetError, BrokenPipeError, ConnectionAbortedError):
                # Closed before a byte of the answer. A post that answers an operation is not sent twice.
                if reopened or "answer" in body:
                    raise
                reopened = True
                continue
            if status == 401 and not renewed:
                token, renewed = self.server.token(fresh_from=token), True
                continue
            if status != 200:
                raise OSError(f"the assistant answered {status}")
            return json.loads(got)


class Live:
    def __init__(self, app: App, server: Server):
        self.app, self.server = app, server
        self.session = "mac-" + uuid.uuid4().hex[:13]
        self.on = True
        self.full = False
        self.lacks = ["hold"]  # what the app cannot do, told to the server with a request
        self.peeks = True  # the app has the short look for a password box, until it says it does not
        self.sees = True  # likewise the words shown at a spot,
        self.aims = True  # and whether a text field has the keys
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
        self.chosen = False  # the last move chose everything in the box that has the keyboard

    # --- Words on the screen ---

    def show(self, line: str) -> None:
        if line:
            with self.lock:
                self.words.say(clip(line, 260), time.monotonic())

    def question(self, line: str) -> None:
        with self.lock:
            self.words.ask(" ".join(str(line).split()))  # whole: a yes must not be to words that were cut off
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
            self.show({"press": "Left it. Nothing was pressed.", "hands": "Left it. Nothing was pressed.", "hand": "Left it. Your assistant did not get it.", "open": "It is in your inbox."}.get(kind, ""))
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
        """The window in front: app, bundle, xml, whether it has a password box, and why it is hidden."""
        seen = self.app.ask("look")
        if not seen.get("ok"):
            return {"app": "", "bundle": "", "xml": None, "boxed": False, "hidden": "", "why": seen.get("why", ""), "width": 1440, "height": 900, "page": "", "title": ""}
        seen["boxed"] = bool(seen.get("password"))
        seen["hidden"] = "private" if seen["bundle"] in PRIVATE else "password" if seen["boxed"] else ""
        return seen

    @staticmethod
    def in_password_box(look: dict) -> bool:
        """Is the cursor in a password box? Keys would go into it."""
        try:
            nodes = ET.fromstring((look["xml"] or "").strip()).iter("node")
        except ET.ParseError:
            return look["boxed"]
        return any(n.get("password") == "true" and n.get("focused") == "true" for n in nodes)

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
        if path in ("ready", "utterance", "step") and self.full:
            body["hands"] = {"v": 1, "lacks": list(self.lacks), "nameless": True}
        return self.server.post(path, body)

    def hear(self, wav: str | None = None, text: str = "", media: bool = False, mic: str = "", agreed: bool = False, typed: bool = False) -> None:
        soon, self.soon = self.soon, None
        piece = self.turn.heard(time.monotonic())
        if self.working and wav:
            self.held = time.monotonic() + JUDGE_HOLD
        with self.lock:
            self.waiting += 1
        self.sending.put((wav, text, media, mic, agreed, typed, soon, piece))

    def send_all(self) -> None:
        """In the order it was said."""
        while self.on:
            wav, text, media, mic, agreed, typed, soon, piece = self.sending.get()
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
                if typed:
                    body["typed"] = True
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
            quick = reply.get("hands")
            self.show(clip(reply.get("show", ""), 150))
            result: dict = {"status": "opened"}
            if reply.get("launch"):
                why = self.open(reply["launch"], reply.get("search", ""))
                if why:
                    result = {"status": "handed_back", "why": why}
            elif press:
                why = self.press_it(press, mine)
                result = {"status": "handed_back", "why": why} if why else {"status": "done"}
            elif quick:
                try:
                    result = Hands(self, quick, mine).run()
                except Stopped:
                    if self.over(mine):
                        return None
                    result = {"status": "handed_back", "why": SAID, "hands_job": quick["job"]}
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
            if self.in_password_box(look):
                return TYPE_IT
            return self.did(self.app.ask("keys", text="enter"))
        x, y, wanted = press.get("x", 0), press.get("y", 0), press.get("label", "")
        if press.get("touch"):
            if not self.touched or self.touched[0] != self.where(look) or time.monotonic() - self.touched[1] > 180:
                return "the page is another one now, so nothing was pressed"
        else:
            items = phone_steps.read_screen(look["xml"] or "", most=2000)[0]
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
        self.chosen = False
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
                if self.is_direct(step) and not self.erases_by_button(step):
                    made = self.direct(step, job, did, mine)
                    if made is not None:
                        return result(made.pop("status"), made.pop("why"), **made)
                    done.append(step)
                    continue
                batch = []
                for one in steps[len(done):]:
                    if batch and self.is_direct(one):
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
        return any(p.match(step) for p in (TOUCH, HOLD, DRAG, GO, KEYS, BACK, STROKES, ERASE))

    def erases_by_button(self, step: str) -> bool:
        """A Delete key asked for with nothing chosen means the button of that name, where the screen has one."""
        if not ERASE.match(step):
            return False
        items = phone_steps.read_screen(self.look()["xml"] or "")[0]
        if self.chosen and any(i.get("field") and focused(i) for i in items):
            return False
        return any(not i.get("field") and fold(i["name"]) in ("delete", "\u232b") for i in items)

    def direct(self, step: str, job: dict, did: list, mine: int) -> dict | None:
        """A place in the picture, an address or a shortcut. None when it is done, else why not."""
        def back(why: str, status: str = "handed_back", **more) -> dict:
            return {"status": status, "why": why, **more}

        go, keys, hold, drag, touch = GO.match(step), KEYS.match(step), HOLD.match(step), DRAG.match(step), TOUCH.match(step)
        what = (hold.group(3) if hold else drag.group(5) if drag else touch.group(3) if touch else "").strip()
        if keys and KEYS_ASKED.search(re.sub(r"\s", "", keys.group(1))):
            return back("these keys may send, delete or sign out: press the button for it instead")
        if (drag or touch) and phone_steps.final_step(what) and (drag or not HARMLESS.search(what)):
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
        chosen, self.chosen = self.chosen, False
        if ERASE.match(step):
            if not chosen or not any(i.get("field") and focused(i) for i in phone_steps.read_screen(self.look()["xml"] or "")[0]):
                return back("nothing is chosen in a text box: choose all of it first, or press the button for it")
            made, line = self.app.ask("keys", text="delete"), "delete the chosen text"
        elif strokes:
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
        self.chosen = bool(keys and SELECT_ALL.match(re.sub(r"\s", "", keys.group(1))))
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
            chosen, self.chosen = self.chosen, False
            if kind == "type" and chosen and focused(item):
                made = self.app.ask("type", text=text, replace=True)  # a click would undo the choice
            elif kind in ("back", "enter", "escape"):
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
                    chat, tall = last["bundle"] in CHAT or bool(CHAT_SITES.match(last["page"])), item["box"][3] - item["box"][1] > 60
                    old = item.get("holds") or ""
                    # On a line of its own, as the phone does it (a line end reads as a space); in a chat a line end may send.
                    own = tall and not chat and phone_steps.UNSEEN.sub("", old).strip() and not old[-1].isspace()  # invisible marks show nothing
                    made = self.app.ask("type", text="\n" + text if own else text, replace=not ("\n" in text or tall or chat))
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
            self.lacks = [] if message.get("hold") else ["hold"]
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
            # Typed words are meant for it: they are never dropped as talk in the room.
            self.hear(text=message.get("text", ""), typed=True)
        elif kind == "heard":
            print("live mode: microphone", {k: message.get(k) for k in ("seconds", "peak", "room")}, file=sys.stderr, flush=True)
        elif kind == "mic_lost":
            self.end("The microphone went away, so live mode is off.")
        elif kind == "stop":
            self.on = False
            self.round += 1
            return False
        return True

# --- Quick hands: a program on the server, the screen and the presses here ----------------


class Halt(Exception):
    """This side ends the job: something is in front that may be neither read nor pressed."""


class Refused(Exception):
    """A press the wall does not let through."""

    def __init__(self, kind: str, button: str, **more):
        super().__init__(kind)
        self.data = {"kind": kind, "button": button, **more}


class Moved(Exception):
    """Something the server has not judged lies there now."""


def typed(text: str) -> str:
    """Text as it is typed: line ends alike, and no other control character (the tab stays)."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return "".join(c for c in text if c in "\n\t" or unicodedata.category(c) != "Cc" and c not in "\u2028\u2029")


def fold(name: str) -> str:
    return " ".join(str(name).lower().split())


def focused(item: dict) -> bool:
    if item.get("field"):
        return bool(item.get("focused"))
    states = re.search(r'(?:"|\]) \(([a-z, ]+)\)$', item.get("line", ""))
    return bool(states) and "focused" in states.group(1).split(", ")


def name_of(item: dict) -> str:
    """Its label alone: what a field, list or slider holds is its value, and changes."""
    text, described, hint = (" ".join(str(part).split()) for part in item["said"])
    if item.get("field"):
        return (described or hint)[:200]
    if item["role"] in ("Select", "Slider"):
        return text[:200]
    return item["name"]


def commits(item: dict) -> bool:
    """A press on it may be final. A text field only takes the cursor."""
    if item.get("field"):
        return False
    # A name too long to be judged whole may say anything further on.
    return len(whole_name(item)) > MOST_WHOLE or any(phone_steps.final_word(t) for t in (item.get("raw", ""), whole_name(item), item["name"]))


def whole_name(item: dict) -> str:
    """The name as name_of gives it, uncut."""
    text, described, hint = (" ".join(str(part).split()) for part in item["said"])
    if item.get("field"):
        return described or hint
    if item["role"] in ("Select", "Slider"):
        return text
    return item.get("raw") or item["name"]


def final_words(item: dict) -> set:
    """The words in its name that say a press may be final, in every reading of the name."""
    name = whole_name(item)[:MOST_WHOLE]
    return {found.lower() for text in (name, phone_steps.plain(name), name_of(item))
            for form in (text, phone_steps.apart(text)) for found in phone_steps.FINAL_HANDS.findall(form)}


def judged_name(item: dict) -> str:
    """The name as the server knows it."""
    return fold(name_of(item)[:200])


def holds(item: dict, x: float, y: float) -> bool:
    x1, y1, x2, y2 = item["box"]
    return x1 <= x <= x2 and y1 <= y <= y2


def size(item: dict) -> int:
    x1, y1, x2, y2 = item["box"]
    return (x2 - x1) * (y2 - y1)


def under(items: list, x: float, y: float) -> list:
    """What a press at this place may reach: every item there but those the smallest one is inside of, along the page's tree."""
    here = sorted((i for i in items if holds(i, x, y)), key=size)
    if not here:
        return []
    least = size(here[0])
    by_id = {i["id"]: i for i in items}
    around = set()
    for item in here:
        if size(item) != least:
            continue
        named, up = bool(name_of(item)), item.get("up")
        while up in by_id and up not in around:
            if not named and name_of(by_id[up]):
                named = True  # a thing without a name goes by the nearest named one around it
            else:
                around.add(up)
            up = by_id[up].get("up")
    def inside(item: dict, outer: str) -> bool:
        up, seen = item.get("up"), set()
        while up in by_id and up not in seen:
            if up == outer:
                return True
            seen.add(up)
            up = by_id[up].get("up")
        return False

    def says_more(outer: dict) -> bool:
        """A final word of its own, which nothing usable inside it says: then a press within it may be that."""
        return bool(final_words(outer) - set().union(set(), *(final_words(i) for i in items if inside(i, outer["id"]))))

    # A bigger thing that merely lies over it, a sheet or a banner, stays: the press may reach that instead.
    return [i for i in here if size(i) == least or i["id"] not in around or says_more(i)]


def app_of(look: dict, browsers) -> str:
    """Where a yes is valid: a web page's host with its port in a browser, else the app as it is named to the server."""
    page = urllib.parse.urlsplit(look.get("page", ""))
    if look.get("bundle") in browsers and page.scheme in ("http", "https") and page.netloc:
        host = page.netloc.rsplit("@", 1)[-1].lower()
        return host[4:] if host.startswith("www.") else host
    return look.get("app", "")


class Hands:
    """One job of the channel: posts, does one operation at a time, and lets nothing final through without its yes."""

    def __init__(self, live: Live, quick: dict, mine: int):
        self.live, self.mine = live, mine
        self.job = quick["job"]
        self.silence = quick.get("silence_s", 15)
        self.stream = live.server.stream()
        self.app_name, self.approved = "", []
        self.nameless = False  # the server of this job sends "" among the names
        self.free: list = []  # cleared for the operation in hand, and no longer
        self.held: list = []  # keys and buttons that are down
        self.pressed: set = set()  # what the mouse button that is down was let through on
        self.pointer: tuple | None = None
        self.kept: tuple | None = None
        self.fits: dict = {}  # (longest asked, png) -> the longest that fitted

    # --- The loop ---

    def run(self) -> dict:
        answer = None
        try:
            while True:
                self.wanted()
                self.live.useful_at = time.monotonic()
                try:
                    message = self.post({"answer": answer} if answer else {})
                except (OSError, ValueError, http.client.HTTPException) as exc:
                    print("live mode: hands", type(exc).__name__, exc, file=sys.stderr, flush=True)
                    return self.back("the link to the assistant was lost")
                answer = None
                if not isinstance(message, dict):
                    message = {}
                if "start" in message:
                    self.start(message["start"])
                elif "op" in message:
                    answer = self.operate(message["op"])
                elif message.get("wait") is True:
                    self.live.show(message.get("show", ""))
                elif "end" in message:
                    return self.ended(message["end"])
                else:
                    return self.back("the assistant did not go on")
        except Halt as exc:
            self.halt(str(exc))
            return self.back(str(exc))
        finally:
            self.release()
            close = getattr(self.stream, "close", None)
            if close:
                close()

    def ended(self, end: dict) -> dict:
        """What the server says it ends with. A button to ask about is named as press_it will look for it."""
        out = self.back(end.get("why", ""), end.get("status", "handed_back"))
        out.update({k: end[k] for k in ("button", "x", "y", "key") if k in end})
        if out["status"] != "needs_you" or "x" not in out or "y" not in out:
            return out
        here = under(self.reading(fresh=True)["items"], out["x"], out["y"])
        if not here:
            return self.back("the button moved while it was being looked at")
        wanted = fold(out.get("button", ""))
        out["button"] = self.live.label(next((i for i in here if fold(name_of(i)) == wanted), here[0]))
        return out

    def back(self, why: str, status: str = "handed_back") -> dict:
        return {"status": status, "why": why, "hands_job": self.job}

    def post(self, body: dict) -> dict:
        full = {"session": self.live.session, "device": "mac", "full": self.live.full, "job": self.job, **body}
        return self.stream.post("hands", full, self.silence)

    def halt(self, why: str) -> None:
        self.release()
        try:
            self.post({"halt": why})
        except (OSError, ValueError, http.client.HTTPException):
            pass  # the server ends the job when it hears nothing

    def wanted(self) -> None:
        """Live mode still on, the same request, and nothing said about it."""
        try:
            self.live.guard(self.mine)
        except Stopped:
            self.halt("live mode was stopped" if self.live.over(self.mine) else SAID)
            raise

    def release(self) -> None:
        for what in list(self.held):
            self.live.app.ask("hold", what=what, down=False)
        self.held = []
        self.pressed = set()

    def start(self, start: dict) -> None:
        self.app_name = start.get("app", "")
        # A server that sends "" among the names says so.
        self.nameless = start.get("nameless") is True
        self.approved = []
        for entry in start.get("approved", []):
            if "key" in entry:
                self.approved.append({"in": fold(entry.get("in", "")), "left": int(entry.get("times", 1))})
            else:
                self.approved.append({"labels": {fold(v) for v in entry.get("labels", [])}, "left": int(entry.get("times", 1))})
        self.live.show(start.get("show", ""))

    def operate(self, op: dict) -> dict:
        at = time.monotonic()
        made: dict = {"id": op.get("id")}
        try:
            self.free = list(op.get("free") or [])
            run = getattr(self, "op_" + str(op.get("name", "")), None)
            self.wanted()
            if run is None:
                raise phone_steps.Covered("no such operation")
            data = run(op.get("args") or {})
            made.update(ok=True, data=data)
        except Refused as exc:
            made.update(ok=False, refused=exc.data)
        except Moved as exc:
            made.update(ok=False, moved=True, why=str(exc))
        except phone_steps.Covered as exc:
            made.update(ok=False, why=str(exc))
        except (KeyError, TypeError, ValueError) as exc:
            print("live mode: hands op", type(exc).__name__, exc, file=sys.stderr, flush=True)
            made.update(ok=False, why="it did not work")
        self.free = []
        made["ms"] = int((time.monotonic() - at) * 1000)
        return made

    # --- Seeing ---

    def reading(self, fresh: bool = False) -> dict:
        """The window, every item on it, and its outline. Ends the job when it may not be read."""
        if not fresh and self.kept and time.monotonic() - self.kept[0] <= WALL_AGE:
            return self.kept[1]
        at = time.monotonic()
        look = self.live.look()
        if look["hidden"] == "private":
            raise Halt("a private app is in front")
        # Only here, with full access, is a page with a password box read: never what the box holds, and no picture.
        if look["hidden"] and not self.live.full:
            raise Halt("a password box is on the screen")
        if look["xml"] is None:
            raise Halt("the screen cannot be read")
        try:
            tree = ET.fromstring(look["xml"].strip())
        except ET.ParseError:
            raise Halt("the screen cannot be read")
        items, outline, _ = phone_steps.read_screen(look["xml"], most=2000, whole=True)
        focus = look.get("focus") or {}
        seen = {"look": look, "items": items, "outline": outline, "app": app_of(look, self.live.browsers),
                "full": len(items) >= 2000 or look.get("nodes", 0) >= MOST_PARTS, "secret": bool(focus.get("secret")),
                # A field may say which button Enter in it presses.
                "sends": {tuple(int(v) for v in re.findall(r"-?\d+", node.get("bounds", ""))): node.get("sends")
                          for node in tree.iter("node") if node.get("sends") is not None},
                # What has the keys, only when it is not one of the items.
                "focus": None if focus.get("secret") or not focus or any(focused(i) for i in items) else
                         {"role": phone_steps.ROLES.get(str(focus.get("role", "")), str(focus.get("role", ""))),
                          "name": " ".join(str(focus.get("name", "")).split())}}
        self.kept = (at, seen)
        return seen

    def op_elements(self, args: dict) -> dict:
        seen = self.reading(fresh=True)
        look, items = seen["look"], []
        listed = {one["id"] for one in seen["items"][:HANDS_ITEMS]}
        for one in seen["items"][:HANDS_ITEMS]:
            x1, y1, x2, y2 = one["box"]
            item = {"id": one["id"], "role": one["role"], "name": name_of(one)[:200], "x": one["x"], "y": one["y"], "w": x2 - x1, "h": y2 - y1}
            if one.get("field"):
                if not one.get("password"):
                    item["value"] = one["holds"]
            elif one["role"] in ("Select", "Slider"):
                item["value"] = one["said"][1]
            full = whole_name(one)
            if len(full) > 200:
                item["whole"] = full[:MOST_WHOLE]
            if len(full) > MOST_WHOLE:
                item["endless"] = True
            if one.get("field") and one["box"] in seen["sends"]:
                item["sends"] = " ".join(seen["sends"][one["box"]].split())[:200]
            if "on" in one:
                item["on"] = one["on"]
            if one.get("up") in listed:
                item["up"] = one["up"]
            for flag, there in (("disabled", one.get("disabled")), ("focused", focused(one)), ("secure", one.get("password")), ("final", commits(one))):
                if there:
                    item[flag] = True
            items.append(item)
        outline = seen["outline"]
        if len(outline) > HANDS_OUTLINE:
            # Too much for whole texts: each keeps its start, so that no line the server judges by is lost behind them.
            outline = "\n".join(re.sub(r'^([^"]*")(.*)("[^"]*)$', lambda m: m[1] + m[2][:200] + m[3], line) for line in outline.split("\n"))
        if len(outline) > HANDS_OUTLINE:
            tail = "\n(more: scroll or seek)"
            cut = outline.rfind("\n", 0, HANDS_OUTLINE - len(tail) + 1)
            outline = outline[:cut if cut > 0 else HANDS_OUTLINE - len(tail)] + tail
        more = {}
        if seen["full"] or len(seen["items"]) > HANDS_ITEMS:
            more["full"] = True
        if seen["focus"]:
            more["focus"] = {**seen["focus"], "name": seen["focus"]["name"][:200]}
        return {"app": seen["app"], **({"title": look["title"]} if look["title"] else {}), "w": look["width"], "h": look["height"], "items": items, "outline": outline, **more}

    def may_picture(self) -> tuple:
        """The screen's size, when a picture of it may be taken."""
        # A short look, where the app has one, is enough to say there is no password box. It counts covered ones too,
        # so one it does see is judged by the whole reading, which also judges a screen the short look could not read.
        if self.live.peeks:
            seen = self.live.app.ask("peek")
            if seen.get("ok") and "bundle" in seen:
                if seen["bundle"] in PRIVATE:
                    raise Halt("a private app is in front")
                if not seen.get("password"):
                    return seen["width"], seen["height"]
            elif str(seen.get("why", "")).startswith("unknown"):
                self.live.peeks = False
        look = self.reading(fresh=True)["look"]
        if look["boxed"]:
            raise phone_steps.Covered("no picture: a password box is on the page")
        return look["width"], look["height"]

    def op_picture(self, args: dict) -> dict:
        width, height = self.may_picture()
        asked, png = int(args.get("longest", 1280)), args.get("png") is True
        longest = self.fits.get((asked, png), asked)  # a size found too big is not tried again in this job
        for _ in range(4):
            at = time.monotonic()
            shot = self.live.app.ask("picture", longest=longest, png=png)
            if not shot.get("ok"):
                raise phone_steps.Covered(shot.get("why", "no picture could be taken"))
            if len(shot["data"]) <= PICTURE_MOST:
                self.fits[(asked, png)] = longest
                if self.live.peeks:
                    self.may_picture()  # and not for a box that came up while it was taken
                # An app that does not say the age took it somewhere between the question and now.
                age = shot["age_ms"] if "age_ms" in shot else int((time.monotonic() - at) * 1000)
                return {"data": shot["data"], "type": "png" if png else "jpeg", "width": shot["width"], "height": shot["height"],
                        "left": 0, "top": 0, "w": width, "h": height, "age_ms": age}
            longest = round(longest * 0.7)
        raise phone_steps.Covered("the picture is too big to send")

    # --- The wall ---

    def readable(self) -> dict:
        """A reading of now, fit to judge a press on."""
        seen, until = self.reading(fresh=True), time.monotonic() + EMPTY_WAIT
        # A page is empty for a moment right after a press that changes it, and so is an app's window.
        while not seen["items"] and not seen["outline"].strip():
            if time.monotonic() >= until:
                raise phone_steps.Covered("the screen cannot be read, so nothing was pressed")
            time.sleep(0.1)
            seen = self.reading(fresh=True)
        return seen

    def freed(self, app: str, **wanted) -> bool:
        key = "key" in wanted
        return any(e.get("app") == app and (("key" in e and fold(e.get("in", "")) == wanted["in_"]) if key else ("label" in e and fold(e["label"]) == wanted["label"]))
                   for e in self.free)

    def lying(self, seen: dict, names: list | None, *spots, bare: list | None = None) -> list:
        """What lies at these places. Every named item there must be one the server has judged."""
        if seen["full"]:
            raise phone_steps.Covered(TOO_MUCH)
        here: list = []
        judged = {fold(n) for n in names or ()}
        for n, (x, y) in enumerate(spots):
            at = under(seen["items"], x, y)
            here += [i for i in at if i not in here]
            let = bare[n] is True if bare else "" in judged  # a drag says it for each end
            top = [i for i in at if size(i) == size(at[0])]
            if top and not any(name_of(i) for i in top):
                # From a server that sends "": nothing nameless was let through here, so this came after the last reading.
                # From one that does not: a name was cleared here and what lies on top now is something else.
                if names is not None and not let if self.nameless else judged - {""} and "" not in judged:
                    raise Moved("something without a name is there now")
        self.known(names, here)
        return here

    def to_be_seen(self, args: dict, here: list, *spots) -> list:
        """What the page shows at the very spot, where that says more than what was named or freed: judged like an item."""
        cleared = {fold(n) for n in args.get("names") or () if fold(n)} | {fold(e["label"]) for e in self.free if "label" in e}
        cleared |= {fold(whole_name(i)) for i in here if judged_name(i) in cleared}
        more = []
        for x, y in spots:
            if not self.live.sees:
                break
            got = self.live.app.ask("spot", x=x, y=y)
            if not got.get("ok"):
                if not str(got.get("why", "")).startswith("unknown"):
                    raise phone_steps.Covered(got.get("why", "it did not work"))
                self.live.sees = False  # an app that cannot say
                break
            words = " ".join(str(got.get("words", "")).split())
            if phone_steps.final_word(words) and not any(fold(words) in name for name in cleared):
                more.append({"name": words[:200], "raw": words, "said": [words, "", ""], "role": "Button", "field": False, "x": x, "y": y})
        return more

    @staticmethod
    def known(names: list | None, items: list) -> None:
        judged = {fold(n) for n in names or ()}
        for one in items:
            if judged_name(one) and judged_name(one) not in judged:
                raise Moved(f'"{name_of(one)[:80]}" is there now')

    def entry(self, app: str, match, button: str, **more) -> dict | None:
        """The yes that covers it, not yet used up; refused when there is none."""
        mine = [e for e in self.approved if match(e)] if app == self.app_name else []
        for one in mine:
            if one["left"] > 0:
                return one
        raise Refused("spent" if mine else "final", button, **more)

    def allow(self, app: str, items: list, without: set | frozenset = frozenset()) -> bool:
        """May these be pressed? Takes one from each yes that is needed, before the press. True when a yes was used."""
        for one in items:
            if one.get("disabled"):
                raise phone_steps.Covered(f"{name_of(one) or 'it'} is disabled")
        taken, seen = [], set()
        for one in items:
            label = judged_name(one)
            if not commits(one) or label in seen or label in without or self.freed(app, label=label):
                continue
            seen.add(label)
            taken.append(self.entry(app, lambda e: label in e.get("labels", ()), name_of(one), **{k: one[k] for k in ("x", "y") if k in one}))
        for entry in taken:
            entry["left"] -= 1
        return bool(taken)

    def allow_enter(self, app: str, field: str) -> bool:
        name = fold(field)
        if self.freed(app, key="enter", in_=name):
            return False
        entry = self.entry(app, lambda e: e.get("in") == name, f'Enter in "{field}"' if field else "Enter", key="enter")
        entry["left"] -= 1
        return True

    def ask_app(self, op: str, **more) -> None:
        self.kept = None  # what was read before is not what is there after
        made = self.live.app.ask(op, **more)
        if not made.get("ok"):
            raise phone_steps.Covered(made.get("why", "it did not work"))

    # --- Doing ---

    def at_place(self, args: dict) -> tuple:
        """The reading and what is under the place; the label asked for must still be there."""
        x, y, label = args["x"], args["y"], args.get("label")
        seen = self.readable()
        if label and not any(judged_name(i) == fold(label[:200]) for i in seen["items"] if holds(i, x, y)):
            raise phone_steps.Covered(f"{label} is no longer there")
        return seen, self.lying(seen, args.get("names"), (x, y))

    def op_press(self, args: dict) -> dict:
        x, y, label = args["x"], args["y"], args.get("label")
        seen, here = self.at_place(args)
        here += self.to_be_seen(args, here, (x, y))
        if args.get("times", 1) > 1 and any(commits(i) and not self.freed(seen["app"], label=judged_name(i)) for i in here):
            raise phone_steps.Covered(ONCE)  # one yes is one press
        spent = self.allow(seen["app"], here)
        self.pointer = (x, y)
        self.ask_app("click", x=x, y=y, right=bool(args.get("long")), times=args.get("times", 1))
        name = label or next((name_of(i) for i in here if name_of(i)), "")
        return {"label": name, **({"spent": True} if spent else {})}

    def op_type(self, args: dict) -> dict:
        text, replace, at = typed(str(args["text"])), args.get("replace") is not False, "x" in args
        if at:
            seen, here = self.at_place(args)
        else:
            seen = self.readable()
            here = [i for i in seen["items"] if focused(i)]
        field = next((i for i in here if i.get("field")), None)
        if field is None:
            raise phone_steps.Covered("that is no text field")
        if any(i.get("password") for i in here):
            raise phone_steps.Covered(TYPE_IT)
        if "\n" in text and not self.freed(seen["app"], key="enter", in_=judged_name(field)):
            raise phone_steps.Covered(LINE_END)
        spent = False
        if at:
            spent = self.allow(seen["app"], here + self.to_be_seen(args, here, (args["x"], args["y"])))  # the click that puts the cursor there is a press
            self.pointer = (args["x"], args["y"])
            self.ask_app("click", x=args["x"], y=args["y"], right=False, times=1)
            time.sleep(0.05)
            self.wanted()
        self.ask_app("type", text=text, replace=replace)
        after = self.reading(fresh=True)["items"]
        spot = (args["x"], args["y"]) if at else (field["x"], field["y"])
        now = next((i for i in under(after, *spot) if i.get("field")), None)
        return {"value": now.get("holds") if now else None, **({"spent": True} if spent else {})}

    def key_wall(self, combo: str, args: dict) -> tuple:
        """The app's words for this key, and whether a yes was used on it. Refuses what may send or delete."""
        found = COMBO.fullmatch(combo)
        mods = [m for m in found.group(1).split("+") if m] if found else []
        key = found.group(2) if found else ""
        # One closed list: a named key, or one character that is seen. A sign for Enter or Space would pass as any letter.
        if not found or key not in NAMED_KEYS and not (len(key) == 1 and key.isprintable() and not key.isspace()):
            raise phone_steps.Covered("no such key: " + combo)
        mods += [m for m in MODIFIERS if m in self.held and m not in mods]
        words = "+".join(mods + ["delete" if key == "backspace" else key])
        # A terminal takes ctrl+m and ctrl+j as Enter.
        if "ctrl" in mods and key.lower() in ("m", "j"):
            key, mods = "enter", [m for m in mods if m != "ctrl"]
        chord = [m for m in mods if m != "shift"]
        bare, free, on, unfocused = not chord, args.get("free"), args.get("on"), args.get("unfocused")
        if free == "nav" and bare and key in ONLY_MOVE:
            return words, False  # it only moves: nothing is read for it
        if free == "text":
            if not (bare and key != "enter" or chord in (["cmd"], ["ctrl"]) and key.lower() in ("a", "c", "x", "v", "z")):
                raise phone_steps.Covered(UNSAID)
            self.typing_in()
            return words, False
        if free or not (on or unfocused):
            raise phone_steps.Covered(UNSAID)
        seen = self.readable()
        look, app = seen["look"], seen["app"]
        if seen["secret"] or self.live.in_password_box(look):
            raise phone_steps.Covered(TYPE_IT)
        has = next((i for i in seen["items"] if focused(i)), None)
        if has is None and seen["focus"]:
            name, role = seen["focus"]["name"], seen["focus"]["role"]
            has = {"name": name, "raw": name, "said": [name, name, ""], "role": role, "field": role == "TextInput"}
        # The server said what it saw having the keys: it must still be so.
        if on and (has is None or (has["role"], judged_name(has)) != (on.get("role"), fold(str(on.get("name", ""))[:200]))):
            raise Moved(MOVED_KEYS)
        if unfocused and has is not None:
            raise Moved(MOVED_KEYS)
        field = has if has and has.get("field") else None
        control = has if has and not field else None
        if control is not None:
            pushes = key in ("enter", "space") and control["role"] != "Slider"
            if pushes or control["role"] in KEYED and (key in ON_KEYED or len(key) == 1):
                if seen["full"]:
                    raise phone_steps.Covered(TOO_MUCH)
                if pushes:
                    self.known(args.get("names"), [control])
                if bare:
                    return words, self.allow(app, [control])
        if key == "enter" and bare and field is not None:
            return words, self.allow_enter(app, name_of(field))
        # There a single key or a shortcut can send or delete. Elsewhere the server has judged it, or counted the yes for it.
        if field is None and (len(key) == 1 or chord or key in ("delete", "backspace")) and (look["bundle"] in CHAT or CHAT_SITES.match(look["page"])):
            raise phone_steps.Covered("keys without a text box are not typed here: type in the box instead")
        return words, False

    def typing_in(self) -> None:
        """An editable field has the keys, or nothing goes. An app that can say so at once is not asked for the whole screen."""
        if self.live.aims:
            got = self.live.app.ask("typing")
            if got.get("ok") and "field" in got:
                if got.get("secret"):
                    raise phone_steps.Covered(TYPE_IT)
                if not got["field"]:
                    raise Moved(MOVED_KEYS)
                return
            if str(got.get("why", "")).startswith("unknown"):
                self.live.aims = False
        seen = self.readable()
        if seen["secret"] or self.live.in_password_box(seen["look"]):
            raise phone_steps.Covered(TYPE_IT)
        has = next((i for i in seen["items"] if focused(i)), None)
        if not (has.get("field") if has else (seen["focus"] or {}).get("role") == "TextInput"):
            raise Moved(MOVED_KEYS)

    def op_key(self, args: dict) -> dict:
        words, spent = self.key_wall(str(args["keys"]), args)
        self.ask_app("keys", text=words)
        return {"spent": True} if spent else {}

    def op_drag(self, args: dict) -> dict:
        x1, y1, x2, y2 = args["x1"], args["y1"], args["x2"], args["y2"]
        seen = self.readable()
        here = self.lying(seen, args.get("names"), (x1, y1), (x2, y2), bare=args.get("bare"))
        spent = self.allow(seen["app"], here + self.to_be_seen(args, here, (x1, y1), (x2, y2)))
        self.pointer = (x2, y2)
        self.ask_app("drag", x1=x1, y1=y1, x2=x2, y2=y2)
        return {"spent": True} if spent else {}

    def op_scroll(self, args: dict) -> dict:
        look = self.reading()["look"]
        self.ask_app("scroll", x=args.get("x", look["width"] / 2), y=args.get("y", look["height"] / 2), dy=-round(args["dy"]), dx=0)
        return {}

    def op_hold(self, args: dict) -> dict:
        if "hold" in self.live.lacks:
            raise phone_steps.Covered("this app cannot keep a key down")
        what, down = str(args["what"]), args.get("down")
        if down is None and what != "mouse":
            raise phone_steps.Covered("a key is either down or up")
        place = {k: args[k] for k in ("x", "y") if k in args}
        spent = False
        if what == "mouse":
            spot = (place["x"], place["y"]) if len(place) == 2 else self.pointer
            holding = "mouse" in self.held
            # A press where it goes down; while it is down, moving onto a button and letting go there are presses too.
            if down is True or (holding and len(place) == 2):
                if spot is None:
                    raise phone_steps.Covered("there is no place to press")
                seen = self.readable()
                here = self.lying(seen, args.get("names"), spot)
                here += self.to_be_seen(args, here, spot)
                if down is True:
                    self.pressed = set()  # each time the button goes down is a press of its own
                spent = self.allow(seen["app"], here, self.pressed)
                self.pressed |= {judged_name(i) for i in here}
            self.pointer = spot
        elif down is True and what not in MODIFIERS:
            spent = self.key_wall(what, args)[1]
        self.ask_app("hold", what=what, **({} if down is None else {"down": down}), **place)
        if down is True and what not in self.held:
            self.held.append(what)
        elif down is False:
            if what in self.held:
                self.held.remove(what)
            if what == "mouse":
                self.pressed = set()
        return {"spent": True} if spent else {}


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
