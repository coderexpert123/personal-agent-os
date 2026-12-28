#!/usr/bin/env python3
"""Machine-noise card gate (operator directive 2026-12-06, vi-1e1c4f1dfce2).

The real `scripts/machine_noise.py` classifier and the REAL
`task_complete.py --create` against a temp-PA_HOME ledger seeded with the real
schema (harness copied from tests/test_task_complete_create.py — copied, NOT
imported across files).

  T1  classifier table: every noise family named, every operator card kept
  T2  a noise card is NOT minted; exit 0; the ack carries suppressed + rule
  T3  operator cards are still minted
  T4  a suppressed homeless card never asks the routing brain where to file
  T5  the completion path (--task) is untouched by the gate
  T6  can-fail: with the gate switched off the same noise card IS minted

  U*  family upkeep hand-over: with the folder <PA_HOME>/bus/upkeep/ an upkeep
      alert is stored as a file and makes no card
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
SCRIPTS = PROJECT / "scripts"
LEDGER_TS = PROJECT / "src" / "ledger.ts"

TENANT_ID = "t-42"
BODY = "Card body line one.\n\nCard body line two."

sys.path.insert(0, str(SCRIPTS))
import machine_noise  # noqa: E402
import upkeep_handover  # noqa: E402


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def extract_schema_sql() -> str:
    text = LEDGER_TS.read_text(encoding="utf-8")
    match = re.search(r"LEDGER_SCHEMA_SQL = `(.*?)`;", text, re.S)
    assert match, "LEDGER_SCHEMA_SQL template literal not found in ledger.ts"
    return match.group(1)


def extract_ledger_schema_version() -> int:
    match = re.search(r"export const LEDGER_SCHEMA_VERSION = (\d+);",
                      LEDGER_TS.read_text(encoding="utf-8"))
    assert match, "LEDGER_SCHEMA_VERSION not found in ledger.ts"
    return int(match.group(1))


def make_ledger(tmp_path: Path) -> Path:
    vi_dir = tmp_path / "voice-inbox"
    vi_dir.mkdir(parents=True)
    db_path = vi_dir / "ledger.sqlite"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(extract_schema_sql())
    conn.execute(f"PRAGMA user_version = {extract_ledger_schema_version()}")
    conn.execute(
        "INSERT INTO tenants"
        " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
        " VALUES (?, 42, -1001234567890, 'Operator', ?)", (TENANT_ID, iso_now()))
    conn.commit()
    conn.close()
    return db_path


def run_create(pa_home: Path, *argv: str, gate: str | None = "1") -> subprocess.CompletedProcess:
    env = {**os.environ, "PA_HOME": str(pa_home), "PA_NOTIFY_DISABLED": "1"}
    for key in ("PA_VOICE_INBOX_TENANT", "PA_OPERATOR_USER_ID", "PA_ROUTE_FILING_CMD"):
        env.pop(key, None)
    if gate is None:
        env.pop("PA_MACHINE_NOISE_GATE", None)
    else:
        env["PA_MACHINE_NOISE_GATE"] = gate
    return subprocess.run(
        [sys.executable, str(SCRIPTS / "task_complete.py"), "--create", *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60)


def out_json(proc: subprocess.CompletedProcess) -> dict:
    lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
    assert lines, f"no stdout: rc={proc.returncode} stderr={proc.stderr}"
    return json.loads(lines[-1])


def task_count(db_path: Path) -> int:
    conn = sqlite3.connect(db_path)
    try:
        return conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0]
    finally:
        conn.close()


def fetch_task(db_path: Path, task_id: str) -> dict:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
        return dict(row) if row is not None else {}
    finally:
        conn.close()


def test_t1_classifier_table():
    noise = [
        ("pa-notify", "Daily push failed 14 nights in a row", "machine-skill"),
        ("pa-notify", "Worker capability alerts", "machine-skill"),
        ("pa-notify", "Secrets backup uploaded", "machine-skill"),
        ("pa-notify", "Fitness DB backup uploaded", "machine-skill"),
        ("pa-notify", "test", "machine-skill"),
        ("pa-follow-up", "Land or discard: 51 file(s)", "machine-skill"),
        ("pa-follow-up", "Land or discard: 51 file(s)", "machine-skill"),
        ("pa-follow-up", "Land or discard: 1 file(s)", "machine-skill"),
        ("lane-progress-watch", "Scheduled check-in stopped: launch TOTP UI when app.js frees", "machine-skill"),
        ("lane-progress-watch", "Some background tasks are stalled", "machine-skill"),
        ("pa-lane-adoption", "A background job has no conversation to report into", "machine-skill"),
        ("pa-delivery", "Skill failed: commit", "machine-skill"),
        ("pa-delivery", "Lane silent: worker quiet 90 min", "machine-skill"),
        ("pa-bus", "Message from mac-session on the Mac (work)", "machine-skill"),
        ("coordination", "Condition-gated resume: mac-restructure-handover-report", "machine-skill"),
        ("cloud-gateway", "Condition-gated resume: cgw-morning-summary", "machine-skill"),
        ("self-improver-digest", "Your assistant applied 0 self-fixes in November 2026", "machine-skill"),
        ("reading-guide", "pa run: reading-guide", "run-receipt"),
        ("fitness-form-check", "pa run: fitness-form-check", "run-receipt"),
        ("fitness-sync", "pa run: fitness-sync", "run-receipt"),
        ("fitness-sync", "  pa run: fitness-sync  ", "run-receipt"),
        ("rate-limit-retrospective", "pa run: rate-limit-retrospective", "run-receipt"),
        ("daily-mail-brief", "pa run: daily-mail-brief", "run-receipt"),
        ("reading-guide", "  pa run: reading-guide  ", "run-receipt"),
        (" pa-notify ", "Worker capability alerts", "machine-skill"),
    ]
    for skill, title, rule in noise:
        assert machine_noise.classify(skill, title) == rule, (skill, title)
    keep = [
        ("pa-notify", "Reminder"),
        ("pa-notify", "Reminder: WATER THE PLANTS"),
        ("pa-notify", "Human-gated blocker alerts"),
        ("pa-notify", "daily-mail-brief: auth failure"),
        ("pa-notify", "Answer from the app conversation"),
        ("pa-notify", "ExampleCo Follow-up: invoice pending"),
        ("pa-notify", "The inbox app may lose answers until it is rebuilt"),
        ("pa-follow-up", "Finish the two hand-written model lists"),
        ("pa-follow-up", "Repo restructure: Windows first wave"),
        ("credit-card-autopay-watchdog", "pa run: credit-card-autopay-watchdog"),
        ("credit-card-bills", "pa run: credit-card-bills"),
        ("portfolio-reports", "pa run: portfolio-reports"),
        ("example-invoice", "pa run: example-invoice"),
        ("monthly-account-transfers", "pa run: monthly-account-transfers"),
        ("itr-foreign-assets-check", "pa run: itr-foreign-assets-check"),
        ("brain-recheck", "pa run: brain-recheck"),
        ("worker-dispatch-disk-cascade-diagnostic", "pa run: worker-dispatch-disk-cascade-diagnostic"),
        ("add-dir-worker-scope-migration", "pa run: add-dir-worker-scope-migration"),
        ("pii-audit", "pa run: pii-audit"),
        ("daily-digest", "pa run: daily-digest"),
        ("weekly-ops-digest", "pa run: weekly-ops-digest"),
        ("pa-notify", "The family assistant is down"),
        ("pa-notify", "Release flow alarm: off-host not-started"),
        ("pa-notify", "Release flow alarm: disk below 8 GiB on mac"),
        ("pa-notify", "Release flow morning note: 2 item(s)"),
        ("pa-notify", "Release flow test page"),
        ("pa-notify", "Nightly release stopped: gate red"),
        ("pa-notify", "Nightly release skipped two nights: caps"),
        ("pa-notify", "Publication waiting over 24 hours: approval/mac/x"),
        ("pa-notify", "Public branch moved outside the flow: refs/heads/merge"),
        ("pa-notify", "Public repo rules changed: differ:bypass"),
        ("pa-delivery", "✅ Your background check finished"),
        ("pa-delivery", "Paired device signed in"),
        ("pa-delivery", "Daily mail brief · morning"),
        ("lane-progress-watch", "Lane silent: worker quiet — Your background check finished"),
        ("attention-card", "One tap needed on the computer"),
        ("attention-card", "pa run: anything at all"),
        ("daily-mail-brief", "Mail brief · morning 2026-12-06"),
        ("reading-guide", "☀️ Morning Reading Guide"),
        ("fitness-form-check", "Form check · 2026-11-29"),
        ("doctor", "Doctor finished — what it found"),
        ("example-invoice", "Example invoice November 2026 — approval needed"),
        ("travel-butler", "Travel deal — Bangkok Christmas — decision"),
        ("monthly-account-transfers", "Account transfers · November 2026"),
        ("", "pa run: x"),
        ("fitness-sync", ""),
        (None, None),
    ]
    for skill, title in keep:
        assert machine_noise.classify(skill, title) is None, (skill, title)
    # the purge's extra rule never leaks into the writer gate
    assert machine_noise.classify_purge("self-improver", "Nightly review suggestions") == "legacy-skill"
    assert machine_noise.classify("self-improver", "Nightly review suggestions") is None
    assert machine_noise.classify_purge("daily-mail-brief", "Mail brief · morning") is None


def test_t2_noise_card_is_not_minted(tmp_path):
    db_path = make_ledger(tmp_path)
    proc = run_create(tmp_path, "--skill", "pa-notify", "--title",
                      "Daily push failed 14 nights in a row", "--short",
                      "The nightly push failed.", "--long", BODY, "--quiet")
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    ack = out_json(proc)
    assert ack == {"ok": True, "suppressed": "machine-noise", "rule": "machine-skill"}, ack
    assert "[INFO] --create: card not created — machine noise (machine-skill)" in proc.stderr
    assert task_count(db_path) == 0, "a noise card must leave no row"


def test_t3_operator_cards_are_still_minted(tmp_path):
    db_path = make_ledger(tmp_path)
    cases = [
        ("attention-card", "One tap needed on the computer"),
        ("pa-notify", "Reminder"),
        ("pa-notify", "Human-gated blocker alerts"),
        ("pa-notify", "The family assistant is down"),
        ("pa-notify", "daily-mail-brief: auth failure"),
        ("pa-notify", "ExampleCo Follow-up: invoice pending"),
        ("pa-notify", "Release flow alarm: on-host no-terminal"),
        ("pa-notify", "Nightly release stopped: gate red"),
        ("credit-card-autopay-watchdog", "pa run: credit-card-autopay-watchdog"),
        ("daily-mail-brief", "Mail brief · morning 2026-12-06"),
        ("reading-guide", "☀️ Morning Reading Guide"),
    ]
    for skill, title in cases:
        proc = run_create(tmp_path, "--skill", skill, "--title", title,
                          "--short", "Short lead.", "--long", BODY, "--quiet")
        assert proc.returncode == 0, (skill, proc.stdout, proc.stderr)
        ack = out_json(proc)
        assert ack.get("ok") is True and "suppressed" not in ack, (skill, ack)
        assert re.fullmatch(r"vi-[0-9a-f]{12}", ack.get("task_id", "")), (skill, ack)
        row = fetch_task(db_path, ack["task_id"])
        assert row.get("skill") == skill and row.get("request_text") == title, (skill, row)
        assert row.get("source") == "skill" and row.get("state") == "done", row
    assert task_count(db_path) == len(cases)


FAKE_BRAIN = '''import json, os, sys
path = sys.argv[sys.argv.index("--payload-file") + 1]
with open(path, encoding="utf-8") as fh:
    payload = json.load(fh)
with open(os.environ["FAKE_BRAIN_MARKER"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"argv": sys.argv[1:], "payload": payload}) + "\\n")
print(os.environ.get("FAKE_BRAIN_REPLY", ""))
'''


def test_t4_suppressed_card_never_asks_the_routing_brain(tmp_path):
    db_path = make_ledger(tmp_path)
    (tmp_path / "config.yaml").write_text(
        "voice_inbox:\n  filing_placement: live\n", encoding="utf-8")
    fake = tmp_path / "fake_brain.py"
    fake.write_text(FAKE_BRAIN, encoding="utf-8")
    env = {**os.environ, "PA_HOME": str(tmp_path), "PA_NOTIFY_DISABLED": "1",
           "PA_ROUTE_FILING_CMD": json.dumps([sys.executable, str(fake)]),
           "FAKE_BRAIN_MARKER": str(tmp_path / "brain.jsonl")}
    for key in ("PA_VOICE_INBOX_TENANT", "PA_OPERATOR_USER_ID"):
        env.pop(key, None)
    proc = subprocess.run(
        [sys.executable, str(SCRIPTS / "task_complete.py"), "--create", "--skill",
         "pa-follow-up", "--title", "Land or discard: 3 file(s)", "--short",
         "Decide.", "--long", BODY, "--quiet"],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60)
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    assert out_json(proc).get("suppressed") == "machine-noise"
    assert not (tmp_path / "brain.jsonl").exists(), "the filing ask must not run for a noise card"
    assert task_count(db_path) == 0


def test_t5_completion_path_is_untouched(tmp_path):
    db_path = make_ledger(tmp_path)
    ts = iso_now()
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, routed_to, created_at, updated_at, conversation_id)"
            " VALUES ('vi-abcdefabcdef', ?, 'text', NULL, 'what is the pa-notify skill?',"
            " 'running', '0_74', ?, ?, 'vi-abcdefabcdef')", (TENANT_ID, ts, ts))
    conn.close()
    env = {**os.environ, "PA_HOME": str(tmp_path), "PA_NOTIFY_DISABLED": "1"}
    for key in ("PA_VOICE_INBOX_TENANT", "PA_OPERATOR_USER_ID"):
        env.pop(key, None)
    proc = subprocess.run(
        [sys.executable, str(SCRIPTS / "task_complete.py"), "--task", "vi-abcdefabcdef",
         "--summary", "### Answer\n\n- pa-notify and pa-follow-up are internal labels.\n\n- pa run: is a receipt.",
         "--short", "They are internal card labels."],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60)
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    assert "suppressed" not in out_json(proc)
    assert fetch_task(db_path, "vi-abcdefabcdef").get("state") == "done"


def test_t6_can_fail_gate_off_the_same_card_is_minted(tmp_path):
    db_path = make_ledger(tmp_path)
    proc = run_create(tmp_path, "--skill", "pa-notify", "--title",
                      "Daily push failed 14 nights in a row", "--short",
                      "The nightly push failed.", "--long", BODY, "--quiet", gate="0")
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    assert "suppressed" not in out_json(proc)
    assert task_count(db_path) == 1, "with the gate off the card is minted — so T2 really tests the gate"


def test_t9_fitness_sync_receipt_is_noise_and_not_minted(tmp_path):
    """2026-12-06 operator ruling: the daily fitness sync receipt is useless. The
    gate blocks it; the weekly Form check card is still minted."""
    db_path = make_ledger(tmp_path)
    proc = run_create(tmp_path, "--skill", "fitness-sync", "--title",
                      "pa run: fitness-sync", "--short", "Synced.", "--long", BODY, "--quiet")
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    ack = out_json(proc)
    assert ack == {"ok": True, "suppressed": "machine-noise", "rule": "run-receipt"}, ack
    assert task_count(db_path) == 0, "the daily sync receipt must leave no row"
    proc = run_create(tmp_path, "--skill", "fitness-form-check", "--title",
                      "Form check · 2026-12-06", "--short", "On track.", "--long", BODY, "--quiet")
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    ack = out_json(proc)
    assert ack.get("ok") is True and "suppressed" not in ack, ack
    assert task_count(db_path) == 1, "the weekly Form check card is still minted"


# ---------------------------------------------------------------------------
# Family upkeep hand-over. The folder <PA_HOME>/bus/upkeep/ is the switch.
# Home paths, e-mails and long numbers below are assembled from pieces.
# ---------------------------------------------------------------------------

UPKEEP_TEST_TITLE = "Upkeep hand-over test"
HOME_PATH = "/" + "Users/asha/My Documents Folder/notes.txt"
DRIVE_PATH = "D:" + "/example/asha/file.log"
MAIL = "asha" + "@" + "example.com"
LONG_NUMBER = "98" + "7654" + "3210"
URL = "https://example.com/" + "home/page"  # a web address, not a home path
OPERATOR_TASK = "vi-" + "cd" * 6


def upkeep_dir(pa_home: Path) -> Path:
    folder = pa_home / "bus" / "upkeep"
    folder.mkdir(parents=True)
    return folder


def stored(folder: Path) -> list[dict]:
    return [json.loads(p.read_text(encoding="utf-8")) for p in sorted(folder.glob("*.json"))]


def create_alert(pa_home: Path, skill: str, title: str, body: str = BODY, *extra: str):
    return run_create(pa_home, "--skill", skill, "--title", title, "--short", "Short lead.",
                      "--long", body, "--quiet", *extra)


def keep_rows() -> list[tuple]:
    return list(machine_noise.OPERATOR_KEEP) + list(machine_noise.OPERATOR_KEEP_CONTAINS)


def test_u1_every_keep_row_is_classified_exactly_once():
    upkeep = [(skill, needle) for skill, _how, needle, _crosses in machine_noise.UPKEEP_CARDS]
    personal = [(skill, needle) for skill, _how, needle in machine_noise.PERSONAL_KEEP]
    for row in keep_rows():
        assert (row in upkeep) + (row in personal) == 1, row


def test_u2_no_upkeep_row_but_the_test_title_is_noise():
    for skill, _how, needle, crosses in machine_noise.UPKEEP_CARDS:
        assert crosses in ("title", "text")
        expected = "machine-skill" if needle == UPKEEP_TEST_TITLE else None
        assert machine_noise.classify(skill, needle + "x") == expected, (skill, needle)


def test_u3_upkeep_matches_the_table():
    cases = [
        ("pa-notify", UPKEEP_TEST_TITLE, "text"),
        ("pa-notify", "The inbox app may lose answers until it is rebuilt", "text"),
        (" pa-notify ", "  Human-gated blocker alerts  ", "title"),
        ("pa-notify", "Release flow alarm: disk low", "title"),
        ("pa-notify", "Nightly release stopped: gate red", "title"),
        ("pa-notify", "Nightly release skipped two nights", "title"),
        ("pa-notify", "Publication waiting over 24 hours: x", "title"),
        ("pa-notify", "Public branch moved outside the flow: x", "title"),
        ("pa-notify", "Public repo rules changed: x", "title"),
        ("pa-delivery", "Messages to the other computer are not being confirmed", "title"),
        ("pa-delivery", "A message from the other computer was refused", "title"),
        ("pa-delivery", "Claude needs you to sign in soon", "text"),
        ("pa-delivery", "Worker auth expired: helper", "title"),
        ("pa-delivery", "helper benched — authentication failure", "title"),
    ]
    for skill, title, crosses in cases:
        row = machine_noise.upkeep(skill, title)
        assert row is not None and row[3] == crosses, (skill, title, row)
    for skill, title in [
        ("pa-notify", "Something nobody has classified"),
        ("pa-delivery", "Paired device signed in"),
        ("pa-delivery", "A note: Claude needs you to sign in soon"),
        ("pa-notify", "The family assistant is down"),
        ("pa-notify", "Tell Dr Rao my assistant is down with fever"),
        ("attention-card", "The family assistant is down"),
        ("doctor", "Doctor finished"),
        ("", "Release flow x"),
        (None, None),
    ]:
        assert machine_noise.upkeep(skill, title) is None, (skill, title)


def test_u3b_the_bus_link_rows_are_the_pages_bus_ingest_raises():
    source = (SCRIPTS.parents[2] / "pa" / "src" / "lib" / "bus-ingest.ts").read_text(encoding="utf-8")
    for name in ("PAGE_LINK_SUBJECT", "PAGE_REFUSED_SUBJECT"):
        subject = re.search(rf"const {name} = '([^']+)';", source).group(1)
        row = machine_noise.upkeep("pa-delivery", subject)
        assert row is not None and row[1:] == ("start", subject, "title"), name


def test_u3c_one_notice_per_day_and_title(tmp_path):
    upkeep_dir(tmp_path)
    title = "Messages to the other computer are not being confirmed"

    def hand(day: int, hour: int):
        return upkeep_handover.hand_over(
            str(tmp_path), skill="pa-delivery", title=title, text=f"since {hour}",
            row=machine_noise.upkeep("pa-delivery", title),
            now=datetime(2026, 12, day, hour).astimezone())

    first = hand(10, 1)
    assert hand(10, 23) == {"id": first["id"], "repeat": True}
    next_day = hand(11, 1)
    assert next_day["repeat"] is False and next_day["id"] != first["id"]


def test_u4_a_personal_card_wins_over_an_upkeep_row(tmp_path):
    titles = ["Reminder: check why the assistant is down",
              "ExampleCo Follow-up: your assistant is down"]
    for title in titles:
        assert machine_noise.upkeep("pa-notify", title) is None, title
    # a personal row wins over an upkeep row that matches the same title
    both = "Your background check finished: helper benched — authentication failure"
    assert machine_noise.upkeep("pa-delivery", both) is None
    db_path = make_ledger(tmp_path)
    folder = upkeep_dir(tmp_path)
    for title in titles:
        assert "suppressed" not in out_json(create_alert(tmp_path, "pa-notify", title)), title
    assert task_count(db_path) == len(titles)
    assert not list(folder.iterdir())


def test_u5_folder_present_stores_one_file_and_no_card(tmp_path):
    db_path = make_ledger(tmp_path)
    folder = upkeep_dir(tmp_path)
    proc = create_alert(tmp_path, "pa-notify", UPKEEP_TEST_TITLE, "Harmless test.\n\nNothing to do.")
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    ack = out_json(proc)
    assert set(ack) == {"ok", "suppressed", "handover"}, ack
    assert ack["ok"] is True and ack["suppressed"] == "upkeep-handover"
    assert re.fullmatch(r"bus-[0-9a-f]{12}", ack["handover"]), ack
    assert f"[INFO] --create: handed over as upkeep ({ack['handover']})" in proc.stderr
    assert task_count(db_path) == 0
    assert sorted(p.name for p in folder.iterdir()) == [".salt", ack["handover"] + ".json"]
    record = stored(folder)[0]
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", record.pop("ts"))
    assert record == {
        "v": 1, "id": ack["handover"], "skill": "pa-notify", "title": UPKEEP_TEST_TITLE,
        "text": "Harmless test.\n\nNothing to do.",
        "full": {"title": UPKEEP_TEST_TITLE, "text": "Harmless test.\n\nNothing to do."},
        "attempts": 0, "nextAt": None, "outcome": None}
    if os.name != "nt":
        assert (folder / (ack["handover"] + ".json")).stat().st_mode & 0o777 == 0o600


def test_u6_failed_card_and_long_file_are_handed_over(tmp_path):
    db_path = make_ledger(tmp_path)
    folder = upkeep_dir(tmp_path)
    proc = run_create(tmp_path, "--skill", "pa-delivery", "--title", "Claude needs you to sign in soon",
                      "--failed", "--reason", "The sign-in ends tomorrow.")
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    assert out_json(proc)["suppressed"] == "upkeep-handover"
    assert stored(folder)[0]["text"] == "The sign-in ends tomorrow."
    body_file = tmp_path / "body.txt"
    body_file.write_text("From the file.", encoding="utf-8")
    proc = run_create(tmp_path, "--skill", "pa-notify", "--title", "The inbox app may lose answers",
                      "--short", "s", "--long-file", str(body_file), "--quiet")
    assert out_json(proc)["suppressed"] == "upkeep-handover"
    assert "From the file." in [r["text"] for r in stored(folder)]
    assert task_count(db_path) == 0


def test_u7_same_alert_twice_is_one_file(tmp_path):
    db_path = make_ledger(tmp_path)
    folder = upkeep_dir(tmp_path)
    title = "Release flow alarm: disk below 20 GiB"
    first = out_json(create_alert(tmp_path, "pa-notify", title, "run 3 of 9"))
    again = out_json(create_alert(tmp_path, "pa-notify", title, "run 14 of 90"))
    assert "repeat" not in first
    assert again["handover"] == first["handover"] and again["repeat"] is True, again
    assert len(stored(folder)) == 1 and stored(folder)[0]["full"]["text"] == "run 3 of 9"
    # delivered and moved away: still a repeat
    done = folder / "done"
    done.mkdir()
    name = first["handover"] + ".json"
    record = dict(stored(folder)[0], outcome="delivered")
    (folder / name).unlink()
    (done / name).write_text(json.dumps(record), encoding="utf-8")
    third = out_json(create_alert(tmp_path, "pa-notify", title, "run 3 of 9"))
    assert third["repeat"] is True and third["handover"] == first["handover"], third
    assert sorted(p.name for p in folder.iterdir()) == [".salt", "done"]
    assert task_count(db_path) == 0


def hand(pa_home: Path, title: str, text: str = "x", *, skill: str = "pa-notify", **more) -> dict:
    return upkeep_handover.hand_over(str(pa_home), skill=skill, title=title, text=text,
                                     row=machine_noise.upkeep(skill, title), **more)


def test_u14_different_alerts_are_different_notices(tmp_path):
    upkeep_dir(tmp_path)
    low = hand(tmp_path, "Release flow alarm: disk below 20 GiB")
    lower = hand(tmp_path, "Release flow alarm: disk below 5 GiB")
    assert low["id"] != lower["id"] and lower["repeat"] is False
    # a title-only row: the text tells the alerts apart, its digits do not
    one = hand(tmp_path, "Human-gated blocker alerts", "approve the upload, 2 waiting")
    other = hand(tmp_path, "Human-gated blocker alerts", "sign in to the bank, 2 waiting")
    same = hand(tmp_path, "Human-gated blocker alerts", "approve the upload, 7 waiting")
    assert one["id"] != other["id"] and other["repeat"] is False
    assert same == {"id": one["id"], "repeat": True}
    # a row that carries its text: the title alone is the identity
    text_one = hand(tmp_path, "The inbox app may lose answers", "first words")
    assert hand(tmp_path, "The inbox app may lose answers", "other words") == {
        "id": text_one["id"], "repeat": True}


def test_u14b_the_bus_link_pages_are_one_notice_per_title_and_day(tmp_path):
    upkeep_dir(tmp_path)
    for title in ("Messages to the other computer are not being confirmed",
                  "A message from the other computer was refused"):
        first = hand(tmp_path, title, "Message: bus-" + "cd" * 6, skill="pa-delivery")
        assert hand(tmp_path, title, "Message: bus-" + "ef" * 6, skill="pa-delivery") == {
            "id": first["id"], "repeat": True}, title


@pytest.mark.parametrize("done_content", [
    {"outcome": "refused: rate-limited"}, {"outcome": "expired"}, {"outcome": None}, "not json"])
def test_u15_a_notice_nobody_saw_gets_a_fresh_id(tmp_path, done_content):
    folder = upkeep_dir(tmp_path)
    done = folder / "done"
    done.mkdir()
    ids = []
    for _ in range(3):
        handed = hand(tmp_path, "Release flow alarm")
        assert handed["repeat"] is False and handed["id"] not in ids, (handed, ids)
        ids.append(handed["id"])
        name = handed["id"] + ".json"
        (folder / name).unlink()
        (done / name).write_text(
            done_content if isinstance(done_content, str) else json.dumps(done_content), encoding="utf-8")


def test_u16_the_id_has_a_random_part_of_the_install(tmp_path):
    folder = upkeep_dir(tmp_path)
    first = hand(tmp_path, "Release flow alarm")
    salt = folder / ".salt"
    value = salt.read_text(encoding="ascii")
    assert re.fullmatch(r"[0-9a-f]{32}", value), value
    if os.name != "nt":
        assert salt.stat().st_mode & 0o777 == 0o600
    hand(tmp_path, "Release flow test page")
    assert salt.read_text(encoding="ascii") == value
    (folder / (first["id"] + ".json")).unlink()
    assert hand(tmp_path, "Release flow alarm") == {"id": first["id"], "repeat": False}
    (folder / (first["id"] + ".json")).unlink()
    salt.write_text("ab" * 16, encoding="ascii")
    assert hand(tmp_path, "Release flow alarm")["id"] != first["id"]


def test_u17_first_writers_at_once_end_with_one_salt(tmp_path):
    for attempt in range(10):
        home = tmp_path / str(attempt)
        folder = upkeep_dir(home)
        barrier = threading.Barrier(16)

        def one(_):
            barrier.wait()
            return hand(home, "Release flow alarm")["id"]

        with ThreadPoolExecutor(16) as pool:
            ids = set(pool.map(one, range(16)))
        assert len(ids) == 1, ids
        assert sorted(p.name for p in folder.iterdir()) == [".salt", ids.pop() + ".json"]


@pytest.mark.parametrize("damage", [b"", b"short", b"\xff" * 32])
def test_u18_a_damaged_salt_is_replaced_and_no_alert_is_lost(tmp_path, damage):
    folder = upkeep_dir(tmp_path)
    salt = folder / ".salt"
    salt.write_bytes(damage)
    first = hand(tmp_path, "Release flow alarm")
    assert first["repeat"] is False
    assert re.fullmatch(r"[0-9a-f]{32}", salt.read_text(encoding="ascii"))
    assert hand(tmp_path, "Release flow alarm") == {"id": first["id"], "repeat": True}
    assert sorted(p.name for p in folder.iterdir()) == [".salt", first["id"] + ".json"]


def test_u18b_a_salt_that_cannot_be_read_fails_loudly(tmp_path):
    if os.name == "nt" or os.geteuid() == 0:
        pytest.skip("needs a file the user cannot read")
    db_path = make_ledger(tmp_path)
    folder = upkeep_dir(tmp_path)
    salt = folder / ".salt"
    salt.write_text("ab" * 16, encoding="ascii")
    salt.chmod(0)
    proc = create_alert(tmp_path, "pa-notify", "Release flow alarm")
    assert proc.returncode == 1, (proc.stdout, proc.stderr)
    assert "could not be stored" in out_json(proc)["error"]
    assert task_count(db_path) == 0 and not stored(folder)


def test_u20_a_very_long_text_is_masked_in_time(tmp_path):
    folder = upkeep_dir(tmp_path)
    cut_mail = "x" * 3988 + " " + "asha.rao.long" + "@example.com"  # the cut goes through it
    for title, text in (("The inbox app may lose answers", "a-" * 100_000),
                        ("The inbox app may lose answers 2", "1" * 200_000),
                        ("The inbox app may lose answers 3", cut_mail)):
        started = time.monotonic()
        hand(tmp_path, title, text)
        assert time.monotonic() - started < 2, title
    assert not any("asha" in r["text"] for r in stored(folder))


def test_u19_grouped_digits_paths_and_links_are_masked(tmp_path):
    folder = upkeep_dir(tmp_path)
    keep = "on 2026-12-28 10:05, at 10:05:09, 28-12-2026, 3 of 12, 12-34-56, version 1.2.3"
    card = " ".join(["4111"] + ["1111"] * 3)
    phone = "+91 " + "98765" + "-" + "43210"
    volume = "/Vol" + "umes/Disk One/asha.txt"
    private = "/pri" + "vate/var/tmp/asha.log"
    body = (f"{keep}\ncard {card}\ncall {phone}\nat 10:05 {LONG_NUMBER}\n{volume}\n{private}\n"
            f"see {URL} and www.example.com/a?b=1 or {'mail' + 'to:'}{MAIL} now\n"
            "2026-12-28 1234 5678")
    hand(tmp_path, "The inbox app may lose answers", body)
    assert stored(folder)[0]["text"] == (
        f"{keep}\ncard (number)\ncall +(number)\nat 10:05 (number)\n(path)\n(path)\n"
        "see (link) and (link) or (link) now\n2026-12-28 (number)")


def test_u8_folder_absent_behaves_as_today(tmp_path):
    db_path = make_ledger(tmp_path)
    proc = create_alert(tmp_path, "pa-notify", "Release flow alarm")
    assert "suppressed" not in out_json(proc)
    proc = create_alert(tmp_path, "pa-notify", UPKEEP_TEST_TITLE)
    assert out_json(proc) == {"ok": True, "suppressed": "machine-noise", "rule": "machine-skill"}
    assert task_count(db_path) == 1
    assert not (tmp_path / "bus" / "upkeep").exists()


@pytest.mark.skipif(os.name == "nt" or (hasattr(os, "geteuid") and os.geteuid() == 0),
                    reason="needs a folder the user cannot write to")
def test_u9_folder_not_writable_fails_and_makes_no_card(tmp_path):
    db_path = make_ledger(tmp_path)
    folder = upkeep_dir(tmp_path)
    folder.chmod(0o500)
    try:
        proc = create_alert(tmp_path, "pa-notify", UPKEEP_TEST_TITLE)
    finally:
        folder.chmod(0o700)
    assert proc.returncode == 1, (proc.stdout, proc.stderr)
    assert out_json(proc) == {
        "ok": False,
        "error": "upkeep hand-over: the notice could not be stored (PermissionError)"}
    assert task_count(db_path) == 0
    assert not list(folder.iterdir())


def test_u10_personal_and_reply_cards_stay_a_vi_id_in_the_title_does_not(tmp_path):
    db_path = make_ledger(tmp_path)
    folder = upkeep_dir(tmp_path)
    assert "suppressed" not in out_json(create_alert(tmp_path, "pa-notify", "Reminder"))
    proc = create_alert(tmp_path, "pa-notify", "Release flow alarm", BODY,
                        "--origin-task", OPERATOR_TASK)
    assert proc.returncode == 0 and "suppressed" not in out_json(proc), (proc.stdout, proc.stderr)
    assert task_count(db_path) == 2 and not list(folder.iterdir())
    proc = create_alert(tmp_path, "pa-notify", f"Release flow alarm: {OPERATOR_TASK}")
    assert out_json(proc)["suppressed"] == "upkeep-handover"
    assert task_count(db_path) == 2


def test_u11_what_crosses_is_masked_and_capped(tmp_path):
    make_ledger(tmp_path)
    folder = upkeep_dir(tmp_path)
    title = f"The inbox app may lose answers {OPERATOR_TASK} {MAIL} {LONG_NUMBER} " + "x" * 200
    body = (f"Task {OPERATOR_TASK}\x07 of {MAIL}\n\nLog at {HOME_PATH}\nand {DRIVE_PATH}\n"
            f"and ~/.pa/app.log number {LONG_NUMBER}, short 123456, see {URL} "
            + "y" * 5000)
    assert create_alert(tmp_path, "pa-notify", title, body).returncode == 0
    record = stored(folder)[0]
    assert len(record["title"]) == 120 and len(record["text"]) == 800
    assert record["title"].startswith("The inbox app may lose answers (task) (address) (number) x")
    assert record["text"].startswith(
        "Task (task) of (address)\n\nLog at (path)\nand (path)\n"
        "and (path) number (number), short 123456, see (link) yyy"), record["text"][:300]
    assert record["full"]["title"] == title
    assert len(record["full"]["text"]) == 4000 and record["full"]["text"].startswith(body[:200])


def test_u12_title_only_row_carries_no_text(tmp_path):
    make_ledger(tmp_path)
    folder = upkeep_dir(tmp_path)
    assert create_alert(tmp_path, "pa-delivery", f"Worker auth expired: {MAIL}",
                        "PRIVATE-MARKER").returncode == 0
    record = stored(folder)[0]
    assert record["title"] == "Worker auth expired: (address)" and record["text"] == ""
    assert record["full"]["text"] == "PRIVATE-MARKER"


def test_u13_a_saved_password_sends_the_row_name_only(tmp_path):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    make_ledger(tmp_path)
    folder = upkeep_dir(tmp_path)
    secret = "Zq9!" + "invented-value"
    vault = tmp_path / "vault"
    vault.mkdir()
    key, nonce = AESGCM.generate_key(bit_length=256), os.urandom(12)
    blob = AESGCM(key).encrypt(nonce, json.dumps({"site": {"password": secret}}).encode(), b"PAVLT01")
    (vault / "vault.key").write_bytes(key)
    (vault / "credentials.enc").write_bytes(b"PAVLT01" + nonce + blob)
    proc = create_alert(tmp_path, "pa-notify", "Release flow alarm: now", f"it was {secret}")
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    record = stored(folder)[0]
    assert record["title"] == "Release flow" and record["text"] == "", record
    assert record["full"] == {"title": "Release flow",
                              "text": "(text withheld: it held a saved password)"}, record
    assert secret not in "".join(p.read_text(errors="replace") for p in folder.glob("*.json"))
