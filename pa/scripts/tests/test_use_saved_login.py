"""use_saved_login.py against a scratch vault. Every value here is made up.

Assertions are boolean on purpose: a failure text never prints a value.
Run: python -m unittest discover -s pa/scripts/tests -p "test_use_saved_login.py"
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from urllib.parse import quote, quote_plus

SCRIPTS = Path(__file__).resolve().parents[1]
VAULT = SCRIPTS / "credential_vault.py"
USE = SCRIPTS / "use_saved_login.py"
SITE = str(Path(importlib.util.find_spec("cryptography").origin).parents[1])

PW = 'Invented-Pw!7q"x\\z&9=\u00fc'
FIELD = "Made-Up-Member_42"
FORMS = [PW, json.dumps(PW)[1:-1], json.dumps(PW, ensure_ascii=False)[1:-1], quote(PW, safe=""),
         quote(PW, safe="!'()*"), quote_plus(PW)]
STARS = "*" * len(PW.encode("utf-8"))


class UseSavedLogin(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("PA_")}
        self.env.update(HOME=tmp.name, USERPROFILE=tmp.name, PA_HOME=str(self.root / "pa"),
                        PA_VAULT_REPO_KEY_DIR=str(self.root / "repo-key"),
                        PA_VAULT_BACKUP_DIR=str(self.root / "drive" / "backup"),
                        PYTHONPATH=SITE, PYTHONUTF8="1")
        done = subprocess.run(
            [sys.executable, str(VAULT), "set", "--service", "library-site", "--username", "sam.example",
             "--password-stdin", "--field-stdin", "member_no"],
            env=self.env, input=f"{PW}\n{FIELD}\n", capture_output=True, text=True, encoding="utf-8", timeout=60)
        self.assertTrue(done.returncode == 0, "the scratch vault could not be written")

    def use(self, args, child=None, expect=0, env=None):
        command = [sys.executable, str(USE), "--service", "library-site", *args]
        if child is not None:
            command += ["--", sys.executable, "-c", "import os, sys, json, time\n" + child]
        done = subprocess.run(command, env=env or self.env, capture_output=True, timeout=60)
        out, err = done.stdout.decode("utf-8", "replace"), done.stderr.decode("utf-8", "replace")
        for value in [*FORMS, FIELD]:
            self.assertTrue(value not in out + err, "a value showed in the output")
        self.assertTrue(done.returncode == expect, f"exit {done.returncode}")
        return out, err

    def got(self, child, args):
        """What the child received, as a yes or no: it writes it to a file."""
        seen = self.root / "seen"
        self.use(args, f"open({str(seen)!r}, 'w', encoding='utf-8').write({child})")
        return seen.read_text(encoding="utf-8")

    def test_environment_stdin_and_field(self):
        self.assertTrue(self.got("os.environ['SECRET']", ["--env", "SECRET"]) == PW)
        self.assertTrue(self.got("sys.stdin.buffer.read().decode('utf-8')", ["--stdin"]) == PW + "\n")
        self.assertTrue(self.got("os.environ['N']", ["--what", "member_no", "--env", "N"]) == FIELD)
        argv = self.got("json.dumps([sys.argv, sys.orig_argv])", ["--env", "SECRET"])
        self.assertTrue("Invented" not in argv)

    def test_every_form_is_starred_on_both_streams(self):
        child = (
            "v = os.environ['V']\n"
            "from urllib.parse import quote, quote_plus\n"
            "for s in (sys.stdout, sys.stderr):\n"
            "    s.reconfigure(encoding='utf-8')\n"
            "    print('raw', v, file=s); print('json', json.dumps(v), file=s)\n"
            "    print('text', json.dumps(v, ensure_ascii=False), file=s); print('url', quote(v, safe=''), file=s)\n"
            "    print('js', quote(v, safe=\"!'()*\"), 'form', quote_plus(v), file=s)\n"
        )
        out, err = self.use(["--env", "V"], child)
        for stream in (out, err):
            self.assertTrue(f"raw {STARS}" in stream and stream.count("*") > 3 * len(STARS))

    def test_a_value_split_over_two_writes_is_still_starred(self):
        child = (
            "v = os.environ['V'].encode('utf-8')\n"
            "for cut in (1, 9, len(v) - 1):\n"
            "    sys.stdout.buffer.write(b'[' + v[:cut]); sys.stdout.flush(); time.sleep(0.2)\n"
            "    sys.stdout.buffer.write(v[cut:] + b']'); sys.stdout.flush()\n"
            "sys.stdout.buffer.write(v[:6])\n"
        )
        out, _ = self.use(["--env", "V"], child)
        self.assertTrue(out == f"[{STARS}]" * 3 + PW[:6])

    def test_exit_code_is_the_commands(self):
        out, _ = self.use(["--env", "V"], "print('done'); sys.exit(7)", expect=7)
        self.assertTrue(out.strip() == "done")

    def test_missing_name_and_members(self):
        _, err = self.use(["--what", "pin", "--env", "V"], "print('ran')", expect=1)
        self.assertTrue("pin" in err and "library-site" in err)
        out, _ = self.use(["--env", "V"], "print('ran')", expect=2,
                          env={**self.env, "PA_WORKER_TENANT_ROLE": "member"})
        self.assertTrue(out == "")


if __name__ == "__main__":
    unittest.main()
