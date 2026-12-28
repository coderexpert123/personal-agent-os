#!/usr/bin/env python3
"""WP-C1 (2026-11-30): `task_complete.py --part` publishes one finished item of
a running turn WITHOUT closing it (a task.result_ready event carrying
part {key, rev, text, title?, for_task?}). Drives the REAL script subprocess
over a ledger built from ledger.ts's LEDGER_SCHEMA_SQL. Script path from env
PART_C1_SCRIPT (default: the live script). Spec:
plans/2026-11-30-turn-parts-briefs/SPEC-C.md section 4. Helpers mirror
test_glance_completion.py (no cross-file imports)."""

from __future__ import annotations

import json
import os
import re
import sqlite3
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
LEDGER_TS = PROJECT / "src" / "ledger.ts"
SCRIPT = Path(os.environ.get("PART_C1_SCRIPT") or (PROJECT / "scripts" / "task_complete.py"))

TENANT_ID = "t-42"
ROOT = "vi-aaaaaaaaaaaa"
MEMBER = "vi-bbbbbbbbbbbb"
OTHER = "vi-cccccccccccc"
FOREIGN = "vi-dddddddddddd"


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


def iso_at(minute: int) -> str:
    base = datetime(2026, 11, 30, 12, 0, 0, tzinfo=timezone.utc)
    return datetime.fromtimestamp(
        base.timestamp() + minute * 60, tz=timezone.utc
    ).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def make_ledger(tmp_path: Path) -> Path:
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


def write_vault(pa_home: Path, password: str) -> None:
    """A real encrypted store under the temp PA_HOME (credential_vault's format)."""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    vault = pa_home / "vault"
    vault.mkdir(parents=True)
    key, nonce = AESGCM.generate_key(bit_length=256), os.urandom(12)
    plain = json.dumps({"site": {"password": password}}).encode("utf-8")
    (vault / "vault.key").write_bytes(key)
    (vault / "credentials.enc").write_bytes(b"PAVLT01" + nonce + AESGCM(key).encrypt(nonce, plain, b"PAVLT01"))


def seed_task(db_path: Path, task_id: str, state: str, request_text: str,
              created_at: str, conversation_id: str, tenant_id: str = TENANT_ID) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, ?, -1001234567890, 'Operator', ?)",
            (tenant_id, 42 if tenant_id == TENANT_ID else 99, iso_at(0)),
        )
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, result_summary, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, 'text', NULL, ?, ?, NULL, ?, ?, ?)",
            (task_id, tenant_id, request_text, state, created_at, created_at,
             conversation_id),
        )
    conn.close()


def seed(tmp_path: Path) -> Path:
    db = make_ledger(tmp_path)
    seed_task(db, ROOT, "running", "build the invoices", iso_at(0), ROOT)
    seed_task(db, MEMBER, "running", "also add payments", iso_at(5), ROOT)
    seed_task(db, OTHER, "running", "elsewhere", iso_at(1), OTHER)
    set_dispatch(db, ROOT, "dsp-1")
    return db


def run(tmp_path: Path, *args: str, extra_env: dict | None = None) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items()
           if not (k.startswith("PA_WORKER_") or k.startswith("PA_ROUTING_"))}
    env.update({"PA_HOME": str(tmp_path), "PA_NOTIFY_DISABLED": "1",
                "PA_ATTENTION_LOG": str(tmp_path / "attention.jsonl")})
    for key, value in (extra_env or {}).items():
        if value is None:
            env.pop(key, None)
        else:
            env[key] = value
    return subprocess.run([sys.executable, str(SCRIPT), *args], env=env,
                          capture_output=True, text=True, timeout=60)


def set_dispatch(db: Path, task: str, d: str | None) -> None:
    conn = sqlite3.connect(db)
    with conn:
        conn.execute("UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?", (d, task))
    conn.close()


def set_state(db: Path, task: str, state: str) -> None:
    conn = sqlite3.connect(db)
    with conn:
        conn.execute("UPDATE tasks SET state = ? WHERE task_id = ?", (state, task))
    conn.close()


def part_events(db: Path, task: str = ROOT) -> list[dict]:
    conn = sqlite3.connect(db)
    try:
        rows = conn.execute(
            "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.result_ready'"
            " ORDER BY event_id ASC", (task,)).fetchall()
    finally:
        conn.close()
    return [json.loads(r[0]) for r in rows]


def seed_part_events(db: Path, keys: list[str]) -> None:
    conn = sqlite3.connect(db)
    with conn:
        for i, key in enumerate(keys):
            conn.execute(
                "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
                " VALUES (?, ?, ?, 'task.result_ready', NULL, ?, ?)",
                (TENANT_ID, ROOT, f"seed{i:04d}",
                 json.dumps({"part": {"key": key, "rev": 1, "text": f"text {key} {i}"}}),
                 iso_at(10)))
    conn.close()


def part(tmp: Path, *extra: str, dispatch: str | None = "dsp-1",
         task: str = ROOT, extra_env: dict | None = None) -> subprocess.CompletedProcess:
    env = {"PA_WORKER_DISPATCH_ID": dispatch}
    env.update(extra_env or {})
    return run(tmp, "--task", task, "--part", *extra, extra_env=env)


def out(res: subprocess.CompletedProcess) -> dict:
    return json.loads(res.stdout.strip().splitlines()[-1])


def test_tp1_part_appends_without_closing(tmp_path: Path) -> None:
    db = seed(tmp_path)
    res = part(tmp_path, "plan", "--title", "Plan", "--long", "Plan: invoices first.")
    assert res.returncode == 0, res.stderr + res.stdout
    data = out(res)
    assert set(data) == {"ok", "task_id", "part", "rev", "ref_id", "unchanged"}
    assert data["part"] == "plan" and data["rev"] == 1 and data["unchanged"] is False
    assert isinstance(data["ref_id"], str) and data["ref_id"]
    assert part_events(db) == [{"part": {"key": "plan", "rev": 1,
                                         "text": "Plan: invoices first.", "title": "Plan"}}]
    conn = sqlite3.connect(db)
    state, summary = conn.execute(
        "SELECT state, result_summary FROM tasks WHERE task_id = ?", (ROOT,)).fetchone()
    assert state == "running" and summary is None
    assert conn.execute("SELECT COUNT(*) FROM events WHERE task_id = ? AND kind = 'task.completed'",
                        (ROOT,)).fetchone()[0] == 0
    assert conn.execute("SELECT COUNT(*) FROM conversation_meta WHERE conversation_id = ?",
                        (ROOT,)).fetchone()[0] == 0
    conn.close()
    assert not (tmp_path / "attention.jsonl").exists()


def test_tp2_revision_in_place_and_unchanged_writes_nothing(tmp_path: Path) -> None:
    db = seed(tmp_path)
    f = tmp_path / "plan.md"
    f.write_text("## Plan\n\n- invoices\n- payments\n", encoding="utf-8")
    r1 = part(tmp_path, "plan", "--long-file", str(f))
    assert r1.returncode == 0, r1.stderr + r1.stdout
    assert out(r1)["rev"] == 1
    assert part_events(db)[0]["part"]["text"] == "## Plan\n\n- invoices\n- payments"
    r2 = part(tmp_path, "plan", "--long", "Plan v2.")
    assert r2.returncode == 0 and out(r2)["rev"] == 2
    r3 = part(tmp_path, "plan", "--long", "Plan v2.")
    assert r3.returncode == 0, r3.stderr + r3.stdout
    d3 = out(r3)
    assert d3["unchanged"] is True and d3["ref_id"] is None and d3["rev"] == 2
    assert len(part_events(db)) == 2
    r4 = part(tmp_path, "plan", "--title", "New", "--long", "Plan v2.")
    assert r4.returncode == 0 and out(r4)["rev"] == 3


def test_tp3_for_names_a_message_of_this_conversation(tmp_path: Path) -> None:
    db = seed(tmp_path)
    ok = part(tmp_path, "pay", "--for", MEMBER, "--long", "Payments are done.")
    assert ok.returncode == 0, ok.stderr + ok.stdout
    assert part_events(db)[0]["part"]["for_task"] == MEMBER
    n = len(part_events(db))
    bad = part(tmp_path, "pay2", "--for", OTHER, "--long", "Elsewhere text here.")
    assert bad.returncode == 1
    assert "must name another task in the same conversation" in bad.stdout
    assert len(part_events(db)) == n
    me = part(tmp_path, "pay3", "--for", ROOT, "--long", "Self text here.")
    assert me.returncode == 2
    assert "not the --task itself" in me.stderr


def register(pa_home: Path, dispatch: str, pid: int, started: str) -> None:
    pids = pa_home / "worker-pids"
    pids.mkdir(exist_ok=True)
    (pids / f"{pid}.json").write_text(json.dumps({
        "pid": pid, "spawnedBy": os.getpid(), "worker": "claude", "skill": "pwa-0_1-th1",
        "dispatchId": dispatch, "startedAt": started}), encoding="utf-8")


def test_tp4_ownership_by_dispatch(tmp_path: Path) -> None:
    db = seed(tmp_path)
    register(tmp_path, "dsp-2", os.getppid(), iso_at(0))
    register(tmp_path, "dsp-1", os.getpid(), iso_at(5))
    r = part(tmp_path, "a", "--long", "Alpha text.", dispatch="dsp-2",
             extra_env={"PA_WORKER_RESOURCE": "pwa-0_1-th1"})
    assert r.returncode == 1 and "another helper now has this request" in r.stdout
    r = part(tmp_path, "a", "--long", "Alpha text.", dispatch=None)
    assert r.returncode == 1 and "another helper now has this request" in r.stdout
    assert part_events(db) == []
    set_dispatch(db, ROOT, None)
    r = part(tmp_path, "a", "--long", "Alpha text.", dispatch=None)
    assert r.returncode == 0, r.stderr + r.stdout
    assert len(part_events(db)) == 1


def test_tp5_terminal_task_refused(tmp_path: Path) -> None:
    db = seed(tmp_path)
    for state in ("done", "cancelled"):
        set_state(db, ROOT, state)
        r = part(tmp_path, "a", "--long", "Alpha text.")
        assert r.returncode == 1, state
        assert "no further parts are accepted" in r.stdout
    assert part_events(db) == []


def test_tp6_legality(tmp_path: Path) -> None:
    seed(tmp_path)
    f = tmp_path / "x.txt"
    f.write_text("hello world text", encoding="utf-8")
    cases: list[tuple[list[str], str]] = [
        (["Bad Key", "--long", "Some text."], "short lowercase key"),
        (["plan"], "needs the part text"),
        (["plan", "--long", "a b c", "--long-file", str(f)], "exactly one"),
        (["plan", "--long", "x", "--summary", "x"], "drop --summary"),
        (["plan", "--long", "x", "--short", "x"], "drop --short"),
        (["plan", "--long", "x", "--attach", str(f)], "drop --attach"),
        (["plan", "--long", "x", "--create"], "drop --create"),
        (["plan", "--title", "t" * 201, "--long", "Some text."], "at most 200"),
        (["plan", "--long", "   "], "must not be empty"),
        (["plan", "--long", "a" * 20001], "over 20000"),
    ]
    for argv, fragment in cases:
        r = part(tmp_path, *argv)
        assert r.returncode == 2, (argv[:2], r.stderr, r.stdout)
        assert fragment in r.stderr, (argv[:2], r.stderr)
    r = run(tmp_path, "--task", ROOT, "--for", MEMBER,
            extra_env={"PA_WORKER_DISPATCH_ID": "dsp-1"})
    assert r.returncode == 2 and "--for requires --part" in r.stderr


def test_tp7_text_guards(tmp_path: Path) -> None:
    db = seed(tmp_path)
    r = part(tmp_path, "a", "--long", "<the part>")
    assert r.returncode == 2 and "the part text is a template placeholder" in r.stderr, r.stderr
    one_block = ("The invoices were reconciled against the ledger and every line matched the "
                 "payment record that the bank exported on Monday morning " * 4).strip()
    assert 300 < len(one_block) <= 600
    r = part(tmp_path, "a", "--long", one_block)
    assert r.returncode == 2 and "the part text is one unbroken block" in r.stderr, r.stderr
    para = ("The reconciliation finished for this batch and the totals agree with the ledger "
            "for the whole period under review here. ")
    wall = "\n\n".join([(para * 4).strip()] * 3)
    assert len(wall) >= 1300
    r = part(tmp_path, "a", "--long", wall)
    assert r.returncode == 2 and "the part text is a wall" in r.stderr, r.stderr
    write_vault(tmp_path, "s3cr3t-Vault-777")
    r = part(tmp_path, "a", "--long", "the key is s3cr3t-Vault-777")
    assert r.returncode == 2
    assert "refused: the answer contains a saved password" in r.stdout
    assert part_events(db) == []


def test_tp8_ceilings(tmp_path: Path) -> None:
    db = seed(tmp_path)
    keys = [f"k{i}" for i in range(12)]
    seed_part_events(db, keys)
    r = part(tmp_path, "k12", "--long", "A thirteenth key.")
    assert r.returncode == 1 and "already has 12 parts" in r.stdout
    r = part(tmp_path, "k3", "--long", "New text for k3.")
    assert r.returncode == 0, r.stderr + r.stdout
    assert out(r)["rev"] == 2
    seed_part_events(db, ["k0"] * (40 - 13))
    assert len(part_events(db)) == 40
    r = part(tmp_path, "k3", "--long", "Yet newer text for k3.")
    assert r.returncode == 1 and "reached 40 part revisions" in r.stdout
    r = part(tmp_path, "k3", "--long", "New text for k3.")
    assert r.returncode == 0, r.stderr + r.stdout
    assert out(r)["unchanged"] is True


def test_tp9_member_fence(tmp_path: Path) -> None:
    db = seed(tmp_path)
    seed_task(db, FOREIGN, "running", "other tenant", iso_at(2), FOREIGN, tenant_id="t-99")
    msg = "That isn't available from this account.\n"
    r = part(tmp_path, "a", "--long", "Alpha text.",
             extra_env={"PA_WORKER_TENANT_ROLE": "member", "PA_VOICE_INBOX_TENANT": "t-other"})
    assert r.returncode == 2 and r.stderr == msg, r.stderr
    r = part(tmp_path, "a", "--for", FOREIGN, "--long", "Alpha text.",
             extra_env={"PA_WORKER_TENANT_ROLE": "member", "PA_VOICE_INBOX_TENANT": "t-42"})
    assert r.returncode == 2 and r.stderr == msg, r.stderr


def seed_turn_marker(db: Path, group: str, tasks: list[str]) -> None:
    conn = sqlite3.connect(db)
    with conn:
        for i, tid in enumerate(tasks):
            conn.execute(
                "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
                " VALUES (?, ?, ?, 'task.progress', NULL, ?, ?)",
                (TENANT_ID, tid, f"mark{i:04d}",
                 json.dumps({"turn_group": group, "turn_tasks": tasks}), iso_at(6)))
    conn.close()


def task_row(db: Path, task: str) -> tuple:
    conn = sqlite3.connect(db)
    try:
        return conn.execute("SELECT state, result_summary, result_short FROM tasks WHERE task_id = ?",
                            (task,)).fetchone()
    finally:
        conn.close()


def completed_payload(db: Path, task: str) -> dict:
    conn = sqlite3.connect(db)
    try:
        row = conn.execute("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.completed'"
                           " ORDER BY event_id DESC LIMIT 1", (task,)).fetchone()
    finally:
        conn.close()
    return json.loads(row[0]) if row else {}


ANSWER = "## Payments\n\n**Payments are added after invoices.** They reuse the invoice table.\n\n- one\n- two"


def test_tp10_for_part_closes_the_member_of_the_same_turn(tmp_path: Path) -> None:
    """Stable answer cards (2026-12-18): the part IS the member's answer."""
    db = seed(tmp_path)
    seed_turn_marker(db, "g-1", [ROOT, MEMBER])
    res = part(tmp_path, "payments", "--for", MEMBER, "--long", ANSWER)
    assert res.returncode == 0, res.stdout + res.stderr
    assert out(res)["for_task_closed"] == MEMBER
    state, summary, short = task_row(db, MEMBER)
    assert state == "done"
    assert summary == ANSWER
    assert short == "Payments Payments are added after invoices."
    payload = completed_payload(db, MEMBER)
    assert payload["answered_in"] == ROOT
    assert payload["answered_by_part"] == "payments"
    assert payload["turn_group"] == "g-1"
    assert task_row(db, ROOT)[0] == "running", "the turn itself stays open"


def test_tp11_republish_revises_the_closed_member_in_place(tmp_path: Path) -> None:
    db = seed(tmp_path)
    seed_turn_marker(db, "g-1", [ROOT, MEMBER])
    assert part(tmp_path, "payments", "--for", MEMBER, "--long", ANSWER).returncode == 0
    fuller = ANSWER + "\n\nAlso refunds."
    res = part(tmp_path, "payments", "--for", MEMBER, "--long", fuller)
    assert res.returncode == 0, res.stdout + res.stderr
    assert out(res)["for_task_revised"] == MEMBER
    assert task_row(db, MEMBER)[1] == fuller
    conn = sqlite3.connect(db)
    try:
        n = conn.execute("SELECT COUNT(*) FROM events WHERE task_id = ? AND kind = 'task.completed'",
                         (MEMBER,)).fetchone()[0]
    finally:
        conn.close()
    assert n == 1, "revised in place, never a second completion"


def test_tp11b_republish_reaches_the_closed_member_after_the_turn_restarts(tmp_path: Path) -> None:
    """2026-12-18 (vi-f4dfa12b8f79): a turn dispatched again gets a fresh marker
    that lists only the messages still open; the fuller part must still reach
    the message it answered."""
    db = seed(tmp_path)
    seed_turn_marker(db, "g-1", [ROOT, MEMBER])
    assert part(tmp_path, "payments", "--for", MEMBER, "--long", ANSWER).returncode == 0
    conn = sqlite3.connect(db)
    with conn:
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
            " VALUES (?, ?, 'mark-g2', 'task.progress', NULL, ?, ?)",
            (TENANT_ID, ROOT, json.dumps({"turn_group": "g-2", "turn_tasks": [ROOT]}), iso_at(9)))
    conn.close()
    fuller = ANSWER + "\n\nAlso refunds."
    res = part(tmp_path, "payments", "--for", MEMBER, "--long", fuller)
    assert res.returncode == 0, res.stdout + res.stderr
    assert out(res)["for_task_revised"] == MEMBER
    state, summary, _short = task_row(db, MEMBER)
    assert (state, summary) == ("done", fuller)
    again = part(tmp_path, "payments", "--for", MEMBER, "--long", fuller)
    assert again.returncode == 0, again.stdout + again.stderr
    assert out(again)["unchanged"] is True
    assert "for_task_revised" not in out(again), "the same text revises nothing"


def test_tp11d_the_turns_close_repairs_a_revision_that_never_reached_its_message(tmp_path: Path) -> None:
    """A part revised while the old marker check still blocked it (or by any
    path that skipped the member) reaches its message when the turn closes."""
    db = seed(tmp_path)
    seed_turn_marker(db, "g-1", [ROOT, MEMBER])
    assert part(tmp_path, "payments", "--for", MEMBER, "--long", ANSWER).returncode == 0
    fuller = ANSWER + "\n\nAlso refunds."
    conn = sqlite3.connect(db)
    with conn:
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
            " VALUES (?, ?, 'rev2', 'task.result_ready', NULL, ?, ?)",
            (TENANT_ID, ROOT, json.dumps({"part": {"key": "payments", "rev": 2, "text": fuller,
                                                   "for_task": MEMBER}}), iso_at(12)))
    conn.close()
    assert task_row(db, MEMBER)[1] == ANSWER
    res = run(tmp_path, "--task", ROOT, "--short", "Invoices and payments are both built.",
              "--summary", "## Invoices\n\n**Both are built.** Invoices came first, then payments.\n\n- invoices\n- payments",
              extra_env={"PA_WORKER_DISPATCH_ID": "dsp-1"})
    assert res.returncode == 0, res.stdout + res.stderr
    assert task_row(db, ROOT)[0] == "done"
    state, summary, _short = task_row(db, MEMBER)
    assert (state, summary) == ("done", fuller)
    assert completed_payload(db, MEMBER)["answered_by_part"] == "payments", "still its one completion"


def test_tp11c_another_tasks_part_never_revises_the_member(tmp_path: Path) -> None:
    """A done message is revised only by the task and key that answered it."""
    db = seed(tmp_path)
    seed_turn_marker(db, "g-1", [ROOT, MEMBER])
    assert part(tmp_path, "payments", "--for", MEMBER, "--long", ANSWER).returncode == 0
    res = part(tmp_path, "refunds", "--for", MEMBER, "--long", ANSWER + "\n\nA different part.")
    assert res.returncode == 0, res.stdout + res.stderr
    assert "for_task_revised" not in out(res)
    assert task_row(db, MEMBER)[1] == ANSWER


def test_tp12_member_outside_the_turn_group_stays_open(tmp_path: Path) -> None:
    db = seed(tmp_path)
    seed_turn_marker(db, "g-1", [ROOT])
    res = part(tmp_path, "payments", "--for", MEMBER, "--long", ANSWER)
    assert res.returncode == 0, res.stdout + res.stderr
    assert "for_task_closed" not in out(res)
    assert task_row(db, MEMBER)[0] == "running"


def test_tp13_member_waiting_for_the_operator_is_not_closed(tmp_path: Path) -> None:
    db = seed(tmp_path)
    seed_turn_marker(db, "g-1", [ROOT, MEMBER])
    set_state(db, MEMBER, "awaiting_input")
    res = part(tmp_path, "payments", "--for", MEMBER, "--long", ANSWER)
    assert res.returncode == 0, res.stdout + res.stderr
    assert task_row(db, MEMBER)[0] == "awaiting_input"


def test_tp4b_a_dead_holder_no_longer_blocks_a_part(tmp_path: Path) -> None:
    db = seed(tmp_path)
    gone = subprocess.Popen([sys.executable, "-c", "pass"])
    gone.wait(timeout=30)
    register(tmp_path, "dsp-1", gone.pid, iso_at(5))
    r = part(tmp_path, "a", "--long", "Alpha text.", dispatch="dsp-2")
    assert r.returncode == 0, r.stderr + r.stdout
    assert len(part_events(db)) == 1
