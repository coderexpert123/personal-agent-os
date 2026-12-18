#!/usr/bin/env python3
"""Withdrawn-question close guard (vi-38a4184d8e3a, 2026-12-18).

Incident: the operator sent a follow-up at 00:56:36; the running turn, which
had not seen it yet, put up a phone card at 00:56:48; the follow-up started at
00:56:55 and withdrew that card with its turn; the follow-up's answer then
told the operator to tap yes on a card that was gone.

Rule: the old turn closes (task_steer.py / followup-engine.ts), and the turn
that withdrew a question the operator had not seen cannot close done until it
raised the question again as its own or passed --withdrawn-question-dropped.
A question that was already showing when the message was sent is not guarded:
the operator chose to write instead of answering it.
"""

from __future__ import annotations

import json
import sqlite3

import test_worker_scripts as tws

NEW = tws.TASK_ID
OLD = "vi-0a0b0c0d0e0f"
MSG_SENT = "2026-12-18T00:56:36.267Z"
ASK_LATER = "2026-12-18T00:56:48.141Z"
ASK_EARLIER = "2026-12-18T00:50:00.000Z"
WITHDRAWN_AT = "2026-12-18T00:56:56.229Z"
PROMPT = "May I use your phone for a few minutes to run a short test?"


def _seed(tmp_path, monkeypatch, ask_at=ASK_LATER, by=NEW, ask_status="cancelled"):
    db = tws.make_case(tmp_path, monkeypatch, task_state="running")
    conn = sqlite3.connect(db)
    with conn:
        conn.execute("UPDATE tasks SET created_at = ? WHERE task_id = ?", (MSG_SENT, NEW))
    conn.close()
    tws.seed_task(db, task_id=OLD, state="cancelled", conversation_id=NEW,
                  created_at="2026-12-18T00:52:26.658Z")
    conn = sqlite3.connect(db)
    with conn:
        conn.execute(
            "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt,"
            " params_json, status, created_at, answered_at)"
            " VALUES ('ir-aaaaaaaaaaaa', ?, ?, 'confirm', ?, '{}', ?, ?, ?)",
            (OLD, tws.TENANT_ID, PROMPT, ask_status, ask_at, WITHDRAWN_AT))
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
            " VALUES (?, ?, 's-withdrawn0001', 'task.cancelled', NULL, ?, ?)",
            (tws.TENANT_ID, OLD, json.dumps({"superseded_by": by}), WITHDRAWN_AT))
    conn.close()
    return db


def _close(db, tmp_path, *extra):
    return tws.run_script("task_complete.py", "--task", NEW, "--summary", "Done.",
                          *extra, pa_home=tmp_path)


def _state(db):
    return tws.fetch_one(db, "SELECT state FROM tasks WHERE task_id = ?", (NEW,))["state"]


def test_refuses_close_after_withdrawing_an_unseen_question(tmp_path, monkeypatch):
    db = _seed(tmp_path, monkeypatch)
    blocked = _close(db, tmp_path)
    assert blocked.returncode != 0, blocked.stdout + blocked.stderr
    said = blocked.stdout + blocked.stderr
    assert "withdrawn-question guard" in said
    assert PROMPT in said
    assert "phone_control.py ask" in said
    assert "--withdrawn-question-dropped" in said
    assert _state(db) == "running"


def test_expired_status_counts_as_withdrawn(tmp_path, monkeypatch):
    db = _seed(tmp_path, monkeypatch, ask_status="expired")
    assert _close(db, tmp_path).returncode != 0
    assert _state(db) == "running"


def test_dropped_flag_lets_the_close_through(tmp_path, monkeypatch):
    db = _seed(tmp_path, monkeypatch)
    done = _close(db, tmp_path, "--withdrawn-question-dropped")
    assert done.returncode == 0, done.stderr
    assert _state(db) == "done"


def test_question_raised_again_lets_the_close_through(tmp_path, monkeypatch):
    db = _seed(tmp_path, monkeypatch)
    conn = sqlite3.connect(db)
    with conn:
        conn.execute(
            "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt,"
            " params_json, status, created_at, answered_at)"
            " VALUES ('ir-bbbbbbbbbbbb', ?, ?, 'confirm', ?, '{}', 'answered', ?, ?)",
            (NEW, tws.TENANT_ID, PROMPT, "2026-12-18T01:00:31.753Z",
             "2026-12-18T01:01:20.322Z"))
    conn.close()
    done = _close(db, tmp_path)
    assert done.returncode == 0, done.stderr
    assert _state(db) == "done"


def test_question_seen_before_the_message_is_not_guarded(tmp_path, monkeypatch):
    db = _seed(tmp_path, monkeypatch, ask_at=ASK_EARLIER)
    done = _close(db, tmp_path)
    assert done.returncode == 0, done.stderr
    assert _state(db) == "done"


def test_question_withdrawn_by_another_message_is_not_guarded(tmp_path, monkeypatch):
    db = _seed(tmp_path, monkeypatch, by="vi-111111111111")
    done = _close(db, tmp_path)
    assert done.returncode == 0, done.stderr
    assert _state(db) == "done"
