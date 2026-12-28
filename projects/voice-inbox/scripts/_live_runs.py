"""Which helper run is working on a voice-inbox request right now.

ONE source for that question, over pa's worker registry (<PA_HOME>/worker-pids,
written by pa/src/worker-pids.ts). Two rules use it: `keeps_hold` (may a step
posted by another run take the request's row over) and `held_by_other_live_run`
(may this run close or answer the request). Anything unreadable or unknown lets
the caller through: a stale id must never strand a request.
"""

from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone

# A lane resource names its topic: pwa-0_1-th2, or a member's pwa-0_1.t-9-th2.
_LANE_TOPIC_RE = re.compile(r"^pwa-(-?\d+_\d+)(?:\.t-\d+)?-th\d+$")


def pa_home() -> str:
    return os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")


def _parse_time(raw: object) -> datetime | None:
    """ISO-8601 to aware UTC; None for anything else (never raises)."""
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
        if parsed.tzinfo is None:
            return parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    except (ValueError, TypeError, OverflowError):
        return None


def pid_alive(pid: object) -> bool:
    """True when `pid` names a running process — twin of the TS isProcessAlive
    (`process.kill(pid, 0)`, EPERM counting as alive). Windows has no signal 0
    (os.kill there TERMINATES the process), so the Win32 handle query stands in;
    a pid we may not open reads as alive, exactly as EPERM does."""
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        if os.name == "nt":
            import ctypes
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            STILL_ACTIVE = 259
            ERROR_INVALID_PARAMETER = 87
            kernel32 = ctypes.windll.kernel32
            kernel32.OpenProcess.restype = ctypes.c_void_p
            kernel32.OpenProcess.argtypes = (ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong)
            kernel32.GetExitCodeProcess.argtypes = (ctypes.c_void_p,
                                                    ctypes.POINTER(ctypes.c_ulong))
            kernel32.CloseHandle.argtypes = (ctypes.c_void_p,)
            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                # No such pid is the only "definitely dead" answer; any other
                # failure (access denied, protected process) means it exists.
                return kernel32.GetLastError() != ERROR_INVALID_PARAMETER
            try:
                code = ctypes.c_ulong()
                if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                    return True
                return code.value == STILL_ACTIVE
            finally:
                kernel32.CloseHandle(handle)
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def registry_entries() -> list[dict]:
    """Every readable registry row; a broken one is skipped."""
    pids_dir = os.path.join(pa_home(), "worker-pids")
    try:
        names = os.listdir(pids_dir)
    except OSError:
        return []
    entries: list[dict] = []
    for name in names:
        if not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(pids_dir, name), "r", encoding="utf-8") as fh:
                entry = json.load(fh)
        except (OSError, ValueError, OverflowError, RecursionError):
            continue
        if isinstance(entry, dict):
            entries.append(entry)
    return entries


def live_entry(entries: list[dict], dispatch_id: str) -> dict | None:
    """The row of this dispatch whose process runs, or None."""
    for entry in entries:
        try:
            if entry.get("dispatchId") == dispatch_id and pid_alive(entry.get("pid")):
                return entry
        except (OverflowError, ValueError):
            continue
    return None


def _rivals(conn, task_id: str) -> tuple[str, str, dict, dict, object, object] | None:
    """(caller id, routed_to, holder row, caller row, caller lane, holder lane)
    when another run that is still alive holds the request, else None."""
    row = conn.execute("SELECT worker_dispatch_id, routed_to FROM tasks WHERE task_id = ?",
                       (task_id,)).fetchone()
    holder = ((row[0] if row is not None else None) or "").strip()
    caller = (os.environ.get("PA_WORKER_DISPATCH_ID") or "").strip()
    if not holder or holder == caller:
        return None
    entries = registry_entries()
    holder_entry = live_entry(entries, holder)
    if holder_entry is None:
        return None
    caller_entry = next((e for e in entries if caller and e.get("dispatchId") == caller), {})
    lane = (os.environ.get("PA_WORKER_RESOURCE") or "").strip() or caller_entry.get("skill")
    return (caller, (row[1] or "").strip(), holder_entry, caller_entry, lane,
            holder_entry.get("skill"))


def _lanes_known(*lanes: object) -> bool:
    # pa registers a run without a resource as "unknown", which proves no lane.
    return all(isinstance(name, str) and name not in ("", "unknown") for name in lanes)


def _holder_started_later(holder_entry: dict, caller: str, caller_entry: dict) -> bool:
    """Both start times known and the holder's is the later one. A caller with no
    registry row (pa removes it when it stops a run) says when it started in
    PA_WORKER_STARTED_AT."""
    raw = caller_entry.get("startedAt")
    if not caller_entry and caller:
        raw = os.environ.get("PA_WORKER_STARTED_AT")
    holder_started = _parse_time(holder_entry.get("startedAt"))
    caller_started = _parse_time(raw)
    return (holder_started is not None and caller_started is not None
            and holder_started > caller_started)


def _topic(lane: object) -> str | None:
    match = _LANE_TOPIC_RE.match(lane) if isinstance(lane, str) else None
    return match.group(1) if match else None


def keeps_hold(conn, task_id: str) -> bool:
    """True = the run holding the request keeps it, and the caller only posts.

    Any step stamps the row, so without this a replaced run, or a batch run
    posting on another helper's message, became the holder and could close it."""
    rivals = _rivals(conn, task_id)
    if rivals is None:
        return False
    caller, routed_to, holder_entry, caller_entry, lane, holder_lane = rivals
    if not caller:
        return True
    if not _lanes_known(lane, holder_lane) or lane == holder_lane:
        return _holder_started_later(holder_entry, caller, caller_entry)
    # Two lanes: the request moved only when the caller is on its topic and the holder is not.
    return not (routed_to and _topic(lane) == routed_to and _topic(holder_lane) != routed_to)


def held_by_other_live_run(conn, task_id: str, final_close: bool = False) -> bool:
    """True when another run that is still alive holds the request.

    Within one lane (registry `skill`) the holder must also have started after
    the caller: an earlier one is the run the caller replaced. A live run on
    another lane holds a batched message, but never the caller's own request
    (`final_close`): after a move to another topic both runs may live, and either
    answer is good. A missing or "unknown" lane is not another lane, nor proof of
    the same one. A caller without a dispatch id is never refused for its own
    request."""
    rivals = _rivals(conn, task_id)
    if rivals is None:
        return False
    caller, _routed_to, holder_entry, caller_entry, lane, holder_lane = rivals
    if not caller:
        return True
    lanes_known = _lanes_known(lane, holder_lane)
    if final_close and not (lanes_known and lane == holder_lane):
        return False
    if lanes_known and lane != holder_lane:
        return True
    return _holder_started_later(holder_entry, caller, caller_entry)
