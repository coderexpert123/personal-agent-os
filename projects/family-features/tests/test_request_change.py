import json
import os
import subprocess
import sys
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "request_change.py"


def ask(home, subject="Call my bank", wanted="Add a button that calls my bank."):
    env = {**os.environ, "PA_HOME": str(home), "HOME": str(home)}
    done = subprocess.run([sys.executable, str(SCRIPT), "--subject", subject, "--wanted", wanted],
                          capture_output=True, text=True, env=env)
    return done.returncode, done.stdout.strip()


def test_no_link_to_the_operator_is_said(tmp_path):
    assert ask(tmp_path) == (1, "NOT SENT: this account has no link to the operator.")


def test_one_notice_per_subject(tmp_path):
    folder = tmp_path / "bus" / "upkeep"
    folder.mkdir(parents=True)
    assert ask(tmp_path) == (0, "SENT")
    assert ask(tmp_path) == (0, "ALREADY SENT")
    assert ask(tmp_path, subject="Bigger text") == (0, "SENT")
    notices = [json.loads(p.read_text()) for p in folder.glob("bus-*.json")]
    assert sorted(n["title"] for n in notices) == ["Change request: Bigger text", "Change request: Call my bank"]
    assert all(n["text"] == "Add a button that calls my bank." for n in notices)


def test_empty_is_refused(tmp_path):
    assert ask(tmp_path, wanted="  ")[0] == 2
