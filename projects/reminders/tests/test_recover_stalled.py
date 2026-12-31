"""
A scheduled check whose run stopped goes on by itself (recover-stalled).

The scenarios drive the real pieces on one simulated clock: arm, the reminder
processor, the queue to the app, the ledger, check/rearm/resolve and the sweep
the maintenance job runs every 5 minutes. Only the turn itself is played by the
test, because that is the part that fails.
"""
import io
import json
import os
import sqlite3
import sys
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone

import pytest

PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PROJECT_DIR)

sys.path.append(os.path.join(os.path.dirname(PROJECT_DIR), "voice-inbox", "scripts"))

import add_reminder
import condition_resume
import process_reminders
import task_complete

CONV = "vi-aaaaaaaaaaaa"
TENANT = "t-1"
START = datetime(2026, 12, 18, 4, 30, tzinfo=timezone.utc)
MIN = timedelta(minutes=1)
DELAYED_AFTER = 15 * MIN  # the app's own window (thread-status.ts DELAYED_WINDOW_MS)


class World:
    """One PA home, one ledger and one clock."""

    def __init__(self, home, monkeypatch):
        self.home, self.now, self.turns = str(home), START, 0
        self.turn = lambda task_id, cr_id: self.end(task_id, "done")
        for mod in (add_reminder, condition_resume, process_reminders):
            monkeypatch.setattr(mod, "pa_home", self.home)
        store = os.path.join(self.home, "reminders.json")
        monkeypatch.setattr(add_reminder, "REMINDERS_FILE", store)
        monkeypatch.setattr(condition_resume, "STATE_DIR", os.path.join(self.home, "condition-resume"))
        for name, file in (("REMINDERS_FILE", store), ("PENDING_RESUME_FILE", "pending-reminder-resume.json"),
                           ("INFLIGHT_FILE", "reminders-inflight.json"), ("DLQ_FILE", "reminders-dlq.json"),
                           ("LIVENESS_FILE", "reminders-liveness.json")):
            monkeypatch.setattr(process_reminders, name, os.path.join(self.home, file))
        monkeypatch.setattr(condition_resume, "now_ist", lambda: self.now)
        monkeypatch.setattr(process_reminders, "now_ist", lambda: self.now)
        os.makedirs(os.path.join(self.home, "voice-inbox"))
        self.db = sqlite3.connect(os.path.join(self.home, "voice-inbox", "ledger.sqlite"), isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            PRAGMA journal_mode = WAL;
            CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'operator');
            CREATE TABLE tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT, conversation_id TEXT, state TEXT,
              request_text TEXT, retried_by TEXT, created_at TEXT, updated_at TEXT, worker_dispatch_id TEXT);
            CREATE TABLE events (event_id INTEGER PRIMARY KEY, tenant_id TEXT, task_id TEXT, ref_id TEXT,
              kind TEXT, summary TEXT, payload_json TEXT, ts TEXT);
            CREATE TABLE input_requests (request_id TEXT PRIMARY KEY, task_id TEXT, tenant_id TEXT, status TEXT);
        """)
        self.db.execute("INSERT INTO tenants (tenant_id) VALUES (?)", (TENANT,))
        self.add_task(CONV, "Is the application in?", "done")

    def stamp(self):
        return self.now.strftime("%Y-%m-%dT%H:%M:%S.000Z")

    def add_task(self, task_id, text, state):
        self.db.execute("INSERT INTO tasks VALUES (?,?,?,?,?,NULL,?,?,?)",
                        (task_id, TENANT, CONV, state, text, self.stamp(), self.stamp(), f"dispatch-{task_id}"))

    def play(self, task_id, turn):
        """Run one turn the way pa does: its commands carry the turn's dispatch id."""
        before = os.environ.get("PA_WORKER_DISPATCH_ID")
        os.environ["PA_WORKER_DISPATCH_ID"] = f"dispatch-{task_id}"
        try:
            turn(task_id, self.cr)
        finally:
            os.environ.pop("PA_WORKER_DISPATCH_ID")
            if before:
                os.environ["PA_WORKER_DISPATCH_ID"] = before

    def ask(self, task_id, request_id="r1"):
        """What task_input.py create does: the turn ends with its question open."""
        self.db.execute("INSERT INTO input_requests VALUES (?, ?, ?, 'pending')", (request_id, task_id, TENANT))
        self.end(task_id, "awaiting_input")

    def may_close(self, task_id):
        """task_complete.py refuses to close a check's turn that left it without a next run."""
        return task_complete.unresolved_cr_followup(self.db, [task_id], self.home) is None

    def timers(self):
        with open(os.path.join(self.home, "reminders.json")) as f:
            return json.load(f)

    def end(self, task_id, state, **why):
        self.db.execute("UPDATE tasks SET state = ?, updated_at = ? WHERE task_id = ?", (state, self.stamp(), task_id))
        if state == "cancelled":
            self.db.execute("INSERT INTO events (tenant_id, task_id, kind, payload_json) VALUES (?,?,?,?)",
                            (TENANT, task_id, "task.cancelled", json.dumps(why)))

    def run(self, *argv):
        out = io.StringIO()
        args = condition_resume.build_parser().parse_args(list(argv))
        with redirect_stdout(out):
            try:
                args.func(args)
            except SystemExit as e:
                assert not e.code, out.getvalue()
        return out.getvalue()

    def arm(self, **extra):
        argv = ["arm", "--conversation-id", CONV, "--label", "consultant reply check",
                "--condition", "19 Dec 2026 has arrived", "--action", "Read the mail and report"]
        for k, v in extra.items():
            argv += [f"--{k.replace('_', '-')}", str(v)]
        self.run(*argv)
        files = [f for f in os.listdir(condition_resume.STATE_DIR) if f.endswith(".json")]
        self.cr = files[0][:-5]
        return self.cr

    def state(self):
        return condition_resume._load_state(self.cr)

    def sweep(self):
        return json.loads(self.run("recover-stalled").splitlines()[-1])  # the report is the last line

    def drain(self):
        """What reminder-resume-drain and create_conversation_task.py do."""
        path = os.path.join(self.home, "pending-reminder-resume.json")
        if not os.path.exists(path):
            return
        with open(path) as f:
            rows = json.load(f)
        with open(path, "w") as f:
            json.dump([], f)
        for r in rows:
            self.turns += 1
            task_id = f"vi-{self.turns:012x}"
            self.add_task(task_id, r["resume_action"]["prompt"], "running")
            self.play(task_id, self.turn)

    def tick(self, minutes=1, drain=True, sweep=True):
        # Whole stretches move 5 minutes at a time, the pace of the maintenance job.
        step = 5 if minutes % 5 == 0 and self.now.minute % 5 == 0 else 1
        for _ in range(0, minutes, step):
            self.now += step * MIN
            process_reminders.process_reminders()
            if drain:
                self.drain()
            if sweep and self.now.minute % 5 == 0:
                self.sweep()

    def marker(self):
        return next(p for e in self.db.execute("SELECT payload_json FROM events WHERE kind = 'task.progress' ORDER BY event_id DESC")
                    if "scheduled_callback" in (p := json.loads(e["payload_json"])))

    def label(self):
        """The conversation's label, by the app's rule (thread-status.ts)."""
        for e in self.db.execute("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress'"
                                 " ORDER BY event_id DESC", (CONV,)):
            p = json.loads(e["payload_json"])
            if "scheduled_resolved" in p:
                return None
            if "scheduled_callback" in p:
                due = datetime.fromisoformat(p["scheduled_callback"]["next_check_at"])
                return "Delayed" if due + DELAYED_AFTER < self.now else "Scheduled"
        return None


@pytest.fixture
def world(tmp_path, monkeypatch):
    for k in ("PA_WORKER_TENANT_ROLE", "PA_VOICE_INBOX_TENANT", "PA_WORKER_CLI", "PA_ROUTING_TIER", "PA_WORKER_DISPATCH_ID"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    monkeypatch.setenv("PA_OPERATOR_USER_ID", "1")
    monkeypatch.setenv("PA_TZ_OFFSET_MINUTES", "330")
    w = World(tmp_path, monkeypatch)
    yield w
    w.db.close()


def test_a_check_that_hits_a_weekly_limit_runs_by_itself_after_the_reset(world):
    """19 Dec 2026: the run failed on a limit that ended three days later, and
    the check then stayed open, marked Delayed, for twelve days."""
    world.arm(first_check_in_minutes=60)
    reset, seen, printed = START + timedelta(days=3), [], []

    def turn(task_id, cr_id):
        if world.now < reset:
            world.end(task_id, "failed")
            return
        printed.append(world.run("check", "--id", cr_id))
        world.run("resolve", "--id", cr_id, "--outcome", "met", "--note", "reported")
        world.end(task_id, "done")

    world.turn = turn
    while world.state()["status"] == "active" and world.now < START + timedelta(days=9):
        world.tick(5)
        seen.append(world.label())
    assert world.state()["status"] == "met"
    assert world.now - reset <= timedelta(hours=12, minutes=10), "it runs within 12 hours of the reset"
    assert "Delayed" not in seen, "the conversation shows the next time, never a passed one"
    assert world.label() is None
    assert world.turns <= 12, "it does not hammer a limit that lasts days"
    assert world.state()["attempt"] == 1, "a run that never checked uses up no attempt"
    assert "because its last run failed" in printed[0] and "Never repeat a message" in printed[0]


def test_a_limit_that_never_ends_is_given_up_and_reported_until_the_operator_knows(world):
    world.arm(first_check_in_minutes=60)
    world.turn = lambda task_id, cr_id: world.end(task_id, "failed")
    reports = []
    for _ in range(12 * 6):
        world.tick(240, sweep=False)
        reports.append(world.sweep())
    gave_up = [r["gave_up"] for r in reports if r["gave_up"]]
    assert len(gave_up) > 1, "a notice that was lost is asked for again"
    assert all(g == [{"id": world.cr, "label": "consultant reply check"}] for g in gave_up)
    world.run("recover-stalled", "--told", world.cr)
    assert world.sweep()["gave_up"] == []
    assert world.state()["status"] == "exhausted" and world.label() is None
    assert world.now > START + condition_resume.RECOVER_FOR


def test_a_turn_that_never_started_is_started_again(world):
    """The queue is emptied before the turn is created; a crash there lost the check."""
    world.arm(first_check_in_minutes=60)
    world.tick(61, drain=False)
    os.remove(os.path.join(world.home, "pending-reminder-resume.json"))
    world.turn = lambda task_id, cr_id: (world.run("resolve", "--id", cr_id, "--outcome", "met"), world.end(task_id, "done"))
    world.tick(30)
    assert world.turns == 1 and world.state()["status"] == "met"


def test_a_timer_that_fires_after_days_of_power_off_runs_once(world):
    world.arm(first_check_in_minutes=60)
    world.now += timedelta(days=10)
    process_reminders.process_reminders()
    queue = os.path.join(world.home, "pending-reminder-resume.json")
    with open(queue) as f:
        popped = f.read()
    os.remove(queue)  # the drain has taken it, the turn is not in the ledger yet
    assert world.sweep()["recovered"] == [] and world.state()["status"] == "active"
    with open(queue, "w") as f:
        f.write(popped)
    world.turn = lambda task_id, cr_id: None  # it is running
    world.drain()
    world.tick(60)
    assert world.turns == 1


@pytest.mark.parametrize("why", ["superseded_by", "redirected_by", "started_instead_as"])
def test_a_run_pushed_aside_waits_for_the_message_then_runs(world, why):
    world.arm(first_check_in_minutes=60)

    def turn(task_id, cr_id):
        if world.turns == 1:
            world.add_task("vi-bbbbbbbbbbbb", "Also look at this", "running")
            world.end(task_id, "cancelled", **{why: "vi-bbbbbbbbbbbb"})
        else:
            world.run("resolve", "--id", cr_id, "--outcome", "met")
            world.end(task_id, "done")

    world.turn = turn
    world.tick(180)
    assert world.turns == 1, "nothing lands in the middle of the other message's work"
    world.end("vi-bbbbbbbbbbbb", "done")
    world.tick(30)
    assert world.turns == 2 and world.state()["status"] == "met"


def test_the_operator_stopping_the_run_ends_the_check(world):
    world.arm(first_check_in_minutes=60)
    world.turn = lambda task_id, cr_id: world.end(task_id, "cancelled", by="operator")
    world.tick(180)
    assert world.turns == 1 and world.state()["status"] == "cancelled" and world.label() is None


def test_a_check_goes_on_when_the_message_that_pushed_it_aside_is_stopped(world):
    world.arm(first_check_in_minutes=60)

    def turn(task_id, cr_id):
        if world.turns == 1:
            world.add_task("vi-bbbbbbbbbbbb", "Also look at this", "running")
            world.end(task_id, "cancelled", superseded_by="vi-bbbbbbbbbbbb")
        else:
            world.run("resolve", "--id", cr_id, "--outcome", "met")
            world.end(task_id, "done")

    world.turn = turn
    world.tick(65)
    world.end("vi-bbbbbbbbbbbb", "cancelled", by="operator")
    world.tick(30)
    assert world.turns == 2 and world.state()["status"] == "met"


def test_the_question_of_another_turn_does_not_hold_the_check(world):
    world.arm(first_check_in_minutes=60)
    world.add_task("vi-bbbbbbbbbbbb", "Which of the two?", "awaiting_input")
    world.db.execute("INSERT INTO input_requests VALUES ('r1', 'vi-bbbbbbbbbbbb', ?, 'pending')", (TENANT,))
    world.turn = lambda task_id, cr_id: world.end(task_id, "failed" if world.turns == 1 else "done")
    world.tick(80)
    assert world.turns == 2


def test_a_timer_that_only_quotes_the_id_does_not_count_as_the_checks_timer(world):
    quoted = world.arm(first_check_in_minutes=60)
    world.run("arm", "--conversation-id", CONV, "--label", f"Confirm that [{quoted}] sent the form",
              "--condition", "18 Feb 2027 has arrived", "--action", "Look", "--first-check-in-minutes", str(60 * 24 * 60))
    world.turn = lambda task_id, cr_id: world.end(task_id, "failed" if world.turns == 1 else "done")
    world.tick(80)
    assert world.turns == 2


def test_the_open_question_of_a_run_is_never_followed_by_a_new_run(world):
    world.arm(first_check_in_minutes=60)

    def turn(task_id, cr_id):
        world.db.execute("INSERT INTO input_requests VALUES ('r1', ?, ?, 'pending')", (task_id, TENANT))
        world.end(task_id, "done")

    world.turn = turn
    seen = []
    for _ in range(3 * 24):
        world.tick(60)
        seen.append(world.label())
    assert world.turns == 1
    assert "Delayed" not in seen, "it waits for the operator, nothing is late"
    # A later run of the same check changes nothing: the first question still waits.
    world.add_task("vi-cccccccccccc", f"Automatic follow-up [{world.cr}]: again", "failed")
    world.tick(24 * 60)
    assert world.turns == 1
    world.db.execute("UPDATE input_requests SET status = 'answered'")
    world.turn = lambda task_id, cr_id: world.end(task_id, "done")
    world.tick(8)
    assert world.turns == 2


def test_a_run_that_answers_but_never_closes_the_check_is_not_repeated_for_days(world):
    world.arm(first_check_in_minutes=60)
    world.tick(4 * 24 * 60)
    assert world.turns == 1 + condition_resume.LEFT_OPEN_MAX
    assert world.state()["status"] == "exhausted" and world.label() is None


def test_a_healthy_check_is_left_alone(world):
    """Two days of hourly checks: every run is the check's own, none is added."""
    world.arm(first_check_in_minutes=60, check_in_minutes=60, max_attempts=48)
    world.turn = lambda task_id, cr_id: (world.run("check", "--id", cr_id), world.run("rearm", "--id", cr_id), world.end(task_id, "done"))
    world.tick(40 * 60)
    assert "recovered" not in [h["event"] for h in world.state()["history"]]
    assert world.turns == world.state()["attempt"] - 1


def test_a_check_from_long_ago_is_closed_and_reported_not_run(world):
    world.arm(first_check_in_minutes=60)
    world.turn = lambda task_id, cr_id: world.end(task_id, "failed")
    world.tick(61, sweep=False)
    state = world.state()
    state.pop("next_check_at")  # as written before recover-stalled existed
    condition_resume._save_state(state)
    world.now += timedelta(days=40)
    assert [r["id"] for r in world.sweep()["gave_up"]] == [world.cr]
    world.tick(60)
    assert world.turns == 1


def test_an_unreadable_timer_file_sets_no_second_timer_and_one_bad_row_stops_no_other(world):
    world.arm(first_check_in_minutes=60)
    world.turn = lambda task_id, cr_id: world.end(task_id, "failed")
    world.tick(61, sweep=False)
    world.now += timedelta(minutes=10)
    with open(os.path.join(condition_resume.STATE_DIR, "cr-00000000.json"), "w") as f:
        f.write("{broken")
    store = os.path.join(world.home, "reminders.json")
    with open(store) as f:
        good = f.read()
    with open(store, "w") as f:
        f.write("[{")
    report = world.sweep()
    assert report["recovered"] == [] and len(report["skipped"]) == 2
    with open(store, "w") as f:
        f.write(good)
    report = world.sweep()
    assert [r["id"] for r in report["recovered"]] == [world.cr] and len(report["skipped"]) == 1


def test_two_sweeps_at_once_set_one_timer(world):
    world.arm(first_check_in_minutes=60)
    world.turn = lambda task_id, cr_id: world.end(task_id, "failed")
    world.tick(61, sweep=False)
    world.now += timedelta(minutes=10)
    assert len(world.sweep()["recovered"]) == 1 and world.sweep()["recovered"] == []
    with open(os.path.join(world.home, "reminders.json")) as f:
        assert len(json.load(f)) == 1


# ---- a check that the operator runs or repeats by hand ----------------------
BY_HAND = "vi-bbbbbbbbbbbb"


def ask_by_hand(world, task_id=BY_HAND, text="Run the reply check now", question="about the check"):
    """The operator asks for the check in their own words."""
    world.add_task(task_id, text, "running")

    def turn(task_id, cr_id):
        out = world.run("check", "--id", cr_id)
        assert f"create --task {task_id} " in out and f"rearm --id {cr_id} --after-answer" in out
        if question:
            world.ask(task_id)
        if question == "about the check":
            world.run("rearm", "--id", cr_id, "--after-answer")

    world.play(task_id, turn)


@pytest.mark.parametrize("ended", ["awaiting_input", "done"])
def test_the_question_of_a_run_by_hand_holds_the_check(world, ended):
    world.arm(first_check_in_minutes=60)
    world.turn = lambda task_id, cr_id: world.end(task_id, "failed")
    world.tick(65, sweep=False)
    ask_by_hand(world)
    world.end("vi-bbbbbbbbbbbb", ended)
    world.tick(3 * 24 * 60)
    assert world.turns == 1 and world.state()["status"] == "active", "nothing runs while the operator is asked"
    assert world.label() == "Scheduled"
    world.db.execute("UPDATE input_requests SET status = 'answered'")
    world.end("vi-bbbbbbbbbbbb", "failed")
    world.tick(30)
    assert world.turns == 2 and world.state()["status"] == "active", "the answer frees the check"


def test_a_run_by_hand_in_another_conversation_is_waited_for(world):
    world.arm(first_check_in_minutes=60)
    world.turn = lambda task_id, cr_id: world.end(task_id, "failed")
    world.tick(65, sweep=False)
    ask_by_hand(world, question=False)
    world.db.execute("UPDATE tasks SET conversation_id = 'vi-dddddddddddd' WHERE task_id = 'vi-bbbbbbbbbbbb'")
    world.tick(120)
    assert world.turns == 1
    world.play(BY_HAND, lambda task_id, cr_id: (world.ask(task_id), world.run("rearm", "--id", cr_id, "--after-answer")))
    world.tick(24 * 60)
    assert world.turns == 1


def test_a_run_beside_an_open_question_waits_for_the_answer_too(world):
    """Its timer had already gone out when the question was asked."""
    world.arm(first_check_in_minutes=24 * 60, max_attempts=1)
    due = datetime.fromisoformat(world.state()["next_check_at"])
    ask_by_hand(world)
    assert world.timers() == []
    late = "vi-cccccccccccc"
    world.now += 5 * MIN
    world.add_task(late, f"Automatic follow-up [{world.cr}]: look", "running")

    def turn(task_id, cr_id):
        assert f"asked by task {BY_HAND}" in world.run("check", "--id", cr_id)
        assert not world.may_close(task_id)
        world.run("rearm", "--id", cr_id, "--after-answer")
        assert world.may_close(task_id)
        world.end(task_id, "done")

    world.play(late, turn)
    world.tick(4 * 24 * 60)
    assert world.turns == 0 and world.state()["attempt"] == 1, "it waits as long as the question does"
    assert world.label() == "Scheduled" and world.now > due
    world.db.execute("UPDATE input_requests SET status = 'answered'")
    with pytest.raises(AssertionError):
        world.run("rearm", "--id", world.cr, "--after-answer")  # nothing waits any more
    world.end(BY_HAND, "running")
    world.tick(60)
    assert world.turns == 0, "the turn that asked goes on with the answer"
    world.play(BY_HAND, lambda task_id, cr_id: (world.run("resolve", "--id", cr_id, "--outcome", "met"), world.end(task_id, "done")))
    assert world.timers() == [] and world.state()["status"] == "met"


def test_a_check_that_waited_for_an_answer_keeps_its_day(world):
    world.arm(first_check_in_minutes=7 * 24 * 60)
    due = datetime.fromisoformat(world.state()["next_check_at"])
    ask_by_hand(world)
    world.tick(60)
    world.db.execute("UPDATE input_requests SET status = 'answered'")
    world.end(BY_HAND, "done")
    world.tick(30)
    assert [datetime.fromisoformat(t["due_at"]) for t in world.timers()] == [due]


@pytest.mark.parametrize("lost", ["question withdrawn", "timer lost"])
def test_a_check_set_again_for_later_has_its_full_time_when_it_fails_then(world, lost):
    world.arm(first_check_in_minutes=10 * 24 * 60)
    if lost == "timer lost":
        with open(os.path.join(world.home, "reminders.json"), "w") as f:
            json.dump([], f)
    else:
        ask_by_hand(world)
        world.tick(10)
        world.db.execute("UPDATE input_requests SET status = 'cancelled'")
        world.end(BY_HAND, "done")
    world.tick(10)
    assert "runs again" not in world.marker()["step"], "nothing ran, so nothing runs again"
    assert "THIS CHECK RUNS AGAIN" not in world.run("check", "--id", world.cr)
    world.turn = lambda task_id, cr_id: world.end(task_id, "failed")
    world.tick(11 * 24 * 60)
    assert world.turns > 2 and world.state()["status"] == "active"


@pytest.mark.parametrize("named_elsewhere", [False, True])
def test_stopping_the_run_that_asked_ends_the_check(world, named_elsewhere):
    world.arm(first_check_in_minutes=60)
    world.turn = lambda task_id, cr_id: (world.run("check", "--id", cr_id), world.ask(task_id))
    world.tick(65)
    if named_elsewhere:
        world.add_task(BY_HAND, "How is the reply check going?", "running")
        world.play(BY_HAND, lambda task_id, cr_id: (world.run("check", "--id", cr_id), world.run("rearm", "--id", cr_id, "--after-answer"), world.end(task_id, "done")))
    world.tick(60)
    world.db.execute("UPDATE input_requests SET status = 'cancelled'")
    world.end(f"vi-{1:012x}", "cancelled", by="operator")
    world.tick(30)
    assert world.turns == 1 and world.state()["status"] == "cancelled"


def test_the_run_that_asked_must_close_the_check_after_the_answer(world):
    world.arm(first_check_in_minutes=60)
    world.turn = lambda task_id, cr_id: (world.run("check", "--id", cr_id), world.ask(task_id))
    world.tick(65)
    world.add_task(BY_HAND, "How is the reply check going?", "running")
    world.play(BY_HAND, lambda task_id, cr_id: (world.run("check", "--id", cr_id), world.run("rearm", "--id", cr_id, "--after-answer"), world.end(task_id, "done")))
    world.db.execute("UPDATE input_requests SET status = 'answered'")
    first = f"vi-{1:012x}"
    world.end(first, "running")
    world.play(first, lambda task_id, cr_id: world.run("check", "--id", cr_id))
    assert not world.may_close(first)
    world.play(first, lambda task_id, cr_id: world.run("rearm", "--id", cr_id))
    assert world.may_close(first)


def test_two_named_questions_both_hold_the_check(world):
    world.arm(first_check_in_minutes=60)
    ask_by_hand(world)
    second = "vi-cccccccccccc"
    world.add_task(second, "Run the reply check now", "running")
    world.play(second, lambda task_id, cr_id: (world.run("check", "--id", cr_id), world.ask(task_id, "r2"), world.run("rearm", "--id", cr_id, "--after-answer")))
    world.db.execute("UPDATE input_requests SET status = 'cancelled' WHERE request_id = 'r1'")
    world.end(BY_HAND, "done")
    world.tick(24 * 60)
    assert world.turns == 0 and world.label() == "Scheduled"
    world.db.execute("UPDATE input_requests SET status = 'cancelled'")
    world.end(second, "done")
    world.tick(30)
    assert world.turns == 1


def test_a_dead_turn_in_another_conversation_does_not_block_the_check(world):
    world.arm(first_check_in_minutes=60)
    world.turn = lambda task_id, cr_id: world.end(task_id, "failed" if world.turns == 1 else "done")
    ask_by_hand(world, question=None)
    world.db.execute("UPDATE tasks SET conversation_id = 'vi-dddddddddddd' WHERE task_id = ?", (BY_HAND,))
    world.tick(20 * 60)
    assert world.turns == 1
    world.tick(5 * 60)
    assert world.turns == 2


@pytest.mark.parametrize("conversation", [CONV, "vi-dddddddddddd"])
@pytest.mark.parametrize("ended, status", [("done", "met"), ("failed", "active"), ("stopped", "cancelled")])
def test_a_question_about_something_else_changes_nothing_for_the_check(world, ended, status, conversation):
    """A turn looks at the check and then asks about a booking, which stays open."""
    world.arm(first_check_in_minutes=24 * 60)
    ask_by_hand(world, text="When is that check due? And book the taxi", question="about a taxi")
    world.db.execute("UPDATE tasks SET conversation_id = ? WHERE task_id = ?", (conversation, BY_HAND))

    def turn(task_id, cr_id):
        out = world.run("check", "--id", cr_id)
        assert "resolve --id" in out and "A QUESTION WAITS" not in out
        if ended == "done":
            world.run("resolve", "--id", cr_id, "--outcome", "met")
        world.end(task_id, "cancelled", by="operator") if ended == "stopped" else world.end(task_id, ended)

    world.turn = turn
    world.tick(26 * 60)
    assert world.turns == (3 if ended == "failed" else 1) and world.state()["status"] == status


def test_the_question_of_another_message_in_the_same_worker_does_not_hold_the_check(world):
    world.arm(first_check_in_minutes=60)

    def turn(task_id, cr_id):
        if world.turns > 1:
            return world.end(task_id, "done")
        world.add_task(BY_HAND, "What is the balance?", "running")
        world.db.execute("UPDATE tasks SET worker_dispatch_id = ?, created_at = ? WHERE task_id = ?",
                         (f"dispatch-{task_id}", (world.now + MIN).strftime("%Y-%m-%dT%H:%M:%S.000Z"), BY_HAND))
        assert f"create --task {task_id} " in world.run("check", "--id", cr_id), "the check asks in its own turn"
        world.ask(BY_HAND)
        world.end(task_id, "failed")

    world.turn = turn
    world.tick(80)
    assert world.turns == 2


def test_a_second_question_within_a_day_does_not_read_delayed(world):
    world.arm(first_check_in_minutes=60, check_in_minutes=60)
    asked, seen = [], []

    def turn(task_id, cr_id):
        world.run("check", "--id", cr_id)
        asked.append(task_id)
        world.ask(task_id, f"r{len(asked)}")

    world.turn = turn
    world.tick(65)
    for _ in range(30):
        world.tick(60)
        seen.append(world.label())
        if len(seen) == 3:
            world.db.execute("UPDATE input_requests SET status = 'answered'")
            world.play(asked[0], lambda task_id, cr_id: (world.run("rearm", "--id", cr_id), world.end(task_id, "done")))
    assert len(asked) == 2 and "Delayed" not in seen


def test_looking_at_a_check_leaves_its_time_alone(world):
    """An ordinary timer is not taken over: a turn may only want to read the check."""
    world.arm(first_check_in_minutes=24 * 60)
    due = world.state()["next_check_at"]
    ask_by_hand(world, question=False)
    world.end("vi-bbbbbbbbbbbb", "done")
    world.tick(60)
    assert [t["due_at"] for t in world.timers()] == [due] == [world.state()["next_check_at"]]


def test_pressing_retry_takes_the_place_of_the_recovery(world):
    world.arm(first_check_in_minutes=60, check_in_minutes=24 * 60)
    world.turn = lambda task_id, cr_id: world.end(task_id, "failed")
    world.tick(65)
    assert world.turns == 1 and len(world.timers()) == 1
    retry, prompt = "vi-bbbbbbbbbbbb", f"Automatic follow-up [{world.cr}]: again"
    world.add_task(retry, prompt, "running")
    world.db.execute("UPDATE tasks SET retried_by = ? WHERE state = 'failed'", (retry,))
    world.play(retry, lambda task_id, cr_id: world.run("check", "--id", cr_id))
    assert world.timers() == []
    world.tick(60)
    assert world.turns == 1, "the retry is at work"
    world.play(retry, lambda task_id, cr_id: (world.run("rearm", "--id", cr_id), world.end(task_id, "done")))
    world.tick(12 * 60)
    assert world.turns == 1 and world.state()["attempt"] == 2


def test_a_recovery_that_waited_behind_a_retry_does_nothing(world):
    world.arm(first_check_in_minutes=60, check_in_minutes=24 * 60)
    world.turn = lambda task_id, cr_id: world.end(task_id, "failed")
    world.tick(65)
    retry, late = "vi-bbbbbbbbbbbb", "vi-cccccccccccc"
    world.add_task(retry, f"Automatic follow-up [{world.cr}]: again", "running")
    world.add_task(late, f"Automatic follow-up [{world.cr}]: recovered", "routed")
    world.now += MIN
    world.play(retry, lambda task_id, cr_id: (world.run("check", "--id", cr_id), world.run("rearm", "--id", cr_id), world.end(task_id, "done")))
    world.end(late, "running")
    before = world.state()
    out = []
    world.play(late, lambda task_id, cr_id: out.append(world.run("check", "--id", cr_id)))
    assert "Nothing to do" in out[0] and "rearm --id" not in out[0]
    assert world.state() == before and world.may_close(late)


def test_a_turn_of_another_check_is_not_taken_for_a_run_of_this_one(world):
    other = world.arm(first_check_in_minutes=24 * 60)
    ask_by_hand(world, question=None)
    world.cr = other
    world.add_task("vi-cccccccccccc", "Automatic follow-up [cr-0123abcd]: something else", "running")
    out = []
    world.play("vi-cccccccccccc", lambda task_id, cr_id: out.append(world.run("check", "--id", cr_id)))
    assert "resolve --id" in out[0] and "Nothing to do" not in out[0]
    assert len(world.timers()) == 1 and world.state()["history"][-1]["event"] == "checked"


def look(world, n, text="Is that check still scheduled?"):
    task_id = f"vi-eeeeeeeeeee{n}"
    world.add_task(task_id, text, "running")
    world.play(task_id, lambda task_id, cr_id: (world.run("check", "--id", cr_id), world.end(task_id, "done")))


@pytest.mark.parametrize("text", ["Is that check still scheduled?", "Automatic follow-up [cr-0123abcd]: something else"])
def test_looking_at_a_check_in_its_recovery_changes_nothing(world, text):
    world.arm(first_check_in_minutes=60)
    world.turn = lambda task_id, cr_id: world.end(task_id, "failed")
    world.tick(65)
    timers, due = world.timers(), world.state()["next_check_at"]
    for n in range(6):
        look(world, n, text)
    assert world.timers() == timers and world.state()["next_check_at"] == due
    world.tick(24 * 60)
    recovered = [h["reason"] for h in world.state()["history"] if h["event"] == "recovered"]
    assert world.state()["status"] == "active" and set(recovered) == {"failed"}


def test_looking_at_a_check_whose_lost_timer_was_set_again_keeps_its_day(world):
    world.arm(first_check_in_minutes=7 * 24 * 60, max_attempts=1)
    due = world.state()["next_check_at"]
    with open(os.path.join(world.home, "reminders.json"), "w") as f:
        json.dump([], f)
    world.tick(10)
    look(world, 1)
    world.tick(24 * 60)
    assert world.turns == 0 and [datetime.fromisoformat(t["due_at"]) for t in world.timers()] == [datetime.fromisoformat(due)]


def test_the_run_that_asked_gets_its_instructions_back_with_the_answer(world):
    world.arm(first_check_in_minutes=60, check_in_minutes=24 * 60)
    world.turn = lambda task_id, cr_id: (world.run("check", "--id", cr_id), world.ask(task_id))
    world.tick(65)
    world.add_task("vi-bbbbbbbbbbbb", "Run the reply check now", "running")
    world.play("vi-bbbbbbbbbbbb", lambda task_id, cr_id: (world.run("check", "--id", cr_id), world.run("rearm", "--id", cr_id), world.end(task_id, "done")))
    world.now += MIN
    world.db.execute("UPDATE input_requests SET status = 'answered'")
    first, out = f"vi-{1:012x}", []
    world.end(first, "running")
    world.play(first, lambda task_id, cr_id: out.append(world.run("check", "--id", cr_id)))
    assert "resolve --id" in out[0] and "Nothing to do" not in out[0]


def test_stopping_the_run_ends_the_check_also_when_another_message_shares_its_worker(world):
    world.arm(first_check_in_minutes=60)

    def turn(task_id, cr_id):
        world.now += 5 * MIN
        world.add_task("vi-bbbbbbbbbbbb", "And the weather?", "running")
        world.db.execute("UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = 'vi-bbbbbbbbbbbb'", (f"dispatch-{task_id}",))
        world.run("check", "--id", cr_id)
        world.end("vi-bbbbbbbbbbbb", "done")
        world.end(task_id, "cancelled", by="operator")

    world.turn = turn
    world.tick(180)
    assert world.turns == 1 and world.state()["status"] == "cancelled"


def test_a_run_by_hand_still_at_work_is_waited_for_also_after_somebody_looked(world):
    world.arm(first_check_in_minutes=60)
    world.turn = lambda task_id, cr_id: world.end(task_id, "failed")
    world.tick(61, sweep=False)
    ask_by_hand(world, question=False)
    look(world, 1)
    world.db.execute("UPDATE tasks SET conversation_id = 'vi-dddddddddddd' WHERE task_id = 'vi-bbbbbbbbbbbb'")
    world.tick(3 * 60)
    assert world.turns == 1
    world.end("vi-bbbbbbbbbbbb", "done")
    world.tick(30)
    assert world.turns == 2


# ---- rare stops -------------------------------------------------------------
def test_days_spent_waiting_for_an_answer_are_not_days_of_failing(world):
    world.arm(first_check_in_minutes=60)

    def turn(task_id, cr_id):
        if world.turns == 2:
            world.run("check", "--id", cr_id)
            world.ask(task_id)
        else:
            world.end(task_id, "failed")

    world.turn = turn
    world.tick(80)
    assert world.turns == 2
    world.tick(9 * 24 * 60)
    world.db.execute("UPDATE input_requests SET status = 'answered'")
    world.end(f"vi-{2:012x}", "failed")
    world.tick(24 * 60)
    assert world.state()["status"] == "active" and world.turns > 2


@pytest.mark.parametrize("stop_after, by_hand", [(False, False), (True, False), (True, True)])
def test_a_crash_while_the_new_timer_is_set_keeps_the_warning(world, monkeypatch, stop_after, by_hand):
    world.arm(first_check_in_minutes=60)
    printed = []

    def turn(task_id, cr_id):
        if world.turns == 1:
            world.end(task_id, "failed")
            return
        printed.append(world.run("check", "--id", cr_id))
        world.run("resolve", "--id", cr_id, "--outcome", "met")
        world.end(task_id, "done")

    world.turn = turn
    world.tick(61, sweep=False)
    world.now += 6 * MIN
    mint = condition_resume._mint_reminder

    class Killed(BaseException):
        pass

    def killed(state, due_at_iso):
        if stop_after:
            mint(state, due_at_iso)
        raise Killed

    monkeypatch.setattr(condition_resume, "_mint_reminder", killed)
    with pytest.raises(Killed):
        world.sweep()
    monkeypatch.setattr(condition_resume, "_mint_reminder", mint)
    if by_hand:
        world.run("rearm", "--id", world.cr)
        assert len(world.timers()) == 1, "the timer the state never named is gone"
        return
    world.tick(45)
    assert world.turns == 2 and world.state()["status"] == "met"
    assert "because its last run failed" in printed[0] and "Never repeat a message" in printed[0]
    assert [h["event"] for h in world.state()["history"]].count("recovered") == 1


def test_a_timer_on_its_way_back_to_the_store_is_seen(world, monkeypatch):
    """The processor puts an unsent timer back: into the store, then out of its journal."""
    world.arm(first_check_in_minutes=60)
    store, journal = (os.path.join(world.home, f) for f in ("reminders.json", "reminders-inflight.json"))
    row = world.timers()[0]
    with open(store, "w") as f:
        json.dump([], f)
    with open(journal, "w") as f:
        json.dump([row], f)
    load = json.load

    def load_then_move(f):
        rows = load(f)
        if f.name == store and rows == []:
            with open(store, "w") as g:
                json.dump([row], g)
            with open(journal, "w") as g:
                json.dump([], g)
        return rows

    monkeypatch.setattr(condition_resume.json, "load", load_then_move)
    assert world.cr in condition_resume._ids_with_a_timer()


def test_a_time_without_a_zone_means_the_same_in_every_process(world, monkeypatch):
    monkeypatch.setattr(condition_resume, "LOCAL_TZ", timezone(timedelta(minutes=330)))
    world.arm(due_at_iso="2026-12-18T11:00:00")
    monkeypatch.setattr(condition_resume, "LOCAL_TZ", timezone.utc)  # the job may run without the setting
    assert condition_resume._parse_time(world.state()["next_check_at"]) == START + timedelta(hours=1)


def test_a_check_that_stays_unreadable_is_marked_for_a_job_that_starts_anew_each_time(world):
    world.arm(first_check_in_minutes=60)
    path = condition_resume._state_path(world.cr)
    with open(path) as f:
        good = f.read()
    marks = []
    for text in ("{broken", "{broken", good, "{broken"):
        with open(path, "w") as f:
            f.write(text)
        marks.append([s["again"] for s in world.sweep()["skipped"]])
    assert marks == [[False], [True], [], [False]]
