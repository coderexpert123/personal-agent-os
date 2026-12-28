#!/usr/bin/env python3
"""Feedback thread title fix (fb1, 2026-10-22).

Tests that feedback tasks get proper titles:
A feedback title is "Feedback: <topic> — <feedback request>", at most 60 chars, cut at word
boundaries. The topic is the target conversation's title (routing --title is ignored); the request
is the feedback task's own request_text.
1. Target conversation has a title → topic is that title
2. Target conversation has NO title → topic is the first 40 chars of the target task's request_text
3. Non-feedback task → args.title still wins
4. compose_feedback_title unit cases
5. The provisional name (2026-12-28): the routing seed is unstamped, the worker writes a
curated "Feedback: <topic> — <ask>" name once at close, the normal gates protect it after
"""

from __future__ import annotations

import importlib
import json
import os
import re
import sqlite3
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
SCRIPTS = PROJECT / "scripts"
LEDGER_TS = PROJECT / "src" / "ledger.ts"

TENANT_ID = "t-fb1"
CHAT_ID = -1001234567890
THREAD_ID = 1040
TOPIC_KEY = f"{CHAT_ID}_{THREAD_ID}"
TASK_ID = "vi-fb1task12"
TARGET_TASK_ID = "vi-target123"
TARGET_TASK_ID_2 = "vi-target456"
REQUEST_TEXT = "This is the feedback request text for the task"
TARGET_REQUEST_TEXT = "ACS document sweep needs to be reviewed"
TARGET_REQUEST_TEXT_LONG = "This is a very long request text that exceeds forty characters for testing fallback"
TARGET_TITLE = "ACS document sweep"
WRONG_ROUTE_TITLE = "Remote job options beyond example-work-platform"
EXPECTED_TITLE = "Feedback: ACS document sweep — This is the feedback request"
# topic = target request_text[:40], then word-cut; request = feedback task's own request_text
EXPECTED_FALLBACK = "Feedback: This is a very long request text — This is the"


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


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def make_ledger(tmp_path: Path) -> Path:
    """Create the ledger by executing the SQL extracted from the committed TS."""
    vi_dir = tmp_path / "voice-inbox"
    vi_dir.mkdir(parents=True)
    db_path = vi_dir / "ledger.sqlite"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(extract_schema_sql())
    conn.execute(f"PRAGMA user_version = {extract_ledger_schema_version()}")
    conn.commit()
    conn.close()
    return db_path


def seed_task(db_path: Path, task_id: str, request_text: str, state: str = "received",
              conversation_id: str | None = None, feedback_about: str | None = None) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, ?, 'Operator', ?)",
            (TENANT_ID, CHAT_ID, iso_now()),
        )
        cols = ["task_id", "tenant_id", "source", "transcript", "request_text",
                "state", "created_at", "updated_at", "conversation_id"]
        vals = [task_id, TENANT_ID, "text", None, request_text, state, iso_now(), iso_now(),
                conversation_id if conversation_id is not None else task_id]
        sql = "INSERT INTO tasks ({}) VALUES ({})".format(
            ", ".join(cols), ", ".join("?" * len(cols)))
        if feedback_about is not None:
            cols.append("feedback_about")
            vals.append(feedback_about)
            sql = "INSERT INTO tasks ({}) VALUES ({})".format(
                ", ".join(cols), ", ".join("?" * len(cols)))
        conn.execute(sql, vals)
    conn.close()


def seed_conversation_meta(db_path: Path, conversation_id: str, title: str | None = None) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        if title is not None:
            conn.execute(
                "INSERT INTO conversation_meta (conversation_id, tenant_id, title, updated_at, viewed_at, title_updated_at, recap_updated_at)"
                " VALUES (?, ?, ?, ?, NULL, ?, NULL)",
                (conversation_id, TENANT_ID, title, iso_now(), iso_now()),
            )
        else:
            conn.execute(
                "INSERT INTO conversation_meta (conversation_id, tenant_id, updated_at, viewed_at, title_updated_at, recap_updated_at)"
                " VALUES (?, ?, ?, NULL, ?, NULL)",
                (conversation_id, TENANT_ID, iso_now(), iso_now()),
            )
    conn.close()


def seed_topics(pa_home: Path) -> None:
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {
            str(THREAD_ID): {"name": "Inbox", "description": "the inbox topic"},
        },
    }), encoding="utf-8")


def run_script(name: str, *argv: str, pa_home: Path,
               dispatch: str | None = None) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items() if k != "PA_WORKER_DISPATCH_ID"}
    if dispatch is not None:
        env["PA_WORKER_DISPATCH_ID"] = dispatch
    env["PA_HOME"] = str(pa_home)
    env["PA_NOTIFY_DISABLED"] = "1"
    return subprocess.run(
        [sys.executable, str(SCRIPTS / name), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60,
        cwd=str(PROJECT),
    )


def get_conversation_title(db_path: Path, conversation_id: str) -> str | None:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    row = conn.execute(
        "SELECT title FROM conversation_meta WHERE conversation_id = ? AND tenant_id = ?",
        (conversation_id, TENANT_ID),
    ).fetchone()
    conn.close()
    return row["title"] if row else None


@pytest.fixture()
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_path = make_ledger(tmp_path)
    seed_topics(tmp_path)
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    return {"pa_home": tmp_path, "db": db_path}


def test_feedback_thread_gets_proper_title_from_target_conversation(env):
    """Feedback task about a titled conversation gets topic plus request."""
    # Seed target conversation with title
    seed_task(env["db"], TARGET_TASK_ID, TARGET_REQUEST_TEXT, conversation_id=TARGET_TASK_ID)
    seed_conversation_meta(env["db"], TARGET_TASK_ID, TARGET_TITLE)

    # Seed feedback task pointing to target
    seed_task(env["db"], TASK_ID, REQUEST_TEXT, feedback_about=TARGET_TASK_ID)

    # Route with a WRONG title (should be ignored for feedback)
    routed = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                        "--reason", "feedback test", "--title", WRONG_ROUTE_TITLE,
                        pa_home=env["pa_home"])
    assert routed.returncode == 0, routed.stderr

    # Check stored conversation title
    stored_title = get_conversation_title(env["db"], TASK_ID)
    assert stored_title == EXPECTED_TITLE, f"Expected '{EXPECTED_TITLE}', got '{stored_title}'"


def test_feedback_thread_falls_back_to_request_text_when_no_target_title(env):
    """Feedback task about a conversation with NO title falls back to request_text."""
    # Seed target conversation WITHOUT title
    seed_task(env["db"], TARGET_TASK_ID_2, TARGET_REQUEST_TEXT_LONG, conversation_id=TARGET_TASK_ID_2)
    seed_conversation_meta(env["db"], TARGET_TASK_ID_2, title=None)

    # Seed feedback task pointing to target
    seed_task(env["db"], TASK_ID, REQUEST_TEXT, feedback_about=TARGET_TASK_ID_2)

    # Route with a WRONG title (should be ignored for feedback)
    routed = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                        "--reason", "feedback test", "--title", WRONG_ROUTE_TITLE,
                        pa_home=env["pa_home"])
    assert routed.returncode == 0, routed.stderr

    # Check stored conversation title uses fallback
    stored_title = get_conversation_title(env["db"], TASK_ID)
    assert stored_title == EXPECTED_FALLBACK, f"Expected '{EXPECTED_FALLBACK}', got '{stored_title}'"


def test_non_feedback_task_uses_args_title(env):
    """Non-feedback task still uses the provided --title."""
    # Seed regular task (no feedback_about)
    seed_task(env["db"], TASK_ID, REQUEST_TEXT)

    # Route with a title
    routed = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                        "--reason", "regular test", "--title", WRONG_ROUTE_TITLE,
                        pa_home=env["pa_home"])
    assert routed.returncode == 0, routed.stderr

    # Check stored conversation title is the provided one
    stored_title = get_conversation_title(env["db"], TASK_ID)
    assert stored_title == WRONG_ROUTE_TITLE, f"Expected '{WRONG_ROUTE_TITLE}', got '{stored_title}'"


@pytest.fixture()
def route_task_module(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.syspath_prepend(str(SCRIPTS))
    return importlib.import_module("route_task")


@pytest.mark.parametrize("topic, request_text, expected", [
    ("Model missing from answer details", "Cards like this do not exist.",
     "Feedback: Model missing from answer details \u2014 Cards like"),
    # request room is 19; "This looks horrible." is 20, so the last word is dropped
    ("Family accounts: browser and background features", "This looks horrible.",
     "Feedback: Family accounts: browser and \u2014 This looks"),
    ("", "Fix this", "Feedback: Fix this"),
])
def test_compose_feedback_title(route_task_module, topic, request_text, expected):
    assert route_task_module.compose_feedback_title(topic, request_text) == expected


def test_compose_feedback_title_never_exceeds_title_max(route_task_module):
    title = route_task_module.compose_feedback_title("topic " * 34, "request " * 25)
    assert len(title) <= 60
    assert " \u2014 " in title


# --- The provisional name (2026-12-28) ---------------------------------------

CURATED_TITLE = "Feedback: ACS document sweep \u2014 feedback request unread"
SECOND_TITLE = "Feedback: ACS document sweep \u2014 feedback request still unread"
SUMMARY = "The sweep was checked and the cause is fixed."
TURN_2 = "vi-bbbbbbbbbbbb"


def meta(db_path: Path, conversation_id: str = TASK_ID) -> tuple:
    conn = sqlite3.connect(db_path)
    row = conn.execute(
        "SELECT title, title_updated_at FROM conversation_meta WHERE conversation_id = ?",
        (conversation_id,)).fetchone()
    conn.close()
    return row


def dump(db_path: Path) -> list[str]:
    conn = sqlite3.connect(db_path)
    lines = list(conn.iterdump())
    conn.close()
    return lines


def queue_text(pa_home: Path) -> str:
    lines = [line for path in pa_home.rglob("*.jsonl")
             for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
    entries = [json.loads(line) for line in lines]
    texts = [e["text"] for e in entries if e.get("task_id") == TASK_ID and "text" in e]
    assert len(texts) == 1, texts
    return texts[0]


def route(env, task_id: str = TASK_ID) -> None:
    routed = run_script("route_task.py", "--task", task_id, "--topic", TOPIC_KEY,
                        "--reason", "feedback test", pa_home=env["pa_home"])
    assert routed.returncode == 0, routed.stdout + routed.stderr


def seed_and_route(env, target_title: str = TARGET_TITLE) -> None:
    seed_task(env["db"], TARGET_TASK_ID, TARGET_REQUEST_TEXT)
    seed_conversation_meta(env["db"], TARGET_TASK_ID, target_title)
    seed_task(env["db"], TASK_ID, REQUEST_TEXT, feedback_about=TARGET_TASK_ID)
    route(env)


def close(env, task_id: str = TASK_ID, title: str | None = None,
          dispatch: str | None = "d-worker", extra: tuple = ()):
    argv = ["--task", task_id, "--summary", SUMMARY, *extra]
    if title is not None:
        argv += ["--title", title]
    return run_script("task_complete.py", *argv, pa_home=env["pa_home"], dispatch=dispatch)


def task_state(db_path: Path, task_id: str = TASK_ID) -> str:
    conn = sqlite3.connect(db_path)
    state = conn.execute("SELECT state FROM tasks WHERE task_id = ?", (task_id,)).fetchone()[0]
    conn.close()
    return state


def test_provisional_name_is_replaced_once_then_protected(env, route_task_module):
    seed_and_route(env)
    assert meta(env["db"]) == (EXPECTED_TITLE, None)
    rule = route_task_module.FEEDBACK_TITLE_RULE
    text = queue_text(env["pa_home"])
    assert text.count(rule) == 1
    assert rule + route_task_module.FEEDBACK_TURN_CONTRACT in text

    # a replayed route leaves the provisional name provisional
    route(env)
    assert meta(env["db"]) == (EXPECTED_TITLE, None)

    closed = close(env, title=CURATED_TITLE)
    assert closed.returncode == 0, closed.stdout + closed.stderr
    title, stamp = meta(env["db"])
    assert title == CURATED_TITLE
    assert stamp

    seed_task(env["db"], TURN_2, "And another thing", state="routed", conversation_id=TASK_ID)
    closed = close(env, TURN_2, title=SECOND_TITLE)
    assert closed.returncode == 0, closed.stdout + closed.stderr
    assert meta(env["db"]) == (CURATED_TITLE, stamp)


@pytest.mark.parametrize("bad", [
    None,
    "ACS sweep \u2014 card shows delayed",
    "Feedback: ACS sweep card shows delayed",
    "Feedback: ACS sweep \u2014 ",
    "Feedback:  \u2014 card shows delayed",
    "Feedback: ACS document sweep \u2014 the card still shows that it is delayed",
    EXPECTED_TITLE,
])
def test_worker_close_without_a_real_name_writes_nothing(env, bad):
    seed_and_route(env)
    shot = env["pa_home"] / "shot.txt"
    shot.write_text("x", encoding="utf-8")
    before = dump(env["db"])
    refused = close(env, title=bad, extra=("--attach", str(shot)))
    assert refused.returncode != 0, refused.stdout
    assert "Feedback: <topic> \u2014 <" in json.loads(refused.stdout)["error"]
    assert "better --title" in json.loads(refused.stdout)["error"]
    assert dump(env["db"]) == before
    assert task_state(env["db"]) == "routed"
    assert not (env["pa_home"] / "voice-inbox" / "files" / TASK_ID).exists()


@pytest.mark.parametrize("title", [None, "ACS sweep card shows delayed"])
def test_machine_close_without_a_dispatch_id_is_unchanged(env, title):
    seed_and_route(env)
    closed = close(env, title=title, dispatch=None)
    assert closed.returncode == 0, closed.stdout + closed.stderr
    assert task_state(env["db"]) == "done"


def test_glance_close_is_not_guarded(env):
    seed_and_route(env)
    closed = close(env, extra=("--glance",))
    assert closed.returncode == 0, closed.stdout + closed.stderr
    assert meta(env["db"]) == (EXPECTED_TITLE, None)


def test_stamped_feedback_name_is_never_overwritten(env):
    """An operator rename that starts with "Feedback: " is stamped, so no bypass."""
    seed_and_route(env)
    renamed = "Feedback: ACS document sweep \u2014 my own name"
    stamp = iso_now()
    conn = sqlite3.connect(env["db"])
    with conn:
        conn.execute("UPDATE conversation_meta SET title = ?, title_updated_at = ?"
                     " WHERE conversation_id = ?", (renamed, stamp, TASK_ID))
    conn.close()
    closed = close(env, title=CURATED_TITLE)
    assert closed.returncode == 0, closed.stdout + closed.stderr
    assert meta(env["db"]) == (renamed, stamp)


def test_feedback_on_a_feedback_thread_has_one_prefix(env):
    seed_and_route(env, target_title="Feedback: Sunday lunch")
    assert meta(env["db"])[0] == "Feedback: Sunday lunch \u2014 This is the feedback request text"


@pytest.mark.parametrize("topic", ["Feedback: Lunch", "feedback: FEEDBACK:  Lunch"])
def test_compose_feedback_title_strips_repeated_prefixes(route_task_module, topic):
    assert route_task_module.compose_feedback_title(topic, "Fix it") == "Feedback: Lunch \u2014 Fix it"


def ask(env, title: str, *extra: str):
    return run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "choice",
                      "--prompt", "Which one?", "--param", 'options=["A","B"]',
                      "--title", title, *extra, pa_home=env["pa_home"], dispatch="d-worker")


def test_a_question_asked_first_names_the_thread(env):
    seed_and_route(env)
    conn = sqlite3.connect(env["db"])
    with conn:
        conn.execute("UPDATE tasks SET state = 'running' WHERE task_id = ?", (TASK_ID,))
    conn.close()
    asked = ask(env, CURATED_TITLE)
    assert asked.returncode == 0, asked.stdout + asked.stderr
    title, stamp = meta(env["db"])
    assert title == CURATED_TITLE
    assert stamp


@pytest.mark.parametrize("extra", [(), ("--revise-summary",)])
def test_a_question_titled_with_the_placeholder_does_not_name_the_thread(env, extra):
    """The placeholder sent back as --title must not stamp it: a stamp would
    switch the close guard off and keep the placeholder for good."""
    seed_and_route(env)
    conn = sqlite3.connect(env["db"])
    with conn:
        conn.execute("UPDATE tasks SET state = 'running' WHERE task_id = ?", (TASK_ID,))
    conn.close()
    asked = ask(env, EXPECTED_TITLE, *extra)
    assert asked.returncode == 0, asked.stdout + asked.stderr
    assert meta(env["db"]) == (EXPECTED_TITLE, None)


def test_refusal_shows_the_dash_to_copy(env):
    """fail() prints JSON with the em dash escaped; the worker needs the real
    character to copy, and to be told a hyphen does not count."""
    seed_and_route(env)
    refused = close(env, title="Feedback: ACS document sweep - card shows delayed")
    assert refused.returncode != 0, refused.stdout
    assert '"Feedback: <topic> \u2014 <' in refused.stderr
    assert "a hyphen is not accepted" in refused.stderr
    assert task_state(env["db"]) == "routed"


def test_rule_text_is_the_fixed_one(route_task_module):
    assert route_task_module.FEEDBACK_TITLE_RULE == (
        'Name this thread in the --title of your answer (and of any question you ask first): '
        '"Feedback: <topic> \u2014 <what the operator is complaining about or asking for>", '
        '60 characters at most. Someone scanning the list must understand it at first glance: '
        'write it yourself in plain words after reading both the message and the thread it '
        'points at; name the real subject even when the old title or the message is vague '
        '("fix this", "why is this stuck"), and never copy or cut off the message. Example: '
        '"Feedback: Sunday lunch \u2014 done but shows Delayed". This overrides the rule that '
        'a title moves only when the whole conversation changes. ')
