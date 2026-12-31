#!/usr/bin/env python3
"""A close cannot answer a message that arrived while the work ran, unless it
says so (2026-12-31, first live check of live delivery, vi-b80eea277bbe).

Incident shape: the helper runs one command that works and then closes its
task with an answer written beforehand. Message B arrives meanwhile, the
helper reads it and posts a progress note on it ("goes at the end of the
answer"). The close written beforehand then ran, the note counted as
coverage, and B was shown Answered with an answer that knew nothing of it.

Under test: for a message that was sent to the running helper (followups.live_json)
only a declaration counts (`--covers <id>`), never a step, and never the
`--covers-all` of the run it was sent to.
Every other member of the turn keeps the rule of 2026-11-05.
"""

from __future__ import annotations

import sqlite3

import test_task_complete_parked_cover as pc
import test_task_complete_turn_group as tg
import test_worker_scripts as tws

CALLER = tg.CALLER
START = tg.MEMBER             # in the turn from its start
LATE = "vi-" + "1a" * 6       # sent while the work ran
STEP_EXIT = "answer it first with its own task_telemetry.py --step note"


def _seed_turn(tmp_path, monkeypatch, *, live=True, start_member=False):
    """CALLER works; LATE was read by the same run and joined its turn."""
    db_path = tg._seed_turn_case(tmp_path, monkeypatch)
    if not start_member:
        conn = sqlite3.connect(db_path)
        with conn:
            conn.execute("DELETE FROM tasks WHERE task_id = ?", (START,))
        conn.close()
    pc._seed_message(db_path, LATE, state="running", created_at="2026-10-21T09:00:02.000Z")
    pc._seed_followup(db_path, LATE, state="picked_up")
    for task_id in (CALLER, LATE):
        pc._stamp(db_path, task_id, "d1")
    if live:
        pc._sent_live(db_path, LATE)
    members = [CALLER, START, LATE] if start_member else [CALLER, LATE]
    assert tg._mark_turn(tmp_path, *members).returncode == 0
    return db_path


def _note(tmp_path, task_id=LATE):
    proc = tg._coverage_note(tmp_path, task_id, "The word goes at the end of the answer")
    assert proc.returncode == 0, proc.stdout + proc.stderr


def _refusal(db_path, proc, *members):
    for member in members:
        tg._assert_close_refused(db_path, proc, member)
        assert pc._coverage_markers(db_path, member, CALLER) == []
    return tws.out_json(proc)["error"]


def test_lc1_a_close_written_before_the_message_is_refused_despite_the_note(tmp_path, monkeypatch):
    db_path = _seed_turn(tmp_path, monkeypatch)
    _note(tmp_path)

    error = _refusal(db_path, tg._complete(tmp_path, CALLER), LATE)
    assert f"--covers {LATE}" in error and "while you were working" in error
    assert STEP_EXIT not in error, "a note is no way out for this message"

    again = tg._complete(tmp_path, CALLER, "--covers", LATE)
    assert again.returncode == 0, again.stdout + again.stderr
    assert [tg._state(db_path, t) for t in (CALLER, LATE)] == ["done", "done"]
    assert tg._newest_payload(db_path, LATE, "task.completed")["answered_in"] == CALLER


def test_lc2_it_can_still_be_left_open(tmp_path, monkeypatch):
    db_path = _seed_turn(tmp_path, monkeypatch)
    _note(tmp_path)

    proc = tg._complete(tmp_path, CALLER, "--uncovered", LATE)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert [tg._state(db_path, t) for t in (CALLER, LATE)] == ["done", "running"]


def test_lc8_covers_all_does_not_speak_for_a_message_sent_to_this_run(tmp_path, monkeypatch):
    """A turn of two messages is told that --covers-all closes it, so a close
    written beforehand can carry it: it knows nothing of LATE."""
    db_path = _seed_turn(tmp_path, monkeypatch, start_member=True)

    error = _refusal(db_path, tg._complete(tmp_path, CALLER, "--covers-all"), LATE)
    assert START not in error
    assert f"--covers {LATE}" in error and "or --covers-all" not in error

    proc = tg._complete(tmp_path, CALLER, "--covers-all", "--covers", LATE)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert [tg._state(db_path, t) for t in (CALLER, START, LATE)] == ["done"] * 3


def test_lc9_covers_all_takes_one_that_an_earlier_run_never_read(tmp_path, monkeypatch):
    """It was in this run's turn from the start, so the close knew of it."""
    db_path = _seed_turn(tmp_path, monkeypatch, start_member=True)
    for task_id in (CALLER, START, LATE):
        pc._stamp(db_path, task_id, "d2")

    proc = tg._complete(tmp_path, CALLER, "--covers-all")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert [tg._state(db_path, t) for t in (CALLER, START, LATE)] == ["done"] * 3


def test_lc3_a_member_from_the_start_is_still_covered_by_its_note(tmp_path, monkeypatch):
    db_path = _seed_turn(tmp_path, monkeypatch, start_member=True)
    _note(tmp_path, START)

    error = _refusal(db_path, tg._complete(tmp_path, CALLER), LATE)
    assert START not in error
    proc = tg._complete(tmp_path, CALLER, "--covers", LATE)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert [tg._state(db_path, t) for t in (CALLER, START, LATE)] == ["done"] * 3


def test_lc4_a_refusal_for_both_kinds_says_which_one_a_note_is_enough_for(tmp_path, monkeypatch):
    db_path = _seed_turn(tmp_path, monkeypatch, start_member=True)
    _note(tmp_path)

    error = _refusal(db_path, tg._complete(tmp_path, CALLER), START, LATE)
    assert STEP_EXIT in error
    assert f"Sent while you were working: {LATE}." in error


def test_lc5_a_message_that_was_not_sent_live_keeps_the_old_rule(tmp_path, monkeypatch):
    db_path = _seed_turn(tmp_path, monkeypatch, live=False)
    _note(tmp_path)

    proc = tg._complete(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, LATE) == "done"


def test_lc6_a_failed_one_with_only_a_note_stays_failed(tmp_path, monkeypatch):
    db_path = _seed_turn(tmp_path, monkeypatch)
    _note(tmp_path)
    tg._fail_member(db_path, LATE)

    proc = tg._complete(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, LATE) == "failed"
    assert tg._newest_payload(db_path, CALLER, "task.completed")["turn_uncovered"] == [LATE]


def test_lc7_the_late_message_closed_on_its_own_does_not_close_the_work(tmp_path, monkeypatch):
    """The other way round: the side message is answered first, under its own id."""
    db_path = _seed_turn(tmp_path, monkeypatch)
    _note(tmp_path, CALLER)

    proc = tg._complete(tmp_path, LATE)
    error = tws.expect_fail(proc, "not covered")["error"]
    assert f"--covers {CALLER}" in error and STEP_EXIT not in error
    assert [tg._state(db_path, t) for t in (CALLER, LATE)] == ["running"] * 2

    proc = tg._complete(tmp_path, LATE, "--uncovered", CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert [tg._state(db_path, t) for t in (CALLER, LATE)] == ["running", "done"]
