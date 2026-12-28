"""The mail gate lets out only the mail that was shown, once, and keeps a record.

Everything runs against a temporary PA_HOME and a local fake Gmail.
"""

import contextlib
import email
import hashlib
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from datetime import timedelta
from pathlib import Path
from unittest import mock

TESTS = Path(__file__).resolve().parent
SCRIPTS = TESTS.parent
sys.path.insert(0, str(SCRIPTS))
sys.path.insert(0, str(TESTS))
import mail_gate  # noqa: E402
from fake_gmail import FakeGmail  # noqa: E402

OWN = "owner@example.com"
WORKER_VARS = ("PA_WORKER_RESOURCE", "PA_WORKER_DISPATCH_ID", "CLAUDE_CODE_SESSION_ID")
BODY = "First paragraph with zanzibarquokka.\n\nSecond paragraph: the fee is \u20b9 5."


class GateCase(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, str(self.home), True)
        env = mock.patch.dict(os.environ, {"PA_HOME": str(self.home)})
        env.start()
        self.addCleanup(env.stop)
        for name in WORKER_VARS:
            os.environ.pop(name, None)
        self.fake = FakeGmail(own=OWN)
        self.fake.__enter__()
        self.addCleanup(self.fake.__exit__, None, None, None)
        self.fake.write_token(self.home)
        api = mock.patch.object(mail_gate, "GMAIL_API", self.fake.api)
        api.start()
        self.addCleanup(api.stop)
        self.files = 0

    # -- helpers ---------------------------------------------------------

    def run_gate(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = mail_gate.main([str(a) for a in argv])
        return code, out.getvalue(), err.getvalue()

    def mail_file(self, data):
        self.files += 1
        path = self.home / ("mail%d.json" % self.files)
        path.write_text(json.dumps(data), encoding="utf-8")
        return path

    def attachment(self, name="minutes.pdf", data=b"%PDF-1.4 example " * 700):
        path = self.home / name
        path.write_bytes(data)
        return str(path)

    def odd_file(self, name):
        try:
            return self.attachment(name)
        except OSError:  # Windows has no such names; the gate must refuse the path all the same
            return str(self.home / name)

    def show(self, data):
        code, out, err = self.run_gate("show", self.mail_file(data))
        self.assertEqual(code, 0, err)
        return out.split("Draft id: ", 1)[1].split()[0]

    def send(self, data, draft, *extra):
        return self.run_gate("send", self.mail_file(data), "--draft", draft,
                             "--approved", "yes send it", *extra)

    def show_and_send(self, data, *extra):
        return self.send(data, self.show(data), *extra)

    def rows(self):
        with contextlib.closing(sqlite3.connect(str(self.home / "mail-sends.sqlite"))) as db:
            db.row_factory = sqlite3.Row
            return [dict(r) for r in db.execute("SELECT * FROM sends ORDER BY send_id")]

    def declare(self, **senders):
        (self.home / "mail-gate.json").write_text(json.dumps({"senders": senders}), encoding="utf-8")

    def later(self, days):
        real = mail_gate._now
        return mock.patch.object(mail_gate, "_now", lambda: real() + timedelta(days=days))


def plain(to="bob@example.com", **extra):
    data = {"to": [to], "subject": "Minutes of Monday", "body": "Hello."}
    data.update(extra)
    return data


class ShowAndSendTest(GateCase):
    def test_shown_mail_is_sent_and_recorded(self):
        pdf = self.attachment()
        data = {
            "to": ["Bob Example <bob@example.com>"], "cc": ["carol@example.com"],
            "bcc": ["dan@example.com"], "subject": "Minutes of Monday", "body": BODY,
            "attachments": [pdf],
        }
        code, card, err = self.run_gate("show", self.mail_file(data))
        self.assertEqual(code, 0, err)
        draft = card.split("Draft id: ", 1)[1].split()[0]
        self.assertRegex(draft, r"^[0-9a-f]{12}$")
        self.assertEqual(card, (
            "To: Bob Example <bob@example.com>\n"
            "Cc: carol@example.com\n"
            "Bcc: dan@example.com\n"
            "Subject: Minutes of Monday\n"
            "Attachments: minutes.pdf (12 KB)\n"
            "\n---\n\n" + BODY + "\n\n---\n\n"
            "Draft id: " + draft + "\n"))
        self.assertEqual(self.fake.token_forms, [], "show of a new mail stays offline")

        code, out, err = self.send(data, draft, "--task", "vi-example")
        self.assertEqual(code, 0, err)
        self.assertIn("Message m1.", out)
        self.assertIn("The sent copy shows the same To, Cc and Bcc.", out)
        self.assertEqual(len(self.fake.sent), 1)
        message = self.fake.sent[0]["message"]
        self.assertEqual(str(message["To"]), "Bob Example <bob@example.com>")
        self.assertEqual(str(message["Cc"]), "carol@example.com")
        self.assertEqual(str(message["Bcc"]), "dan@example.com")
        self.assertEqual(str(message["Subject"]), "Minutes of Monday")
        self.assertEqual(message.get_body(("plain",)).get_content(), BODY + "\n")
        files = list(message.iter_attachments())
        self.assertEqual([(f.get_filename(), f.get_payload(decode=True)) for f in files],
                         [("minutes.pdf", Path(pdf).read_bytes())])

        (row,) = self.rows()
        self.assertEqual(
            (row["state"], row["kind"], row["message_id"], row["task"], row["approved_words"], row["verified"]),
            ("sent", "approved", "m1", "vi-example", "yes send it", 1))
        self.assertEqual(row["body_sha256"], hashlib.sha256((BODY + "\n").encode("utf-8")).hexdigest())
        store = self.home / "mail-sends.sqlite"
        for path in (store, Path(str(store) + "-wal")):
            if path.exists():
                self.assertNotIn(b"zanzibarquokka", path.read_bytes())
        if os.name == "posix":
            self.assertEqual(store.stat().st_mode & 0o777, 0o600)

    def test_anything_changed_after_showing_is_refused(self):
        pdf = self.attachment()
        base = {
            "to": ["bob@example.com"], "cc": ["carol@example.com"], "subject": "Minutes",
            "body": "Hello.", "attachments": [pdf],
        }
        cases = (
            ("Cc dropped", dict(base, cc=[]), ["Cc: shown carol@example.com; now (none)"]),
            ("To replaced", dict(base, to=["eve@example.com"]),
             ["To: shown bob@example.com; now eve@example.com"]),
            ("Bcc added", dict(base, bcc=["eve@example.com"]), ["Bcc: shown (none); now eve@example.com"]),
            ("Cc moved to To", dict(base, to=["bob@example.com", "carol@example.com"], cc=[]),
             ["To: shown", "Cc: shown carol@example.com; now (none)"]),
            ("subject", dict(base, subject="Other"), ["Subject: shown Minutes; now Other"]),
            ("text", dict(base, body="Hello!"), ["Text: changed"]),
        )
        draft = self.show(base)
        for label, changed, lines in cases:
            with self.subTest(label):
                code, _, err = self.send(changed, draft)
                self.assertEqual(code, 3, err)
                self.assertIn("This is not the mail that was shown.", err)
                for line in lines:
                    self.assertIn(line, err)
        with self.subTest("file bytes"):
            Path(pdf).write_bytes(b"something else")
            code, _, err = self.send(base, draft)
            self.assertEqual(code, 3, err)
            self.assertIn("Attachments: shown", err)
        with self.subTest("never shown"):
            code, _, err = self.send(base, "000000000000")
            self.assertEqual(code, 3, err)
            self.assertIn("was never shown", err)
        with self.subTest("shown 8 days ago"):
            draft = self.show(base)
            with self.later(8):
                code, _, err = self.send(base, draft)
            self.assertEqual(code, 3, err)
            self.assertIn("more than 7 days ago", err)
        self.assertEqual(self.fake.posts, 0)

    def test_built_mail_is_checked_before_it_leaves(self):
        data = plain(cc=["carol@example.com"])
        draft = self.show(data)
        real = mail_gate._build

        def loses_cc(mail, thread):
            message = email.message_from_bytes(real(mail, thread))
            del message["Cc"]
            return message.as_bytes()

        with mock.patch.object(mail_gate, "_build", loses_cc):
            code, _, err = self.send(data, draft)
        self.assertEqual(code, 4, err)
        self.assertIn("different Cc line", err)

        def renames(mail, thread):
            message = email.message_from_bytes(real(mail, thread))
            message.replace_header("To", "Eve Example <bob@example.com>")
            return message.as_bytes()

        with mock.patch.object(mail_gate, "_build", renames):
            code, _, err = self.send(data, draft)
        self.assertEqual(code, 4, err)
        self.assertIn("different To line", err)
        self.assertEqual(self.fake.posts, 0)
        self.assertEqual(self.rows(), [])

    def test_bad_mail_files_are_refused(self):
        cases = (
            ("key CC", plain(CC=["a@example.com"]), "CC"),
            ("two addresses", plain(to="a@example.com, b@example.com"), "one address"),
            ("line break in subject", plain(subject="one\ntwo"), "subject"),
            ("address twice", plain(cc=["BOB@example.com"]), "twice"),
            ("missing file", plain(attachments=[str(self.home / "gone.pdf")]), "gone.pdf"),
            ("relative path", plain(attachments=["notes.pdf"]), "full path"),
            ("empty to", dict(plain(), to=[]), "'to'"),
            ("blank body", plain(body="  \n "), "'body'"),
            ("a name that reads as an address", plain(to='"eve@example.com" <bob@example.com>'), "'to'"),
            ("the same in a comment", plain(to="bob@example.com (eve@example.com)"), "'to'"),
            ("the same with a wide @", plain(to="eve\uff20example.com <bob@example.com>"), "'to'"),
            ("the same in mail code", plain(to="=?utf-8?q?eve=40example.com?= <bob@example.com>"), "'to'"),
            ("text direction turned round", plain(to="\u202eBob <bob@example.com>"), "'to'"),
            ("escape code in the subject", plain(subject="Minutes\x1b[8m of Monday"), "'subject'"),
            ("line break in a file name", plain(attachments=[self.odd_file("a.pdf\nBcc: eve@example.com")]),
             "control character"),
        )
        for label, data, named in cases:
            with self.subTest(label):
                code, out, err = self.run_gate("show", self.mail_file(data))
                self.assertEqual(code, 2, err)
                self.assertIn(named, err)
                self.assertEqual(out, "")

    def test_same_mail_again_needs_a_reason(self):
        pdf = self.attachment()
        data = plain(attachments=[pdf])
        draft = self.show(data)
        code, _, err = self.send(data, draft)
        self.assertEqual(code, 0, err)

        code, _, err = self.send(data, draft)
        self.assertEqual(code, 3, err)
        self.assertIn("already went out on", err)
        self.assertIn("message m1", err)
        self.assertIn("--resend", err)
        code, card, _ = self.run_gate("show", self.mail_file(data))
        self.assertIn("Note: the same mail already went out on", card)

        code, _, err = self.send(data, draft, "--resend", "he did not get it")
        self.assertEqual(code, 0, err)
        self.assertEqual([r["resend_reason"] for r in self.rows()], [None, "he did not get it"])

        Path(pdf).write_bytes(b"a new version")
        code, _, err = self.show_and_send(data)
        self.assertEqual(code, 3, err)
        self.assertEqual(self.fake.posts, 2)

        with self.later(8):
            code, _, err = self.show_and_send(data)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.fake.posts, 3)

    def test_lost_answer_blocks_a_repeat(self):
        data = plain()
        draft = self.show(data)
        self.fake.next = ["drop"]
        code, _, err = self.send(data, draft)
        self.assertEqual(code, 5, err)
        self.assertIn("Look in Sent", err)
        self.assertNotIn("Nothing was sent", err)
        self.assertEqual([r["state"] for r in self.rows()], ["unknown"])
        self.assertEqual(self.fake.posts, 1)
        code, _, err = self.send(data, draft)
        self.assertEqual(code, 3, err)
        self.assertIn("outcome is not known", err)
        self.assertEqual(self.fake.posts, 1)

    def test_death_while_sending_blocks_a_repeat(self):
        data = plain()
        draft = self.show(data)
        real = mail_gate._call

        def dies(method, url, *args, **kwargs):
            if url.endswith("/messages/send"):
                raise KeyboardInterrupt
            return real(method, url, *args, **kwargs)

        with mock.patch.object(mail_gate, "_call", dies):
            with self.assertRaises(KeyboardInterrupt):
                self.send(data, draft)
        self.assertEqual([r["state"] for r in self.rows()], ["sending"])
        code, _, err = self.send(data, draft)
        self.assertEqual(code, 3, err)
        self.assertEqual(self.fake.posts, 0)

    def test_record_lost_while_sending_is_reported(self):
        data = plain(body="zanzibarquokka")
        draft = self.show(data)
        real = mail_gate._call

        def loses_store(method, url, *args, **kwargs):
            answer = real(method, url, *args, **kwargs)
            if url.endswith("/messages/send"):
                for path in self.home.glob("mail-sends.sqlite*"):
                    path.unlink()
            return answer

        with mock.patch.object(mail_gate, "_call", loses_store):
            code, out, err = self.send(data, draft)
        self.assertEqual(code, 0, err)
        self.assertIn("Message m1.", out)
        self.assertIn("could not be stored", err)
        (line,) = (self.home / "mail-sends-fallback.jsonl").read_text(encoding="utf-8").splitlines()
        self.assertEqual((json.loads(line)["state"], json.loads(line)["message_id"]), ("sent", "m1"))
        self.assertNotIn("zanzibarquokka", line)

    def test_refused_by_google_can_be_tried_again(self):
        data = plain()
        draft = self.show(data)
        self.fake.next = [400]
        code, _, err = self.send(data, draft)
        self.assertEqual(code, 4, err)
        self.assertIn("Google refused the mail: refused by the fake. Nothing was sent.", err)
        self.assertEqual([r["state"] for r in self.rows()], ["failed"])
        code, _, err = self.send(data, draft)
        self.assertEqual(code, 0, err)
        self.assertEqual(len(self.fake.sent), 1)

    def test_reply_is_threaded_and_names_who_is_left_out(self):
        self.fake.parents["p1"] = {"threadId": "th9", "headers": {
            "From": "Bob Example <bob@example.com>",
            "To": "owner@example.com, Carol <carol@example.com>",
            "Cc": "dan@example.com",
            "Subject": "Minutes of Monday",
            "Date": "Mon, 28 Dec 2026 10:00:00 +0530",
            "Message-ID": "<p1@example.com>",
            "References": "<p0@example.com>",
        }}
        data = plain(subject="Re: minutes of  Monday", reply_to_message_id="p1")
        code, card, err = self.run_gate("show", self.mail_file(data))
        self.assertEqual(code, 0, err)
        self.assertIn("Reply to: Bob Example <bob@example.com> \u00b7 Minutes of Monday \u00b7 "
                      "Mon, 28 Dec 2026 10:00:00 +0530\n", card)
        self.assertIn("Left out of this reply: carol@example.com, dan@example.com\n", card)

        code, _, err = self.send(data, card.split("Draft id: ", 1)[1].split()[0])
        self.assertEqual(code, 0, err)
        (sent,) = self.fake.sent
        self.assertEqual(sent["threadId"], "th9")
        self.assertEqual(str(sent["message"]["In-Reply-To"]), "<p1@example.com>")
        self.assertEqual(str(sent["message"]["References"]), "<p0@example.com> <p1@example.com>")

        code, _, err = self.run_gate("show", self.mail_file(dict(data, subject="Something else")))
        self.assertEqual(code, 3, err)
        self.assertIn("A reply keeps the subject of the mail it answers: Minutes of Monday.", err)


class DeclaredTest(GateCase):
    def test_declared_sender_is_held_to_its_list(self):
        self.declare(report={"to": ["a@example.com", "c@example.com"], "cc": ["b@example.com"]})
        exact = plain(to="a@example.com", cc=["b@example.com"])
        exact["to"].append("c@example.com")
        result = mail_gate.send_declared("report", exact)
        self.assertEqual((result["message_id"], result["verified"]), ("m1", 1))
        cases = (
            ("extra To", "report", dict(exact, to=exact["to"] + ["eve@example.com"])),
            ("missing Cc", "report", dict(exact, cc=[])),
            ("To moved to Cc", "report", dict(exact, to=["a@example.com"],
                                              cc=["b@example.com", "c@example.com"])),
            ("unknown sender", "stranger", exact),
        )
        for label, sender, data in cases:
            with self.subTest(label):
                with self.assertRaises(mail_gate.Refused) as caught:
                    mail_gate.send_declared(sender, data)
                if sender == "report":
                    self.assertIn("'report' may only write to its declared recipients.", str(caught.exception))
                    self.assertIn("declared", str(caught.exception).split("\n", 1)[1])
                else:
                    self.assertIn("No declared recipients for 'stranger'", str(caught.exception))
                self.assertEqual(self.fake.posts, 1)
        mail_gate.send_declared("no-entry", plain(to=OWN))
        self.assertEqual(self.fake.posts, 2)

    def test_two_at_once_send_one(self):
        self.declare(report={"to": ["a@example.com"]})
        barrier = threading.Barrier(2, timeout=10)
        real_reserve, real_recent = mail_gate._reserve, mail_gate._recent
        results = []

        def together(*args):
            barrier.wait()
            return real_reserve(*args)

        def slow_look(*args):
            found = real_recent(*args)
            time.sleep(0.3)  # holds the gap between looking and recording open
            return found

        def run():
            try:
                results.append(mail_gate.send_declared("report", plain(to="a@example.com")))
            except Exception as error:  # the test reads what each thread got
                results.append(error)

        with mock.patch.object(mail_gate, "_reserve", together), \
                mock.patch.object(mail_gate, "_recent", slow_look):
            threads = [threading.Thread(target=run) for _ in range(2)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(30)
        self.assertEqual(sorted(type(r).__name__ for r in results), ["Refused", "dict"], results)
        self.assertEqual(len(self.fake.sent), 1)


class FaultTest(GateCase):
    def test_gate_faults(self):
        self.declare(report={"to": ["a@example.com"]})
        store = self.home / "mail-sends.sqlite"
        store.mkdir()
        code, _, err = self.send(plain(to=OWN), "000000000000")
        self.assertEqual(code, 4, err)
        self.assertIn("Nothing was sent", err)
        with self.assertRaises(mail_gate.GateFault):
            mail_gate.send_declared("report", plain(to="a@example.com"))
        self.assertEqual(self.fake.posts, 0)

        store.rmdir()
        own = plain(to=OWN)
        draft = self.show(own)
        with mock.patch.object(mail_gate, "_reserve", side_effect=sqlite3.OperationalError("disk I/O error")):
            code, _, err = self.send(own, draft)
        self.assertEqual(code, 4, err)  # an approved mail never goes out unrecorded
        self.assertIn("Nothing was sent", err)
        self.assertEqual(self.fake.posts, 0)
        store.unlink()
        store.mkdir()

        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            result = mail_gate.send_declared("report", plain(to=OWN, body="zanzibarquokka"))
        self.assertEqual(result["message_id"], "m1")
        self.assertIn("Warning", err.getvalue())
        text = (self.home / "mail-sends-fallback.jsonl").read_text(encoding="utf-8")
        self.assertNotIn("zanzibarquokka", text)
        (line,) = text.splitlines()
        entry = json.loads(line)
        self.assertEqual((entry["state"], entry["sender"], entry["message_id"]), ("sent", "report", "m1"))
        self.assertEqual(
            sorted(entry),
            sorted(["at", "state", "sender", "to", "cc", "bcc", "subject", "body_sha256",
                    "message_id", "thread_id", "task", "session", "dispatch", "detail"]))

        store.rmdir()
        (self.home / "mail-gate.json").write_text("{broken", encoding="utf-8")
        with self.assertRaises(mail_gate.GateFault):
            mail_gate.send_declared("report", plain(to="a@example.com"))
        self.assertEqual(self.fake.posts, 1)
        mail_gate.send_declared("report", plain(to=OWN))
        self.assertEqual(self.fake.posts, 2)

    def test_wrong_sent_copy_is_reported(self):
        self.fake.sent_copy_to = "eve@example.com"
        code, _, err = self.show_and_send(plain())
        self.assertEqual(code, 5, err)
        self.assertIn("The mail WAS sent", err)
        self.assertIn("eve@example.com", err)
        (row,) = self.rows()
        self.assertEqual((row["state"], row["verified"]), ("sent", 0))

    def test_reply_outside_its_conversation_is_reported(self):
        self.fake.parents["p1"] = {"threadId": "th9", "headers": {
            "From": "Bob Example <bob@example.com>", "Subject": "Minutes of Monday",
            "Message-ID": "<p1@example.com>"}}
        self.fake.sent_thread = "th-other"
        code, _, err = self.show_and_send(plain(subject="Re: Minutes of Monday", reply_to_message_id="p1"))
        self.assertEqual(code, 5, err)
        self.assertIn("The mail WAS sent", err)
        self.assertIn("not in the conversation it answers", err)
        (row,) = self.rows()
        self.assertEqual((row["state"], row["verified"], row["thread_id"]), ("sent", 0, "th-other"))
        code, _, err = self.run_gate("show", self.mail_file(plain(subject="Re: Minutes of Monday")))
        self.assertEqual(code, 3, err)
        self.assertIn("reply_to_message_id", err)

    def test_sign_in_problems_never_leak_secrets(self):
        data = plain()
        draft = self.show(data)
        token = self.home / "google-token.json"
        before = token.read_bytes()

        self.fake.next = ["refuse-token"]
        code, out, err = self.send(data, draft)
        self.assertEqual(code, 4, err)
        self.assertIn("Google refused the sign-in", err)
        self.assertIn("reauth_google.py", err)
        self.assertNotIn("r-secret", out + err)
        self.assertNotIn("c-secret", out + err)
        self.assertEqual(self.fake.token_forms[-1]["scope"], " ".join(mail_gate.SEND_SCOPES))
        self.assertEqual(token.read_bytes(), before)

        token.unlink()
        code, out, err = self.send(data, draft)
        self.assertEqual(code, 4, err)
        self.assertIn("No Google sign-in on this computer", err)
        self.assertNotIn("r-secret", out + err)
        self.assertNotIn("c-secret", out + err)
        self.assertEqual(self.fake.posts, 0)

    def test_worker_must_name_its_task(self):
        data = plain()
        draft = self.show(data)
        os.environ["PA_WORKER_RESOURCE"] = "lane:example"
        code, _, err = self.send(data, draft)
        self.assertEqual(code, 2, err)
        self.assertIn("Add --task <task-id>, so the record says which task sent this.", err)
        self.assertEqual(self.fake.posts, 0)


class StoreTest(GateCase):
    def test_blocked_store_gives_up_soon(self):
        self.show(plain())
        path = self.mail_file(plain())
        holder = sqlite3.connect(str(self.home / "mail-sends.sqlite"), isolation_level=None,
                                 check_same_thread=False)
        self.addCleanup(holder.close)
        holder.execute("PRAGMA journal_mode = DELETE")
        holder.execute("BEGIN EXCLUSIVE")
        codes = []
        with mock.patch.object(mail_gate, "STORE_WAIT", 0.3, create=True), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            waiting = threading.Thread(target=lambda: codes.append(mail_gate.main(["show", str(path)])),
                                       daemon=True)
            waiting.start()
            waiting.join(8)
            hangs = waiting.is_alive()
            holder.execute("ROLLBACK")
            waiting.join(30)
        self.assertFalse(hangs, "still waiting for the store after 8 seconds")
        self.assertEqual(codes, [4])


class LogAndCheckTest(GateCase):
    def test_log_and_check(self):
        self.declare(report={"to": ["a@example.com"], "cc": ["b@example.com"]})
        os.environ["PA_WORKER_DISPATCH_ID"] = "dispatch-1"
        code, _, err = self.show_and_send(plain(), "--task", "vi-example")
        self.assertEqual(code, 0, err)
        mail_gate.send_declared("report", plain(to="a@example.com", cc=["b@example.com"], subject="Weekly"))

        code, out, err = self.run_gate("log")
        self.assertEqual(code, 0, err)
        newest, oldest = out.strip().splitlines()
        for part in ("sent", "report", "a@example.com", "b@example.com", '"Weekly"', "m2"):
            self.assertIn(part, newest)
        self.assertNotIn("same turn", newest)
        for part in ("sent", "approved", "bob@example.com", '"Minutes of Monday"', "m1", "vi-example"):
            self.assertIn(part, oldest)
        self.assertTrue(oldest.endswith("\u00b7 shown and sent in the same turn"), oldest)

        code, out, _ = self.run_gate("log", "--to", "B@example.com")
        self.assertEqual(len(out.strip().splitlines()), 1)
        self.assertIn("Weekly", out)
        code, out, _ = self.run_gate("log", "--json")
        self.assertEqual([row["message_id"] for row in json.loads(out)], ["m2", "m1"])

        code, out, err = self.run_gate("check")
        self.assertEqual(code, 0, err)
        for part in (OWN, "report", "a@example.com", "b@example.com"):
            self.assertIn(part, out)
        self.assertEqual(self.fake.posts, 2)


class ScriptTest(GateCase):
    def test_runs_as_a_plain_script(self):
        (self.home / "google-token.json").unlink()
        done = subprocess.run(
            [sys.executable, str(SCRIPTS / "mail_gate.py"), "show",
             str(self.mail_file(plain(body=BODY)))],
            env=dict(os.environ, PA_HOME=str(self.home)), capture_output=True,
            text=True, encoding="utf-8", timeout=60,
        )
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertRegex(done.stdout, r"Draft id: [0-9a-f]{12}")


if __name__ == "__main__":
    unittest.main()
