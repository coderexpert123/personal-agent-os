#!/usr/bin/env python3
"""End to end: the upkeep alert of a family install reaches the operator.

Two temporary homes (the family install `member2` and the operator `win`), the
real ledger schema in both, the real card writer and the built pa (`notify`,
the bus-ingest and bus-deliver jobs). Nothing is faked but `pa` on PATH, which
the card writer only uses to ping: the stub records the call and does nothing.

Time passes by moving the stored times back (`let_time_pass`).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
SCRIPTS = HERE.parent / "scripts"
LEDGER_TS = HERE.parent / "src" / "ledger.ts"
TENANT_ID = "t-42"


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


# Harness copied from test_machine_noise.py (copied, NOT imported across files).
def make_ledger(home: Path) -> Path:
    source = LEDGER_TS.read_text(encoding="utf-8")
    schema = re.search(r"LEDGER_SCHEMA_SQL = `(.*?)`;", source, re.S).group(1)
    version = int(re.search(r"export const LEDGER_SCHEMA_VERSION = (\d+);", source).group(1))
    vi_dir = home / "voice-inbox"
    vi_dir.mkdir(parents=True)
    db_path = vi_dir / "ledger.sqlite"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(schema)
    conn.execute(f"PRAGMA user_version = {version}")
    conn.execute(
        "INSERT INTO tenants"
        " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
        " VALUES (?, 42, -1001234567890, 'Operator', ?)", (TENANT_ID, iso_now()))
    conn.commit()
    conn.close()
    return db_path

PA_DIR = SCRIPTS.parents[2] / "pa"
PA_JS = PA_DIR / "dist" / "bin" / "pa.js"
NODE = shutil.which("node")

pytestmark = pytest.mark.skipif(
    os.name == "nt" or NODE is None or not PA_JS.exists(), reason="needs node and a built pa")

LINK_PAGE = "Messages to the other computer are not being confirmed"
REFUSED_PAGE = "A message from the other computer was refused"
CARD_PREFIX = "Member2's assistant: "

# The names bus-peer-turns.e2e.test.ts removes, plus what would reach a real install.
DROPPED_ENV = (
    "PA_BUS_ADDRESS", "PA_BUS_SESSION", "PA_WORKER", "PA_WORKER_DISPATCH_ID", "PA_WORKER_RESOURCE",
    "PA_WORKER_TENANT_ROLE", "PA_OPERATOR_USER_ID", "NODE_TEST_CONTEXT", "NODE_OPTIONS",
    "PA_BUS_LIMIT_MS", "PA_BUS_RECEIPT_BACKOFF_MS", "PA_PYTHON", "PA_VOICE_INBOX_RESUME_SCRIPT",
    "VOICE_INBOX_INBOX_TOPIC", "PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC", "PA_FRAMEWORK_ROOT",
    "PA_PROFILE_ROOT", "PA_PRIVATE_ROOTS", "PA_NOTIFY_DISABLED", "PA_MACHINE_NOISE_GATE",
    "PA_VOICE_INBOX_TENANT", "PA_ALERTS_CONVERSATION", "PA_ALERTS_CHAT_ID", "PA_ALERTS_THREAD_ID",
)


class Install:
    def __init__(self, root: Path, name: str, profile: str):
        self.name, self.profile = name, profile
        self.home = root / f"home-{name}"
        self.db = make_ledger(self.home)
        (self.home / "bus").mkdir()
        (self.home / "h").mkdir()
        lanes = self.home / "voice-inbox" / "lane-threads"
        lanes.mkdir()
        (lanes / "0_0.json").write_text("{}", encoding="utf-8")
        data = root / f"data-{name}"
        data.mkdir()
        (data / "pa-profile.json").write_text(json.dumps({"profile": profile}), encoding="utf-8")
        (self.home / "config.yaml").write_text(
            f"profile:\n  name: {name}\n  data_repo: {data}\nworkers: []\n"
            'channels:\n  pwa:\n    default_conversation: "0_1"\n'
            'voice_inbox:\n  inbox_topic: "0_0"\n', encoding="utf-8")
        stub = root / "stub"
        stub.mkdir(exist_ok=True)
        (stub / "pa").write_text(f'#!/bin/sh\necho "$@" >> "{root}/pings"\n', encoding="utf-8")
        (stub / "pa").chmod(0o755)
        self.env = {k: v for k, v in os.environ.items() if k not in DROPPED_ENV}
        self.env.update(
            PA_HOME=str(self.home), HOME=str(self.home / "h"), PA_PYTHON=sys.executable,
            PATH=os.pathsep.join([str(stub), str(Path(sys.executable).parent),
                                  str(Path(NODE).parent), "/usr/bin", "/bin"]),
            PA_ROUTE_FILING_CMD="off", PA_WORKER_EDIT_AUDIT="0", PA_IDLE_GATE="0",
            PA_BUS_ACCEPT_WAIT_MS="1000")

    # -- the real programs -------------------------------------------------
    def run(self, *argv: str) -> subprocess.CompletedProcess:
        return subprocess.run([*argv], capture_output=True, encoding="utf-8", errors="replace",
                              env=self.env, timeout=120)

    def pa(self, *argv: str) -> subprocess.CompletedProcess:
        return self.run(NODE, str(PA_JS), *argv)

    def job(self, name: str) -> None:
        proc = self.pa("maintenance", "run", name)
        assert proc.returncode == 0, (self.name, name, proc.stdout, proc.stderr)

    def notify(self, subject: str, body: str = "Something to look at.", *extra: str) -> None:
        proc = self.pa("notify", "--subject", subject, "--body", body, *extra)
        assert proc.returncode == 0, (proc.stdout, proc.stderr)

    def create(self, skill: str, title: str, body: str = "Something to look at.") -> None:
        proc = self.run(sys.executable, str(SCRIPTS / "task_complete.py"), "--create", "--skill", skill,
                        "--title", title, "--short", "Short lead.", "--long", body, "--quiet")
        assert proc.returncode == 0, (proc.stdout, proc.stderr)

    # -- what it holds -----------------------------------------------------
    def rows(self, sql: str = "SELECT task_id, skill, request_text, state, conversation_id,"
                              " result_summary FROM tasks ORDER BY rowid") -> list[sqlite3.Row]:
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        try:
            return conn.execute(sql).fetchall()
        finally:
            conn.close()

    def cards(self) -> list[sqlite3.Row]:
        """The cards made from another install's notices."""
        return [r for r in self.rows() if r["skill"] == "pa-bus-member"]

    def files(self, sub: str = "") -> list[dict]:
        folder = self.home / "bus" / "upkeep" / sub
        return [json.loads(p.read_text(encoding="utf-8")) for p in sorted(folder.glob("bus-*.json"))]

    def stored_titles(self) -> list[str]:
        return sorted(f["full"]["title"] for f in self.files() + self.files("done"))

    def log(self) -> list[dict]:
        path = self.home / "app.log.jsonl"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]

    def errors(self) -> str:
        return "\n".join(r.get("message", "") for r in self.log() if r.get("level") == "error")

    def pages_sent(self, subject: str) -> int:
        """How often this notice got through notify to the card writer."""
        return sum(1 for r in self.log() if r.get("message") == "result"
                   and subject in json.dumps(r) and '"sent": true' in json.dumps(r))

    def spool(self, peer: str) -> list[Path]:
        folder = self.home / "bus" / "spool" / peer
        return sorted(folder.glob("bus-*")) if folder.exists() else []


class Link:
    def __init__(self, root: Path, *, upkeep: bool = True, destination: bool = True):
        self.root = root
        self.family = Install(root, "member2", "member2")
        self.operator = Install(root, "win", "personal")
        to_operator = {"profile": "personal", "transport": "local",
                       "paHome": str(self.operator.home), "accepts": "receipts"}
        if destination:
            to_operator["upkeep"] = "send"
        self._machines(self.family, {"win": to_operator})
        self._machines(self.operator, {"member2": {
            "profile": "member2", "transport": "local",
            "paHome": str(self.family.home), "accepts": "upkeep"}})
        if upkeep:
            (self.family.home / "bus" / "upkeep").mkdir(mode=0o700)
        self.mailbox = self.operator.home / "bus" / "spool" / "member2"
        self.mailbox.mkdir(parents=True)

    @staticmethod
    def _machines(inst: Install, peers: dict) -> None:
        machines = {inst.name: {"profile": inst.profile, "self": True}, **peers}
        (inst.home / "bus" / "machines.json").write_text(
            json.dumps({"version": 2, "machines": machines}), encoding="utf-8")

    def carry(self) -> None:
        """One full round of both job loops: send, accept, card, receipts, file away."""
        self.family.job("bus-ingest")
        self.operator.job("bus-ingest")
        for _ in range(4):  # a pass makes at most three cards
            self.operator.job("bus-deliver")
        self.operator.job("bus-ingest")
        self.family.job("bus-ingest")
        self.family.job("bus-deliver")

    def let_time_pass(self, minutes: int = 31) -> None:
        """Move every stored time of the family install back."""
        def back(ts: str) -> str:
            then = datetime.fromisoformat(ts.replace("Z", "+00:00")) - timedelta(minutes=minutes)
            return then.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")

        ledger = self.family.home / "bus" / "ledger.jsonl"
        if ledger.exists():
            lines = [json.loads(x) for x in ledger.read_text(encoding="utf-8").splitlines() if x]
            for line in lines:
                line["ts"] = back(line["ts"])
            ledger.write_text("".join(json.dumps(x) + "\n" for x in lines), encoding="utf-8")
        for path in (self.family.home / "bus" / "upkeep").glob("bus-*.json"):
            doc = json.loads(path.read_text(encoding="utf-8"))
            if doc.get("nextAt"):
                doc["nextAt"] = back(doc["nextAt"])
                path.write_text(json.dumps(doc), encoding="utf-8")
        # notify's own repeat window must not be what holds a second page back
        shutil.rmtree(self.family.home / "alert-state", ignore_errors=True)


@pytest.fixture
def link(tmp_path):
    made = Link(tmp_path)
    yield made
    made.mailbox.chmod(0o700)


def titles(rows) -> list[str]:
    return sorted(r["request_text"] for r in rows)


def everything_in(home: Path) -> bytes:
    return b"".join(p.read_bytes() for p in home.rglob("*") if p.is_file())


def test_case1_upkeep_alerts_become_one_quiet_operator_card_each(link):
    marker = "MARKER-" + "only-on-the-family-account"
    link.family.notify("Upkeep hand-over test", "Harmless test.")
    link.family.notify("The inbox app may lose answers", "A rebuild is needed.")
    link.family.create("pa-delivery", "Claude needs you to sign in soon", "The sign-in ends soon.")
    link.family.notify("Release flow alarm: disk low", marker)
    link.carry()

    assert link.family.rows() == []
    expected = ["Upkeep hand-over test", "The inbox app may lose answers",
                "Claude needs you to sign in soon", "Release flow alarm: disk low"]
    cards = link.operator.rows()
    assert titles(cards) == sorted(CARD_PREFIX + t for t in expected)
    assert {(c["skill"], c["state"]) for c in cards} == {("pa-bus-member", "done")}
    body = {c["request_text"]: c["result_summary"] for c in cards}
    assert "A rebuild is needed." in body[CARD_PREFIX + "The inbox app may lose answers"]
    assert marker.encode() not in everything_in(link.operator.home)
    assert marker.encode() in everything_in(link.family.home / "bus" / "upkeep" / "done")
    assert link.family.files() == [] and len(link.family.files("done")) == 4


def test_case2_personal_cards_stay_and_noise_goes_nowhere(link):
    link.family.notify("Reminder: pay the bill")
    link.family.notify("ExampleCo Follow-up: a reply arrived")
    link.family.notify("Something nobody has classified")  # ordinary pa-notify noise
    link.carry()

    assert titles(link.family.rows()) == ["ExampleCo Follow-up: a reply arrived", "Reminder: pay the bill"]
    assert link.family.stored_titles() == []
    assert link.operator.rows() == []


def test_case3_the_same_alert_again_is_still_one_card(link):
    link.family.notify("Upkeep hand-over test", "Harmless test.", "--dedup-key", "first")
    link.carry()
    link.family.notify("Upkeep hand-over test", "Harmless test.", "--dedup-key", "second")
    link.carry()

    assert len(link.operator.cards()) == 1
    assert link.family.rows() == []
    assert link.family.stored_titles() == ["Upkeep hand-over test"]


def test_case4_mailbox_unwritable_keeps_the_notice_and_shows_no_family_card(link):
    link.mailbox.chmod(0o500)
    link.family.notify("Upkeep hand-over test", "Harmless test.")
    link.family.job("bus-ingest")

    assert link.family.rows() == [] and link.operator.rows() == []
    assert "not sent (transport-failed)" in link.family.errors()
    assert len(link.family.files()) == 1 and link.family.files()[0]["attempts"] == 1

    # still broken after more than 30 minutes
    link.let_time_pass()
    link.family.job("bus-ingest")
    assert link.family.rows() == []

    link.mailbox.chmod(0o700)
    link.let_time_pass()
    link.carry()
    assert len(link.operator.cards()) == 1 and link.family.rows() == []


def test_case4_no_destination_keeps_the_notice_and_shows_no_family_card(tmp_path):
    link = Link(tmp_path, destination=False)
    link.family.notify("Upkeep hand-over test", "Harmless test.")
    link.carry()
    link.let_time_pass()
    link.carry()

    assert link.family.rows() == [] and link.operator.rows() == []
    assert "not sent (no single upkeep destination)" in link.family.errors()
    assert len(link.family.files()) == 1


def test_link_broken_over_30_minutes_pages_the_operator_side_only_and_never_chains(link):
    link.family.notify("Upkeep hand-over test", "Harmless test.")
    link.family.job("bus-ingest")  # spooled, never confirmed
    link.mailbox.chmod(0o500)      # and now the link breaks

    both = sorted(["Upkeep hand-over test", LINK_PAGE])
    for round_ in range(1, 5):
        link.let_time_pass()
        link.family.job("bus-ingest")
        link.family.job("bus-deliver")
        assert link.family.rows() == [], round_
        assert link.family.pages_sent(LINK_PAGE) == round_, "the page did not fire"
        assert link.family.stored_titles() == both, round_

    # the link comes back; the page's own notice goes out and stays unconfirmed
    link.mailbox.chmod(0o700)
    link.let_time_pass()
    link.family.job("bus-ingest")
    link.mailbox.chmod(0o500)
    for round_ in range(3):
        link.let_time_pass()
        link.family.job("bus-ingest")
        assert link.family.stored_titles() == both, round_
    assert link.family.pages_sent(LINK_PAGE) >= 5

    link.mailbox.chmod(0o700)
    link.let_time_pass()
    link.carry()
    assert link.family.rows() == []
    assert titles(link.operator.cards()) == sorted(CARD_PREFIX + t for t in both)


def test_operator_job_loop_stopped_for_over_30_minutes_shows_no_family_card(link):
    link.family.notify("Upkeep hand-over test", "Harmless test.")
    link.family.job("bus-ingest")
    for _ in range(3):
        link.let_time_pass()
        link.family.job("bus-ingest")
        link.family.job("bus-deliver")

    assert link.family.rows() == []
    assert len(link.family.files()) == 1
    assert "no receipt yet" in link.family.errors()
    assert link.family.pages_sent(LINK_PAGE) == 0  # each resend renews the spooled time


def peer_send(sender: Install, to: str, body: str) -> subprocess.CompletedProcess:
    return sender.pa("bus", "send", f"{to}/lane:inbox", "--from", "lane:0_0", "--body", body)


def test_case5_no_coordination_mail_either_way(link):
    proc = peer_send(link.family, "win", "A private sentence from the parent.")
    assert proc.returncode != 0 and "class-denied" in proc.stdout + proc.stderr
    assert link.family.spool("win") == [] and list(link.mailbox.glob("bus-*")) == []

    # the same envelope, put into the mailbox by hand
    link.family.notify("Upkeep hand-over test", "Harmless test.")
    link.family.job("bus-ingest")
    [real] = list(link.mailbox.glob("bus-*"))
    forged = json.loads(real.read_text(encoding="utf-8"))
    real.unlink()
    forged.update(id="bus-" + "ab" * 6, **{"class": "coordination"},
                  body="A private sentence from the parent.")
    forged["from"] = forged["from"].replace("pa:bus", "lane:0_0")
    (link.mailbox / forged["id"]).write_text(json.dumps(forged), encoding="utf-8")
    link.operator.job("bus-ingest")
    link.operator.job("bus-deliver")
    assert "class-denied" in (link.operator.home / "bus" / "ledger.jsonl").read_text(encoding="utf-8")
    assert link.operator.cards() == []
    assert not any("A private sentence" in str(tuple(r)) for r in link.operator.rows())

    # operator to parent: refused before it is stored where that account can read it
    proc = peer_send(link.operator, "member2", "Hello from the operator.")
    assert proc.returncode != 0 and "class-denied" in proc.stdout + proc.stderr
    assert b"Hello from the operator." not in everything_in(link.family.home)

    # mail that got there anyway: the parent's fence refuses, and its page is handed over too
    def plant(ident: str) -> None:
        folder = link.family.home / "bus" / "spool" / "win"
        folder.mkdir(parents=True, exist_ok=True)
        (folder / ident).write_text(json.dumps({
            **forged, "id": ident, "from": "win/lane:0_0", "to": "member2/lane:inbox",
            "sender_profile": "personal"}), encoding="utf-8")

    plant("bus-" + "cd" * 6)
    link.family.job("bus-ingest")
    link.family.job("bus-deliver")
    assert "class-denied" in (link.family.home / "bus" / "ledger.jsonl").read_text(encoding="utf-8")
    assert link.family.rows() == []
    assert REFUSED_PAGE in link.family.stored_titles()
    plant("bus-" + "ef" * 6)
    shutil.rmtree(link.family.home / "alert-state", ignore_errors=True)
    link.family.job("bus-ingest")
    assert link.family.pages_sent(REFUSED_PAGE) == 2
    # it names another message, but a bus-link page is one notice per title and day
    assert link.family.stored_titles().count(REFUSED_PAGE) == 1
    assert link.family.rows() == []
    link.carry()
    assert CARD_PREFIX + REFUSED_PAGE in titles(link.operator.cards())
    assert link.family.rows() == []


def test_case6_a_task_id_in_a_title_does_not_attach_the_card(link):
    mine = "vi-" + "cd" * 6
    conn = sqlite3.connect(link.operator.db)
    conn.execute("INSERT INTO tasks (task_id, tenant_id, source, request_text, state, created_at, updated_at,"
                 " conversation_id) VALUES (?, ?, 'text', 'mine', 'done', ?, ?, ?)",
                 (mine, TENANT_ID, iso_now(), iso_now(), mine))
    conn.commit()
    conn.close()
    link.family.notify(f"Release flow alarm for {mine}")
    link.carry()

    [card] = link.operator.cards()
    assert card["request_text"] == CARD_PREFIX + "Release flow alarm for (task)"
    assert card["conversation_id"] == card["task_id"] != mine

    # a sender that did not mask: the operator's side cleans the id itself
    link.family.notify("Release flow alarm again")
    link.family.job("bus-ingest")
    [waiting] = list(link.mailbox.glob("bus-*"))
    envelope = json.loads(waiting.read_text(encoding="utf-8"))
    envelope["body"] = envelope["body"].replace("alarm again", f"alarm unmasked {mine}")
    assert mine in envelope["body"]
    waiting.write_text(json.dumps(envelope), encoding="utf-8")
    link.carry()
    [planted] = [c for c in link.operator.cards() if "unmasked" in c["request_text"]]
    assert planted["request_text"] == CARD_PREFIX + "Release flow alarm unmasked (task)"
    assert planted["conversation_id"] == planted["task_id"] != mine


def test_case6_a_token_shaped_body_is_withheld(link):
    token = "ghp_" + "a1B2" * 9
    link.family.create("pa-notify", "The inbox app may lose answers", f"The key is {token} now.")
    link.carry()

    [card] = link.operator.cards()
    assert card["request_text"] == CARD_PREFIX + "An upkeep notice (text withheld)"
    assert token.encode() not in everything_in(link.operator.home)
    assert link.family.rows() == []


def test_case6_the_eleventh_notice_of_a_day_is_refused(link):
    for letter in "abcdefghijk":
        link.family.create("pa-notify", f"Release flow alarm {letter}")
    link.carry()

    assert len(link.operator.cards()) == 10
    assert "did not show it (refused: rate-limited)" in link.family.errors()
    assert link.family.files() == [] and link.family.rows() == []


def test_case7_without_the_folder_everything_is_as_before(tmp_path):
    link = Link(tmp_path, upkeep=False)
    link.family.notify("Upkeep hand-over test", "Harmless test.")
    link.family.notify("The inbox app may lose answers", "A rebuild is needed.")
    link.carry()

    assert titles(link.family.rows()) == ["The inbox app may lose answers"]
    assert link.operator.rows() == []
    assert not (link.family.home / "bus" / "upkeep").exists()
