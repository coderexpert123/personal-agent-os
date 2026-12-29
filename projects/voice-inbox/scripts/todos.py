#!/usr/bin/env python3
"""Assistant-side reader/writer for the voice-inbox operator's `todos` table.

Precedents:
  - task_input.py (direct non-task table access over the API server's SQLite WAL)
  - task_complete.py (operator-tenant resolution: PA_VOICE_INBOX_TENANT ->
    PA_OPERATOR_USER_ID -> single OPERATOR-role tenant row, never a member)

Subcommands exit 0 with one plain confirmation line on stdout, or exit 2 with
one plain error line on stderr. Never creates the ledger file or alters schema.
"""

from __future__ import annotations

import argparse
import os
import re
import secrets
import sqlite3
import sys
from datetime import date, datetime, timezone
from typing import NoReturn

# Byte-twins of src/todos.ts (pinned by tests/test_todos_script.py).
TODO_TEXT_MAX = 500
TODO_MAX = 200
# Two lines of a phone row. An assistant's to-do must fit; detail goes in --note.
TODO_SHORT_MAX = 50
TODO_NOTE_MAX = 2000

TENANT_ID_RE = re.compile(r"^t-[A-Za-z0-9_.-]+$")


def fail(msg: str) -> NoReturn:
    print(msg, file=sys.stderr)
    sys.exit(2)


def pa_home() -> str:
    """PA_HOME from env or ~/.pa."""
    return os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")


def ledger_path() -> str:
    return os.path.join(pa_home(), "voice-inbox", "ledger.sqlite")


def now_iso() -> str:
    """UTC ISO-8601 with milliseconds and Z suffix."""
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def mint_todo_id() -> str:
    return "td-" + secrets.token_hex(6)


def open_ledger() -> sqlite3.Connection:
    path = ledger_path()
    if not os.path.exists(path):
        fail("ledger missing: start the server first")
    conn = sqlite3.connect(path, timeout=3)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 3000")
    conn.execute("PRAGMA journal_mode = WAL")
    tables = {
        row["name"]
        for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('tenants', 'todos')"
        ).fetchall()
    }
    if not {"tenants", "todos"}.issubset(tables):
        conn.close()
        fail("ledger missing: start the server first")
    return conn


def resolve_operator_tenant(conn: sqlite3.Connection) -> str:
    """Resolve the operator tenant id; never resolves a member-role tenant."""
    if (os.environ.get("PA_WORKER_TENANT_ROLE") or "").strip().lower() == "member":
        fail("member role cannot access operator todos")

    tenant_id = (os.environ.get("PA_VOICE_INBOX_TENANT") or "").strip()
    if not tenant_id:
        operator_id = (os.environ.get("PA_OPERATOR_USER_ID") or "").strip()
        if not operator_id:
            try:
                with open(os.path.join(pa_home(), "secrets.env"), encoding="utf-8") as fh:
                    for line in fh:
                        line = line.strip()
                        if not line or line.startswith("#") or "=" not in line:
                            continue
                        key, _, value = line.partition("=")
                        if key.strip() == "PA_OPERATOR_USER_ID":
                            operator_id = value.strip().strip("\"'")
                            break
            except OSError:
                pass
        if operator_id:
            tenant_id = f"t-{operator_id}"

    if not tenant_id:
        try:
            rows = conn.execute(
                "SELECT tenant_id FROM tenants WHERE role = 'operator'"
            ).fetchall()
        except sqlite3.OperationalError:
            rows = []
        if len(rows) == 1:
            tenant_id = rows[0]["tenant_id"]
        else:
            fail(
                "cannot resolve operator tenant: set PA_VOICE_INBOX_TENANT or "
                f"PA_OPERATOR_USER_ID (found {len(rows)} operator-role rows)"
            )

    if not TENANT_ID_RE.match(tenant_id):
        fail(f"resolved tenant id {tenant_id!r} is malformed")

    row = conn.execute(
        "SELECT role FROM tenants WHERE tenant_id = ?", (tenant_id,)
    ).fetchone()
    if row is None:
        fail(f"tenant {tenant_id} has no row in the tenants table")
    if (row["role"] or "").strip().lower() != "operator":
        fail(f"tenant {tenant_id} is not an operator-role tenant")
    return tenant_id


def _validate_text(raw: str) -> str:
    trimmed = raw.strip()
    if not trimmed:
        fail("text must not be empty")
    if len(trimmed) > TODO_TEXT_MAX:
        fail(f"text must be at most {TODO_TEXT_MAX} characters")
    return trimmed


def _has_due_date(conn: sqlite3.Connection) -> bool:
    """False until the server has updated the database (schema v37)."""
    return any(row["name"] == "due_date" for row in conn.execute("PRAGMA table_info(todos)"))


def _has_order(conn: sqlite3.Connection) -> bool:
    """False until the server has updated the database (schema v38)."""
    return any(row["name"] == "low_priority" for row in conn.execute("PRAGMA table_info(todos)"))


def _require_due_date(conn: sqlite3.Connection) -> None:
    if not _has_due_date(conn):
        fail("to-do dates are not available yet: restart the voice-inbox server so it updates its database")


def _parse_due_date(raw: str) -> str | None:
    """A real calendar day as YYYY-MM-DD; "" means no date (twin: src/todos.ts validateDueDate)."""
    if raw == "":
        return None
    if re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", raw):
        try:
            date.fromisoformat(raw)
            return raw
        except ValueError:
            pass
    fail(f"date must be a real calendar day as YYYY-MM-DD, got {raw!r}")


def _validate_short_text(raw: str) -> str:
    valid = _validate_text(raw)
    if len(valid) > TODO_SHORT_MAX:
        fail(
            f"text is {len(valid)} characters; keep it to {TODO_SHORT_MAX} so it fits two lines on a phone. "
            "Put the detail in --note, link the conversation with --conversation, or split it into separate to-dos"
        )
    return valid


def _resolve_target_id(conn: sqlite3.Connection, tenant_id: str, todo_id: str | None, text: str | None) -> str:
    if todo_id is not None:
        row = conn.execute(
            "SELECT id FROM todos WHERE tenant_id = ? AND id = ?",
            (tenant_id, todo_id),
        ).fetchone()
        if row is None:
            fail(f"todo not found: {todo_id}")
        return str(row["id"])
    assert text is not None
    row = conn.execute(
        "SELECT id FROM todos WHERE tenant_id = ? AND text = ? ORDER BY created_at ASC, rowid ASC LIMIT 1",
        (tenant_id, text),
    ).fetchone()
    if row is None:
        fail("todo not found")
    return str(row["id"])


def cmd_add(
    conn: sqlite3.Connection, tenant_id: str, text: str, note: str | None = None, conversation: str | None = None,
    day: str | None = None,
) -> None:
    valid = _validate_short_text(text)
    note = (note or "").strip() or None
    if note and len(note) > TODO_NOTE_MAX:
        fail(f"note must be at most {TODO_NOTE_MAX} characters")
    if note and conversation:
        fail("a to-do holds a note or a conversation, not both")
    if conversation and conn.execute(
        "SELECT 1 FROM tasks WHERE tenant_id = ? AND conversation_id = ? LIMIT 1", (tenant_id, conversation)
    ).fetchone() is None:
        fail(f"conversation not found: {conversation}")
    due = None
    if day is not None:
        _require_due_date(conn)
        due = _parse_due_date(day)
    has_due = _has_due_date(conn)
    todo_id = mint_todo_id()
    now = now_iso()
    with conn:
        kept = None
        if conversation:  # one open linked to-do per conversation
            if _has_order(conn):  # the replacement stays where the operator put the old one
                kept = conn.execute(
                    "SELECT position, low_priority FROM todos WHERE tenant_id = ? AND conversation_id = ? AND done = 0 "
                    "ORDER BY created_at DESC LIMIT 1",
                    (tenant_id, conversation),
                ).fetchone()
            if has_due and day is None:  # no date given: the replacement keeps the old one
                old = conn.execute(
                    "SELECT due_date FROM todos WHERE tenant_id = ? AND conversation_id = ? AND done = 0 "
                    "ORDER BY created_at DESC LIMIT 1",
                    (tenant_id, conversation),
                ).fetchone()
                due = old["due_date"] if old else None
            conn.execute(
                "DELETE FROM todos WHERE tenant_id = ? AND conversation_id = ? AND done = 0", (tenant_id, conversation)
            )
        conn.execute(
            "INSERT INTO todos (id, tenant_id, text, done, created_at, updated_at, note, conversation_id) "
            "VALUES (?, ?, ?, 0, ?, ?, ?, ?)",
            (todo_id, tenant_id, valid, now, now, note, conversation),
        )
        if due is not None:
            conn.execute("UPDATE todos SET due_date = ? WHERE tenant_id = ? AND id = ?", (due, tenant_id, todo_id))
        if kept is not None:
            conn.execute(
                "UPDATE todos SET position = ?, low_priority = ? WHERE tenant_id = ? AND id = ?",
                (kept["position"], kept["low_priority"], tenant_id, todo_id),
            )
        conn.execute(
            "DELETE FROM todos WHERE tenant_id = ? AND id NOT IN ("
            "SELECT id FROM todos WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)",
            (tenant_id, tenant_id, TODO_MAX),
        )
    print(f"added {todo_id} {valid}")


def cmd_list(conn: sqlite3.Connection, tenant_id: str) -> None:
    # Without the column (server not updated yet) the list still works, undated.
    due = "due_date" if _has_due_date(conn) else "NULL AS due_date"
    low = "low_priority" if _has_order(conn) else "0 AS low_priority"
    rows = conn.execute(
        f"SELECT id, text, done, {due}, {low} FROM todos WHERE tenant_id = ? ORDER BY created_at ASC, rowid ASC",
        (tenant_id,),
    ).fetchall()
    for row in rows:
        status = "done" if row["done"] else "todo"
        suffix = f"  due:{row['due_date']}" if row["due_date"] else ""
        if row["low_priority"]:
            suffix += "  low-priority"
        print(f"{row['id']}  [{status}]  {row['text']}{suffix}")


def _settle_next_action(conn: sqlite3.Connection, tenant_id: str, tid: str, now: str) -> None:
    """Ticking a linked to-do closes the stored next step it was made from,
    unless a later answer left a new one (twin: ledger.ts settleNextActionForTodo)."""
    row = conn.execute(
        "SELECT conversation_id, created_at FROM todos WHERE tenant_id = ? AND id = ?", (tenant_id, tid)
    ).fetchone()
    if row is None or not row["conversation_id"]:
        return
    made = datetime.fromisoformat(row["created_at"].replace("Z", "+00:00"))
    for task in conn.execute(
        "SELECT updated_at FROM tasks WHERE tenant_id = ? AND conversation_id = ? AND state = 'done'",
        (tenant_id, row["conversation_id"]),
    ):
        if datetime.fromisoformat(task["updated_at"].replace("Z", "+00:00")) > made:
            return
    conn.execute(
        "UPDATE conversation_meta SET next_action = NULL, viewed_at = ? "
        "WHERE tenant_id = ? AND conversation_id = ? AND next_action IS NOT NULL",
        (now, tenant_id, row["conversation_id"]),
    )


def cmd_set_done(conn: sqlite3.Connection, tenant_id: str, done: bool, todo_id: str | None, text: str | None) -> None:
    tid = _resolve_target_id(conn, tenant_id, todo_id, text)
    now = now_iso()
    with conn:
        cur = conn.execute(
            "UPDATE todos SET done = ?, updated_at = ? WHERE tenant_id = ? AND id = ?",
            (1 if done else 0, now, tenant_id, tid),
        )
        if done:
            _settle_next_action(conn, tenant_id, tid, now)
    if cur.rowcount == 0:
        fail(f"todo not found: {tid}")
    verb = "done" if done else "reopened"
    print(f"{verb} {tid}")


def cmd_delete(conn: sqlite3.Connection, tenant_id: str, todo_id: str | None, text: str | None) -> None:
    tid = _resolve_target_id(conn, tenant_id, todo_id, text)
    with conn:
        cur = conn.execute(
            "DELETE FROM todos WHERE tenant_id = ? AND id = ?",
            (tenant_id, tid),
        )
    if cur.rowcount == 0:
        fail(f"todo not found: {tid}")
    print(f"deleted {tid}")


def cmd_clear_done(conn: sqlite3.Connection, tenant_id: str) -> None:
    with conn:
        cur = conn.execute(
            "DELETE FROM todos WHERE tenant_id = ? AND done = 1",
            (tenant_id,),
        )
    print(f"removed {cur.rowcount}")


def cmd_set(
    conn: sqlite3.Connection, tenant_id: str, todo_id: str | None, text: str | None,
    day: str | None, clear_date: bool, new_text: str | None, low: bool | None = None,
) -> None:
    """Change one to-do's date, words and/or priority."""
    changes: dict[str, str | int | None] = {}
    if low is not None:
        if not _has_order(conn):
            fail("to-do priority is not available yet: restart the voice-inbox server so it updates its database")
        changes["low_priority"] = int(low)
        changes["position"] = None
    if day is not None or clear_date:
        _require_due_date(conn)
        changes["due_date"] = None if clear_date else _parse_due_date(day or "")
    if new_text is not None:
        changes["text"] = _validate_short_text(new_text)
    if not changes:
        fail("nothing to change: give --date, --clear-date, --new-text, --low or --normal")
    tid = _resolve_target_id(conn, tenant_id, todo_id, text)
    changes["updated_at"] = now_iso()
    columns = ", ".join(f"{name} = ?" for name in changes)
    with conn:
        conn.execute(f"UPDATE todos SET {columns} WHERE tenant_id = ? AND id = ?", (*changes.values(), tenant_id, tid))
    print(f"updated {tid}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Manage voice-inbox operator to-dos.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_add = sub.add_parser("add", help="Add a to-do item")
    p_add.add_argument("--text", required=True, help=f"The to-do itself, at most {TODO_SHORT_MAX} characters (two lines on a phone)")
    p_add.add_argument("--date", help="Calendar day for the to-do, YYYY-MM-DD (give every to-do that belongs to a day its date here, never write the date into the text)")
    p_add.add_argument("--note", help="Longer detail, shown when the to-do is opened")
    p_add.add_argument("--conversation", help="Conversation id to open on tap (instead of --note)")

    sub.add_parser("list", help="List operator to-dos (oldest first)")

    for name, help_text in (
        ("done", "Mark a to-do done"),
        ("reopen", "Reopen a completed to-do"),
        ("delete", "Delete a to-do"),
    ):
        p = sub.add_parser(name, help=help_text)
        grp = p.add_mutually_exclusive_group(required=True)
        grp.add_argument("--id", help="To-do id (td-...)")
        grp.add_argument("--text", help="Exact to-do text")

    sub.add_parser("clear-done", help="Delete all completed operator to-dos")

    p_set = sub.add_parser("set", help="Change a to-do's date or words")
    grp = p_set.add_mutually_exclusive_group(required=True)
    grp.add_argument("--id", help="To-do id (td-...)")
    grp.add_argument("--text", help="Exact current to-do text")
    dates = p_set.add_mutually_exclusive_group()
    dates.add_argument("--date", help="Calendar day YYYY-MM-DD (give every to-do that belongs to a day its date here, never write the date into the text)")
    dates.add_argument("--clear-date", action="store_true", help="Remove the to-do's date")
    p_set.add_argument("--new-text", help=f"New words, at most {TODO_SHORT_MAX} characters")
    priority = p_set.add_mutually_exclusive_group()
    priority.add_argument("--low", dest="low", action="store_true", default=None, help="Lower priority: keep this undated to-do at the end")
    priority.add_argument("--normal", dest="low", action="store_false", help="Back to normal priority")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    conn = open_ledger()
    try:
        tenant_id = resolve_operator_tenant(conn)
        if args.cmd == "add":
            cmd_add(conn, tenant_id, args.text, args.note, args.conversation, args.date)
        elif args.cmd == "list":
            cmd_list(conn, tenant_id)
        elif args.cmd == "done":
            cmd_set_done(conn, tenant_id, True, args.id, args.text)
        elif args.cmd == "reopen":
            cmd_set_done(conn, tenant_id, False, args.id, args.text)
        elif args.cmd == "delete":
            cmd_delete(conn, tenant_id, args.id, args.text)
        elif args.cmd == "clear-done":
            cmd_clear_done(conn, tenant_id)
        elif args.cmd == "set":
            cmd_set(conn, tenant_id, args.id, args.text, args.date, args.clear_date, args.new_text, args.low)
    finally:
        conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
