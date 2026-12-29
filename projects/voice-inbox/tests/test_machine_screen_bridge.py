"""machine_screen_bridge.py end to end: the real script as a subprocess, a pretend
VNC server and a pretend inbox on random loopback ports, and a stub vault."""

import hashlib
import importlib.util
import io
import json
import os
import random
import select
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import zlib
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import pytest
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from PIL import Image

try:
    from cryptography.hazmat.decrepit.ciphers.algorithms import TripleDES
except ImportError:
    TripleDES = algorithms.TripleDES

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts", "machine_screen_bridge.py")
TASK = "vi-aaaaaaaaaaaa"
OTHER = "vi-bbbbbbbbbbbb"
TOKEN = "test-ingest-token"
PASSWORD = "exmpl-pw"
USER = "someone"
RED, BLUE, GREEN = (220, 20, 20), (20, 20, 220), (20, 200, 20)
YELLOW, PURPLE = (220, 200, 20), (160, 20, 160)

pytestmark = pytest.mark.skipif(os.name == "nt", reason="POSIX signals and scripts")


def two_tone(width, height):
    image = Image.new("RGB", (width, height), RED)
    image.paste(BLUE, (width // 2, 0, width, height))
    return image


def near(pixel, colour):
    return all(abs(a - b) < 40 for a, b in zip(pixel, colour))


def two_tone_of(width, height, left, right):
    image = Image.new("RGB", (width, height), left)
    image.paste(right, (width // 2, 0, width, height))
    return image


def side_by_side(images):
    out = Image.new("RGB", (sum(i.width for i in images), max(i.height for i in images)))
    x = 0
    for image in images:
        out.paste(image, (x, 0))
        x += image.width
    return out


class Vnc:
    """An RFB 3.8 server. A full request is answered at once; an incremental one
    stays unanswered until a test pushes a change.

    With displays, a client that lists encoding 1101 is told about them instead of getting
    pixels, and picks what is sent with message 13; a picture after that comes in two parts.
    All of them together is sent display by display: the corner none of them covers never comes."""

    def __init__(self, image=None, auth="vnc", silent=False, size=None, first=None, key_bytes=66, displays=None):
        self.displays = displays
        self.image = side_by_side(displays) if displays else image or two_tone(1920, 1080)
        self.chosen, self.events = [], []  # message 13; it and the pointer, in order
        self.input = []  # keys and pointer buttons, in the order they came
        self.auth, self.silent = auth, silent
        self.size, self.first, self.key_bytes = size, first, key_bytes  # for a hostile server
        self.slow = False
        self.accepts, self.auth_ok = 0, 0
        self.pointer, self.keys, self.requests, self.changes, self.conns = [], [], [], [], []
        self.listener = socket.socket()
        self.listener.bind(("127.0.0.1", 0))
        self.listener.listen()
        self.port = self.listener.getsockname()[1]
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        while True:
            try:
                conn, _ = self.listener.accept()
            except OSError:
                return
            self.accepts += 1
            self.conns.append(conn)
            threading.Thread(target=self._serve, args=(conn,), daemon=True).start()

    def close(self):
        self.listener.close()
        self.drop()

    def drop(self):
        for conn in self.conns:
            try:
                conn.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            conn.close()

    def _serve(self, conn):
        def read(n):
            data = b""
            while len(data) < n:
                chunk = conn.recv(n - len(data))
                if not chunk:
                    raise OSError("closed")
                data += chunk
            return data

        def refuse(reason):
            conn.sendall(struct.pack(">II", 1, len(reason)) + reason)
            conn.close()

        try:
            if self.displays:  # a new connection gets all of them
                self.image = side_by_side(self.displays)
            conn.sendall(b"RFB 003.008\n" if self.auth == "vnc" else b"RFB 003.889\n")
            assert read(12) == b"RFB 003.008\n"
            kind = 2 if self.auth == "vnc" else 30
            conn.sendall(bytes([1, kind]))
            assert read(1)[0] == kind
            if kind == 2:
                challenge = os.urandom(16)
                conn.sendall(challenge)
                key = bytes(int("{:08b}".format(b)[::-1], 2) for b in (PASSWORD.encode() + b"\0" * 8)[:8])
                enc = Cipher(TripleDES(key * 3), modes.ECB()).encryptor()
                if read(16) != enc.update(challenge) + enc.finalize():
                    return refuse(b"bad password")
            else:
                secret, size = random.getrandbits(500), self.key_bytes
                prime = 2 ** 521 - 1
                if size > 1024:
                    conn.sendall(struct.pack(">HH", 2, size) + b"\xff" * size * 2)
                    return read(1 << 20)
                conn.sendall(struct.pack(">HH", 2, size) + prime.to_bytes(size, "big")
                             + pow(2, secret, prime).to_bytes(size, "big"))
                sealed, theirs = read(128), int.from_bytes(read(size), "big")
                key = hashlib.md5(pow(theirs, secret, prime).to_bytes(size, "big")).digest()
                dec = Cipher(algorithms.AES(key), modes.ECB()).decryptor()
                plain = dec.update(sealed) + dec.finalize()
                user, password = (plain[i:i + 64].split(b"\0")[0].decode() for i in (0, 64))
                if (user, password) != (USER, PASSWORD):
                    return refuse(b"bad login")
            self.auth_ok += 1
            conn.sendall(struct.pack(">I", 0))
            read(1)
            conn.sendall(struct.pack(">HH", *(self.size or self.image.size)) + bytes(16) + struct.pack(">I", 4) + b"fake")
            self._session(conn, read)
        except (OSError, ValueError):
            self.ended = time.monotonic()  # the bridge hung up

    def _session(self, conn, read):
        stream = zlib.compressobj()
        wanted = False
        listed = announce = owed = False
        rest = None  # the part of a picture still to be sent
        while True:
            if select.select([conn], [], [], 0.02)[0]:
                kind = read(1)[0]
                if kind == 0:
                    read(19)
                elif kind == 2:
                    count = struct.unpack(">xH", read(3))[0]
                    encodings = struct.unpack(">%di" % count, read(4 * count))
                    listed = announce = bool(self.displays) and 1101 in encodings
                elif kind == 3:
                    incremental, _, _, _, _ = struct.unpack(">BHHHH", read(9))
                    self.requests.append(incremental)
                    if announce:
                        announce, owed = False, True
                        conn.sendall(self.announcement())
                    elif incremental and rest:
                        time.sleep(0.3)
                        conn.sendall(self.update([self.zrect(stream, box) for box in rest]))
                        rest = None
                    elif incremental and not (owed and len(self.displays) == 1):
                        wanted = True
                    elif not self.silent:
                        width, height = self.image.size
                        boxes = [(0, 0, width, height)]
                        if self.displays and self.image.size == side_by_side(self.displays).size:
                            boxes, x = [], 0
                            for display in self.displays:
                                boxes.append((x, 0, x + display.width, display.height))
                                x += display.width
                        elif owed and self.displays and len(self.displays) > 1:
                            boxes = [(0, 0, width // 2, height), (width // 2, 0, width, height)]
                        if owed and len(boxes) > 1:
                            boxes, rest = boxes[:1], boxes[1:]
                        owed = False
                        conn.sendall(self.first(stream) if self.first
                                     else self.update([self.zrect(stream, box) for box in boxes]))
                elif kind == 4:
                    down, keysym = struct.unpack(">BxxI", read(7))
                    self.keys.append((keysym, down))
                    self.input.append(("key", keysym, down))
                elif kind == 5:
                    mask, x, y = struct.unpack(">BHH", read(5))
                    self.pointer.append((mask, x, y))
                    self.events.append((mask, x, y))
                    self.input.append(("button", mask))
                elif kind == 6:  # ClientCutText
                    length = struct.unpack(">3xI", read(7))[0]
                    self.input.append(("cut", read(length)))
                elif kind == 13:
                    every, _, ident = struct.unpack(">BHI", read(7))
                    self.chosen.append((every, ident))
                    self.events.append("display")
                    if listed:
                        announce, rest = True, None
                        self.image = side_by_side(self.displays) if every else self.displays[ident - 101]
                else:
                    raise OSError("unexpected client message %d" % kind)
            if wanted and self.changes:
                wanted = False
                data = self.changes.pop(0)(stream)
                for at in range(0, len(data), len(data) // 20 if self.slow else len(data)):
                    conn.sendall(data[at:at + (len(data) // 20 if self.slow else len(data))])
                    time.sleep(0.05 if self.slow else 0)

    def announcement(self):
        width, height = self.image.size
        entries = b"".join(struct.pack(">IHH", 101 + n, *display.size) + bytes(20)
                           for n, display in enumerate(self.displays))
        return self.update([struct.pack(">HHHHiHHIH", 0, 0, width, height, 1101, width, height, 0,
                                        len(self.displays)) + entries])

    @staticmethod
    def update(rects, count=None):
        return struct.pack(">BxH", 0, len(rects) if count is None else count) + b"".join(rects)

    def zrect(self, stream, box):
        raw = self.image.crop(box).tobytes("raw", "BGRX")
        data = stream.compress(raw) + stream.flush(zlib.Z_SYNC_FLUSH)
        return (struct.pack(">HHHHiI", box[0], box[1], box[2] - box[0], box[3] - box[1], 6, len(data)) + data)

    def paint(self, box, colour):
        def change(stream):
            self.image.paste(colour, box)
            return self.update([self.zrect(stream, box)])
        self.changes.append(change)


class Inbox:
    def __init__(self):
        self.frames, self.deletes, self.polls = [], [], []
        self.queues, self.gone = {}, set()
        self.status = 200
        self.changed = threading.Condition()
        self.seq = 0
        inbox = self
        self.held = set()  # open connections, cut by stop()

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def setup(self):
                super().setup()
                inbox.held.add(self.connection)

            def reply(self, status, body=None):
                data = b"" if body is None else json.dumps(body).encode()
                try:
                    self.send_response(status)
                    self.send_header("content-length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except OSError:
                    pass

            def task(self):
                assert self.headers["authorization"] == "Bearer " + TOKEN
                return urlsplit(self.path).path.split("/")[4]

            def do_POST(self):
                body = self.rfile.read(int(self.headers["content-length"]))
                inbox.frames.append((self.task(), body, time.monotonic(), self.headers.get("x-live-displays"),
                                     self.headers.get("x-live-computer")))
                self.reply(inbox.status, {"ok": inbox.status == 200})

            def do_DELETE(self):
                inbox.deletes.append(self.task())
                self.reply(200, {"ok": True})

            def do_GET(self):
                task = self.task()
                since = int(parse_qs(urlsplit(self.path).query)["since"][0])
                inbox.polls.append(task)
                if task in inbox.gone:
                    return self.reply(404)
                with inbox.changed:
                    def fresh():
                        return [c for c in inbox.queues.get(task, []) if c["seq"] > since]
                    inbox.changed.wait_for(fresh, timeout=20)
                    cmds = fresh()
                if cmds:
                    self.reply(200, {"ok": True, "cmds": cmds, "maxSeq": cmds[-1]["seq"]})
                else:
                    self.reply(204)

        self.handler, self.port = Handler, 0
        self.start()

    def start(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", self.port), self.handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def stop(self):
        self.close()
        for conn in list(self.held):
            try:
                conn.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def restart(self):
        """As the real inbox comes back: the same port, commands counted from 1 again."""
        with self.changed:
            self.queues.clear()
            self.seq = 0
        self.start()

    def send(self, task=TASK, **cmd):
        with self.changed:
            self.seq += 1
            self.queues.setdefault(task, []).append(dict(cmd, seq=self.seq))
            self.changed.notify_all()

    def image(self, index=-1):
        return Image.open(io.BytesIO(self.frames[index][1])).convert("RGB")

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class World:
    def __init__(self, tmp_path):
        self.tmp = tmp_path
        self.inbox = Inbox()
        self.servers, self.procs = [], []
        self.vault_marker = tmp_path / "vault-called"
        self.stub = self.script("vault.py", "import json,sys\nopen(%r,'a').write(' '.join(sys.argv[1:]))\n"
                                "print(json.dumps({'password': %r}))\n" % (str(self.vault_marker), PASSWORD))
        # Every run gets a stand-in for pbcopy, so no test can reach the real clipboard.
        self.copied = tmp_path / "copied"
        self.pbcopy = self.script("pbcopy.py", "import os,sys\nopen(%r,'wb').write(sys.stdin.buffer.read())\n"
                                  "open(%r,'w').write(os.environ.get('LANG', ''))\n"
                                  % (str(self.copied), str(tmp_path / "copied-lang")))

    def script(self, name, body):
        path = self.tmp / name
        path.write_text("#!" + sys.executable + "\n" + body)
        path.chmod(0o755)
        return str(path)

    def marker(self, name, extra=""):
        out = self.tmp / (name + ".marker")
        argv = self.script(name + ".py", "import os\nopen(%r,'a').write('ran asked=%%s\\n' %% os.environ.get('EXAMPLE_ASKED'))\n%s\n"
                           % (str(out), extra))
        return [argv], out

    def vnc(self, **kw):
        server = Vnc(**kw)
        self.servers.append(server)
        return server

    def entry(self, server, **kw):
        base = {"label": "Example PC", "auth": server.auth, "vault_service": "example-vnc",
                "host": "127.0.0.1", "port": server.port}
        if server.auth == "ard":
            base["user"] = USER
        base.update(kw)
        return {k: v for k, v in base.items() if v is not None}

    def configure(self, entry):
        (self.tmp / "machine-screens.json").write_text(json.dumps({"example-pc": entry}))

    def env(self, **extra):
        env = {"PATH": os.environ["PATH"], "HOME": str(self.tmp), "PA_HOME": str(self.tmp),
               "PYTHONPATH": os.pathsep.join(p for p in sys.path if p),
               "PA_TEST_MODE": "1", "PA_TEST_VAULT": self.stub, "PA_TEST_PBCOPY": self.pbcopy,
               "VOICE_INBOX_PORT": str(self.inbox.port), "PA_SCREENCAST_INGEST_TOKEN": TOKEN}
        env.update(extra)
        return env

    def start(self, *args, machine="example-pc", own_group=False, width=1600, **env):
        if width:
            args = ("--max-width", str(width), *args)
        out, err = (open(self.tmp / ("%s-%d.log" % (n, len(self.procs))), "w+b") for n in ("out", "err"))
        proc = subprocess.Popen([sys.executable, SCRIPT, "--task", TASK, "--machine", machine, *args],
                                stdout=out, stderr=err, env=self.env(**env), start_new_session=own_group)
        proc.logs = (out.name, err.name)
        self.procs.append(proc)
        return proc

    def finish(self, proc, timeout=20):
        code = proc.wait(timeout)
        out, err = (open(p, encoding="utf-8").read() for p in proc.logs)
        return code, out, err

    def run(self, *args, **kw):
        return self.finish(self.start(*args, **kw))

    def until(self, condition, what, timeout=15):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if condition():
                return
            dead = [p for p in self.procs if p.poll() is not None]
            if dead and not condition():
                time.sleep(0.2)
                if not condition():
                    pytest.fail("%s: the bridge exited: %r" % (what, self.finish(dead[-1])))
            time.sleep(0.02)
        pytest.fail("timed out waiting for " + what)

    def streaming(self, *args, server=None, **entry):
        server = server or self.vnc()
        self.configure(self.entry(server, **entry))
        proc = self.start(*args)
        self.until(lambda: self.inbox.frames, "a first frame")
        return server, proc

    def clicks(self, server, count, what):
        self.until(lambda: len(server.pointer) >= count, what)

    def close(self):
        for proc in self.procs:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
        for server in self.servers:
            server.close()
        self.inbox.close()


@pytest.fixture
def world(tmp_path):
    w = World(tmp_path)
    yield w
    w.close()


def settle(server):
    """Forget the wake-up pointer moves made on connect."""
    time.sleep(0.2)
    server.pointer.clear()


def test_picture_is_scaled_and_a_tap_lands_on_the_desktop(world):
    server, proc = world.streaming()
    image = world.inbox.image()
    assert image.size == (1600, 900)
    assert near(image.getpixel((400, 450)), RED) and near(image.getpixel((1200, 450)), BLUE)
    assert world.inbox.frames[0][0] == TASK
    assert [mask for mask, _, _ in server.pointer[:2]] == [0, 0]
    assert abs(server.pointer[0][1] - server.pointer[1][1]) == 1
    settle(server)
    world.inbox.send(type="tap", x=800, y=450)
    world.clicks(server, 3, "the tap")
    assert server.pointer == [(0, 960, 540), (1, 960, 540), (0, 960, 540)]

    # A second rectangle from the same zlib stream.
    server.paint((0, 0, 480, 270), GREEN)
    world.until(lambda: near(world.inbox.image().getpixel((100, 100)), GREEN), "the green corner")

    # Bell, clipboard, colour map, CopyRect and LastRect, then zlib again.
    def mixed(stream):
        server.image.paste(GREEN, (960, 540, 1440, 810))
        return (b"\x02" + struct.pack(">BxxxI", 3, 5) + b"hello" + struct.pack(">BxHH", 1, 0, 2) + bytes(12)
                + server.update([struct.pack(">HHHHiHH", 960, 540, 480, 270, 1, 0, 0),
                                 struct.pack(">HHHHi", 0, 0, 0, 0, -224)], count=0xFFFF))

    server.changes.append(mixed)
    world.until(lambda: near(world.inbox.image().getpixel((1000, 550)), GREEN), "the copied corner")
    server.paint((1440, 810, 1920, 1080), RED)
    world.until(lambda: near(world.inbox.image().getpixel((1500, 850)), RED), "zlib after the copy")
    assert server.accepts == 1

    proc.send_signal(signal.SIGINT)
    code, out, err = world.finish(proc)
    assert code == 0, err
    assert json.loads(out) == {"ok": True, "machine": "example-pc", "label": "Example PC",
                               "width": 1920, "height": 1080}
    assert PASSWORD not in out + err


def test_wrong_password_posts_nothing_and_never_shows_it(world):
    server = world.vnc()
    world.stub = world.script("bad.py", "print('{\"password\": \"wrong-pw\"}')\n")
    world.configure(world.entry(server))
    code, out, err = world.run()
    assert code == 1 and "sign-in failed" in err
    assert not world.inbox.frames and server.accepts == 1
    assert "wrong-pw" not in out + err and out == ""


def test_ard_sign_in(world):
    server, proc = world.streaming(server=world.vnc(auth="ard"))
    assert server.auth_ok == 1
    assert near(world.inbox.image().getpixel((400, 450)), RED)


def test_guard_refusal_exits_3_without_a_direct_connection(world):
    server = world.vnc()
    guard = world.script("guard.py", "import sys\nprint('example refusal: ask first', file=sys.stderr)\nsys.exit(1)\n")
    world.configure(world.entry(server, host=None, port=None, asked_env="EXAMPLE_ASKED",
                                transport=[guard, "example-pc", "127.0.0.1", str(server.port)]))
    code, out, err = world.run()
    assert code == 3 and "example refusal: ask first" in err
    assert server.accepts == 0 and not world.inbox.frames and out == ""


RELAY = """
import os, select, socket, sys
open(%r, "w").write(os.environ.get("EXAMPLE_ASKED", "missing"))
sys.stderr.write("noise\\n" * 40000); sys.stderr.flush()
s = socket.create_connection(("127.0.0.1", int(sys.argv[1])))
while True:
    for r in select.select([0, s], [], [])[0]:
        data = os.read(0, 65536) if r == 0 else s.recv(65536)
        if not data:
            sys.exit(0)
        if r == 0:
            s.sendall(data)
        else:
            while data:
                data = data[os.write(1, data):]
        sys.stderr.write("noise\\n" * 100); sys.stderr.flush()
"""


def test_streams_through_a_noisy_transport(world):
    server = world.vnc()
    asked = world.tmp / "asked"
    relay = world.script("relay.py", RELAY % str(asked))
    after, marker = world.marker("after")
    world.configure(world.entry(server, host=None, port=None, asked_env="EXAMPLE_ASKED",
                                transport=[relay, str(server.port)], after=after))
    proc = world.start()
    world.until(lambda: world.inbox.frames, "a frame through the transport")
    assert world.inbox.image().size == (1600, 900)
    assert asked.read_text() == TASK
    settle(server)
    world.inbox.send(type="dragstart", x=800, y=450)
    world.clicks(server, 2, "drag start")
    proc.send_signal(signal.SIGTERM)
    assert world.finish(proc)[0] == 0
    assert server.pointer[-1] == (0, 960, 540)
    assert marker.read_text() == "ran asked=None\n"


@pytest.mark.parametrize("host", ["192.0.2.1", "localhost", "example-pc"])
def test_only_loopback_hosts_are_dialled(world, host):
    server = world.vnc()
    world.configure(world.entry(server, host=host))
    code, _, err = world.run()
    assert code == 2 and "transport" in json.loads(err)["error"]
    assert not world.vault_marker.exists()


@pytest.mark.parametrize("bad", [{"transport": ["/bin/true"]}, {"host": None, "port": None},
                                 {"auth": "other"}, {"vault_service": None}])
def test_invalid_entries_and_unknown_machines_exit_2(world, bad):
    server = world.vnc()
    world.configure(world.entry(server, **bad))
    code, _, err = world.run()
    assert code == 2 and json.loads(err)["ok"] is False
    code, _, err = world.run(machine="example-other")
    assert code == 2 and json.loads(err)["ok"] is False
    (world.tmp / "machine-screens.json").write_text("{not json")
    assert world.run()[0] == 2
    (world.tmp / "machine-screens.json").unlink()
    assert world.run()[0] == 2


def test_member_is_refused_before_anything_is_read(world):
    server = world.vnc()
    world.configure(world.entry(server))
    code, out, err = world.run(PA_WORKER_TENANT_ROLE="member")
    assert code == 1 and json.loads(err)["error"] == "That isn't available from this account."
    assert not world.vault_marker.exists() and server.accepts == 0 and out == ""


def test_list_names_and_labels(world):
    world.configure(world.entry(world.vnc()))
    done = subprocess.run([sys.executable, SCRIPT, "--list"], env=world.env(), capture_output=True, text=True, timeout=20)
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout) == [{"name": "example-pc", "label": "Example PC"}]


def test_no_picture_is_an_error_and_after_runs(world):
    server = world.vnc(silent=True)
    before, pre = world.marker("before")
    after, post = world.marker("after")
    world.configure(world.entry(server, before=before, after=after))
    code, out, err = world.run(PA_TEST_FIRST_PICTURE_S="1.5")
    assert code == 4 and "no picture from Example PC" in err
    assert out == "" and not world.inbox.frames
    assert server.auth_ok == 1 and pre.exists() and post.exists()


def test_failing_before_still_runs_after(world):
    server = world.vnc()
    before, pre = world.marker("before", "raise SystemExit(7)")
    after, post = world.marker("after")
    world.configure(world.entry(server, before=before, after=after))
    code, _, err = world.run()
    assert code == 1 and "before" in err
    assert pre.exists() and post.exists() and server.accepts == 0


@pytest.mark.parametrize("sig", [signal.SIGTERM, signal.SIGHUP])
def test_signal_releases_the_button_and_cleans_up(world, sig):
    after, marker = world.marker("after")
    server, proc = world.streaming(after=after)
    settle(server)
    world.inbox.send(type="dragstart", x=100, y=100)
    world.inbox.send(type="dragmove", x=200, y=100)
    world.clicks(server, 3, "the drag")
    assert server.pointer == [(0, 120, 120), (1, 120, 120), (1, 240, 120)]
    time.sleep(0.3)  # a long-poll is now held open
    started = time.monotonic()
    proc.send_signal(sig)
    code, _, err = world.finish(proc)
    assert code == 0, err
    assert time.monotonic() - started < 3
    assert server.pointer[-1] == (0, 240, 120)
    assert world.inbox.deletes == [TASK] and marker.exists()


def test_drag_end_releases_at_the_end_point(world):
    server, _ = world.streaming()
    settle(server)
    for kind, x in (("dragstart", 100), ("dragmove", 200), ("dragend", 300)):
        world.inbox.send(type=kind, x=x, y=100)
    world.clicks(server, 5, "the whole drag")
    assert server.pointer == [(0, 120, 120), (1, 120, 120), (1, 240, 120), (1, 360, 120), (0, 360, 120)]


def test_still_screen_keepalive_and_the_other_commands(world):
    server, proc = world.streaming("--also-task", OTHER)
    world.until(lambda: len(world.inbox.frames) >= 2, "a keepalive", timeout=12)
    first, second = world.inbox.frames[:2]
    assert first[1] == second[1] and second[2] - first[2] <= 8.5
    assert server.requests.count(0) == 1
    settle(server)

    world.inbox.send(type="longpress", x=800, y=450, durationMs=600)
    world.clicks(server, 3, "the right click")
    assert server.pointer == [(0, 960, 540), (4, 960, 540), (0, 960, 540)]

    server.pointer.clear()
    world.inbox.send(type="doubletap", x=5000, y=0)
    world.clicks(server, 6, "the double tap")
    assert [m for m, _, _ in server.pointer] == [0, 1, 0, 0, 1, 0]
    assert {(x, y) for _, x, y in server.pointer} == {(1919, 0)}

    world.inbox.send(type="type", text="a\u00e9\u20ac\t\n")
    world.until(lambda: len(server.keys) >= 10, "the typed text")
    assert server.keys == [(k, d) for k in (0x61, 0xE9, 0x010020AC, 0xFF09, 0xFF0D) for d in (1, 0)]

    server.keys.clear()
    world.inbox.send(type="key", key="ArrowLeft", modifiers=["Control", "Shift", "cmd"])
    world.until(lambda: len(server.keys) >= 8, "the chord")
    assert server.keys == [(0xFFE3, 1), (0xFFE1, 1), (0xFFEB, 1), (0xFF51, 1), (0xFF51, 0),
                           (0xFFEB, 0), (0xFFE1, 0), (0xFFE3, 0)]

    server.keys.clear()
    for name in ("Enter", "Escape", "Delete", "PageDown", "F12", "Space", "x", "Shift"):  # Shift alone is pressed
        world.inbox.send(type="key", key=name)
    world.until(lambda: len(server.keys) >= 16, "the named keys")
    assert [k for k, down in server.keys if down] == [0xFF0D, 0xFF1B, 0xFFFF, 0xFF56, 0xFFC9, 0x20, 0x78, 0xFFE1]

    server.pointer.clear()
    world.inbox.send(type="scroll", x=800, y=450, deltaX=0, deltaY=100)
    world.clicks(server, 3, "one notch down")
    assert server.pointer == [(0, 960, 540), (16, 960, 540), (0, 960, 540)]
    server.pointer.clear()
    world.inbox.send(type="scroll", x=800, y=450, deltaX=-10, deltaY=-100000)
    world.clicks(server, 41, "capped scroll")
    time.sleep(0.2)
    masks = [m for m, _, _ in server.pointer]
    assert masks.count(8) == 20 and masks.count(32) == 0 and len(masks) == 41  # 12 px sideways is no notch yet

    server.pointer.clear()
    world.inbox.send(type="navigate", url="http://example.com/secret-path")
    world.inbox.send(type="pinch", x=1, y=1, scaleFactor=2)
    world.inbox.send(OTHER, type="tap", x=800, y=450)
    world.clicks(server, 3, "a tap from the other task")
    assert server.pointer == [(0, 960, 540), (1, 960, 540), (0, 960, 540)]

    proc.send_signal(signal.SIGTERM)
    code, out, err = world.finish(proc)
    assert code == 0
    assert "navigate" in err and "secret-path" not in out + err and "ArrowLeft" not in out + err


def test_a_gone_extra_task_is_dropped_quietly(world):
    world.inbox.gone.add(OTHER)
    server, proc = world.streaming("--also-task", OTHER)
    settle(server)
    world.inbox.send(type="tap", x=800, y=450)
    world.clicks(server, 3, "the tap")
    assert world.inbox.polls.count(OTHER) == 1 and proc.poll() is None


def test_resize_changes_the_frame_and_the_tap_scale(world):
    server, _ = world.streaming()

    def resize(stream):
        server.image = two_tone(1000, 1000)
        return server.update([struct.pack(">HHHHi", 0, 0, 1000, 1000, -223)])

    server.changes.append(resize)
    world.until(lambda: world.inbox.image().size == (1000, 1000), "the new shape")
    assert near(world.inbox.image().getpixel((750, 500)), BLUE)
    settle(server)
    world.inbox.send(type="tap", x=500, y=999)
    world.clicks(server, 3, "the tap")
    assert server.pointer[-1] == (0, 500, 999)
    assert server.requests.count(0) == 2

    def widen(stream):
        server.image = two_tone(3200, 2000)
        return server.update([struct.pack(">HHHHi", 0, 0, 3200, 2000, -223)])

    server.changes.append(widen)
    world.until(lambda: world.inbox.image().size == (1600, 1000), "the wide shape")
    settle(server)
    world.inbox.send(type="tap", x=800, y=999)
    world.clicks(server, 3, "the tap on the wide shape")
    assert server.pointer[-1] == (0, 1600, 1998)


def test_a_tap_maps_to_the_frame_the_inbox_took(world):
    server, _ = world.streaming()
    settle(server)
    world.inbox.status = 500

    def resize(stream):
        server.image = two_tone(1000, 1000)
        return server.update([struct.pack(">HHHHi", 0, 0, 1000, 1000, -223)])

    server.changes.append(resize)
    world.until(lambda: world.inbox.image().size == (1000, 1000), "the refused frame")
    time.sleep(0.2)
    world.inbox.send(type="tap", x=800, y=450)  # the phone still shows the 1600x900 one
    world.clicks(server, 3, "the tap")
    assert server.pointer[-1] == (0, 960, 540)


def test_dropped_connection_reconnects_then_gives_up(world):
    after, marker = world.marker("after")
    server, proc = world.streaming(after=after)
    server.image.paste(GREEN, (0, 0, 1920, 1080))
    server.drop()
    world.until(lambda: near(world.inbox.image().getpixel((100, 100)), GREEN), "a frame after reconnecting")
    assert server.accepts == 2 and proc.poll() is None
    server.listener.close()
    started = time.monotonic()
    server.drop()
    code, _, err = world.finish(proc)
    assert code == 1 and "lost" in err
    assert 5 < time.monotonic() - started < 12
    assert marker.exists() and world.inbox.deletes == [TASK]


def test_a_black_screen_is_not_a_picture_until_it_wakes(world):
    server = world.vnc(image=Image.new("RGB", (800, 600)))
    world.configure(world.entry(server))
    proc = world.start()
    world.until(lambda: server.requests.count(0) >= 2, "a second full request", timeout=8)
    assert not world.inbox.frames and open(proc.logs[0]).read() == ""
    assert [m for m, _, _ in server.pointer] == [0] * 4  # nudged again
    server.image = two_tone(800, 600)  # nothing is pushed: only a new full request shows it
    world.until(lambda: world.inbox.frames, "the woken display", timeout=8)
    assert near(world.inbox.image(0).getpixel((200, 300)), RED)
    # From here on black is an ordinary picture, also after a reconnect.
    server.paint((0, 0, 800, 600), (0, 0, 0))
    world.until(lambda: world.inbox.image().getbbox() is None, "the black window")
    asked = server.requests.count(0)
    time.sleep(3.5)
    assert server.requests.count(0) == asked
    count = len(world.inbox.frames)
    server.drop()
    world.until(lambda: server.accepts == 2 and len(world.inbox.frames) > count, "black after a reconnect", timeout=9)
    assert proc.poll() is None


@pytest.mark.parametrize("args", [[], ["--check"]])
def test_only_black_is_an_error_and_posts_nothing(world, args):
    server = world.vnc(image=Image.new("RGB", (800, 600)))
    after, marker = world.marker("after")
    world.configure(world.entry(server, after=after))
    code, out, err = world.run(*args, PA_TEST_FIRST_PICTURE_S="4")
    assert code == 4 and out == "" and not world.inbox.frames
    assert ("only a black screen from Example PC: its display is off, or it does not allow "
            "screen sharing to see the screen") in err
    assert server.auth_ok == 1 and server.requests.count(0) == 2 and marker.exists()


def test_failing_after_does_not_hide_the_reason(world):
    server = world.vnc(silent=True)
    after, marker = world.marker("after", "raise SystemExit(9)")
    world.configure(world.entry(server, after=after))
    code, _, err = world.run(PA_TEST_FIRST_PICTURE_S="1")
    assert code == 4 and "after failed with exit 9" in err and marker.exists()


def test_input_during_a_reconnect_does_not_break_it(world):
    server, proc = world.streaming()
    server.drop()
    time.sleep(0.3)
    world.inbox.send(type="type", text="a")
    server.image.paste(GREEN, (0, 0, 1920, 1080))
    world.until(lambda: near(world.inbox.image().getpixel((100, 100)), GREEN), "a frame after reconnecting")
    assert server.keys == [] and server.accepts == 2 and proc.poll() is None


def test_unknown_server_message_is_a_clear_error(world):
    server, proc = world.streaming()
    server.changes.append(lambda stream: b"\x63")
    code, _, err = world.finish(proc)
    assert code == 1 and "unsupported server message 99" in err and server.accepts == 1


@pytest.mark.parametrize("status,code", [(401, 1), (500, 5)])
def test_refused_frames_end_the_run(world, status, code):
    world.inbox.status = status
    server = world.vnc()
    world.configure(world.entry(server))
    got, out, err = world.run()
    assert got == code, err
    assert out == "" and len(world.inbox.frames) == (1 if status == 401 else 5)


def test_a_large_picture_is_kept_under_the_cap(world):
    noise = Image.frombytes("RGB", (1920, 1080), random.Random(1).randbytes(1920 * 1080 * 3))
    world.streaming("--quality", "90", server=world.vnc(image=noise))
    assert len(world.inbox.frames[0][1]) <= 512 * 1024


def test_check_reports_and_posts_nothing(world):
    server = world.vnc(image=two_tone(800, 600))
    before, pre = world.marker("before")
    after, post = world.marker("after")
    world.configure(world.entry(server, before=before, after=after))
    code, out, err = world.run("--check", PA_SCREENCAST_INGEST_TOKEN="")
    assert code == 0, err
    assert json.loads(out) == {"ok": True, "machine": "example-pc", "label": "Example PC",
                               "width": 800, "height": 600}
    assert not world.inbox.frames and not world.inbox.polls and not world.inbox.deletes
    assert pre.exists() and post.exists()


def rect(x, y, width, height, encoding, rest=b""):
    return struct.pack(">HHHHi", x, y, width, height, encoding) + rest


def bomb(stream):
    data = b"".join(stream.compress(bytes(1 << 20)) for _ in range(512)) + stream.flush(zlib.Z_SYNC_FLUSH)
    return Vnc.update([rect(0, 0, 10, 10, 6, struct.pack(">I", len(data)) + data)])


HOSTILE = {
    "huge desktop": {"size": (65535, 65535)},
    "empty desktop": {"size": (0, 0), "first": lambda s: Vnc.update([rect(0, 0, 1, 1, 0, b"\xff" * 4)])},
    "huge resize": {"first": lambda s: Vnc.update([rect(0, 0, 65535, 65535, -223)])},
    "huge raw rectangle": {"first": lambda s: Vnc.update([rect(0, 0, 20000, 20000, 0, bytes(600 << 20))])},
    "huge copy": {"first": lambda s: Vnc.update([rect(0, 0, 30000, 30000, 1, bytes(4))])},
    "copy from outside": {"first": lambda s: Vnc.update([rect(0, 0, 10, 10, 1, struct.pack(">HH", 1915, 0))])},
    "outside the desktop": {"first": lambda s: Vnc.update([rect(5000, 5000, 1, 1, 0, b"\xff" * 4)])},
    "zlib bomb": {"first": bomb},
    "huge zlib length": {"first": lambda s: Vnc.update([rect(0, 0, 10, 10, 6, b"\xff" * 4 + bytes(600 << 20))])},
}


@pytest.mark.parametrize("name", HOSTILE)
def test_impossible_sizes_are_refused(world, name):
    server = world.vnc(**HOSTILE[name])
    after, marker = world.marker("after")
    world.configure(world.entry(server, after=after))
    proc = world.start("--check", PA_TEST_FIRST_PICTURE_S="20")
    peak = 0
    while proc.poll() is None:
        rss = subprocess.run(["ps", "-o", "rss=", "-p", str(proc.pid)], capture_output=True, text=True).stdout
        peak = max(peak, int(rss.strip() or 0) // 1024)
        time.sleep(0.05)
    code, out, err = world.finish(proc)
    assert (code, out) == (1, "") and "size" in err, (code, out, err, "peak %d MiB" % peak)
    assert peak < 400 and marker.exists()


def test_a_huge_clipboard_is_not_kept(world):
    server, proc = world.streaming()
    server.changes.append(lambda stream: struct.pack(">BxxxI", 3, 600 << 20) + bytes(600 << 20)
                          + server.update([server.zrect(stream, (0, 0, 10, 10))]))
    count, peak = server.requests.count(1), 0
    while server.requests.count(1) == count:
        rss = subprocess.run(["ps", "-o", "rss=", "-p", str(proc.pid)], capture_output=True, text=True).stdout
        peak = max(peak, int(rss) // 1024)
    assert peak < 400


def test_a_huge_sign_in_key_cannot_freeze_the_run(world):
    server = world.vnc(auth="ard", key_bytes=65535)
    after, marker = world.marker("after")
    world.configure(world.entry(server, after=after))
    code, _, err = world.finish(world.start(PA_TEST_FIRST_PICTURE_S="2"), timeout=10)
    assert code == 1 and "key" in err and marker.exists()


def test_a_message_that_stops_halfway_reconnects(world):
    server = world.vnc()
    world.configure(world.entry(server))
    world.start(PA_TEST_FIRST_PICTURE_S="2")
    world.until(lambda: world.inbox.frames, "a first frame")
    time.sleep(3)
    assert server.accepts == 1  # a still screen is not a stall
    server.changes.append(lambda stream: server.update([rect(0, 0, 1920, 1080, 0, bytes(100))]))
    world.until(lambda: server.accepts == 2, "a reconnect", timeout=9)


def test_a_signal_during_before_leaves_after_the_last_word(world):
    server, order = world.vnc(), world.tmp / "order"
    late = "import time; time.sleep(1.5); open(%r, 'a').write('on ')" % str(order)
    before, started = world.marker("before", "import subprocess, sys; subprocess.run([sys.executable, '-c', %r])" % late)
    after, _ = world.marker("after", "open(%r, 'a').write('off ')" % str(order))
    world.configure(world.entry(server, before=before, after=after))
    proc = world.start()
    world.until(started.exists, "before")
    proc.send_signal(signal.SIGTERM)
    code, _, err = world.finish(proc)
    time.sleep(2)
    assert code == 0 and order.read_text() == "on off " and server.accepts == 0, err


def test_a_before_that_hangs_is_ended_after_a_signal(world):
    before, started = world.marker("before", "import time; time.sleep(600)")
    after, marker = world.marker("after")
    world.configure(world.entry(world.vnc(), before=before, after=after))
    proc = world.start()
    world.until(started.exists, "before")
    proc.send_signal(signal.SIGTERM)
    assert world.finish(proc, timeout=20)[0] == 0 and marker.exists()


def test_after_finishes_when_nobody_reads_the_output_any_more(world):
    marker, script = world.tmp / "off", world.tmp / "off.sh"
    script.write_text("#!/bin/sh\necho one\necho two\necho off > '%s'\n" % marker)
    script.chmod(0o755)
    server = world.vnc()
    world.configure(world.entry(server, after=[str(script)]))
    ours, theirs = os.pipe()
    proc = subprocess.Popen([sys.executable, SCRIPT, "--task", TASK, "--machine", "example-pc"],
                            stdout=theirs, stderr=theirs, env=world.env())
    os.close(theirs)
    world.until(lambda: world.inbox.frames, "a first frame")
    os.close(ours)
    proc.send_signal(signal.SIGHUP)
    proc.wait(10)
    assert marker.exists()


def test_a_signal_while_connecting_ends_at_once(world):
    listener, waiting = socket.socket(), []
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    with pytest.raises(TimeoutError):  # fill the queue: the next connect gets no answer
        while len(waiting) < 300:
            waiting.append(socket.create_connection(listener.getsockname(), timeout=1))
    server = world.vnc()
    before, started = world.marker("before")
    after, marker = world.marker("after")
    world.configure(world.entry(server, port=listener.getsockname()[1], before=before, after=after))
    proc = world.start()
    world.until(started.exists, "before")
    time.sleep(1)
    begun = time.monotonic()
    proc.send_signal(signal.SIGTERM)
    code, _, err = world.finish(proc)
    for s in (listener, *waiting):
        s.close()
    assert code == 0 and marker.exists() and time.monotonic() - begun < 5, err


def test_the_release_arrives_while_a_picture_is_on_its_way(world):
    server, proc = world.streaming()
    settle(server)
    world.inbox.send(type="dragstart", x=100, y=100)
    world.clicks(server, 2, "the drag")
    server.slow = True  # the picture takes about a second
    server.changes.append(lambda stream: server.update([rect(0, 0, 1920, 1080, 0, bytes(1920 * 1080 * 4))]))
    world.until(lambda: not server.changes, "the slow picture")
    time.sleep(0.2)
    proc.send_signal(signal.SIGTERM)
    assert world.finish(proc)[0] == 0
    time.sleep(1.5)
    assert server.pointer[-1] == (0, 120, 120)


def test_ctrl_c_reaches_the_release_through_a_transport(world):
    server = world.vnc()
    relay = world.script("relay.py", RELAY % str(world.tmp / "asked"))
    world.configure(world.entry(server, host=None, port=None, transport=[relay, str(server.port)]))
    proc = world.start(own_group=True)
    world.until(lambda: world.inbox.frames, "a first frame")
    settle(server)
    world.inbox.send(type="dragstart", x=100, y=100)
    world.clicks(server, 2, "the drag")
    os.killpg(proc.pid, signal.SIGINT)  # a terminal signals the whole group
    assert world.finish(proc)[0] == 0
    time.sleep(0.3)
    assert server.pointer[-1] == (0, 120, 120)


def test_the_guard_decides_again_on_a_reconnect(world):
    server, runs = world.vnc(), world.tmp / "runs"
    guard = world.script("guard.py", "import os, sys\nif os.path.exists(%r):\n    sys.exit('example refusal')\nopen(%r, 'w')\n"
                         % (str(runs), str(runs)) + RELAY % str(world.tmp / "asked"))
    world.configure(world.entry(server, host=None, port=None, transport=[guard, str(server.port)]))
    proc = world.start()
    world.until(lambda: world.inbox.frames, "a first frame")
    server.drop()
    code, _, err = world.finish(proc)
    assert code == 3 and "example refusal" in err and server.accepts == 1


def test_bad_input_is_named_by_type_only(world):
    server, proc = world.streaming()
    settle(server)
    world.inbox.send(type="tap", x="secret-x", y=77123)
    world.inbox.send(type="type", text=["secret-text"])
    world.inbox.send(type="type", text="secret-text")
    world.inbox.send(type="key", key="secret-key")
    world.inbox.send(type="secret-type")
    world.inbox.send(type="tap", x=800, y=450)
    world.clicks(server, 3, "a tap after them")
    proc.send_signal(signal.SIGTERM)
    code, out, err = world.finish(proc)
    assert code == 0 and "input tap failed" in err
    assert "secret" not in out + err and "77123" not in out + err


def test_task_ids_are_plain_words(world):
    """A login guard may read its parent's command line: nothing but an id belongs there."""
    server = world.vnc()
    world.configure(world.entry(server))
    code, _, err = world.run("--also-task", "x -i /home/example/.ssh/other-key y")
    assert code == 2 and "--also-task" in err and server.accepts == 0


def test_help_says_when_to_use_it(world):
    done = subprocess.run([sys.executable, SCRIPT, "--help"], env=world.env(), capture_output=True, text=True, timeout=20)
    assert done.returncode == 0 and "never go around it" in done.stdout and "SIGTERM" in done.stdout


def test_port_and_token_fall_back_to_config_yaml(tmp_path):
    spec = importlib.util.spec_from_file_location("machine_screen_bridge", SCRIPT)
    bridge = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bridge)
    env = {"PA_HOME": str(tmp_path)}
    (tmp_path / "config.yaml").write_text(
        'other:\n  port: 1\nvoice_inbox:\n  port: 4321\n  screencast_ingest_token: "quoted-token"\n')
    assert bridge.inbox_settings(env) == (4321, "quoted-token")
    assert bridge.inbox_settings(dict(env, VOICE_INBOX_PORT="5", PA_SCREENCAST_INGEST_TOKEN="t")) == (5, "t")
    (tmp_path / "config.yaml").write_text("screencast_ingest_token: abc\n")
    assert bridge.inbox_settings(env) == (8787, "abc")


# --- one display at a time ----------------------------------------------------

def screens(*sizes):
    colours = [(RED, BLUE), (GREEN, YELLOW), (PURPLE, RED)]
    return [two_tone_of(width, height, *pair) for (width, height), pair in zip(sizes, colours)]


def shown(world, index=-1):
    return world.inbox.image(index).size, world.inbox.frames[index][3]


def until_shown(world, size, header):
    world.until(lambda: world.inbox.frames and shown(world) == (size, header), "a frame %s %s" % (size, header))


def history(world):
    out = []
    for n in range(len(world.inbox.frames)):
        if not out or out[-1] != shown(world, n):
            out.append(shown(world, n))
    return out


def not_black(world):
    for n in range(len(world.inbox.frames)):
        image = world.inbox.image(n)
        for x in (10, image.width // 4, image.width * 3 // 4, image.width - 10):
            assert max(image.getpixel((x, image.height // 2))) > 100, "frame %d is partly black" % n


def test_two_displays_are_shown_one_at_a_time(world):
    server, proc = world.streaming(server=world.vnc(displays=screens((1200, 900), (2000, 900))))
    assert shown(world, 0) == ((1200, 900), "2;1")
    assert near(world.inbox.image(0).getpixel((900, 450)), BLUE)

    world.inbox.send(type="display", index=2)
    until_shown(world, (1600, 720), "2;2")
    assert near(world.inbox.image().getpixel((400, 360)), GREEN)
    assert near(world.inbox.image().getpixel((1200, 360)), YELLOW)
    settle(server)
    world.inbox.send(type="tap", x=800, y=360)
    world.clicks(server, 3, "the tap on display 2")
    assert server.pointer == [(0, 1000, 450), (1, 1000, 450), (0, 1000, 450)]

    world.inbox.send(type="display", index=0)
    until_shown(world, (1600, 450), "2;0")
    assert near(world.inbox.image().getpixel((100, 200)), RED)
    assert near(world.inbox.image().getpixel((1500, 200)), YELLOW)
    time.sleep(0.5)
    assert history(world) == [((1200, 900), "2;1"), ((1600, 720), "2;2"), ((1600, 450), "2;0")]
    assert server.chosen == [(0, 101), (0, 102), (1, 0)]
    not_black(world)

    count = len(server.chosen)
    world.inbox.send(type="display", index=0)  # already shown
    world.inbox.send(type="display", index=1)
    until_shown(world, (1200, 900), "2;1")
    assert server.chosen[count:] == [(0, 101)]


def test_two_displays_of_the_same_size_still_switch(world):
    server, _ = world.streaming(server=world.vnc(displays=screens((1200, 900), (1200, 900))))
    world.inbox.send(type="display", index=2)
    until_shown(world, (1200, 900), "2;2")
    assert near(world.inbox.image().getpixel((300, 450)), GREEN)
    assert history(world) == [((1200, 900), "2;1"), ((1200, 900), "2;2")]
    not_black(world)


def test_the_chosen_display_is_chosen_again_after_a_drop(world):
    server, proc = world.streaming(server=world.vnc(displays=screens((1200, 900), (1000, 800))))
    world.inbox.send(type="display", index=2)
    until_shown(world, (1000, 800), "2;2")
    count = len(world.inbox.frames)
    server.drop()
    world.until(lambda: server.accepts == 2 and len(world.inbox.frames) > count, "a frame after reconnecting")
    assert server.chosen == [(0, 101), (0, 102), (0, 102)]
    assert {shown(world, n) for n in range(count, len(world.inbox.frames))} == {((1000, 800), "2;2")}


def test_a_display_that_is_gone_after_a_drop_falls_back_to_the_first(world):
    server, proc = world.streaming(server=world.vnc(displays=screens((1200, 900), (1000, 800), (900, 700))))
    world.inbox.send(type="display", index=3)
    until_shown(world, (900, 700), "3;3")
    server.displays = server.displays[:2]
    server.drop()
    until_shown(world, (1200, 900), "2;1")
    assert proc.poll() is None


@pytest.mark.parametrize("one", [True, False])
def test_one_display_and_a_server_without_the_list_stay_as_before(world, one):
    server = world.vnc(displays=[two_tone(1920, 1080)]) if one else world.vnc()
    server, proc = world.streaming(server=server)
    assert shown(world) == ((1600, 900), None)
    settle(server)
    world.inbox.send(type="display", index=1)
    world.inbox.send(type="display", index=0)
    world.inbox.send(type="tap", x=800, y=450)
    world.clicks(server, 3, "the tap")
    assert server.pointer == [(0, 960, 540), (1, 960, 540), (0, 960, 540)]
    proc.send_signal(signal.SIGTERM)
    code, _, err = world.finish(proc)
    assert code == 0 and err.count("input display ignored") == 2
    assert server.chosen == [] and {f[3] for f in world.inbox.frames} == {None}


def test_view_only_changes_the_display_and_nothing_else(world):
    server, proc = world.streaming("--view-only", server=world.vnc(displays=screens((1200, 900), (1000, 800))))
    settle(server)
    world.inbox.send(type="tap", x=100, y=100)
    world.inbox.send(type="dragstart", x=100, y=100)
    world.inbox.send(type="type", text="a")
    world.inbox.send(type="key", key="Enter")
    server.input.clear()  # cut text and keys land here too
    world.inbox.send(type="rightclick", x=100, y=100)  # while the first frame's mapping still stands
    world.inbox.send(type="clipboard", text="exmpl text")
    world.inbox.send(type="display", index=2)
    until_shown(world, (1000, 800), "2;2")
    world.inbox.send(type="tap", x=100, y=100)
    world.inbox.send(type="display", index=1)
    until_shown(world, (1200, 900), "2;1")
    assert server.input == [] and not world.copied.exists()
    assert server.pointer == [] and server.keys == []
    proc.send_signal(signal.SIGTERM)
    code, _, err = world.finish(proc)
    assert code == 0 and "ignored" not in err and "failed" not in err


def test_a_bad_display_index_changes_nothing(world):
    server, proc = world.streaming(server=world.vnc(displays=screens((1200, 900), (1000, 800))))
    settle(server)
    for bad in ({"index": 7}, {"index": -1}, {"index": "2"}, {"index": True}, {}):
        world.inbox.send(type="display", **bad)
    world.inbox.send(type="tap", x=600, y=450)
    world.clicks(server, 3, "the tap")
    assert server.pointer == [(0, 600, 450), (1, 600, 450), (0, 600, 450)]
    assert server.chosen == [(0, 101)] and proc.poll() is None
    proc.send_signal(signal.SIGTERM)
    assert world.finish(proc)[2].count("input display ignored") == 5


def test_a_held_drag_is_released_before_the_switch(world):
    server, _ = world.streaming(server=world.vnc(displays=screens((1200, 900), (1000, 800))))
    settle(server)
    server.events.clear()
    world.inbox.send(type="dragstart", x=100, y=100)
    world.inbox.send(type="display", index=2)
    until_shown(world, (1000, 800), "2;2")
    assert server.events == [(0, 100, 100), (1, 100, 100), (0, 100, 100), "display"]


def test_all_together_does_not_wait_for_the_corner_no_display_covers(world):
    server, _ = world.streaming(server=world.vnc(displays=screens((1200, 900), (1000, 600))))
    world.inbox.send(type="display", index=0)
    until_shown(world, (1600, 655), "2;0")
    assert near(world.inbox.image().getpixel((100, 200)), RED)
    assert near(world.inbox.image().getpixel((1500, 200)), YELLOW)
    assert max(world.inbox.image().getpixel((1500, 600))) < 40  # the corner


# --- an inbox that restarts ---------------------------------------------------

@pytest.mark.parametrize("gap", [3, 7])
def test_an_inbox_restart_is_waited_out(world, gap):
    server, proc = world.streaming()
    settle(server)
    world.inbox.send(type="tap", x=800, y=450)
    world.clicks(server, 3, "a tap before")
    world.inbox.stop()
    server.paint((0, 0, 480, 270), GREEN)
    time.sleep(gap)
    assert proc.poll() is None
    world.inbox.restart()
    world.until(lambda: near(world.inbox.image().getpixel((100, 100)), GREEN), "the picture after the restart")
    server.pointer.clear()
    world.inbox.send(type="tap", x=800, y=450)
    world.clicks(server, 3, "a tap after the restart")


def test_an_inbox_that_stays_away_ends_the_run(world):
    server = world.vnc()
    world.configure(world.entry(server))
    proc = world.start(PA_TEST_GONE_S="2")
    world.until(lambda: world.inbox.frames, "a first frame")
    world.inbox.stop()
    server.paint((0, 0, 480, 270), GREEN)
    begun = time.monotonic()
    code, _, err = world.finish(proc)
    assert code == 5 and "no answer" in err
    assert 2 <= server.ended - begun < 4.2  # five tries in a row would take longer


def test_the_default_width_is_2880(world):
    server = world.vnc(image=two_tone(3200, 1800))
    world.configure(world.entry(server))
    world.start(width=None)
    world.until(lambda: world.inbox.frames, "a first frame")
    assert world.inbox.image().size == (2880, 1620)


def test_too_many_displays_are_refused(world):
    entries = struct.pack(">HHIH", 1920, 1080, 0, 17) + bytes(28 * 17)
    server = world.vnc(first=lambda s: Vnc.update([rect(0, 0, 1920, 1080, 1101, entries)]))
    world.configure(world.entry(server))
    code, _, err = world.run("--check")
    assert code == 1 and "displays" in err


# --- hands: scrolling, moving, modifiers --------------------------------------

def test_mac_scroll_is_one_click_per_desktop_pixel(world):
    server = world.vnc(auth="ard")
    server, _ = world.streaming("--max-width", "960", server=server)
    assert world.inbox.image().size == (960, 540)
    settle(server)
    world.inbox.send(type="scroll", x=480, y=270, deltaX=50, deltaY=150)
    world.clicks(server, 601, "300 clicks down")
    time.sleep(0.3)
    assert server.pointer == [(0, 960, 540)] + [(16, 960, 540), (0, 960, 540)] * 300


def test_mac_scroll_keeps_the_rest_until_the_direction_changes(world):
    server, _ = world.streaming("--max-width", "1920", server=world.vnc(auth="ard"))
    settle(server)
    for _ in range(6):
        world.inbox.send(type="scroll", x=800, y=450, deltaX=0, deltaY=0.4)
    world.clicks(server, 10, "two clicks from six small scrolls")
    time.sleep(0.3)
    assert [m for m, _, _ in server.pointer].count(16) == 2 and len(server.pointer) == 10
    server.pointer.clear()
    world.inbox.send(type="scroll", x=800, y=450, deltaX=0, deltaY=-1.2)  # 0.4 down is still kept
    world.clicks(server, 3, "one click up")
    time.sleep(0.3)
    assert server.pointer == [(0, 800, 450), (8, 800, 450), (0, 800, 450)]


def test_other_computer_scrolls_one_click_per_hundred_pixels(world):
    server, _ = world.streaming("--max-width", "1920")
    settle(server)
    world.inbox.send(type="scroll", x=800, y=450, deltaX=0, deltaY=60)
    world.inbox.send(type="scroll", x=800, y=450, deltaX=0, deltaY=60)
    world.inbox.send(type="scroll", x=800, y=450, deltaX=100, deltaY=0)
    world.clicks(server, 7, "one click down, one sideways")
    time.sleep(0.3)
    at = (800, 450)
    assert server.pointer == [(0, *at), (0, *at), (16, *at), (0, *at), (0, *at), (64, *at), (0, *at)]


@pytest.mark.parametrize("auth, delta, most", [("ard", 5000, 3000), ("vnc", 5000, 20)])
def test_one_huge_scroll_is_capped(world, auth, delta, most):
    server, _ = world.streaming("--max-width", "1920", server=world.vnc(auth=auth))
    settle(server)
    world.inbox.send(type="scroll", x=800, y=450, deltaX=0, deltaY=delta)
    world.inbox.send(type="move", x=100, y=100)  # arrives last: every click is in by then
    world.until(lambda: server.pointer[-1:] == [(0, 100, 100)], "the move after the scroll")
    assert [m for m, _, _ in server.pointer].count(16) == most


def test_part_of_a_scroll_step_is_forgotten_after_a_second(world):
    server, _ = world.streaming("--max-width", "1920", server=world.vnc(auth="ard"))
    settle(server)
    world.inbox.send(type="scroll", x=800, y=450, deltaX=0, deltaY=0.6)
    world.clicks(server, 1, "the first small scroll")
    time.sleep(1.5)  # past the rest time: another gesture
    world.inbox.send(type="scroll", x=800, y=450, deltaX=0, deltaY=0.6)
    world.inbox.send(type="move", x=100, y=100)
    world.until(lambda: server.pointer[-1:] == [(0, 100, 100)], "the move after the scrolls")
    assert server.pointer == [(0, 800, 450), (0, 800, 450), (0, 100, 100)]


def test_a_click_that_fails_halfway_lets_the_modifiers_go():
    # Only a failing write can break a click itself, so the connection is stood in for here.
    spec = importlib.util.spec_from_file_location("machine_screen_bridge", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    args = module.parse_args(["--task", TASK, "--machine", "example-pc"])
    bridge = module.Bridge(args, {"auth": "vnc"}, PASSWORD, 1, TOKEN)
    written = []

    class Writer:
        def write(self, data):
            if data[:2] == bytes([5, 1]):  # the left button going down
                raise RuntimeError("the click failed")
            written.append(data)

    bridge.writer, bridge.image, bridge.mapping = Writer(), two_tone(1920, 1080), (1920, 1080, 1920, 1080)
    with pytest.raises(RuntimeError):
        bridge.inject("tap", {"x": 800, "y": 450, "modifiers": ["Shift"]})
    keys = [struct.unpack(">BBxxI", d)[1:] for d in written if d[0] == 4]
    assert keys == [(1, 0xFFE1), (0, 0xFFE1)]


def test_a_tap_with_a_broken_modifier_leaves_none_held(world):
    server, proc = world.streaming()
    settle(server)
    server.input.clear()
    world.inbox.send(type="tap", x=800, y=450, modifiers=["Shift", 7])  # fails with Shift already down
    world.inbox.send(type="tap", x=800, y=450)
    world.until(lambda: len(server.input) >= 6, "the tap after the broken one")
    # Looked at while running: the end of a run would release the key anyway.
    assert server.input == [("button", 0), ("key", 0xFFE1, 1), ("key", 0xFFE1, 0),
                            ("button", 0), ("button", 1), ("button", 0)]
    proc.send_signal(signal.SIGTERM)
    assert "input tap failed" in world.finish(proc)[2]


def test_move_moves_the_pointer_and_presses_nothing(world):
    server, _ = world.streaming()
    settle(server)
    world.inbox.send(type="move", x=100, y=100)
    world.inbox.send(type="dragstart", x=200, y=100)
    world.inbox.send(type="move", x=300, y=100)
    world.inbox.send(type="dragend", x=300, y=100)
    world.clicks(server, 6, "a move, then a drag")
    assert server.pointer == [(0, 120, 120), (0, 240, 120), (1, 240, 120), (1, 360, 120),
                              (1, 360, 120), (0, 360, 120)]


@pytest.mark.parametrize("auth, alt", [("ard", 0xFFE7), ("vnc", 0xFFE9)])
def test_taps_hold_their_modifiers_around_the_clicks(world, auth, alt):
    server, _ = world.streaming(server=world.vnc(auth=auth))
    settle(server)
    server.input.clear()

    def held(buttons, *keys):
        return ([("button", 0)] + [("key", k, 1) for k in keys] + [("button", b) for b in buttons]
                + [("key", k, 0) for k in reversed(keys)])

    want = (held((1, 0), 0xFFE1, 0xFFEB, alt) + held((1, 0, 0, 1, 0), 0xFFE1) + held((4, 0), alt))
    world.inbox.send(type="tap", x=800, y=450, modifiers=["Shift", "Meta", "Alt"])
    world.inbox.send(type="doubletap", x=800, y=450, modifiers=["Shift"])
    world.inbox.send(type="longpress", x=800, y=450, modifiers=["Option"])
    world.until(lambda: len(server.input) >= len(want), "the held clicks")
    time.sleep(0.2)
    assert server.input == want


def test_shift_gives_a_capital_and_a_modifier_can_be_pressed_alone(world):
    server, _ = world.streaming()
    world.inbox.send(type="key", key="a", modifiers=["Meta", "Shift"])
    world.inbox.send(type="key", key="Meta")
    world.until(lambda: len(server.keys) >= 8, "the chord and the key alone")
    assert server.keys == [(0xFFEB, 1), (0xFFE1, 1), (0x41, 1), (0x41, 0), (0xFFE1, 0), (0xFFEB, 0),
                           (0xFFEB, 1), (0xFFEB, 0)]


@pytest.mark.parametrize("auth, kind", [("ard", "mac"), ("vnc", "other")])
def test_every_frame_says_what_kind_of_computer_it_is(world, auth, kind):
    server, _ = world.streaming(server=world.vnc(auth=auth))
    server.paint((0, 0, 480, 270), GREEN)
    world.until(lambda: len(world.inbox.frames) >= 2, "a second frame")
    assert {f[4] for f in world.inbox.frames} == {kind}


# --- right click and the phone's clipboard ------------------------------------

HINDI = "\u0928\u092e\u0938\u094d\u0924\u0947 \u00e9\nline 2"
darwin_only = pytest.mark.skipif(sys.platform != "darwin", reason="pbcopy is a Mac's")


def typed(text):
    """What typing the text looks like to the server."""
    keys = [0xFF0D if c == "\n" else ord(c) if ord(c) <= 0xFF else 0x01000000 | ord(c) for c in text]
    return [("key", k, down) for k in keys for down in (1, 0)]


def chord(modifier, key="v"):
    return [("key", modifier, 1), ("key", ord(key), 1), ("key", ord(key), 0), ("key", modifier, 0)]


def sent(world, server, want, text, at_first_key=None):
    """Sends the text as the clipboard; the server must see exactly this, and no log the text."""
    proc = world.procs[-1]
    settle(server)
    server.input.clear()
    world.inbox.send(type="clipboard", text=text)
    if at_first_key:
        world.until(lambda: server.input, "the first key")
        at_first_key()
    world.until(lambda: len(server.input) >= len(want), "the clipboard")
    time.sleep(0.4)
    assert server.input == want
    proc.send_signal(signal.SIGTERM)
    code, out, err = world.finish(proc)
    assert code == 0 and "line 2" not in out + err and "ignored" not in err and "failed" not in err


def test_rightclick_is_the_right_button_with_the_modifiers_held(world):
    server, _ = world.streaming()
    settle(server)
    server.input.clear()
    world.inbox.send(type="rightclick", x=800, y=450, modifiers=["Shift"])
    want = [("button", 0), ("key", 0xFFE1, 1), ("button", 4), ("button", 0), ("key", 0xFFE1, 0)]
    world.until(lambda: len(server.input) >= len(want), "the right click")
    time.sleep(0.2)
    assert server.input == want and server.pointer[-1] == (0, 960, 540)


@darwin_only
def test_this_mac_gets_the_clipboard_and_then_cmd_v(world):
    # A slow pbcopy: a paste that did not wait for it would arrive before the file.
    world.pbcopy = world.script("slow.py", "import time\ntime.sleep(0.5)\n" + Path(world.pbcopy).read_text().split("\n", 1)[1])
    server, _ = world.streaming(server=world.vnc(auth="ard"))
    seen = []
    sent(world, server, chord(0xFFEB), HINDI, at_first_key=lambda: seen.append(world.copied.exists()))
    assert seen == [True]
    assert world.copied.read_bytes() == HINDI.encode("utf-8")
    assert (world.tmp / "copied-lang").read_text() == "en_US.UTF-8"


@darwin_only
def test_a_failing_pbcopy_is_typed_instead(world):
    world.pbcopy = world.script("broken.py", "import sys\nsys.exit(1)\n")
    server, _ = world.streaming(server=world.vnc(auth="ard"))
    sent(world, server, typed(HINDI), HINDI)


def test_a_mac_over_a_transport_is_typed_into(world):
    server = world.vnc(auth="ard")
    relay = world.script("relay.py", RELAY % str(world.tmp / "asked"))
    world.configure(world.entry(server, host=None, port=None, transport=[relay, str(server.port)]))
    world.start()
    world.until(lambda: world.inbox.frames, "a frame through the transport")
    sent(world, server, typed(HINDI), HINDI)
    assert not world.copied.exists()


def test_another_computer_gets_cut_text_and_then_ctrl_v(world):
    server, _ = world.streaming()
    sent(world, server, [("cut", b"\xe9\nline 2")] + chord(0xFFE3), "\u00e9\r\nline 2")
    assert not world.copied.exists()


def test_another_computer_is_typed_into_when_latin_1_cannot_hold_the_text(world):
    server, _ = world.streaming()
    sent(world, server, typed(HINDI), HINDI)
