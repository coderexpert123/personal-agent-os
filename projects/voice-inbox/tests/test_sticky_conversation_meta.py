#!/usr/bin/env python3
"""Sticky conversation summary lines — the write-path gates on
``scripts/task_complete.py``'s ``set_conversation_meta``.

Workers resend --title/--recap on every completion; the sticky gates refuse
paraphrase-level rewrites (token containment) and rate-limit genuine changes
(age off the title_updated_at/recap_updated_at stamps), with --revise-summary
(force=True) overriding both. The script module is imported directly (the
tests/test_worker_scripts.py pattern) and driven against a temp sqlite ledger
whose conversation_meta columns mirror src/ledger.ts's CREATE TABLE — so every
suppression assertion here fails if its gate is removed.
"""

from __future__ import annotations

import sqlite3
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
SCRIPTS = PROJECT / "scripts"

sys.path.insert(0, str(SCRIPTS))
import task_complete  # noqa: E402

TENANT_ID = "t-42"
CID = "vi-" + "aa" * 6
T0 = "2026-10-19T12:00:00.000Z"

STORED_TITLE = "Renew passport"
TITLE_PARAPHRASE = "Renew the passport today"  # containment 1.0 vs STORED_TITLE
TITLE_DIFFERENT = "Buy groceries"              # containment 0.0 vs STORED_TITLE

STORED_RECAP = "Refund confirmed and ticket closes today"
RECAP_PARAPHRASE = "The refund is confirmed; the ticket closes today."
RECAP_DIFFERENT = "Switched to the premium plan after the trial."


def hours_before(hours: float) -> str:
    from datetime import datetime, timedelta, timezone
    base = datetime(2026, 10, 19, 12, 0, 0, tzinfo=timezone.utc)
    return (base - timedelta(hours=hours)).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def minutes_before(minutes: float) -> str:
    return hours_before(minutes / 60.0)


def make_conn(tmp_path: Path, with_stamp_columns: bool = True) -> sqlite3.Connection:
    """A temp sqlite ledger whose conversation_meta mirrors src/ledger.ts's
    CREATE TABLE (column list copied from there); `with_stamp_columns=False`
    builds the pre-migration shape the degrade case drives."""
    conn = sqlite3.connect(tmp_path / "ledger.sqlite")
    stamp_cols = (
        ",\n  title_updated_at TEXT,\n  recap_updated_at TEXT" if with_stamp_columns else ""
    )
    conn.execute(
        "CREATE TABLE conversation_meta ("
        " conversation_id TEXT PRIMARY KEY,"
        " tenant_id TEXT NOT NULL,"
        " title TEXT,"
        " recap TEXT,"
        " next_action TEXT,"
        " updated_at TEXT NOT NULL,"
        " viewed_at TEXT" + stamp_cols + ")"
    )
    return conn


def seed_meta(conn: sqlite3.Connection, title: str | None = None, recap: str | None = None,
              next_action: str | None = None,
              title_updated_at: str | None = None, recap_updated_at: str | None = None) -> None:
    cols = ["conversation_id", "tenant_id", "title", "recap", "next_action", "updated_at"]
    values: list[object] = [CID, TENANT_ID, title, recap, next_action, T0]
    if title_updated_at is not None:
        cols.append("title_updated_at")
        values.append(title_updated_at)
    if recap_updated_at is not None:
        cols.append("recap_updated_at")
        values.append(recap_updated_at)
    placeholders = ", ".join("?" for _ in cols)
    conn.execute(f"INSERT INTO conversation_meta ({', '.join(cols)}) VALUES ({placeholders})",
                 values)
    conn.commit()


def meta_row(conn: sqlite3.Connection, cid: str = CID) -> dict:
    row = conn.execute("SELECT * FROM conversation_meta WHERE conversation_id = ?", (cid,)).fetchone()
    assert row is not None, f"no conversation_meta row for {cid}"
    names = [d[0] for d in conn.execute("SELECT * FROM conversation_meta").description]
    return dict(zip(names, row))


def set_meta(conn: sqlite3.Connection, **kwargs) -> None:
    task_complete.set_conversation_meta(conn, kwargs.pop("cid", CID), TENANT_ID, T0, **kwargs)
    conn.commit()


# --- 1. first title writes and stamps ---------------------------------------


def test_first_title_writes_and_stamps(tmp_path):
    conn = make_conn(tmp_path)
    set_meta(conn, title=STORED_TITLE)
    row = meta_row(conn)
    assert row["title"] == STORED_TITLE
    assert row["title_updated_at"] == T0
    assert row["updated_at"] == T0


# --- 2. paraphrase title suppressed -----------------------------------------


def test_paraphrase_title_is_suppressed(tmp_path):
    conn = make_conn(tmp_path)
    seed_meta(conn, title=STORED_TITLE, title_updated_at=hours_before(48))
    set_meta(conn, title=TITLE_PARAPHRASE)
    row = meta_row(conn)
    assert row["title"] == STORED_TITLE
    assert row["title_updated_at"] == hours_before(48)
    assert row["updated_at"] == T0  # untouched by the seeded setup


def test_paraphrase_writes_no_row_when_row_absent(tmp_path):
    """A fully-suppressed patch must not INSERT either — but with no stored
    title the gate has nothing to keep, so drive the suppression on a row that
    exists and prove no second write lands (no INSERT, no UPDATE)."""
    conn = make_conn(tmp_path)
    seed_meta(conn, title=STORED_TITLE, title_updated_at=hours_before(1))
    before = meta_row(conn)
    set_meta(conn, title=TITLE_PARAPHRASE)
    assert meta_row(conn) == before


# --- 3/4. the title age gate ------------------------------------------------


def test_different_title_inside_6h_window_is_suppressed(tmp_path):
    conn = make_conn(tmp_path)
    stamp = hours_before(1)
    seed_meta(conn, title=STORED_TITLE, title_updated_at=stamp)
    set_meta(conn, title=TITLE_DIFFERENT)
    row = meta_row(conn)
    assert row["title"] == STORED_TITLE
    assert row["title_updated_at"] == stamp


def test_different_title_after_6h_is_written_and_restamped(tmp_path):
    conn = make_conn(tmp_path)
    stamp = hours_before(7)
    seed_meta(conn, title=STORED_TITLE, title_updated_at=stamp)
    set_meta(conn, title=TITLE_DIFFERENT)
    row = meta_row(conn)
    assert row["title"] == TITLE_DIFFERENT
    assert row["title_updated_at"] == T0


def test_boundary_title_age_exactly_6h_is_written(tmp_path):
    """age < 6h suppresses; age == 6h is outside the window and writes."""
    conn = make_conn(tmp_path)
    seed_meta(conn, title=STORED_TITLE, title_updated_at=hours_before(6))
    set_meta(conn, title=TITLE_DIFFERENT)
    assert meta_row(conn)["title"] == TITLE_DIFFERENT


# --- 5. recap: containment + age --------------------------------------------


def test_recap_paraphrase_is_suppressed(tmp_path):
    conn = make_conn(tmp_path)
    stamp = hours_before(48)
    seed_meta(conn, recap=STORED_RECAP, recap_updated_at=stamp)
    set_meta(conn, recap=RECAP_PARAPHRASE)
    row = meta_row(conn)
    assert row["recap"] == STORED_RECAP
    assert row["recap_updated_at"] == stamp


def test_different_recap_inside_60min_window_is_suppressed(tmp_path):
    conn = make_conn(tmp_path)
    stamp = minutes_before(30)
    seed_meta(conn, recap=STORED_RECAP, recap_updated_at=stamp)
    set_meta(conn, recap=RECAP_DIFFERENT)
    row = meta_row(conn)
    assert row["recap"] == STORED_RECAP
    assert row["recap_updated_at"] == stamp


def test_different_recap_after_60min_is_written_and_restamped(tmp_path):
    conn = make_conn(tmp_path)
    stamp = hours_before(2)
    seed_meta(conn, recap=STORED_RECAP, recap_updated_at=stamp)
    set_meta(conn, recap=RECAP_DIFFERENT)
    row = meta_row(conn)
    assert row["recap"] == RECAP_DIFFERENT
    assert row["recap_updated_at"] == T0


def test_first_recap_writes_and_stamps(tmp_path):
    conn = make_conn(tmp_path)
    set_meta(conn, recap=STORED_RECAP)
    row = meta_row(conn)
    assert row["recap"] == STORED_RECAP
    assert row["recap_updated_at"] == T0


# --- 6. title_if_absent keeps its initial-only semantics --------------------


def test_title_if_absent_with_stored_title_writes_nothing(tmp_path):
    conn = make_conn(tmp_path)
    stamp = hours_before(48)
    seed_meta(conn, title=STORED_TITLE, title_updated_at=stamp)
    set_meta(conn, title=TITLE_DIFFERENT, title_if_absent=True)
    row = meta_row(conn)
    assert row["title"] == STORED_TITLE
    assert row["title_updated_at"] == stamp


def test_title_if_absent_with_empty_title_writes_and_stamps(tmp_path):
    conn = make_conn(tmp_path)
    set_meta(conn, title=STORED_TITLE, title_if_absent=True)
    row = meta_row(conn)
    assert row["title"] == STORED_TITLE
    assert row["title_updated_at"] == T0


def test_title_if_absent_ignores_the_age_gate(tmp_path):
    """title_if_absent is initial-only: a stale stamp never unlocks it."""
    conn = make_conn(tmp_path)
    stamp = hours_before(48)
    seed_meta(conn, title=STORED_TITLE, title_updated_at=stamp)
    set_meta(conn, title=TITLE_DIFFERENT, title_if_absent=True)
    assert meta_row(conn)["title"] == STORED_TITLE


# --- 7. force overrides both gates ------------------------------------------


def test_force_overwrites_paraphrase_and_restamps(tmp_path):
    conn = make_conn(tmp_path)
    seed_meta(conn, title=STORED_TITLE, title_updated_at=minutes_before(5),
              recap=STORED_RECAP, recap_updated_at=minutes_before(5))
    set_meta(conn, title=TITLE_PARAPHRASE, recap=RECAP_PARAPHRASE, force=True)
    row = meta_row(conn)
    assert row["title"] == TITLE_PARAPHRASE
    assert row["recap"] == RECAP_PARAPHRASE
    assert row["title_updated_at"] == T0
    assert row["recap_updated_at"] == T0


# --- 8. degrade: pre-migration table without the stamp columns ---------------


def test_pre_migration_table_containment_still_gates_age_inert(tmp_path):
    conn = make_conn(tmp_path, with_stamp_columns=False)
    seed_meta(conn, title=STORED_TITLE)
    set_meta(conn, title=TITLE_PARAPHRASE)  # containment gate still applies
    assert meta_row(conn)["title"] == STORED_TITLE
    set_meta(conn, title=TITLE_DIFFERENT)   # age gate inert: stamp missing -> writes
    row = meta_row(conn)
    assert row["title"] == TITLE_DIFFERENT
    # and nothing was stamped (the columns do not exist to hold it)
    assert "title_updated_at" not in row
    assert "recap_updated_at" not in row


# --- 9. next_action filler normalization regression --------------------------


def test_next_action_none_filler_still_normalizes_to_null(tmp_path):
    conn = make_conn(tmp_path)
    seed_meta(conn, title=STORED_TITLE, next_action="Approve the invoice")
    set_meta(conn, next_action="None.")
    assert meta_row(conn)["next_action"] is None


def test_next_action_real_value_still_stores(tmp_path):
    conn = make_conn(tmp_path)
    set_meta(conn, next_action="Confirm the mailing address")
    assert meta_row(conn)["next_action"] == "Confirm the mailing address"


# --- 10. anti-flip guard (operator ruling 2026-10-30) ------------------------
# A complete subject flip (containment < TITLE_FLIP_MAX_OVERLAP 0.2 /
# RECAP_FLIP_MAX_OVERLAP 0.15 vs stored) on a conversation with >=
# FLIP_GUARD_MIN_CONVERSATION_TASKS 6 tasks is refused unless force
# (--revise-summary) — short conversations and first-ever writes are exempt.
# The guard arms only fire when the sticky containment/age arms did NOT
# already suppress, and they print a reason line to stdout.

TITLE_EDGE_STORED = "alpha bravo charlie delta echo"            # 5 tokens
TITLE_EDGE_CAND = "alpha victor whiskey xray yankee"            # shares {alpha}: containment exactly 0.2
TITLE_JUST_BELOW_STORED = "alpha bravo charlie delta echo hotel"  # 6 tokens
TITLE_JUST_BELOW_CAND = "alpha victor whiskey xray yankee kilo"   # min(6,6)=6 -> 1/6 < 0.2


def seed_tasks(conn: sqlite3.Connection, count: int) -> None:
    conn.execute("CREATE TABLE IF NOT EXISTS tasks ("
                 " id INTEGER PRIMARY KEY, conversation_id TEXT)")
    conn.executemany("INSERT INTO tasks (conversation_id) VALUES (?)",
                     [(CID,)] * count)
    conn.commit()


def test_title_flip_refused_on_6task_conversation(tmp_path, capsys):
    conn = make_conn(tmp_path)
    seed_tasks(conn, 6)
    stamp = hours_before(48)  # outside the 6h age window; containment arm passes
    seed_meta(conn, title=STORED_TITLE, title_updated_at=stamp)
    set_meta(conn, title=TITLE_DIFFERENT)
    row = meta_row(conn)
    assert row["title"] == STORED_TITLE
    assert row["title_updated_at"] == stamp
    assert "title flip guard:" in capsys.readouterr().out


def test_title_flip_accepted_with_revise_summary(tmp_path, capsys):
    conn = make_conn(tmp_path)
    seed_tasks(conn, 6)
    seed_meta(conn, title=STORED_TITLE, title_updated_at=hours_before(48))
    set_meta(conn, title=TITLE_DIFFERENT, force=True)
    row = meta_row(conn)
    assert row["title"] == TITLE_DIFFERENT
    assert row["title_updated_at"] == T0
    assert "title flip guard:" not in capsys.readouterr().out


def test_title_flip_exempt_on_5task_conversation(tmp_path):
    conn = make_conn(tmp_path)
    seed_tasks(conn, 5)
    seed_meta(conn, title=STORED_TITLE, title_updated_at=hours_before(48))
    set_meta(conn, title=TITLE_DIFFERENT)
    assert meta_row(conn)["title"] == TITLE_DIFFERENT


def test_recap_flip_refused_on_6task_conversation(tmp_path, capsys):
    conn = make_conn(tmp_path)
    seed_tasks(conn, 6)
    stamp = minutes_before(90)  # outside the 60min age window
    seed_meta(conn, recap=STORED_RECAP, recap_updated_at=stamp)
    set_meta(conn, recap=RECAP_DIFFERENT)
    row = meta_row(conn)
    assert row["recap"] == STORED_RECAP
    assert row["recap_updated_at"] == stamp
    assert "recap flip guard:" in capsys.readouterr().out


def test_recap_flip_accepted_with_revise_summary(tmp_path, capsys):
    conn = make_conn(tmp_path)
    seed_tasks(conn, 6)
    seed_meta(conn, recap=STORED_RECAP, recap_updated_at=minutes_before(90))
    set_meta(conn, recap=RECAP_DIFFERENT, force=True)
    row = meta_row(conn)
    assert row["recap"] == RECAP_DIFFERENT
    assert row["recap_updated_at"] == T0
    assert "recap flip guard:" not in capsys.readouterr().out


def test_paraphrase_arm_still_fires_before_flip_guard(tmp_path, capsys):
    """A paraphrase (containment >= 0.5) is suppressed by the existing arm; the
    flip guard never engages and prints nothing."""
    conn = make_conn(tmp_path)
    seed_tasks(conn, 6)
    seed_meta(conn, title=STORED_TITLE, title_updated_at=hours_before(48))
    set_meta(conn, title=TITLE_PARAPHRASE)
    row = meta_row(conn)
    assert row["title"] == STORED_TITLE
    assert "flip guard:" not in capsys.readouterr().out


def test_first_ever_title_ignores_flip_guard(tmp_path):
    conn = make_conn(tmp_path)
    seed_tasks(conn, 6)
    set_meta(conn, title=STORED_TITLE)
    row = meta_row(conn)
    assert row["title"] == STORED_TITLE
    assert row["title_updated_at"] == T0


def test_title_if_absent_path_ignores_flip_guard(tmp_path, capsys):
    """The routing worker's title_if_absent path keeps its initial-only
    semantics; the flip guard does not engage on it."""
    conn = make_conn(tmp_path)
    seed_tasks(conn, 6)
    stamp = hours_before(48)
    seed_meta(conn, title=STORED_TITLE, title_updated_at=stamp)
    set_meta(conn, title=TITLE_DIFFERENT, title_if_absent=True)
    row = meta_row(conn)
    assert row["title"] == STORED_TITLE
    assert "flip guard:" not in capsys.readouterr().out


def test_title_flip_boundary_exactly_point2_is_allowed(tmp_path, capsys):
    """containment == 0.2 is not < TITLE_FLIP_MAX_OVERLAP — the write lands."""
    conn = make_conn(tmp_path)
    seed_tasks(conn, 6)
    seed_meta(conn, title=TITLE_EDGE_STORED, title_updated_at=hours_before(48))
    assert task_complete.summary_containment(
        task_complete.summary_tokens(TITLE_EDGE_CAND),
        task_complete.summary_tokens(TITLE_EDGE_STORED)) == 0.2
    set_meta(conn, title=TITLE_EDGE_CAND)
    assert meta_row(conn)["title"] == TITLE_EDGE_CAND
    assert "flip guard:" not in capsys.readouterr().out


def test_title_flip_just_below_point2_is_refused(tmp_path, capsys):
    conn = make_conn(tmp_path)
    seed_tasks(conn, 6)
    seed_meta(conn, title=TITLE_JUST_BELOW_STORED, title_updated_at=hours_before(48))
    assert task_complete.summary_containment(
        task_complete.summary_tokens(TITLE_JUST_BELOW_CAND),
        task_complete.summary_tokens(TITLE_JUST_BELOW_STORED)) < 0.2
    set_meta(conn, title=TITLE_JUST_BELOW_CAND)
    row = meta_row(conn)
    assert row["title"] == TITLE_JUST_BELOW_STORED
    assert "title flip guard:" in capsys.readouterr().out


# --- tokenization / containment units (the gate's inputs) --------------------


def test_summary_tokens_drops_stopwords_and_single_chars():
    assert task_complete.summary_tokens("The Refund is A-OK!") == {"refund", "ok"}
    assert task_complete.summary_tokens("") == set()
    assert task_complete.summary_tokens(None) == set()


def test_summary_containment_floor_and_empty_rules():
    cand = {"refund", "confirmed"}
    stored = {"refund", "confirmed", "ticket", "closes", "today"}
    assert task_complete.summary_containment(cand, stored) == 1.0
    assert task_complete.summary_containment(set(), stored) == 0.0
    assert task_complete.summary_containment(cand, set()) == 0.0


def test_summary_age_hours_infinite_on_bad_stamps():
    assert task_complete.summary_age_hours(None, T0) == float("inf")
    assert task_complete.summary_age_hours("", T0) == float("inf")
    assert task_complete.summary_age_hours("not-a-date", T0) == float("inf")
    assert task_complete.summary_age_hours("2026-10-19T11:00:00.000Z", T0) == 1.0

# ---------------------------------------------------------------------------
# Dropped recap -> summary-line refresh marker (2026-12-15). Drives the real
# close (subprocess, the test_worker_scripts pattern): a recap the sticky gate
# refuses as a genuine change arms conversation_meta.recap_refresh_at.
# ---------------------------------------------------------------------------

import test_worker_scripts as tws  # noqa: E402

STALE_RECAP = ("Library form passed and the member details are stored; choosing a branch is "
               "the next step and has not been done.")
NEW_RECAP = ("Garden plot number seven was picked this morning; the website now shows "
             "Order your seeds.")


def _ago(minutes: float) -> str:
    from datetime import datetime, timedelta, timezone
    return ((datetime.now(timezone.utc) - timedelta(minutes=minutes))
            .isoformat(timespec="milliseconds").replace("+00:00", "Z"))


def _close_case(tmp_path, monkeypatch, stored_recap, age_minutes, drop_column=False):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    conn = sqlite3.connect(db_path)
    with conn:
        if drop_column:  # pre-v32 shape: the real table minus recap_refresh_at
            conn.execute("DROP TABLE conversation_meta")
            conn.execute(
                "CREATE TABLE conversation_meta (conversation_id TEXT PRIMARY KEY,"
                " tenant_id TEXT NOT NULL, title TEXT, recap TEXT, next_action TEXT,"
                " updated_at TEXT NOT NULL, viewed_at TEXT, title_updated_at TEXT,"
                " recap_updated_at TEXT, manual_select TEXT, pinned_at TEXT, forked_from TEXT)")
        conn.execute(
            "INSERT INTO conversation_meta (conversation_id, tenant_id, title, recap,"
            " updated_at, recap_updated_at) VALUES (?, ?, 'Example request', ?, ?, ?)",
            (tws.TASK_ID, tws.TENANT_ID, stored_recap, _ago(age_minutes), _ago(age_minutes)),
        )
    conn.close()
    return db_path


def _meta(db_path):
    return tws.fetch_one(
        db_path, "SELECT * FROM conversation_meta WHERE conversation_id = ?", (tws.TASK_ID,))


def _close(tmp_path, *extra):
    return tws.run_script("task_complete.py", "--task", tws.TASK_ID, "--summary", "done",
                          *extra, pa_home=tmp_path)


# Invented example pair: a stored line and a newer line that says something new.
SAMPLE_STORED = ("The 40 coin voucher has not arrived yet; the weekly reminder stays on, and the "
                 "parcel is expected around 4:10 PM.")
SAMPLE_OFFERED = ("The 40 coin voucher has arrived: one 15 coin purchase at about 4 PM, and the "
                  "balance is 31.50 coins; the weekly reminder stays on.")


def _seed_extra_tasks(db_path, count, newer=False):
    """count more tasks in the same conversation; newer=True puts them AFTER the
    closing task (so the closing turn is no longer the newest), else before."""
    from datetime import datetime, timedelta, timezone
    for i in range(count):
        delta = timedelta(minutes=(10 + i) if newer else -(10 + i))
        stamp = (datetime.now(timezone.utc) + delta).isoformat(
            timespec="milliseconds").replace("+00:00", "Z")
        tws.seed_task(db_path, task_id=f"vi-extra{i:02d}{'n' if newer else 'o'}",
                      state="running" if newer else "done", conversation_id=tws.TASK_ID,
                      created_at=stamp)


def test_dropped_recap_is_stored(tmp_path, monkeypatch):
    db_path = _close_case(tmp_path, monkeypatch, STALE_RECAP, 28)
    before = _meta(db_path)
    proc = _close(tmp_path, "--recap", NEW_RECAP)
    assert proc.returncode == 0, proc.stderr
    meta = _meta(db_path)
    assert meta["recap"] == NEW_RECAP
    assert meta["recap_updated_at"] != before["recap_updated_at"]
    assert meta["recap_refresh_at"] is None
    assert meta["title"] == before["title"]


def test_sample_pair_voucher_arrived_is_stored(tmp_path, monkeypatch):
    db_path = _close_case(tmp_path, monkeypatch, SAMPLE_STORED, 51)
    proc = _close(tmp_path, "--recap", SAMPLE_OFFERED)
    assert proc.returncode == 0, proc.stderr
    meta = _meta(db_path)
    assert meta["recap"] == SAMPLE_OFFERED
    assert meta["recap_refresh_at"] is None


def test_negation_only_change_is_stored(tmp_path, monkeypatch):
    for minutes in (28, 120):
        case = tmp_path / f"m{minutes}"
        case.mkdir()
        db_path = _close_case(case, monkeypatch, "The credit has not landed", minutes)
        proc = _close(case, "--recap", "The credit has landed")
        assert proc.returncode == 0, proc.stderr
        meta = _meta(db_path)
        assert meta["recap"] == "The credit has landed", minutes
        assert meta["recap_refresh_at"] is None


def test_older_turn_keeps_recap_and_arms_marker(tmp_path, monkeypatch):
    db_path = _close_case(tmp_path, monkeypatch, STALE_RECAP, 28)
    _seed_extra_tasks(db_path, 1, newer=True)
    proc = _close(tmp_path, "--recap", NEW_RECAP)
    assert proc.returncode == 0, proc.stderr
    meta = _meta(db_path)
    assert meta["recap"] == STALE_RECAP
    marker = meta["recap_refresh_at"]
    assert marker and marker.endswith("Z") and len(marker) == 24


def test_flip_on_6_task_conversation_keeps_recap_and_arms_marker(tmp_path, monkeypatch):
    db_path = _close_case(tmp_path, monkeypatch, STALE_RECAP, 28)
    _seed_extra_tasks(db_path, 5, newer=False)
    assert task_complete.summary_containment(
        task_complete.summary_tokens(NEW_RECAP),
        task_complete.summary_tokens(STALE_RECAP)) < task_complete.RECAP_FLIP_MAX_OVERLAP
    proc = _close(tmp_path, "--recap", NEW_RECAP)
    assert proc.returncode == 0, proc.stderr
    meta = _meta(db_path)
    assert meta["recap"] == STALE_RECAP
    marker = meta["recap_refresh_at"]
    assert marker and marker.endswith("Z") and len(marker) == 24


def test_paraphrase_recap_sets_no_refresh_marker(tmp_path, monkeypatch):
    db_path = _close_case(tmp_path, monkeypatch, STORED_RECAP, 28)
    proc = _close(tmp_path, "--recap", RECAP_PARAPHRASE)
    assert proc.returncode == 0, proc.stderr
    assert _meta(db_path)["recap_refresh_at"] is None


def test_accepted_recap_sets_no_refresh_marker(tmp_path, monkeypatch):
    db_path = _close_case(tmp_path, monkeypatch, STALE_RECAP, 120)
    proc = _close(tmp_path, "--recap", NEW_RECAP)
    assert proc.returncode == 0, proc.stderr
    meta = _meta(db_path)
    assert meta["recap"] == NEW_RECAP
    assert meta["recap_refresh_at"] is None


def test_close_without_recap_sets_no_refresh_marker(tmp_path, monkeypatch):
    db_path = _close_case(tmp_path, monkeypatch, STALE_RECAP, 28)
    proc = _close(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert _meta(db_path)["recap_refresh_at"] is None


def test_close_survives_ledger_without_refresh_column(tmp_path, monkeypatch):
    db_path = _close_case(tmp_path, monkeypatch, STALE_RECAP, 28, drop_column=True)
    proc = _close(tmp_path, "--recap", NEW_RECAP)
    assert proc.returncode == 0, proc.stderr
    meta = _meta(db_path)
    assert "recap_refresh_at" not in meta
    assert meta["recap"] == NEW_RECAP


# --- the provisional feedback name (2026-12-28) ------------------------------

PROVISIONAL = "Feedback: Sunday lunch \u2014 this is"
CURATED = "Feedback: Sunday lunch \u2014 done but shows Delayed"


def test_provisional_feedback_name_is_replaced_and_stamped(tmp_path):
    conn = make_conn(tmp_path)
    seed_meta(conn, title=PROVISIONAL)
    set_meta(conn, title=CURATED)
    row = meta_row(conn)
    assert (row["title"], row["title_updated_at"]) == (CURATED, T0)


@pytest.mark.parametrize("kwargs", [
    {"title": "Sunday lunch is delayed"},
    {"title": CURATED, "title_if_absent": True},
])
def test_provisional_name_keeps_the_normal_gates_otherwise(tmp_path, kwargs):
    conn = make_conn(tmp_path)
    seed_meta(conn, title=PROVISIONAL)
    set_meta(conn, **kwargs)
    row = meta_row(conn)
    assert (row["title"], row["title_updated_at"]) == (PROVISIONAL, None)


LONG_PROVISIONAL = "Feedback: " + "a" * 43 + " bbbbb"  # 59 chars


@pytest.mark.parametrize("stored, candidate", [
    (PROVISIONAL, PROVISIONAL),
    (PROVISIONAL, "  " + PROVISIONAL + "  "),
    # clamps to the stored name plus one trailing space
    (LONG_PROVISIONAL, LONG_PROVISIONAL + " and the rest"),
])
def test_the_placeholder_sent_back_is_not_a_name(tmp_path, stored, candidate):
    conn = make_conn(tmp_path)
    seed_meta(conn, title=stored)
    set_meta(conn, title=candidate)
    set_meta(conn, title=candidate, force=True)  # --revise-summary
    row = meta_row(conn)
    assert (row["title"], row["title_updated_at"]) == (stored, None)


def test_pre_migration_ledger_is_never_provisional(tmp_path):
    conn = make_conn(tmp_path, with_stamp_columns=False)
    seed_meta(conn, title=PROVISIONAL)
    set_meta(conn, title=CURATED)
    assert meta_row(conn)["title"] == PROVISIONAL
