"""scripts/deleted_conversations.py: list and restore what the app deleted."""

from __future__ import annotations

import os
import sqlite3
import subprocess
import sys
from pathlib import Path

from test_todos_script import seed_ledger

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "deleted_conversations.py"


def run(pa_home: Path, *args: str) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "PA_HOME": str(pa_home), "PA_VOICE_INBOX_TENANT": "t-111"}
    env.pop("PA_WORKER_TENANT_ROLE", None)
    return subprocess.run([sys.executable, str(SCRIPT), *args], env=env, capture_output=True, text=True)


def test_list_and_restore_are_tenant_scoped(tmp_path: Path) -> None:
    conn = sqlite3.connect(seed_ledger(tmp_path))
    with conn:
        for column in ("title", "deleted_at"):
            conn.execute(f"ALTER TABLE conversation_meta ADD COLUMN {column} TEXT")
        conn.execute("ALTER TABLE tasks ADD COLUMN request_text TEXT")
        for conv, tenant, deleted in (("vi-a", "t-111", "2026-12-16T10:00:00.000Z"), ("vi-b", "t-111", None),
                                      ("vi-c", "t-999", "2026-12-16T10:00:00.000Z")):
            conn.execute(
                "INSERT INTO conversation_meta (conversation_id, tenant_id, title, deleted_at) VALUES (?, ?, 'Name', ?)",
                (conv, tenant, deleted),
            )
    listed = run(tmp_path, "list")
    assert listed.returncode == 0, listed.stderr
    assert listed.stdout.split() == ["vi-a", "2026-12-16T10:00:00.000Z", "Name"]
    assert run(tmp_path, "restore", "--conversation", "vi-c").returncode == 2
    assert run(tmp_path, "restore", "--conversation", "vi-a").returncode == 0
    assert run(tmp_path, "list").stdout == ""
    left = conn.execute("SELECT conversation_id FROM conversation_meta WHERE deleted_at IS NOT NULL").fetchall()
    assert left == [("vi-c",)]
    conn.close()


def test_an_older_ledger_is_refused(tmp_path: Path) -> None:
    seed_ledger(tmp_path)
    assert run(tmp_path, "list").returncode == 2
