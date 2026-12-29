#!/usr/bin/env python3
"""Subprocess & contract-twin tests for scripts/todos.py (schema v27)."""

from __future__ import annotations

import os
import re
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
SCRIPT = PROJECT / "scripts" / "todos.py"
TS_TODOS = PROJECT / "src" / "todos.ts"

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL,
  google_sub       TEXT,
  google_email     TEXT,
  role             TEXT NOT NULL DEFAULT 'operator'
);
CREATE TABLE IF NOT EXISTS todos (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(tenant_id),
  text        TEXT NOT NULL,
  done        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  note        TEXT,
  conversation_id TEXT,
  due_date    TEXT,
  position    REAL,
  low_priority INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS todos_tenant ON todos(tenant_id, created_at);
CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
  state TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversation_meta (
  conversation_id TEXT NOT NULL, tenant_id TEXT NOT NULL, next_action TEXT, viewed_at TEXT
);
"""


def run_cli(pa_home: Path, *args: str, extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    for k in ("PA_VOICE_INBOX_TENANT", "PA_OPERATOR_USER_ID", "PA_WORKER_TENANT_ROLE"):
        env.pop(k, None)
    env["PA_HOME"] = str(pa_home)
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        env=env,
        capture_output=True,
        text=True,
    )


def seed_ledger(pa_home: Path, include_member: bool = True) -> Path:
    vi_dir = pa_home / "voice-inbox"
    vi_dir.mkdir(parents=True, exist_ok=True)
    db_path = vi_dir / "ledger.sqlite"
    conn = sqlite3.connect(db_path)
    try:
        conn.executescript(SCHEMA_SQL)
        conn.execute("PRAGMA user_version = 27")
        # Insert member FIRST so naive "first row" resolution would pick wrong tenant.
        if include_member:
            conn.execute(
                "INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at, role) "
                "VALUES ('t-999', 999, 999, 'Member', '2026-11-25T00:00:00.000Z', 'member')"
            )
        conn.execute(
            "INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at, role) "
            "VALUES ('t-111', 111, 111, 'Operator', '2026-11-25T00:00:00.000Z', 'operator')"
        )
        conn.commit()
    finally:
        conn.close()
    return db_path


def test_missing_ledger_exits_2_without_creating_file(tmp_path: Path) -> None:
    proc = run_cli(tmp_path, "list")
    assert proc.returncode == 2
    assert proc.stderr.strip() == "ledger missing: start the server first"
    assert not (tmp_path / "voice-inbox" / "ledger.sqlite").exists()


def test_round_trip_and_operator_over_member_resolution(tmp_path: Path) -> None:
    seed_ledger(tmp_path, include_member=True)

    r1 = run_cli(tmp_path, "add", "--text", "  Buy milk  ")
    assert r1.returncode == 0, r1.stderr
    m1 = re.fullmatch(r"added (td-[0-9a-f]{12}) Buy milk", r1.stdout.strip())
    assert m1, r1.stdout
    id1 = m1.group(1)

    r2 = run_cli(tmp_path, "add", "--text", "File taxes")
    assert r2.returncode == 0, r2.stderr
    m2 = re.fullmatch(r"added (td-[0-9a-f]{12}) File taxes", r2.stdout.strip())
    assert m2, r2.stdout
    id2 = m2.group(1)

    lst = run_cli(tmp_path, "list")
    assert lst.returncode == 0, lst.stderr
    assert lst.stdout.splitlines() == [
        f"{id1}  [todo]  Buy milk",
        f"{id2}  [todo]  File taxes",
    ]

    # Verify rows landed under the operator tenant, not the member row inserted first.
    conn = sqlite3.connect(tmp_path / "voice-inbox" / "ledger.sqlite")
    tenants = {r[0] for r in conn.execute("SELECT DISTINCT tenant_id FROM todos").fetchall()}
    conn.close()
    assert tenants == {"t-111"}

    dn = run_cli(tmp_path, "done", "--id", id1)
    assert dn.returncode == 0, dn.stderr
    assert dn.stdout.strip() == f"done {id1}"

    ro = run_cli(tmp_path, "reopen", "--text", "Buy milk")
    assert ro.returncode == 0, ro.stderr
    assert ro.stdout.strip() == f"reopened {id1}"

    dn2 = run_cli(tmp_path, "done", "--text", "File taxes")
    assert dn2.returncode == 0, dn2.stderr
    assert dn2.stdout.strip() == f"done {id2}"

    cd = run_cli(tmp_path, "clear-done")
    assert cd.returncode == 0, cd.stderr
    assert cd.stdout.strip() == "removed 1"

    dl = run_cli(tmp_path, "delete", "--id", id1)
    assert dl.returncode == 0, dl.stderr
    assert dl.stdout.strip() == f"deleted {id1}"

    lst2 = run_cli(tmp_path, "list")
    assert lst2.returncode == 0
    assert lst2.stdout.strip() == ""


def test_validation_and_member_guard_exit_2(tmp_path: Path) -> None:
    seed_ledger(tmp_path, include_member=True)

    for bad in ("", "   \t  ", "a" * 501):
        res = run_cli(tmp_path, "add", "--text", bad)
        assert res.returncode == 2
        assert res.stderr.strip()

    mem_env = run_cli(tmp_path, "add", "--text", "blocked", extra_env={"PA_WORKER_TENANT_ROLE": "member"})
    assert mem_env.returncode == 2
    mem_explicit = run_cli(tmp_path, "list", extra_env={"PA_VOICE_INBOX_TENANT": "t-999"})
    assert mem_explicit.returncode == 2


def test_cap_200_evicts_oldest(tmp_path: Path) -> None:
    db_path = seed_ledger(tmp_path, include_member=False)
    # Seed 201 rows with distinct PAST timestamps (2020 — never collides with
    # the server clock, unlike a same-day seed which sorts the CLI's fresh row
    # oldest and evicts it), then add #202 via CLI to verify 200-cap eviction.
    conn = sqlite3.connect(db_path)
    with conn:
        for i in range(1, 202):
            ts = f"2020-01-01T00:{i // 60:02d}:{i % 60:02d}.000Z"
            conn.execute(
                "INSERT INTO todos (id, tenant_id, text, done, created_at, updated_at) VALUES (?, 't-111', ?, 0, ?, ?)",
                (f"td-{i:012x}", f"item-{i}", ts, ts),
            )
    conn.close()

    res = run_cli(tmp_path, "add", "--text", "item-202")
    assert res.returncode == 0, res.stderr

    lst = run_cli(tmp_path, "list")
    assert lst.returncode == 0, lst.stderr
    lines = lst.stdout.splitlines()
    assert len(lines) == 200
    assert lines[0].endswith("  item-3")
    assert lines[-1].endswith("  item-202")


def test_add_refuses_more_than_two_lines_and_says_where_the_detail_goes(tmp_path: Path) -> None:
    seed_ledger(tmp_path)
    assert run_cli(tmp_path, "add", "--text", "a" * 50).returncode == 0
    res = run_cli(tmp_path, "add", "--text", "a" * 51)
    assert res.returncode == 2
    assert "--note" in res.stderr


def test_note_and_conversation_links(tmp_path: Path) -> None:
    db_path = seed_ledger(tmp_path)
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    with conn:
        for conv, updated in (("vi-a", "2020-01-01T00:00:00.000Z"), ("vi-b", "2999-01-01T00:00:00.000000+00:00")):
            conn.execute("INSERT INTO tasks VALUES (?, 't-111', ?, 'done', ?)", (conv, conv, updated))
            conn.execute("INSERT INTO conversation_meta VALUES (?, 't-111', 'Call the bank', NULL)", (conv,))

    assert run_cli(tmp_path, "add", "--text", "Book flights", "--note", " Aisle seat ").returncode == 0
    assert run_cli(tmp_path, "add", "--text", "x", "--note", "n", "--conversation", "vi-a").returncode == 2
    assert run_cli(tmp_path, "add", "--text", "x", "--conversation", "vi-none").returncode == 2
    for text in ("First words", "Better words"):
        assert run_cli(tmp_path, "add", "--text", text, "--conversation", "vi-a").returncode == 0
    assert run_cli(tmp_path, "add", "--text", "Other", "--conversation", "vi-b").returncode == 0
    rows = [tuple(r) for r in conn.execute("SELECT text, note, conversation_id FROM todos ORDER BY rowid")]
    assert rows == [("Book flights", "Aisle seat", None), ("Better words", None, "vi-a"), ("Other", None, "vi-b")]

    # Ticking closes the step the to-do was made from; a later answer's step stays.
    assert run_cli(tmp_path, "done", "--text", "Better words").returncode == 0
    assert run_cli(tmp_path, "done", "--text", "Other").returncode == 0
    steps = {r["conversation_id"]: r["next_action"] for r in conn.execute("SELECT * FROM conversation_meta")}
    conn.close()
    assert steps == {"vi-a": None, "vi-b": "Call the bank"}


def test_constants_twin_with_ts_store() -> None:
    py_src = SCRIPT.read_text(encoding="utf-8")
    ts_src = TS_TODOS.read_text(encoding="utf-8")

    py_text_max = re.search(r"^TODO_TEXT_MAX\s*=\s*(\d+)", py_src, re.M)
    py_max = re.search(r"^TODO_MAX\s*=\s*(\d+)", py_src, re.M)
    ts_text_max = re.search(r"^export const TODO_TEXT_MAX\s*=\s*(\d+);", ts_src, re.M)
    ts_max = re.search(r"^export const TODO_MAX\s*=\s*(\d+);", ts_src, re.M)

    assert py_text_max and ts_text_max and int(py_text_max.group(1)) == int(ts_text_max.group(1)) == 500
    assert py_max and ts_max and int(py_max.group(1)) == int(ts_max.group(1)) == 200
    for name in ("TODO_SHORT_MAX", "TODO_NOTE_MAX"):
        py_v = re.search(rf"^{name}\s*=\s*(\d+)", py_src, re.M)
        ts_v = re.search(rf"^export const {name}\s*=\s*(\d+);", ts_src, re.M)
        assert py_v and ts_v and py_v.group(1) == ts_v.group(1), name


def _added_id(proc: subprocess.CompletedProcess[str]) -> str:
    assert proc.returncode == 0, proc.stderr
    return proc.stdout.split()[1]


def _days(db_path: Path) -> dict[str, str | None]:
    conn = sqlite3.connect(db_path)
    try:
        return dict(conn.execute("SELECT text, due_date FROM todos").fetchall())
    finally:
        conn.close()


def test_add_date_list_and_set(tmp_path: Path) -> None:
    db = seed_ledger(tmp_path)
    rent = _added_id(run_cli(tmp_path, "add", "--text", "Pay rent", "--date", "2027-03-01"))
    _added_id(run_cli(tmp_path, "add", "--text", "Buy milk"))
    assert run_cli(tmp_path, "list").stdout.splitlines()[0] == f"{rent}  [todo]  Pay rent  due:2027-03-01"

    assert run_cli(tmp_path, "set", "--id", rent, "--date", "2027-03-02").returncode == 0
    assert _days(db)["Pay rent"] == "2027-03-02"
    both = run_cli(tmp_path, "set", "--text", "Pay rent", "--date", "2027-03-03", "--new-text", "Pay the rent")
    assert both.returncode == 0, both.stderr
    assert _days(db)["Pay the rent"] == "2027-03-03"
    assert run_cli(tmp_path, "set", "--id", rent, "--clear-date").returncode == 0
    assert _days(db) == {"Pay the rent": None, "Buy milk": None}


@pytest.mark.parametrize("bad", ["2027-02-30", "20270301", "2027-3-1", "tomorrow", "2027-03-01T00:00:00"])
def test_bad_date_is_refused_and_nothing_is_written(tmp_path: Path, bad: str) -> None:
    db = seed_ledger(tmp_path)
    tid = _added_id(run_cli(tmp_path, "add", "--text", "Pay rent", "--date", "2027-03-01"))
    for args in (("add", "--text", "Other", "--date", bad), ("set", "--id", tid, "--date", bad, "--new-text", "Changed")):
        proc = run_cli(tmp_path, *args)
        assert proc.returncode == 2 and "Traceback" not in proc.stderr, proc.stderr
    assert _days(db) == {"Pay rent": "2027-03-01"}


def test_set_needs_a_change_and_not_two_date_flags(tmp_path: Path) -> None:
    seed_ledger(tmp_path)
    tid = _added_id(run_cli(tmp_path, "add", "--text", "Pay rent"))
    assert run_cli(tmp_path, "set", "--id", tid).returncode == 2
    assert run_cli(tmp_path, "set", "--id", tid, "--date", "2027-01-01", "--clear-date").returncode == 2
    assert run_cli(tmp_path, "set", "--id", tid, "--new-text", "x" * 51).returncode == 2


def test_replacing_a_conversation_todo_keeps_its_date(tmp_path: Path) -> None:
    db = seed_ledger(tmp_path)
    conn = sqlite3.connect(db)
    conn.execute("INSERT INTO tasks VALUES ('vi-1', 't-111', 'vi-1', 'done', '2026-12-01T00:00:00.000Z')")
    conn.commit()
    conn.close()
    link = ("--conversation", "vi-1")
    _added_id(run_cli(tmp_path, "add", "--text", "First", *link, "--date", "2027-03-01"))
    _added_id(run_cli(tmp_path, "add", "--text", "Second", *link))
    assert _days(db) == {"Second": "2027-03-01"}
    _added_id(run_cli(tmp_path, "add", "--text", "Third", *link, "--date", "2027-04-01"))
    assert _days(db) == {"Third": "2027-04-01"}


def test_before_the_server_migrates_only_dates_are_refused(tmp_path: Path) -> None:
    db = seed_ledger(tmp_path)
    conn = sqlite3.connect(db)
    conn.execute("ALTER TABLE todos DROP COLUMN due_date")
    conn.commit()
    conn.close()
    tid = _added_id(run_cli(tmp_path, "add", "--text", "Buy milk"))
    assert run_cli(tmp_path, "list").stdout.strip() == f"{tid}  [todo]  Buy milk"
    for args in (("add", "--text", "Pay rent", "--date", "2027-03-01"), ("set", "--id", tid, "--clear-date")):
        proc = run_cli(tmp_path, *args)
        assert proc.returncode == 2 and "dates are not available yet" in proc.stderr
        assert "Traceback" not in proc.stderr
