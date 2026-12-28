#!/usr/bin/env python3
"""A close never takes a request that another live run is working on (AI-615, PA-10).

Two incidents. A batched close swept up a message whose own helper was still
running, because any fresh progress step counted as coverage. And a timed-out
helper that outlived its replacement could still write the final answer over it.

The real scripts run as subprocesses over the real ledger schema: the turn marker
comes from `task_steer.py turn`, the row's dispatch stamp and the progress step
from `task_telemetry.py progress`, and "alive" is a real child process.
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

import test_task_complete_turn_group as tg
import test_worker_scripts as tws

CALLER = tg.CALLER
MEMBER = tg.MEMBER
CALLER_RUN = "dsp-caller"
OTHER_RUN = "dsp-other"
HELD = "another helper"
LANE = "pwa-0_1-th2"
OTHER_LANE = "pwa-0_1-th3"
EARLY = "2026-10-21T09:00:00.000Z"
LATE = "2026-10-21T09:20:00.000Z"
WORKER_PIDS_JS = Path(__file__).resolve().parents[3] / "pa" / "dist" / "src" / "worker-pids.js"


@pytest.fixture
def live_process():
    """A real running process standing in for a helper; `.stop()` ends and reaps it."""
    proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(300)"])

    def stop():
        proc.kill()
        proc.wait(timeout=30)

    proc.stop = stop
    yield proc
    stop()


def _env(dispatch, lane=LANE):
    return {"PA_WORKER_DISPATCH_ID": dispatch,
            "PA_WORKER_RESOURCE": lane if dispatch else None}


def _register(pa_home, dispatch, pid, lane=OTHER_LANE, started=EARLY):
    pids = Path(pa_home) / "worker-pids"
    pids.mkdir(exist_ok=True)
    (pids / f"{pid}.json").write_text(json.dumps({
        "pid": pid, "spawnedBy": os.getpid(), "worker": "claude",
        "skill": lane, "dispatchId": dispatch, "startedAt": started}), encoding="utf-8")


def _register_pair(pa_home, live_process, *, older, newer):
    """Two live runs of one lane; OTHER_RUN is the process a test can stop."""
    pids = {OTHER_RUN: live_process.pid, CALLER_RUN: os.getpid()}
    _register(pa_home, older, pids[older], LANE, EARLY)
    _register(pa_home, newer, pids[newer], LANE, LATE)


def _work_step(pa_home, task_id, dispatch, step="Reading the Q2 report", lane=LANE):
    """The run's own progress call: writes the step AND stamps the row with the run."""
    proc = tws.run_script("task_telemetry.py", "progress", "--task", task_id,
                          "--step", step, pa_home=pa_home, extra_env=_env(dispatch, lane))
    assert proc.returncode == 0, proc.stdout + proc.stderr


def _holder(db_path, task_id):
    return tws.fetch_one(db_path, "SELECT worker_dispatch_id FROM tasks WHERE task_id = ?",
                         (task_id,))["worker_dispatch_id"]


def _close(pa_home, task_id, *extra, dispatch=CALLER_RUN, lane=LANE):
    return tws.run_script("task_complete.py", "--task", task_id, "--summary", tg.ANSWER,
                          "--short", tg.SHORT, *extra, pa_home=pa_home, extra_env=_env(dispatch, lane))


def _batch(tmp_path, monkeypatch, member_run=OTHER_RUN, member_lane=OTHER_LANE):
    db_path = tg._seed_turn_case(tmp_path, monkeypatch)
    assert tg._mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    _work_step(tmp_path, CALLER, CALLER_RUN)
    _work_step(tmp_path, MEMBER, member_run, lane=member_lane)
    return db_path


def _snapshot(db_path):
    return (tws.fetch_all(db_path, "SELECT * FROM tasks ORDER BY task_id"),
            tws.fetch_all(db_path, "SELECT * FROM events ORDER BY event_id"))


def _member_untouched(db_path):
    row = tws.fetch_one(db_path, "SELECT state, result_summary, result_short,"
                                 " worker_dispatch_id FROM tasks WHERE task_id = ?", (MEMBER,))
    assert row == {"state": "running", "result_summary": None, "result_short": None,
                   "worker_dispatch_id": OTHER_RUN}
    assert tg._events(db_path, MEMBER, "task.completed") == []


# --- the batched close ---------------------------------------------------------

def test_member_of_another_live_run_stays_running(tmp_path, monkeypatch, live_process):
    db_path = _batch(tmp_path, monkeypatch)
    _register(tmp_path, OTHER_RUN, live_process.pid)
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"
    _member_untouched(db_path)
    assert tws.out_json(proc)["turn_uncovered"] == [MEMBER]
    assert MEMBER in proc.stderr and HELD in proc.stderr
    assert tg._newest_payload(db_path, CALLER, "task.completed")["turn_uncovered"] == [MEMBER]


def test_member_whose_run_ended_is_covered(tmp_path, monkeypatch, live_process):
    db_path = _batch(tmp_path, monkeypatch)
    _register(tmp_path, OTHER_RUN, live_process.pid)
    live_process.stop()  # the registry row stays behind, as after a crash
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, MEMBER) == "done"
    assert tg._newest_payload(db_path, MEMBER, "task.completed")["answered_in"] == CALLER


def test_member_of_the_callers_own_run_is_covered(tmp_path, monkeypatch, live_process):
    db_path = _batch(tmp_path, monkeypatch, member_run=CALLER_RUN, member_lane=LANE)
    _register(tmp_path, CALLER_RUN, live_process.pid, LANE)
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, MEMBER) == "done"


def test_member_stamped_late_by_the_callers_replaced_run_is_covered(tmp_path, monkeypatch, live_process):
    db_path = _batch(tmp_path, monkeypatch, member_run=CALLER_RUN, member_lane=LANE)
    _work_step(tmp_path, MEMBER, OTHER_RUN, step="Still reading")  # before pa listed either run
    assert _holder(db_path, MEMBER) == OTHER_RUN
    _register_pair(tmp_path, live_process, older=OTHER_RUN, newer=CALLER_RUN)
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, MEMBER) == "done"
    assert tg._newest_payload(db_path, MEMBER, "task.completed")["answered_in"] == CALLER


def test_an_older_run_on_another_lane_still_holds_its_member(tmp_path, monkeypatch, live_process):
    """Start order only says who replaced whom within one lane."""
    db_path = _batch(tmp_path, monkeypatch)
    _register(tmp_path, OTHER_RUN, live_process.pid, OTHER_LANE, EARLY)
    _register(tmp_path, CALLER_RUN, os.getpid(), LANE, LATE)
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"
    _member_untouched(db_path)


@pytest.mark.parametrize("holder_started, member_state", [(EARLY, "done"), (LATE, "running")])
def test_start_order_decides_for_a_member_whose_holders_lane_is_unknown(
        tmp_path, monkeypatch, live_process, holder_started, member_state):
    """pa registers a run without a resource as "unknown": that is not another lane."""
    db_path = _batch(tmp_path, monkeypatch)
    _register(tmp_path, OTHER_RUN, live_process.pid, "unknown", holder_started)
    _register(tmp_path, CALLER_RUN, os.getpid(), LANE, "2026-10-21T09:10:00.000Z")
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"
    assert tg._state(db_path, MEMBER) == member_state


def test_naming_a_held_member_is_refused_and_covers_all_skips_it(tmp_path, monkeypatch, live_process):
    db_path = _batch(tmp_path, monkeypatch)
    _register(tmp_path, OTHER_RUN, live_process.pid)
    before = _snapshot(db_path)
    error = tws.expect_fail(_close(tmp_path, CALLER, "--covers", MEMBER), HELD)["error"]
    assert MEMBER in error
    assert _snapshot(db_path) == before
    proc = _close(tmp_path, CALLER, "--covers-all")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"
    _member_untouched(db_path)


def test_failed_member_of_another_live_run_is_not_closed(tmp_path, monkeypatch, live_process):
    db_path = _batch(tmp_path, monkeypatch)
    _register(tmp_path, OTHER_RUN, live_process.pid)
    tg._fail_member(db_path)
    proc = _close(tmp_path, CALLER, "--covers-all")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, MEMBER) == "failed"
    assert tws.out_json(proc)["turn_uncovered"] == [MEMBER]


def test_repair_leaves_a_member_of_another_live_run(tmp_path, monkeypatch, live_process):
    db_path = _batch(tmp_path, monkeypatch)
    assert _close(tmp_path, CALLER, "--uncovered", MEMBER).returncode == 0
    conn = sqlite3.connect(db_path)
    with conn:  # the row shape the retired after-the-fact fail left behind
        conn.execute("UPDATE tasks SET state = 'failed' WHERE task_id = ?", (MEMBER,))
        conn.execute("INSERT INTO events (tenant_id, task_id, ref_id, kind, payload_json, ts)"
                     " SELECT tenant_id, task_id, 'rf-legacy', 'task.failed', ?, updated_at"
                     " FROM tasks WHERE task_id = ?",
                     (json.dumps({"uncovered": True, "turn_group": tg.TURN_ID}), MEMBER))
    conn.close()
    _register(tmp_path, OTHER_RUN, live_process.pid)
    repair = ("--task", CALLER, "--repair-covers", MEMBER, "--reason", "the reply answered it")
    tws.expect_fail(tws.run_script("task_complete.py", *repair, pa_home=tmp_path), HELD)
    assert tg._state(db_path, MEMBER) == "failed"
    live_process.stop()
    proc = tws.run_script("task_complete.py", *repair, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, MEMBER) == "done"


def test_a_part_for_a_held_member_does_not_close_it(tmp_path, monkeypatch, live_process):
    db_path = _batch(tmp_path, monkeypatch)
    _register(tmp_path, OTHER_RUN, live_process.pid)
    proc = tws.run_script("task_complete.py", "--task", CALLER, "--part", "q2", "--for", MEMBER,
                          "--long", "Q2 was lower than Q3.", pa_home=tmp_path,
                          extra_env=_env(CALLER_RUN))
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "for_task_closed" not in tws.out_json(proc) and HELD in proc.stderr
    _member_untouched(db_path)
    # the turn's own close replays its parts: that path must not close it either
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    _member_untouched(db_path)


def test_a_boolean_pid_is_not_a_live_run(tmp_path, monkeypatch):
    """True is an int to python and would read as process 1, which never ends."""
    db_path = _batch(tmp_path, monkeypatch)
    _register(tmp_path, OTHER_RUN, True)
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, MEMBER) == "done"


# --- the final close -----------------------------------------------------------

def test_superseded_run_cannot_close_until_the_holder_is_gone(tmp_path, monkeypatch, live_process):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _work_step(tmp_path, CALLER, CALLER_RUN)
    _work_step(tmp_path, CALLER, OTHER_RUN)  # the replacement took the request over
    _register_pair(tmp_path, live_process, older=CALLER_RUN, newer=OTHER_RUN)
    before = _snapshot(db_path)
    error = tws.expect_fail(_close(tmp_path, CALLER), HELD)["error"]
    assert "stop without answering" in error
    assert _snapshot(db_path) == before
    live_process.stop()
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"


def test_a_late_step_of_the_replaced_run_does_not_lock_out_its_replacement(
        tmp_path, monkeypatch, live_process):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _work_step(tmp_path, CALLER, OTHER_RUN)
    _work_step(tmp_path, CALLER, CALLER_RUN)  # the replacement took the request over
    _work_step(tmp_path, CALLER, OTHER_RUN, step="Still reading")
    assert _holder(db_path, CALLER) == OTHER_RUN
    _register_pair(tmp_path, live_process, older=OTHER_RUN, newer=CALLER_RUN)
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    row = tws.fetch_one(db_path, "SELECT state, result_summary FROM tasks WHERE task_id = ?",
                        (CALLER,))
    assert row == {"state": "done", "result_summary": tg.ANSWER}


@pytest.mark.parametrize("caller_started, holder_started", [
    (None, LATE), ("not a time", LATE), (EARLY, "not a time"), (EARLY, None), (LATE, LATE),
    (EARLY, "0001-01-01T00:00:00+14:00")])
def test_an_unknown_start_time_in_one_lane_never_blocks_the_answer(
        tmp_path, monkeypatch, live_process, caller_started, holder_started):
    """caller_started None = the caller has no registry row at all."""
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _work_step(tmp_path, CALLER, OTHER_RUN)
    _register(tmp_path, OTHER_RUN, live_process.pid, LANE, holder_started)
    if caller_started is not None:
        _register(tmp_path, CALLER_RUN, os.getpid(), LANE, caller_started)
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"


@pytest.mark.parametrize("caller_lane, holder_lane", [
    (LANE, None), (LANE, 7), (LANE, "unknown"), (None, LANE), ("unknown", LANE), ("unknown", "unknown")])
def test_an_unknown_lane_never_blocks_the_answer(
        tmp_path, monkeypatch, live_process, caller_lane, holder_lane):
    """Even a later-started holder: without two known lanes nothing says it replaced the caller.
    caller_lane None = no PA_WORKER_RESOURCE, and a registry row without a lane."""
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _work_step(tmp_path, CALLER, OTHER_RUN)
    _register(tmp_path, OTHER_RUN, live_process.pid, holder_lane, LATE)
    _register(tmp_path, CALLER_RUN, os.getpid(), caller_lane, EARLY)
    proc = _close(tmp_path, CALLER, lane=caller_lane)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"


@pytest.mark.parametrize("closer", [CALLER_RUN, OTHER_RUN])
def test_either_run_of_a_moved_request_can_answer(tmp_path, monkeypatch, live_process, closer):
    """Moving a request to another topic starts a new run on a new lane, and the old
    run may live on: whichever finishes first has a real answer."""
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    lanes = {OTHER_RUN: "pwa-0_1-th2", CALLER_RUN: "pwa-0_9-th3"}  # moved from 0_1 to 0_9
    other = OTHER_RUN if closer == CALLER_RUN else CALLER_RUN
    _work_step(tmp_path, CALLER, closer, lane=lanes[closer])
    _work_step(tmp_path, CALLER, other, lane=lanes[other])  # the other run stamped last
    _register(tmp_path, OTHER_RUN, live_process.pid, lanes[OTHER_RUN], EARLY)
    _register(tmp_path, CALLER_RUN, os.getpid(), lanes[CALLER_RUN], LATE)
    assert _holder(db_path, CALLER) == other
    proc = _close(tmp_path, CALLER, dispatch=closer, lane=lanes[closer])
    assert proc.returncode == 0, proc.stdout + proc.stderr
    row = tws.fetch_one(db_path, "SELECT state, result_summary FROM tasks WHERE task_id = ?",
                        (CALLER,))
    assert row == {"state": "done", "result_summary": tg.ANSWER}


def test_a_broken_row_beside_the_holders_does_not_break_the_check(tmp_path, monkeypatch, live_process):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _work_step(tmp_path, CALLER, OTHER_RUN)
    _register_pair(tmp_path, live_process, older=CALLER_RUN, newer=OTHER_RUN)
    (tmp_path / "worker-pids" / "1.json").write_text("[" * 200_000, encoding="utf-8")
    (tmp_path / "worker-pids" / "2.json").write_bytes(b"\xff\xfe")
    (tmp_path / "worker-pids" / "3.json").mkdir()
    tws.expect_fail(_close(tmp_path, CALLER), HELD)
    live_process.stop()
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, (proc.stdout + proc.stderr)[-2000:]
    assert tg._state(db_path, CALLER) == "done"


@pytest.mark.parametrize("dispatch", [None, OTHER_RUN])
def test_the_operator_and_the_holder_itself_can_close(tmp_path, monkeypatch, live_process, dispatch):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _work_step(tmp_path, CALLER, OTHER_RUN)
    _register(tmp_path, OTHER_RUN, live_process.pid)
    proc = _close(tmp_path, CALLER, dispatch=dispatch)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"


@pytest.mark.parametrize("content", [
    "{not json", "[]", '{"dispatchId": "dsp-other"}', '{"dispatchId": "dsp-other", "pid": "12"}',
    '{"dispatchId": "dsp-other", "pid": 99999999999999999999999}'])
def test_an_unreadable_registry_never_strands_a_request(tmp_path, monkeypatch, content):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _work_step(tmp_path, CALLER, OTHER_RUN)
    (tmp_path / "worker-pids").mkdir()
    (tmp_path / "worker-pids" / "1.json").write_text(content, encoding="utf-8")
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"


def test_salvaged_answer_is_replaced_only_by_the_holder(tmp_path, monkeypatch, live_process):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _work_step(tmp_path, CALLER, OTHER_RUN)
    _register_pair(tmp_path, live_process, older=CALLER_RUN, newer=OTHER_RUN)
    assert _close(tmp_path, CALLER, dispatch=None).returncode == 0
    before = _snapshot(db_path)
    tws.expect_fail(_close(tmp_path, CALLER, "--replace-routing-receipt"), HELD)
    assert _snapshot(db_path) == before
    proc = _close(tmp_path, CALLER, "--replace-routing-receipt", dispatch=OTHER_RUN)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_routing_receipt_is_replaced_while_the_routing_run_is_alive(tmp_path, monkeypatch, live_process):
    """The row still names the routing run, whose receipt is the wrong answer
    being corrected: that run is no holder to protect."""
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _work_step(tmp_path, CALLER, OTHER_RUN)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("INSERT INTO events (tenant_id, task_id, ref_id, kind, payload_json, ts)"
                     " SELECT tenant_id, task_id, 'rf-routed', 'task.routed', ?, updated_at"
                     " FROM tasks WHERE task_id = ?",
                     (json.dumps({"routed_by_dispatch": OTHER_RUN}), CALLER))
    conn.close()
    _register(tmp_path, OTHER_RUN, live_process.pid)
    assert _close(tmp_path, CALLER, dispatch=OTHER_RUN).returncode == 0
    proc = _close(tmp_path, CALLER, "--replace-routing-receipt")
    assert proc.returncode == 0, proc.stdout + proc.stderr


@pytest.mark.skipif(shutil.which("node") is None or not WORKER_PIDS_JS.exists(),
                    reason="needs node and a built pa")
def test_the_row_pa_itself_registers_is_understood(tmp_path, monkeypatch, live_process):
    db_path = _batch(tmp_path, monkeypatch)
    entry = {"pid": live_process.pid, "spawnedBy": os.getpid(), "worker": "claude",
             "skill": OTHER_LANE, "dispatchId": OTHER_RUN, "startedAt": EARLY}
    subprocess.run(["node", "-e", "require(process.argv[1]).addWorkerPidSync(JSON.parse(process.argv[2]))",
                    str(WORKER_PIDS_JS), json.dumps(entry)],
                   env={**os.environ, "PA_HOME": str(tmp_path)}, check=True, timeout=60)
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    _member_untouched(db_path)


# --- who holds a request after a late, batch or moved run posts (PA-58) ---------

def test_a_replaced_run_posting_late_does_not_take_the_hold(tmp_path, monkeypatch, live_process):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _register_pair(tmp_path, live_process, older=OTHER_RUN, newer=CALLER_RUN)
    _work_step(tmp_path, CALLER, CALLER_RUN)
    _work_step(tmp_path, CALLER, OTHER_RUN, step="Still reading")
    assert _holder(db_path, CALLER) == CALLER_RUN
    tws.expect_fail(_close(tmp_path, CALLER, dispatch=OTHER_RUN), HELD)
    failed = tws.run_script("task_telemetry.py", "--event", "task.failed", "--task", CALLER,
                            "--reason", "gave up", pa_home=tmp_path, extra_env=_env(OTHER_RUN))
    assert failed.returncode != 0 and HELD in failed.stdout + failed.stderr
    assert tg._state(db_path, CALLER) == "running"


def test_a_batch_run_posting_on_another_helpers_message_leaves_it_open(
        tmp_path, monkeypatch, live_process):
    db_path = _batch(tmp_path, monkeypatch, member_run=OTHER_RUN)
    _register(tmp_path, OTHER_RUN, live_process.pid)
    _register(tmp_path, CALLER_RUN, os.getpid(), LANE, LATE)
    _work_step(tmp_path, MEMBER, CALLER_RUN, step="Noting the other message")
    proc = _close(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    _member_untouched(db_path)


def test_after_a_move_the_new_run_holds_and_the_old_part_is_accepted(
        tmp_path, monkeypatch, live_process):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    moved = "pwa-0_2-th1"
    _register(tmp_path, OTHER_RUN, live_process.pid, LANE, EARLY)
    _register(tmp_path, CALLER_RUN, os.getpid(), moved, LATE)
    _work_step(tmp_path, CALLER, OTHER_RUN)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET routed_to = '0_2' WHERE task_id = ?", (CALLER,))
    conn.close()
    _work_step(tmp_path, CALLER, CALLER_RUN, lane=moved)
    assert _holder(db_path, CALLER) == CALLER_RUN
    part = tws.run_script("task_complete.py", "--task", CALLER, "--part", "first",
                          "--long", "The first figure is ready.", pa_home=tmp_path,
                          extra_env=_env(OTHER_RUN))
    assert part.returncode == 0, part.stdout + part.stderr


def test_a_stopped_run_without_a_registry_row_is_refused_by_its_start_time(
        tmp_path, monkeypatch, live_process):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _work_step(tmp_path, CALLER, OTHER_RUN)
    _register(tmp_path, OTHER_RUN, live_process.pid, LANE, LATE)
    proc = tws.run_script("task_complete.py", "--task", CALLER, "--summary", tg.ANSWER,
                          "--short", tg.SHORT, pa_home=tmp_path,
                          extra_env={**_env(CALLER_RUN), "PA_WORKER_STARTED_AT": EARLY})
    tws.expect_fail(proc, HELD)
    assert tg._state(db_path, CALLER) == "running"
