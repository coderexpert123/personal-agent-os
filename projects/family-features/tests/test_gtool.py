"""gtool.py and transcribe.py through their command lines, with fake Google and fake Groq.

Run: python -m pytest projects/family-features/tests/test_gtool.py -q
"""
import base64
import json
import os
import shutil
import subprocess
import sys
import threading
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pikepdf
import pytest

PROJECT = Path(__file__).resolve().parents[1]
GTOOL = PROJECT / "scripts" / "gtool.py"
TRANSCRIBE = PROJECT / "scripts" / "transcribe.py"
KEY = "test-key-not-real"

FAKE_AUTH = '''
from pathlib import Path
import os

def get_credentials():
    print("[google_auth] Token refreshed. New expiry: later", flush=True)
    text = (Path(os.environ["PA_HOME"]) / "google-token.json").read_text()
    if "revoked" in text:
        raise RuntimeError("Google token is missing or invalid (last refresh error: invalid_grant).")
    return object()
'''

# A tiny Gmail and People service that keeps its data in one JSON file.
FAKE_DISCOVERY = '''
import json, os
from pathlib import Path

class Call:
    def __init__(self, result):
        self.result = result
    def execute(self):
        return self.result

class Service:
    def __init__(self, path=()):
        self.path = path
    def __getattr__(self, name):
        def step(**kw):
            path = self.path + (name,)
            if name in ("users", "messages", "attachments", "people") and not kw:
                return Service(path)
            return Call(answer(".".join(path), kw))
        return step

def answer(verb, kw):
    file = Path(os.environ["FAKE_GOOGLE_STATE"])
    state = json.loads(file.read_text())
    state["calls"].append([verb, kw])
    mails = state["mails"]
    if verb == "users.messages.list":
        out = {"messages": [{"id": i} for i, m in mails.items() if kw["q"] in json.dumps(m["payload"]["headers"])]}
    elif verb == "users.messages.get":
        out = mails[kw["id"]]
    elif verb == "users.messages.attachments.get":
        out = {"data": state["files"][kw["id"]]}
    elif verb == "people.searchContacts":
        q = kw["query"].lower()
        out = {"results": [{"person": p} for p in state["people"] if q and q in p["names"][0]["displayName"].lower()]}
    elif verb == "people.createContact":
        person = dict(kw["body"], resourceName="people/c%d" % len(state["people"]))
        person["names"] = [{"displayName": person["names"][0]["unstructuredName"]}]
        state["people"].append(person)
        out = person
    elif verb == "people.get":
        out = [p for p in state["people"] if p["resourceName"] == kw["resourceName"]][0]
    else:
        raise AssertionError("unexpected call " + verb)
    file.write_text(json.dumps(state))
    return out

def build(api, version, credentials=None):
    assert credentials is not None
    return Service()
'''


def b64(data):
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def mail(ident, subject, body, attachments=()):
    parts = [{"mimeType": "text/html", "filename": "",
              "body": {"data": b64(("<style>x{}</style><p>%s</p>" % body).encode())}}]
    for name, ref in attachments:
        parts.append({"mimeType": "application/pdf", "filename": name, "body": {"attachmentId": ref, "size": 5}})
    headers = [("From", "Bank <alerts@example.com>"), ("To", "me@example.com"), ("Subject", subject),
               ("Date", "Mon, 28 Dec 2026 10:00:00 +0000"), ("Message-ID", "<%s@example.com>" % ident)]
    return {"id": ident, "threadId": "t-" + ident, "snippet": body[:40], "labelIds": ["UNREAD"],
            "payload": {"mimeType": "multipart/mixed", "parts": parts,
                        "headers": [{"name": n, "value": v} for n, v in headers]}}


class Box:
    """One throwaway account: its own HOME and PA_HOME, so no real account is reachable."""

    def __init__(self, root):
        self.home = root / "home"
        self.pa = self.home / ".pa"
        self.pa.mkdir(parents=True)
        (self.pa / "google_auth.py").write_text(FAKE_AUTH)
        fake = root / "fake" / "googleapiclient"
        fake.mkdir(parents=True)
        (fake / "__init__.py").write_text("")
        (fake / "discovery.py").write_text(FAKE_DISCOVERY)
        self.state = root / "state.json"
        self.save({"mails": {}, "files": {}, "people": [], "calls": []})
        self.env = {"HOME": str(self.home), "PA_HOME": str(self.pa), "PATH": os.environ["PATH"],
                    "PYTHONPATH": str(root / "fake"), "FAKE_GOOGLE_STATE": str(self.state)}

    def save(self, state):
        self.state.write_text(json.dumps(state))

    def load(self):
        return json.loads(self.state.read_text())

    def connect(self, text="{}"):
        (self.pa / "google-token.json").write_text(text)

    def gtool(self, *args, code=0):
        done = subprocess.run([sys.executable, str(GTOOL)] + [str(a) for a in args],
                              env=self.env, capture_output=True, text=True, timeout=60)
        assert done.returncode == code, (done.returncode, done.stdout, done.stderr)
        return json.loads(done.stdout)  # fails if anything but the JSON reaches stdout


@pytest.fixture
def box(tmp_path):
    return Box(tmp_path)


def test_not_connected_and_revoked(box):
    assert box.gtool("mail", "search", "x", code=3) == {"error": "not-connected"}
    assert box.gtool("contacts", "find", "x", code=3) == {"error": "not-connected"}
    box.connect("revoked")
    assert box.gtool("mail", "read", "m1", code=3) == {"error": "not-connected"}
    assert box.load()["calls"] == []


def test_search_then_read(box):
    box.connect()
    state = box.load()
    state["mails"] = {"m1": mail("m1", "Refund done", "Rs 1,200 credited &amp; settled", [("r.pdf", "a1")]),
                      "m2": mail("m2", "Newsletter", "hello")}
    box.save(state)
    found = box.gtool("mail", "search", "Refund")["messages"]
    assert [(m["id"], m["subject"], m["unread"]) for m in found] == [("m1", "Refund done", True)]
    read = box.gtool("mail", "read", "m1")
    assert read["body"] == "Rs 1,200 credited & settled"
    assert read["attachments"] == [{"name": "r.pdf", "type": "application/pdf", "size": 5}]


def test_attachment_names_stay_inside_the_folder(box, tmp_path):
    box.connect()
    names = ["../../x", "..\\..\\y.pdf", "/etc/z", "..", ".profile", "same.txt", "same.txt", "link.txt"]
    state = box.load()
    state["mails"] = {"m1": mail("m1", "files", "see", [(n, "a%d" % i) for i, n in enumerate(names)])}
    state["files"] = {"a%d" % i: b64(b"data%d" % i) for i in range(len(names))}
    box.save(state)
    folder = tmp_path / "out" / "deep"
    folder.mkdir(parents=True)
    outside = tmp_path / "outside.txt"
    outside.write_text("keep")
    (folder / "link.txt").symlink_to(outside)
    saved = box.gtool("mail", "save", "m1", "--dir", folder)["saved"]
    assert [Path(p).name for p in saved] == [
        "x", "y.pdf", "z", "attachment", "profile", "same.txt", "same (2).txt", "link (2).txt"]
    assert all(Path(p).parent == folder.resolve() and not Path(p).is_symlink() for p in saved)
    assert outside.read_text() == "keep"
    assert not (tmp_path / "x").exists() and not (tmp_path / "y.pdf").exists()
    again = box.gtool("mail", "save", "m1")
    assert Path(again["folder"]) == (box.home / "Downloads" / "assistant").resolve()


def test_mail_leaves_through_the_mail_gate(box, tmp_path):
    box.connect()
    letter = tmp_path / "mail.json"
    letter.write_text(json.dumps({"to": ["friend@example.com"], "subject": "Lunch", "body": "Sunday works."}))
    env = dict(box.env, PA_PYTHON=sys.executable)
    done = subprocess.run(["/bin/sh", str(PROJECT / "run.sh"), "mail-gate", "show", str(letter)],
                          env=env, capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, done.stderr
    assert "friend@example.com" in done.stdout and "Sunday works." in done.stdout
    assert (box.pa / "mail-sends.sqlite").is_file()
    old = box.gtool("mail", "draft", "--to", "friend@example.com", "--subject", "s",
                    "--body-file", letter, code=2)
    assert old["error"] == "bad-request"


def test_contacts_add_once_and_find(box):
    box.connect()
    first = box.gtool("contacts", "add", "--name", "Asha Test", "--phone", "+999 00000 00000",
                      "--email", "asha@example.com")
    assert first["added"] is True and first["contact"]["emails"] == ["asha@example.com"]
    second = box.gtool("contacts", "add", "--name", "asha test", "--phone", "0000000000")
    assert second["added"] is False and second["already_there"]["name"] == "Asha Test"
    assert [c["phones"] for c in box.gtool("contacts", "find", "asha")["contacts"]] == [["+999 00000 00000"]]


def make_pdf(path, words, password):
    pdf = pikepdf.new()
    pdf.add_blank_page(page_size=(300, 300))
    page = pdf.pages[0]
    font = pikepdf.Dictionary(Type=pikepdf.Name.Font, Subtype=pikepdf.Name.Type1,
                              BaseFont=pikepdf.Name.Helvetica)
    page.obj.Resources = pikepdf.Dictionary(Font=pikepdf.Dictionary(F1=pdf.make_indirect(font)))
    page.obj.Contents = pdf.make_stream(("BT /F1 12 Tf 20 200 Td (%s) Tj ET" % words).encode())
    pdf.save(str(path), encryption=pikepdf.Encryption(user=password, owner=password + "-owner"))


def test_locked_pdf_then_right_password(box, tmp_path):
    statement = tmp_path / "statement.pdf"
    make_pdf(statement, "Total due 4321", " pass word ")
    assert box.gtool("pdf-text", statement, code=4) == {"error": "locked"}
    answer = tmp_path / "answer"
    answer.write_text("wrong\n")
    assert box.gtool("pdf-text", statement, "--password-file", answer, code=4) == {"error": "locked"}
    answer.write_text(" pass word \n")  # only the line end is dropped, never the spaces
    read = box.gtool("pdf-text", statement, "--password-file", answer)
    assert read["pages"] == 1 and "Total due 4321" in read["text"]
    assert box.gtool("pdf-text", tmp_path / "none.pdf", code=2) == {"error": "no-such-file"}


class Groq:
    def __init__(self):
        self.seen = []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                owner.seen.append((self.headers["Authorization"], body))
                reply = json.dumps({"text": " vanakkam, this is a test "}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(reply)))
                self.end_headers()
                self.wfile.write(reply)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = "http://127.0.0.1:%d/v1" % self.server.server_address[1]


@pytest.fixture
def groq():
    fake = Groq()
    yield fake
    fake.server.shutdown()
    fake.server.server_close()


def transcribe(box, url, *args, code=0):
    env = dict(box.env, FAMILY_FEATURES_GROQ_URL=url)
    done = subprocess.run([sys.executable, str(TRANSCRIBE)] + [str(a) for a in args],
                          env=env, capture_output=True, text=True, timeout=300)
    assert done.returncode == code, (done.returncode, done.stdout, done.stderr)
    assert KEY not in done.stdout + done.stderr
    return done


def test_transcribe_with_key_from_secrets_file(box, groq, tmp_path):
    note = tmp_path / "voice.ogg"
    note.write_bytes(b"OggS-fake-audio")
    assert "not set up" in transcribe(box, groq.url, note, code=3).stderr
    (box.pa / "secrets.env").write_text('OTHER=1\nGROQ_API_KEY="%s"\n' % KEY)
    done = transcribe(box, groq.url, note, "--language", "ta")
    assert done.stdout == "vanakkam, this is a test\n"
    auth, body = groq.seen[0]
    assert auth == "Bearer " + KEY
    for piece in (b"whisper-large-v3", b'name="language"\r\n\r\nta', b'filename="audio.ogg"', b"OggS-fake-audio"):
        assert piece in body


@pytest.mark.parametrize("url", ["http://127.0.0.1.evil.example/v1", "http://127.0.0.1@evil.example/v1",
                                 "https://127.0.0.1/v1", "http://localhost/v1"])
def test_key_goes_to_no_other_test_address(box, tmp_path, url):
    box.env["GROQ_API_KEY"] = KEY
    note = tmp_path / "voice.mp3"
    note.write_bytes(b"ID3")
    assert "not allowed" in transcribe(box, url, note, code=2).stderr


def small_wav(folder):
    path = folder / "small.wav"
    with wave.open(str(path), "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(44100)
        out.writeframes(b"\0" * 88200)
    return path


@pytest.mark.skipif(not shutil.which("afconvert"), reason="needs the macOS converter")
def test_large_or_unusual_recordings_are_converted(box, groq, tmp_path):
    box.env["GROQ_API_KEY"] = KEY
    big = tmp_path / "long.wav"
    with wave.open(str(big), "wb") as out:
        out.setnchannels(2)
        out.setsampwidth(2)
        out.setframerate(44100)
        out.writeframes(b"\0" * (26 * 1024 * 1024))
    transcribe(box, groq.url, big)
    body = groq.seen[0][1]
    assert b'filename="audio.m4a"' in body and len(body) < 2 * 1024 * 1024
    # A kind the service does not take is converted first.
    phone = tmp_path / "phone.aac"
    subprocess.run(["afconvert", "-f", "adts", "-d", "aac", str(small_wav(tmp_path)), str(phone)], check=True)
    transcribe(box, groq.url, phone)
    assert b'filename="audio.m4a"' in groq.seen[1][1]
    (tmp_path / "words.txt").write_text("no sound here")
    assert "cannot read this kind" in transcribe(box, groq.url, tmp_path / "words.txt", code=1).stderr
    junk = tmp_path / "junk.wav"
    junk.write_bytes(b"x" * (25 * 1024 * 1024))
    assert "too large" in transcribe(box, groq.url, junk, code=5).stderr
    assert len(groq.seen) == 2


def test_through_run_sh(box, tmp_path):
    run = PROJECT / "run.sh"
    env = dict(box.env, PA_PYTHON=sys.executable)
    done = subprocess.run(["/bin/sh", str(run), "gtool", "mail", "search", "two words"],
                          env=env, capture_output=True, text=True, timeout=60)
    assert done.returncode == 3 and json.loads(done.stdout) == {"error": "not-connected"}, done.stderr
