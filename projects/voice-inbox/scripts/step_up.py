#!/usr/bin/env python3
"""In-turn step up for voice-inbox tasks (operator, 2026-12-18).

Invoked BY the worker that owns the task when it judges, while working, that
the turn needs a stronger model or more thinking than it has:

    python "<repo>/projects/voice-inbox/scripts/step_up.py" --task vi-x \\
        --reason "the proof needs a careful check across three files" \\
        [--notes "read the spec and found the two call sites; the fix is left"]

The run does not decide the hand-up itself (operator, 2026-12-18,
vi-a0f71b3162bc): it leaves its request and exits, and the routing brain
decides whether the same setting carries on or a stronger one takes over. It
leaves one request file, ``PA_HOME/voice-inbox/step-up/<task_id>.json``,
and posts a plain progress line. The worker then ENDS its turn without
task_complete.py. When its run settles with the task still open, the app takes
the request (src/step-up.ts) and queues the hand-up as the next turn of the
same task (pa close-resume.ts armStepUp, at most two per task); that turn asks
the routing brain afresh (run-level.ts ``askedUp``): it first judges whether the
work needs more than the setting that asked; if not, the same setting carries
on with the notes, else it picks a stronger model or more thinking. An operator-picked model
stays; only its thinking level can rise. Already at the top, the same setting
runs again with the notes. The script never opens the ledger and never chats.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from typing import NoReturn

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _member_tenant_guard  # noqa: E402  (member-tenant fence, C32)

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
TASK_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
REASON_MAX = 400
NOTES_MAX = 2500

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError, OSError):
        pass


def pa_home() -> str:
    """PA_HOME from env or ~/.pa (same resolution as the other pa python helpers)."""
    return os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")


def fail(message: str, code: int = 1) -> NoReturn:
    print(json.dumps({"ok": False, "error": message}))
    raise SystemExit(code)


def clip(text: str, limit: int) -> str:
    text = text.strip()
    return text if len(text) <= limit else text[: limit - 1] + "\u2026"


def write_request(task_id: str, payload: dict) -> str:
    folder = os.path.join(pa_home(), "voice-inbox", "step-up")
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, f"{task_id}.json")
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=folder)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False)
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return path


def post_progress(task_id: str, reason: str) -> bool:
    step = f"This needs a stronger model or more thinking: {reason} Handing it up as soon as this run stops."
    proc = subprocess.run(
        [sys.executable, os.path.join(SCRIPT_DIR, "task_telemetry.py"), "--event", "task.progress",
         "--task", task_id, "--step", step],
        capture_output=True, encoding="utf-8", errors="replace")
    return proc.returncode == 0


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        description="Hand this turn to a stronger model or more thinking: leave the request, "
                    "then end your turn without task_complete.py")
    parser.add_argument("--task", required=True, help="task id (vi-...)")
    parser.add_argument("--reason", required=True,
                        help=f"why this turn needs more, one plain line (1..{REASON_MAX} chars)")
    parser.add_argument("--notes", help="what this run did and what is left (the next run reads it)")
    parser.add_argument("--notes-file", help="file holding the notes, instead of --notes")
    args = parser.parse_args(argv)

    if not TASK_ID_RE.match(args.task):
        fail("--task must be a task id such as vi-0123abcd")
    _member_tenant_guard.guard_task(args.task)
    reason = " ".join(args.reason.split())
    if not reason:
        fail("--reason is empty: say in one plain line why this turn needs more")
    if args.notes is not None and args.notes_file is not None:
        fail("pass --notes or --notes-file, not both")
    notes = args.notes
    if args.notes_file is not None:
        try:
            with open(args.notes_file, encoding="utf-8") as handle:
                notes = handle.read()
        except OSError as err:
            fail(f"cannot read --notes-file: {err}")

    model = os.environ.get("PA_WORKER_MODEL", "").strip()
    effort = os.environ.get("PA_WORKER_EFFORT", "").strip()
    ran_on = f"{model} at {effort}" if model and effort else model
    payload = {
        "task_id": args.task,
        "reason": clip(reason, REASON_MAX),
        "at": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    }
    if notes and notes.strip():
        payload["notes"] = clip(notes, NOTES_MAX)
    if ran_on:
        payload["from"] = ran_on
    path = write_request(args.task, payload)
    posted = post_progress(args.task, payload["reason"])
    print(json.dumps({
        "ok": True,
        "task_id": args.task,
        "request": path,
        "progress_posted": posted,
        "next": "End your turn now, without task_complete.py and without waiting for anything. "
                "The same task continues at once on a stronger model or more thinking, with your notes.",
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
