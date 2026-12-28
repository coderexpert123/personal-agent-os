"""Answer versions (2026-12-25): route_task.py --revises and the worker framing."""
import json
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import route_task as rt  # noqa: E402
import test_worker_scripts as tws  # noqa: E402


def db_with(*payloads):
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE events (event_id INTEGER PRIMARY KEY, task_id TEXT, payload_json TEXT)")
    for p in payloads:
        conn.execute("INSERT INTO events (task_id, payload_json) VALUES ('vi-1', ?)", (p,))
    return conn


def test_newest_link_wins_and_bad_rows_are_skipped():
    a = json.dumps({"revises": {"task_id": "vi-0", "kind": "tweak", "by": "brain"}})
    b = json.dumps({"revises": {"task_id": None, "by": "operator"}})
    assert rt.revision_link(db_with(), "vi-1") is None
    assert rt.revision_link(db_with(a), "vi-1")["task_id"] == "vi-0"
    assert rt.revision_link(db_with(a, b), "vi-1")["task_id"] is None
    assert rt.revision_link(db_with(a, '{"revises" broken'), "vi-1")["task_id"] == "vi-0"


def test_framing_names_the_message_and_earns_its_own_bytes():
    edit = rt.revision_framing({"task_id": "vi-0", "kind": "edit"})
    tweak = rt.revision_framing({"task_id": "vi-0", "kind": "tweak"})
    assert "edited version" in edit and "vi-0" in edit and edit != tweak
    assert "is not repeated" in tweak
    assert "every update to it, in the order sent" in tweak
    assert "the later one wins" in tweak and "still stands" in tweak
    assert rt.revision_framing({"task_id": None}) == "" == rt.revision_framing(None)
    assert rt.route_text_max_for_framing(edit) == rt.ROUTE_TEXT_MAX + len(edit)


def test_the_brains_pick_is_recorded_and_told_to_the_worker(tmp_path, monkeypatch):
    db_path = tws.make_case(tmp_path, monkeypatch)
    root = "vi-" + "cd" * 6
    topic = f"{tws.CHAT_ID}_{tws.THREAD_ID}"
    tws.seed_task(db_path, task_id=root, state="done", routed_to=topic, request_text="plan a trip",
                  created_at="2026-12-20T10:00:00.000Z")
    proc = tws.run_script("route_task.py", "--task", tws.TASK_ID, "--topic", topic, "--reason", "follow-up",
                          "--continues", root, "--revises", root, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    event = tws.fetch_one(db_path, "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.routed'",
                          (tws.TASK_ID,))
    assert json.loads(event["payload_json"])["revises"] == {"task_id": root, "kind": "tweak", "by": "brain"}
    queued = "".join(p.read_text(encoding="utf-8") for p in (tmp_path / "voice-inbox").glob("route-queue*.jsonl"))
    assert "is not repeated" in queued and root in queued
    assert "Asked so far, oldest first: (1) plan a trip (end of list)" in queued


def test_an_update_lists_every_prompt_of_the_turn_and_the_updates_before_it():
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE tasks (task_id TEXT, conversation_id TEXT, created_at TEXT, request_text TEXT)")
    conn.execute("CREATE TABLE events (event_id INTEGER PRIMARY KEY, task_id TEXT, kind TEXT, payload_json TEXT)")
    for n, (tid, text) in enumerate([("a", "plan a day"), ("b", "keep it cheap"), ("x", "unrelated"), ("u1", "start at 8"), ("u2", "start at 9")]):
        conn.execute("INSERT INTO tasks VALUES (?, 'c', ?, ?)", (tid, f"2026-12-25T10:0{n}", text))
    ev = lambda tid, kind, p: conn.execute("INSERT INTO events (task_id, kind, payload_json) VALUES (?, ?, ?)", (tid, kind, json.dumps(p)))
    ev("a", "task.completed", {"answered_in": "b"})
    ev("u1", "task.received", {"revises": {"task_id": "b", "kind": "tweak"}})
    ev("u2", "task.received", {"revises": {"task_id": "u1", "kind": "tweak"}})
    assert rt.revised_prompts(conn, "b") == ["plan a day", "keep it cheap"]
    assert rt.revised_prompts(conn, "u2") == ["plan a day", "keep it cheap", "start at 8", "start at 9"]
    ev("u1", "task.progress", {"revises": {"task_id": "b", "kind": "edit"}})
    assert rt.revised_prompts(conn, "u2") == ["start at 8", "start at 9"], "an edit replaced what came before it"
