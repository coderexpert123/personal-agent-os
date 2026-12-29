#!/usr/bin/env python3
"""Whole-computer live screen: a VNC (RFB 3.8) server into a task's live view.

The sibling of screencast_bridge.mjs (same frame, input and delete endpoints),
but the source is a whole computer, not one Chrome tab.

  machine_screen_bridge.py --task <vi-id> --machine <name> [--also-task <vi-id>]...
      [--minutes 30] [--fps 4] [--quality 60] [--max-width 2880] [--view-only] [--check]
  machine_screen_bridge.py --list

Machines are named in $PA_HOME/machine-screens.json (default ~/.pa). Each has
either a "transport" (an argv whose stdin/stdout is the TCP stream: the login
guard, which decides whether this run may reach that machine) or a loopback
"host" + "port". Optional "before"/"after" argvs wrap the run.

Exit codes: 0 time limit or signal, 1 error, 2 bad configuration or arguments,
3 the transport refused, 4 no picture, 5 frames could not be posted.
A screen that is only black is not a picture until a real one has come: the
display is off, or that computer does not allow screen sharing to see it.
Frames stay in memory. Typed text, clipboard text, keys and coordinates are never logged.

PA_TEST_MODE=1 only: PA_TEST_VAULT replaces the vault script, PA_TEST_PBCOPY the
pbcopy command, PA_TEST_FIRST_PICTURE_S shortens the 25 s wait for a picture (and the stall limit)
and PA_TEST_GONE_S the 90 s wait for an inbox that does not answer.
"""
import argparse
import collections
import contextlib
import hashlib
import http.client
import io
import ipaddress
import json
import os
import queue
import re
import secrets
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import warnings
import zlib
from pathlib import Path

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from PIL import Image

with warnings.catch_warnings():
    warnings.simplefilter("ignore")
    try:
        from cryptography.hazmat.decrepit.ciphers.algorithms import TripleDES
    except ImportError:
        TripleDES = algorithms.TripleDES

# Text twin of MEMBER_BRIDGE_REFUSAL in screencast_bridge.mjs.
MEMBER_BRIDGE_REFUSAL = "That isn't available from this account."
USE = """\
Use it when the computer itself is stuck or the operator asks to see it; --list shows the names.
Start it only in a turn the operator typed or spoke; if they did not name that computer, ask first.
A refusal is final: never go around it.
The picture is in the task's live view; fullscreen allows taps and typing.
A computer with several displays opens on the first one; the operator switches with the Screen buttons in the live view.
Two fingers scroll, hold is a right click, and the row of keys under the picture has Cmd/Ctrl and the rest.
The phone's clipboard can be sent: the text lands at the cursor.
Stop it (SIGTERM) when they are done."""
REPO = Path(__file__).resolve().parents[3]
VAULT = REPO / "pa" / "scripts" / "credential_vault.py"

FIRST_PICTURE_S = 25  # also how long a message may stop halfway
KEEPALIVE_S = 7  # the contract says at least every 8 s
GONE_S = 90  # an inbox that restarts answers again within this
BLACK_REFRESH_S = 3
HOOK_LIMIT_S, HOOK_GRACE_S = 60, 15  # a before/after command; a "before" once a signal came
MAX_FRAME_BYTES = 512 * 1024
MAX_PIXELS = 64_000_000  # a server names its own sizes; 8K is 33 million
MAX_KEY_BYTES = 1024  # pow() on a larger one would block even the signal handlers
RECONNECT_TRIES, RECONNECT_GAP_S = 3, 2

ENCODINGS = (1, 6, 0, -223, -224, 1101)  # CopyRect, Zlib, Raw, DesktopSize, LastRect, Apple's display list

LEFT, RIGHT = 1, 4
WHEEL_UP, WHEEL_DOWN, WHEEL_LEFT, WHEEL_RIGHT = 8, 16, 32, 64
NAMED_KEYS = {
    "Enter": 0xFF0D, "Tab": 0xFF09, "Backspace": 0xFF08, "Escape": 0xFF1B, "Delete": 0xFFFF,
    "Home": 0xFF50, "ArrowLeft": 0xFF51, "ArrowUp": 0xFF52, "ArrowRight": 0xFF53, "ArrowDown": 0xFF54,
    "PageUp": 0xFF55, "PageDown": 0xFF56, "End": 0xFF57, "Space": 0x20,
    **{"F%d" % n: 0xFFBD + n for n in range(1, 13)},
}
MODIFIERS = {"ctrl": 0xFFE3, "control": 0xFFE3, "alt": 0xFFE9, "option": 0xFFE9, "shift": 0xFFE1,
             "meta": 0xFFEB, "cmd": 0xFFEB, "command": 0xFFEB}
MAC_OPTION = 0xFFE7  # Apple's server reads Alt_L as Cmd; only Meta_L is Option there
MODIFIER_KEYS = ("Meta", "Alt", "Control", "Shift")  # these may also be pressed on their own
# One wheel click is one point on a Mac and about a notch of 100 pixels elsewhere.
WHEEL_STEP = {"mac": 1, "other": 100}
WHEEL_MOST = {"mac": 3000, "other": 20}  # clicks per axis and command
SCROLL_REST_S = 1  # after this long a part of a step is no longer the same gesture
PASTE_PAUSE_S = 0.2  # the other computer takes the cut text before the paste key


class Fail(Exception):
    """Ends the run; never retried."""

    def __init__(self, message, code=1):
        super().__init__(message)
        self.code = code


class Dropped(Exception):
    """The connection ended."""


def log(text):
    print("machine_screen_bridge: " + text, file=sys.stderr, flush=True)


# --- configuration -----------------------------------------------------------

def pa_home(env):
    return Path(env.get("PA_HOME") or Path.home() / ".pa")


def inbox_settings(env):
    """(port, token), resolved as screencast_bridge.mjs does: env, then config.yaml."""
    try:
        text = (pa_home(env) / "config.yaml").read_text(encoding="utf-8")
    except OSError:
        text = ""
    token = env.get("PA_SCREENCAST_INGEST_TOKEN")
    if token is None:
        found = re.search(r"^\s*screencast_ingest_token\s*:\s*(.+?)\s*$", text, re.M)
        if found:
            token = found.group(1)
            if len(token) >= 2 and token[0] in "\"'" and token.endswith(token[0]):
                token = token[1:-1]
    port = env.get("VOICE_INBOX_PORT")
    if port is None:
        inside = False
        for line in text.splitlines():
            if re.match(r"voice_inbox:\s*$", line):
                inside = True
            elif inside and re.match(r"\S", line):
                break
            elif inside:
                found = re.match(r"\s+port:\s*(\d+)\s*$", line)
                if found and int(found.group(1)) > 0:
                    port = found.group(1)
                    break
    try:
        port = int(port if port is not None else 8787)
    except ValueError:
        raise Fail("the voice inbox port is not a number")
    if not 1 <= port <= 65535:
        raise Fail("the voice inbox port is out of range")
    return port, token


def load_machines():
    path = pa_home(os.environ) / "machine-screens.json"
    try:
        machines = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise Fail("machine-screens.json is missing", 2)
    except (OSError, ValueError):
        raise Fail("machine-screens.json cannot be read as JSON", 2)
    if not isinstance(machines, dict) or not all(isinstance(m, dict) for m in machines.values()):
        raise Fail("machine-screens.json must map names to objects", 2)
    return machines


def check_machine(name, machine):
    def bad(why):
        raise Fail("machine %s: %s" % (name, why), 2)

    def text(key):
        return isinstance(machine.get(key), str) and machine[key] != ""

    def argv(key):
        value = machine.get(key)
        return isinstance(value, list) and value and all(isinstance(a, str) and a for a in value)

    for key in ("label", "vault_service"):
        if not text(key):
            bad(key + " is required")
    if machine.get("auth") not in ("vnc", "ard"):
        bad('auth must be "vnc" or "ard"')
    if machine["auth"] == "ard" and not text("user"):
        bad('auth "ard" needs a user')
    for key in ("transport", "before", "after"):
        if key in machine and not argv(key):
            bad(key + " must be a list of strings")
    if "asked_env" in machine and not text("asked_env"):
        bad("asked_env must be a variable name")
    direct = "host" in machine or "port" in machine
    if ("transport" in machine) == direct:
        bad("give exactly one of transport, or host and port")
    if direct:
        if not text("host") or type(machine.get("port")) is not int or not 1 <= machine["port"] <= 65535:
            bad("host and port are both required")
        try:
            loopback = ipaddress.ip_address(machine["host"]).is_loopback
        except ValueError:
            loopback = False
        if not loopback:
            bad("a host must be a loopback address; any other machine needs a transport guard")


def vault_password(service):
    script = VAULT
    if os.environ.get("PA_TEST_MODE") == "1" and os.environ.get("PA_TEST_VAULT"):
        script = os.environ["PA_TEST_VAULT"]
    try:
        done = subprocess.run([sys.executable, str(script), "get", "--service", service],
                              capture_output=True, text=True, timeout=60, cwd=REPO)
        password = json.loads(done.stdout)["password"]
    except Exception:  # the output may hold the password: say nothing about it
        password = None
    if not isinstance(password, str):
        raise Fail("vault lookup failed for %s" % service)
    return password


# --- the connection ----------------------------------------------------------

class Link:
    """A byte stream to the VNC server: a socket, or a transport's stdin/stdout."""

    def __init__(self, machine, task):
        self.write_lock = threading.Lock()
        self.proc = self.sock = None
        self.halfway, self.read_at = False, 0.0  # inside a server message; when bytes last came
        if "transport" not in machine:
            self.sock = socket.create_connection((machine["host"], machine["port"]), timeout=10)
            self.sock.settimeout(None)  # a still screen is silent for minutes
            return
        env = dict(os.environ)
        if "asked_env" in machine:
            env[machine["asked_env"]] = task
        try:
            self.proc = subprocess.Popen(machine["transport"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=subprocess.PIPE, env=env, bufsize=0,
                                         process_group=0)  # Ctrl-C must not cut it before the release
        except OSError as e:
            raise Fail("the transport cannot be started (%s)" % e.strerror)
        self.errors = collections.deque(maxlen=16)  # the last 64 KiB of its stderr
        self.drain = threading.Thread(target=self._drain, daemon=True)
        self.drain.start()

    def _drain(self):
        for chunk in iter(lambda: self.proc.stderr.read(4096), b""):
            self.errors.append(chunk)

    def refusal(self):
        """What a transport that ended before the greeting had to say."""
        try:
            self.proc.wait(5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self.drain.join(2)
        return b"".join(self.errors.copy()).decode("utf-8", "replace").strip()

    def chunk(self, limit):
        limit = min(limit, 1 << 20)
        try:
            data = self.sock.recv(limit) if self.sock else self.proc.stdout.read(limit)
        except (OSError, ValueError):
            data = b""
        if not data:
            raise Dropped()
        self.read_at = time.monotonic()
        return data

    def read(self, count):
        data = bytearray()
        while len(data) < count:
            data += self.chunk(count - len(data))
        return bytes(data)

    def skip(self, count):
        while count:
            count -= len(self.chunk(count))

    def number(self, fmt):
        return struct.unpack(">" + fmt, self.read(struct.calcsize(">" + fmt)))

    def write(self, data):
        with self.write_lock:
            try:
                if self.sock:
                    self.sock.sendall(data)
                    return
                view = memoryview(data)
                while view:
                    view = view[self.proc.stdin.write(view):]
            except (OSError, ValueError):
                raise Dropped()

    def _discard(self):
        try:
            while True:
                self.chunk(1 << 20)
        except Dropped:
            pass

    def close(self):
        # What is already written (a button release) must still arrive, and a server
        # busy sending a picture reads it only once that picture has been taken.
        patience = 3 if self.halfway else 1
        rest = threading.Thread(target=self._discard, daemon=True)
        rest.start()
        if self.sock:
            for how in (socket.SHUT_WR, socket.SHUT_RDWR):
                try:
                    self.sock.shutdown(how)
                except OSError:
                    pass
                rest.join(patience)
            self.sock.close()
            return
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        for stop in (None, signal.SIGTERM, signal.SIGKILL):
            try:
                if stop:
                    os.killpg(self.proc.pid, stop)
                self.proc.wait(0.5 if stop else patience)
                return
            except (subprocess.TimeoutExpired, OSError):
                pass


def reason(link):
    return link.read(min(link.number("I")[0], 4096)).decode("utf-8", "replace")


def sign_in(link, machine, password):
    """From the server greeting to ServerInit; returns the desktop size."""
    try:
        greeting = link.read(12)
    except Dropped:
        if link.proc:
            raise Fail(link.refusal() or "the transport ended before the server greeting", 3)
        raise
    if not greeting.startswith(b"RFB "):
        raise Fail("that is not a VNC server")
    link.write(b"RFB 003.008\n")
    count = link.number("B")[0]
    if not count:
        raise Fail("sign-in failed: " + reason(link))
    wanted = {"vnc": 2, "ard": 30}[machine["auth"]]
    if wanted not in link.read(count):
        raise Fail('the server does not offer "%s" sign-in' % machine["auth"])
    link.write(bytes([wanted]))
    if wanted == 2:
        challenge = link.read(16)
        key = bytes(int("{:08b}".format(b)[::-1], 2) for b in (password.encode() + bytes(8))[:8])
        encryptor = Cipher(TripleDES(key * 3), modes.ECB()).encryptor()
        link.write(encryptor.update(challenge) + encryptor.finalize())
    else:
        generator, size = link.number("HH")
        if not 0 < size <= MAX_KEY_BYTES:
            raise Fail("the server sent an unusable sign-in key")
        prime, theirs = (int.from_bytes(link.read(size), "big") for _ in range(2))
        if prime < 3:
            raise Fail("the server sent an unusable sign-in key")
        mine = secrets.randbits(size * 8 - 1)
        key = hashlib.md5(pow(theirs, mine, prime).to_bytes(size, "big")).digest()
        sealed = b"".join((v.encode()[:63] + b"\0" + secrets.token_bytes(64))[:64]
                          for v in (machine["user"], password))
        encryptor = Cipher(algorithms.AES(key), modes.ECB()).encryptor()
        link.write(encryptor.update(sealed) + encryptor.finalize()
                   + pow(generator, mine, prime).to_bytes(size, "big"))
    if link.number("I")[0]:
        try:
            why = ": " + reason(link)
        except Dropped:
            why = ""
        raise Fail("sign-in failed" + why)
    link.write(b"\x01")  # ClientInit, shared
    width, height = link.number("HH")
    link.read(16)
    reason(link)  # the desktop name
    return width, height


def new_screen(width, height):
    if not 0 < width * height <= MAX_PIXELS:
        raise Fail("the server gave an impossible desktop size")
    return Image.new("RGB", (width, height))


def encode(image, max_width, quality):
    """JPEG under the server's frame cap: lower the quality, then the size."""
    if image.width > max_width:
        image = image.resize((max_width, max(1, round(image.height * max_width / image.width))))
    while True:
        out = io.BytesIO()
        image.save(out, "JPEG", quality=quality)
        if out.tell() <= MAX_FRAME_BYTES:
            return out.getvalue(), image.size
        if quality > 30:
            quality -= 10
        else:
            image = image.resize((max(1, image.width * 4 // 5), max(1, image.height * 4 // 5)))


class Bridge:
    def __init__(self, args, machine, password, port, token):
        self.args, self.machine, self.password = args, machine, password
        self.kind = "mac" if machine["auth"] == "ard" else "other"
        self.base = "http://127.0.0.1:%s/api/v1/live/" % port  # --check never calls it
        self.token = token
        self.http = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # loopback only

        self.stop = threading.Event()
        self.code, self.error = 0, None
        self.interrupted = False  # set by a signal; a handler must not take an Event's lock
        self.link = None
        self.link_lock = threading.Lock()
        self.writer = None  # the link, once it is signed in and may carry input

        self.image_lock = threading.Lock()
        self.image = None
        self.version = 0
        self.has_picture = False
        self.changed = threading.Event()
        limit, gone = FIRST_PICTURE_S, GONE_S
        if os.environ.get("PA_TEST_MODE") == "1":
            limit = float(os.environ.get("PA_TEST_FIRST_PICTURE_S") or limit)
            gone = float(os.environ.get("PA_TEST_GONE_S") or gone)
        self.gone_limit = gone
        self.picture_limit = limit
        self.picture_due = time.monotonic() + limit
        self.seen = self.black = False  # a real picture ever came; only a black screen so far

        # One display at a time: 1..count is that one alone, 0 all of them together.
        self.display, self.shown = 1, None  # the wanted one; the one this connection was told
        self.displays = []  # ids, only when there are two or more
        self.generation, self.missing = 0, 0  # switches so far; pixels not yet sent of a new size
        self.waiting = False  # for the answer to a switch: pixels until then are the old display's

        self.mapping = None  # (jpeg width, jpeg height, desktop width, desktop height)
        self.post_lock = threading.Lock()
        self.commands = queue.Queue()
        self.input_lock = threading.Lock()
        self.pointer_at, self.buttons, self.held_keys = (0, 0), 0, []
        self.reported = False
        self.scroll_rest, self.scrolled_at = [0.0, 0.0], 0.0  # down and sideways, in desktop pixels

    def end(self, code, error=None):
        if not self.stop.is_set():
            self.code, self.error = code, error
            self.stop.set()

    def spawn(self, target, *args):
        def guarded():
            try:
                target(*args)
            except Fail as e:
                self.end(e.code, str(e))
            except Exception as e:  # a dead thread must end the run, not freeze the picture
                self.end(1, "%s failed (%s)" % (target.__name__.strip("_"), type(e).__name__))

        threading.Thread(target=guarded, daemon=True).start()

    # -- reading the screen

    def read_screen(self):
        tries, signed_in_once = 0, False
        while not self.stop.is_set():
            self.picture_due = time.monotonic() + self.picture_limit
            link = None
            try:
                with self.link_lock:
                    if self.stop.is_set():
                        return
                    link = self.link = Link(self.machine, self.args.task)
                size = sign_in(link, self.machine, self.password)
                signed_in_once = True
                self.session(link, size)
            except (Dropped, OSError) as e:
                if self.stop.is_set():
                    return
                if not signed_in_once:
                    raise Fail("cannot connect to %s (%s)" % (self.machine["label"], type(e).__name__))
                if self.has_picture:
                    tries = 0
                self.writer = None
                self.has_picture = False
                self.picture_due = None
                if link:
                    link.close()
                if tries == RECONNECT_TRIES:
                    raise Fail("connection to %s lost" % self.machine["label"])
                tries += 1
                log("connection dropped, retry %d of %d" % (tries, RECONNECT_TRIES))
                self.stop.wait(RECONNECT_GAP_S)

    def session(self, link, size):
        width, height = size
        if self.displays:
            self.mapping = None  # it was of one display; this connection starts with all of them
        with self.image_lock:
            self.image = new_screen(width, height)
            self.displays, self.shown, self.missing, self.waiting = [], None, 0, False
        stream = zlib.decompressobj()
        link.write(struct.pack(">BxxxBBBBHHHBBBxxx", 0, 32, 24, 0, 1, 255, 255, 255, 16, 8, 0))
        link.write(struct.pack(">BxH%di" % len(ENCODINGS), 2, len(ENCODINGS), *ENCODINGS))

        def nudge():
            for step in (1, 0):  # one pixel and back wakes a sleeping display
                link.write(struct.pack(">BBHH", 5, 0, width // 2 + step, height // 2))

        def request(incremental):
            link.write(struct.pack(">BBHHHH", 3, incremental, 0, 0, *self.image.size))

        def wake():
            try:
                while not self.stop.wait(BLACK_REFRESH_S) and not self.seen:
                    nudge()
                    request(0)
            except Dropped:
                pass  # the reader reports it

        nudge()
        self.writer, self.buttons = link, 0
        request(0)
        asked = time.monotonic()
        waking = False
        while True:
            link.halfway = False
            kind = link.number("B")[0]
            link.halfway = True
            if kind == 1:  # colour map
                link.read(1)
                link.read(6 * link.number("HH")[1])
            elif kind == 2:  # bell
                pass
            elif kind == 3:  # clipboard
                link.read(3)
                link.skip(link.number("I")[0])
            elif kind != 0:
                raise Fail("unsupported server message %d" % kind)
            else:
                painted, resized = self.update(link, stream)
                link.halfway = False
                # Until one real picture has come, black means asleep or not allowed.
                if painted and not self.seen and self.image.getbbox() is None:
                    painted, self.black = False, True
                    if not waking:
                        waking = True
                        self.spawn(wake)
                if painted:
                    with self.image_lock:
                        painted = not self.waiting  # a switch may just have been asked for
                        if painted:
                            self.seen = True
                            self.version += 1
                            self.has_picture, self.picture_due = True, None
                if painted:
                    self.changed.set()
                    if self.args.check:
                        self.end(0)
                        return self.stop.wait()
                if not resized and self.stop.wait(max(0, asked + 1 / self.args.fps - time.monotonic())):
                    return
                request(0 if resized else 1)
                asked = time.monotonic()

    def update(self, link, stream):
        """One FramebufferUpdate; returns (pixels arrived, desktop was resized)."""
        painted = resized = False
        link.read(1)
        for _ in range(link.number("H")[0]):
            x, y, width, height, encoding = link.number("HHHHi")
            if encoding == -224:  # LastRect
                break
            if encoding == -223:  # DesktopSize
                with self.image_lock:
                    self.image = new_screen(width, height)
                    self.has_picture = painted = False
                resized = True
                continue
            if encoding == 1101:  # the displays, with the size now being sent
                count = link.number("HHIH")[3]
                if count > 16:
                    raise Fail("the server named too many displays")
                listed = [link.number("IHH20x") for _ in range(count)]
                with self.image_lock:
                    self.displays = [ident for ident, _, _ in listed] if count > 1 else []
                    if self.waiting or (width, height) != self.image.size:
                        self.image = new_screen(width, height)
                        self.has_picture = painted = False
                        resized = True
                        # Displays of unequal height leave a corner that is never sent.
                        self.missing = min(width * height, sum(w * h for _, w, h in listed) or width * height)
                    self.waiting = False
                if self.displays:
                    if self.display > count:
                        self.display = 1
                    if self.shown != self.display:
                        self.select()
                continue
            if x + width > self.image.width or y + height > self.image.height:
                raise Fail("a rectangle does not fit the desktop size")
            size = width * height * 4
            if encoding == 1:  # CopyRect
                left, top = link.number("HH")
                if left + width > self.image.width or top + height > self.image.height:
                    raise Fail("a rectangle does not fit the desktop size")
                with self.image_lock:
                    self.image.paste(self.image.crop((left, top, left + width, top + height)), (x, y))
                self.missing = max(0, self.missing - width * height)
                painted = True
                continue
            if encoding == 6:  # Zlib, one stream for the whole connection
                packed = link.number("I")[0]
                if packed > size * 2 + 65536:
                    raise Fail("a rectangle arrived with the wrong size")
                data = stream.decompress(link.read(packed), size + 1)  # one spare byte shows an excess
            elif encoding == 0:
                data = link.read(size)
            else:
                raise Fail("unsupported encoding %d" % encoding)
            if len(data) != size:
                raise Fail("a rectangle arrived with the wrong size")
            if data:
                tile = Image.frombytes("RGB", (width, height), data, "raw", "BGRX")
                with self.image_lock:
                    self.image.paste(tile, (x, y))
                self.missing = max(0, self.missing - width * height)
                painted = True
        return painted and not self.missing, resized

    def select(self):
        """Tells the server which display to send; no frame of the one before is posted afterwards."""
        with self.post_lock:
            writer, index = self.writer, self.display
            with self.image_lock:
                if not writer or index > len(self.displays):
                    return
                ident = self.displays[index - 1] if index else 0
                self.generation += 1
                self.mapping, self.has_picture, self.waiting = None, False, True
                self.picture_due = time.monotonic() + self.picture_limit
                self.shown = index
            writer.write(struct.pack(">BBHI", 13, not index, 0, ident))
            writer.write(struct.pack(">BBHHHH", 3, 0, 0, 0, 8, 8))  # the answer comes with a request

    # -- posting frames

    def call(self, path, method="GET", body=None, timeout=5, extra=None):
        headers = {"authorization": "Bearer " + self.token, **(extra or {})}
        if body is not None:
            headers["content-type"] = "image/jpeg"
        request = urllib.request.Request(self.base + path, data=body, headers=headers, method=method)
        try:
            with self.http.open(request, timeout=timeout) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as e:
            return e.code, b""
        except (OSError, http.client.HTTPException):
            return None, b""

    def report(self):
        width, height = self.image.size
        print(json.dumps({"ok": True, "machine": self.args.machine, "label": self.machine["label"],
                          "width": width, "height": height}), flush=True)

    def post_frames(self):
        task = urllib.parse.quote(self.args.task, safe="")
        seen, frame, size, due, posted_at, failures = 0, None, None, False, 0.0, 0
        taken = framed = None  # (generation, header) of the snapshot and of the frame
        gone_since = None  # when the first unanswered post ended
        while not self.stop.is_set():
            self.changed.wait(0.2)
            self.changed.clear()
            with self.image_lock:
                if not self.has_picture:
                    continue
                snapshot = self.image.copy() if self.version != seen else None
                seen = self.version
                if snapshot:
                    header = {"x-live-computer": self.kind}
                    if self.displays and self.shown is not None:
                        header["x-live-displays"] = "%d;%d" % (len(self.displays), self.shown)
                    taken = self.generation, header
            if snapshot:
                data, jpeg_size = encode(snapshot, self.args.max_width, self.args.quality)
                if data != frame or taken != framed:
                    frame, size, framed, due = data, jpeg_size + snapshot.size, taken, True
            if not due and time.monotonic() - posted_at < KEEPALIVE_S:
                continue
            with self.post_lock:
                if self.stop.is_set():
                    return
                if framed[0] != self.generation:
                    continue  # another display has been asked for since
                before, self.mapping = self.mapping, size
                status, _ = self.call(task + "/frame", "POST", frame, extra=framed[1])
                if status != 200:
                    self.mapping = before  # the phone still shows the frame before
            if status == 200:
                due, posted_at, failures, gone_since = False, time.monotonic(), 0, None
                if not self.reported:
                    self.reported = True
                    self.report()
                continue
            if status == 401:
                raise Fail("frame post returned 401: bad ingest token")
            due = True
            if status is None:
                failures, gone_since = 0, gone_since or time.monotonic()
                over = time.monotonic() - gone_since >= self.gone_limit
            else:
                failures, gone_since = failures + 1, None
                over = failures == 5
            if over:
                raise Fail("5 frame posts in a row failed (last: %s)" % (status or "no answer"), 5)
            self.stop.wait(1)

    # -- operator input

    def poll_input(self, task):
        since = 0
        path = urllib.parse.quote(task, safe="") + "/input?since=%d"
        while not self.stop.is_set():
            status, body = self.call(path % since, timeout=30)  # the server holds about 25 s
            if status is None:
                since = 0  # a restarted inbox counts from 1 again
            if status == 204:
                continue
            if status == 401:
                raise Fail("input poll returned 401: bad ingest token")
            if status in (404, 503):
                return
            try:
                assert status == 200
                answer = json.loads(body)
                commands, since = answer["cmds"], int(answer["maxSeq"])
            except (AssertionError, ValueError, KeyError, TypeError):
                self.stop.wait(1)
                continue
            for command in commands:
                self.commands.put(command)

    def inject_input(self):
        while not self.stop.is_set():
            try:
                command = self.commands.get(timeout=0.2)
            except queue.Empty:
                continue
            kind = str(command.get("type"))[:20]
            if self.args.view_only and kind != "display":
                continue
            if kind in ("pinch", "navigate", "back", "forward", "reload"):
                log("input %s ignored" % kind)
                continue
            with self.input_lock:
                if self.stop.is_set():
                    return
                try:
                    self.inject(kind, command)
                except Exception:  # its text could hold what was typed
                    log("input %s failed" % kind)

    def pointer(self, buttons, at=None):
        self.pointer_at, self.buttons = at or self.pointer_at, buttons
        self.writer.write(struct.pack(">BBHH", 5, buttons, *self.pointer_at))

    def key(self, keysym, down):
        self.writer.write(struct.pack(">BBxxI", 4, down, keysym))

    def press(self, keysym):
        self.key(keysym, 1)
        self.key(keysym, 0)

    def modifier(self, name):
        if self.kind == "mac" and name.lower() in ("alt", "option"):
            return MAC_OPTION
        return MODIFIERS.get(name.lower())

    @contextlib.contextmanager
    def holding(self, command):
        """The command's modifiers stay down for what is done inside."""
        try:
            for name in command.get("modifiers") or []:
                held = self.modifier(name)
                if held:
                    self.held_keys.append(held)
                    self.key(held, 1)
            if self.held_keys:
                time.sleep(0.05)  # a Mac drops the modifier of a click that comes at once (measured)
            yield
        finally:
            self.release_keys()

    def scroll(self, command, x_scale, y_scale):
        now = time.monotonic()
        stale, self.scrolled_at = now - self.scrolled_at > SCROLL_REST_S, now
        step, most = WHEEL_STEP[self.kind], WHEEL_MOST[self.kind]
        block = b""
        for axis, (delta, scale, back, forward) in enumerate((
                (command["deltaY"], y_scale, WHEEL_UP, WHEEL_DOWN),
                (command["deltaX"], x_scale, WHEEL_LEFT, WHEEL_RIGHT))):
            rest = 0.0 if stale or self.scroll_rest[axis] * delta < 0 else self.scroll_rest[axis]
            total = rest + delta * scale
            whole = int(abs(total) // step)
            self.scroll_rest[axis] = total - (whole if total > 0 else -whole) * step
            if axis and self.kind == "mac":
                continue  # Apple's server does nothing with sideways clicks
            button = forward if total > 0 else back
            block += (struct.pack(">BBHH", 5, button, *self.pointer_at)
                      + struct.pack(">BBHH", 5, 0, *self.pointer_at)) * min(whole, most)
        if block:
            self.writer.write(block)  # thousands of single writes would take seconds

    def inject(self, kind, command):
        if kind == "display":
            index = command.get("index")
            if type(index) is not int or len(self.displays) < 2 or not 0 <= index <= len(self.displays):
                log("input display ignored")
                return
            self.display = index
            if not self.writer or index == self.shown:
                return  # while reconnecting it is chosen once the server lists them
            if self.buttons:
                self.pointer(0)
            self.release_keys()
            self.select()
        elif kind == "type":
            self.type_text(command["text"])
        elif kind == "clipboard":
            self.clipboard(command["text"])
        elif kind == "key":
            name = command["key"]
            modifiers = command.get("modifiers") or []
            keysym = NAMED_KEYS.get(name)
            if keysym is None and len(name) == 1:
                # Apple's server types a small letter for a small keysym even with Shift held.
                if name.isalpha() and len(name.upper()) == 1 and any(m.lower() == "shift" for m in modifiers):
                    name = name.upper()
                keysym = ord(name) if ord(name) <= 0xFF else 0x01000000 | ord(name)
            if keysym is None and name in MODIFIER_KEYS and not modifiers:
                keysym = self.modifier(name)
            if keysym is None:
                log("input key ignored: not a key this bridge knows")
                return
            with self.holding(command):
                self.press(keysym)
        elif kind in ("tap", "doubletap", "longpress", "rightclick", "move", "dragstart", "dragmove", "dragend", "scroll"):
            if not self.mapping:
                return
            jpeg_width, jpeg_height, width, height = self.mapping
            x_scale, y_scale = width / jpeg_width, height / jpeg_height
            width, height = self.image.size
            at = (min(max(round(command["x"] * x_scale), 0), width - 1),
                  min(max(round(command["y"] * y_scale), 0), height - 1))
            if kind in ("move", "dragmove"):
                self.pointer(self.buttons, at)
                return
            if kind == "dragend":
                self.pointer(self.buttons, at)
                self.pointer(0)
                return
            self.pointer(0, at)
            if kind == "dragstart":
                self.pointer(LEFT)
            elif kind == "scroll":
                self.scroll(command, x_scale, y_scale)
            else:
                with self.holding(command):
                    for index in range(2 if kind == "doubletap" else 1):
                        if index:
                            time.sleep(0.08)
                            self.pointer(0)
                        self.pointer(RIGHT if kind in ("longpress", "rightclick") else LEFT)
                        self.pointer(0)
        else:
            log("input of an unknown type ignored")

    def type_text(self, text):
        for char in text.replace("\r\n", "\n"):
            if self.stop.is_set():
                return
            code = ord(char)
            named = {"\n": "Enter", "\r": "Enter", "\t": "Tab"}.get(char)
            self.press(NAMED_KEYS[named] if named else code if code <= 0xFF else 0x01000000 | code)

    def clipboard(self, text):
        """Puts the text on that computer's clipboard and pastes it; types it where that cannot be done."""
        if self.kind == "mac":
            # Apple's server ignores cut text; only this Mac's own clipboard can be set.
            if "host" in self.machine and sys.platform == "darwin" and self.copy(text):
                return self.paste("Meta")
        else:
            try:
                data = text.replace("\r\n", "\n").replace("\r", "\n").encode("latin-1")
            except UnicodeEncodeError:
                pass  # cut text carries Latin-1 only
            else:
                self.writer.write(struct.pack(">BxxxI", 6, len(data)) + data)
                if not self.stop.wait(PASTE_PAUSE_S):
                    self.paste("Control")
                return
        self.type_text(text)

    def copy(self, text):
        command = "pbcopy"
        if os.environ.get("PA_TEST_MODE") == "1" and os.environ.get("PA_TEST_PBCOPY"):
            command = os.environ["PA_TEST_PBCOPY"]
        try:
            subprocess.run([command], input=text.encode("utf-8"), env=dict(os.environ, LANG="en_US.UTF-8"),
                           timeout=5, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except (OSError, ValueError, subprocess.SubprocessError):  # their text could hold the clipboard
            return False
        return True

    def paste(self, modifier):
        with self.holding({"modifiers": [modifier]}):
            self.press(ord("v"))

    def release_keys(self):
        while self.held_keys:
            self.key(self.held_keys.pop(), 0)

    def release_all(self):
        with self.input_lock:
            if not self.writer:
                return
            try:
                if self.buttons:
                    self.pointer(0)
                self.release_keys()
            except Dropped:
                pass

    # -- the run

    def run(self, ends_at):
        """Returns when the run is over, with everything held released."""
        self.spawn(self.read_screen)
        if not self.args.check:
            self.spawn(self.post_frames)
            self.spawn(self.inject_input)
            for task in dict.fromkeys([self.args.task, *self.args.also_task]):
                self.spawn(self.poll_input, task)
        while not self.stop.wait(0.1):
            due, link, now = self.picture_due, self.link, time.monotonic()
            if self.interrupted:
                self.end(0)
            elif (due and now > due) or (now > ends_at and not self.seen):
                self.end(4, ("only a black screen from %s: its display is off, or it does not allow "
                             "screen sharing to see the screen" if self.black and not self.seen
                             else "no picture from %s") % self.machine["label"])
            elif now > ends_at:
                self.end(0)
            elif link and link.halfway and now - link.read_at > self.picture_limit:
                log("the server stopped in the middle of a message")
                link.halfway = False
                link.close()  # the reader reconnects
        # A stuck write must not hold up the exit.
        releasing = threading.Thread(target=self.release_all, daemon=True)
        releasing.start()
        releasing.join(1)
        if self.link_lock.acquire(timeout=1):  # held while a connect is still waiting
            self.link_lock.release()
        if self.link:
            self.link.close()
        if not self.args.check:
            locked = self.post_lock.acquire(timeout=1)  # no frame may follow the delete
            self.call(urllib.parse.quote(self.args.task, safe=""), "DELETE", timeout=1.5)
            if locked:
                self.post_lock.release()


def run_hook(argv, name, cancelled=lambda: False):
    """Runs a before/after command.

    A signal lets a 'before' finish for a moment: cut short, its children (which may
    run as root, out of our reach) could still switch on what 'after' switches off."""
    try:
        # SIGPIPE stays ignored: 'after' must finish even when nobody reads our stderr.
        proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=sys.stderr, start_new_session=True,
                                restore_signals=False)
    except OSError as e:
        raise Fail("%s cannot be started (%s)" % (name, e.strerror))
    ends_at, asked_to_stop = time.monotonic() + HOOK_LIMIT_S, False
    while True:
        try:
            code = proc.wait(0.1)
            break
        except subprocess.TimeoutExpired:
            if cancelled() and not asked_to_stop:
                asked_to_stop, ends_at = True, min(ends_at, time.monotonic() + HOOK_GRACE_S)
            if time.monotonic() > ends_at:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except OSError:
                    pass
                if not cancelled():
                    raise Fail("%s did not finish in %d s" % (name, HOOK_LIMIT_S))
                return
    if code and not cancelled():
        raise Fail("%s failed with exit %d" % (name, code))


def number(kind, low, high):
    def parse(text):
        value = kind(text)
        if not low <= value <= high:
            raise argparse.ArgumentTypeError("must be %s..%s" % (low, high))
        return value

    return parse


def task_id(text):
    # A login guard may read its parent's command line, so nothing but an id may stand there.
    if not re.fullmatch(r"[A-Za-z0-9_-]+", text):
        raise argparse.ArgumentTypeError("must be a task id")
    return text


def parse_args(argv):
    p = argparse.ArgumentParser(description="Show a whole computer in a task's live view, over VNC.",
                                formatter_class=argparse.RawDescriptionHelpFormatter, epilog=USE)
    p.add_argument("--task", type=task_id)
    p.add_argument("--machine", help="a name from $PA_HOME/machine-screens.json")
    p.add_argument("--also-task", type=task_id, action="append", default=[], help="also take input sent to this task")
    p.add_argument("--minutes", type=number(float, 1, 120), default=30)
    p.add_argument("--fps", type=number(float, 0.1, 30), default=4)
    p.add_argument("--quality", type=number(int, 1, 95), default=60)
    p.add_argument("--max-width", type=number(int, 100, 8192), default=2880)
    p.add_argument("--view-only", action="store_true")
    p.add_argument("--check", action="store_true", help="get one picture, post nothing")
    p.add_argument("--list", action="store_true", help="print the configured machines")
    args = p.parse_args(argv)
    if not args.list and not (args.task and args.machine):
        p.error("--task and --machine are required")
    return args


def main():
    started = time.monotonic()
    if os.environ.get("PA_WORKER_TENANT_ROLE") == "member":
        raise Fail(MEMBER_BRIDGE_REFUSAL)
    args = parse_args(sys.argv[1:])
    machines = load_machines()
    if args.list:
        print(json.dumps([{"name": n, "label": m.get("label")} for n, m in machines.items()]))
        return 0
    machine = machines.get(args.machine)
    if machine is None:
        raise Fail("unknown machine: %s" % args.machine, 2)
    check_machine(args.machine, machine)
    port = token = None
    if not args.check:
        port, token = inbox_settings(os.environ)
        if not token:
            raise Fail("no ingest token: set PA_SCREENCAST_INGEST_TOKEN or screencast_ingest_token in config.yaml")
    bridge = Bridge(args, machine, vault_password(machine["vault_service"]), port, token)

    for name in ("SIGTERM", "SIGINT", "SIGHUP"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), lambda *_: setattr(bridge, "interrupted", True))
    after_error = None
    try:
        if "before" in machine:
            run_hook(machine["before"], "before", lambda: bridge.interrupted)
        if not bridge.interrupted:
            bridge.run(started + args.minutes * 60)
    finally:
        if "after" in machine:
            try:
                run_hook(machine["after"], "after")
            except Fail as e:  # must not hide why the run ended
                after_error = str(e)
                log(after_error)
    if args.check and not bridge.error:
        if not bridge.has_picture:
            raise Fail("stopped before a picture arrived")
        bridge.report()
    if bridge.error:
        raise Fail(bridge.error, bridge.code)
    if after_error:
        raise Fail(after_error)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Fail as e:
        if e.code == 3:
            print(e, file=sys.stderr)  # the transport's own words
        print(json.dumps({"ok": False, "error": str(e)}), file=sys.stderr, flush=True)
        sys.exit(e.code)
