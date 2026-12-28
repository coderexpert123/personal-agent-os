"""Tests for task_complete.py secret leak guard (2026-11-09).

Run with: python -m unittest test_task_complete_secret_guard.py
"""
import importlib.util
import json
import os
import sqlite3
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
SCRIPTS = PROJECT / "scripts"

# Load test_worker_scripts for constants
sys.path.insert(0, str(SCRIPTS))
import test_worker_scripts as tws


def write_vault(pa_home, *passwords):
    """A real encrypted store under `pa_home`, in credential_vault's own format.
    Written directly: its save path would mirror the key to the operator's backups."""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    vault = Path(pa_home) / "vault"
    vault.mkdir(parents=True, exist_ok=True)
    key, nonce = AESGCM.generate_key(bit_length=256), os.urandom(12)
    store = {f"site{i}": {"password": p} for i, p in enumerate(passwords)}
    blob = AESGCM(key).encrypt(nonce, json.dumps(store).encode("utf-8"), b"PAVLT01")
    (vault / "vault.key").write_bytes(key)
    (vault / "credentials.enc").write_bytes(b"PAVLT01" + nonce + blob)


def _load_task_complete():
    """Load task_complete.py as a module."""
    spec = importlib.util.spec_from_file_location("task_complete", SCRIPTS / "task_complete.py")
    mod = importlib.util.module_from_spec(spec)
    sys.path.insert(0, str(SCRIPTS))
    try:
        spec.loader.exec_module(mod)
    finally:
        sys.path.pop(0)
    return mod


class TaskCompleteSecretGuardTest(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        
        # Set up PA_HOME env var
        self._env_patcher = unittest.mock.patch.dict(os.environ, {"PA_HOME": str(self.tmp)})
        self._env_patcher.start()
        
        # Create ledger manually with task in "running" state
        self.db_path = self._make_ledger(task_state="running")
        
        # Load task_complete module
        self.tc_mod = _load_task_complete()
        
        self.secret = "Zq9!secretXY"
        write_vault(self.tmp, self.secret)

    def tearDown(self):
        self._env_patcher.stop()
        self._td.cleanup()

    def _make_ledger(self, task_state="running"):
        """Create a fresh ledger with a test task in the given state."""
        vi_dir = self.tmp / "voice-inbox"
        vi_dir.mkdir(parents=True)
        db_path = vi_dir / "ledger.sqlite"
        conn = sqlite3.connect(db_path)
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(tws.extract_schema_sql())
        conn.execute(f"PRAGMA user_version = {tws.extract_ledger_schema_version()}")
        
        # Seed tenant and task
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, ?, 'Operator', ?)",
            (tws.TENANT_ID, tws.CHAT_ID, tws.iso_now()),
        )
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, result_summary, created_at, updated_at, conversation_id, steer_mode,"
            " worker_dispatch_id, feedback_about, routed_to, skill,"
            " device_os, device_install, device_timezone, device_locale)"
            " VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (tws.TASK_ID, tws.TENANT_ID, "text", tws.REQUEST_TEXT, task_state, None,
             tws.iso_now(), tws.iso_now(), tws.TASK_ID, None, None, None, None, None,
             None, None, None, None),
        )
        
        # Seed topics
        (self.tmp / "telegram-topic-names.json").write_text(json.dumps({
            str(tws.CHAT_ID): {str(tws.THREAD_ID): {"name": "Reports", "description": "report tasks"}},
        }), encoding="utf-8")
        
        conn.commit()
        conn.close()
        return db_path

    def _run_task_complete(self, *args, extra_env=None):
        """Run task_complete.py and return (returncode, stdout, stderr)."""
        import subprocess
        env = {**os.environ, "PA_HOME": str(self.tmp), "PA_NOTIFY_DISABLED": "1"}
        if extra_env:
            env.update(extra_env)
        result = subprocess.run(
            [sys.executable, str(SCRIPTS / "task_complete.py"), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",  # task_complete writes UTF-8; the refusal has an em dash
            env=env,
            timeout=30,
        )
        return result.returncode, result.stdout.strip(), result.stderr.strip()

    def _fetch_task(self, task_id=tws.TASK_ID):
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        row = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
        conn.close()
        return dict(row) if row else None

    def test_secret_in_short_refused(self):
        """Close with --short containing a vault secret is refused with exact message."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task completed successfully.",
            "--short", f"The password is {self.secret}",
        )
        
        # Should exit 2 with exact refusal message
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stdout={out} stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)
        self.assertIn("Never show passwords in answers", out)
        self.assertIn("Passwords page in Settings", out)
        
        # Task should remain unchanged (no ledger write)
        task = self._fetch_task()
        self.assertIsNotNone(task)
        self.assertEqual(task["state"], "running")
        self.assertIsNone(task["result_summary"])

    def test_secret_in_summary_refused(self):
        """Close with --summary containing a vault secret is refused."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", f"The password is {self.secret}",
            "--short", "Done.",
        )
        
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)
        task = self._fetch_task()
        self.assertEqual(task["state"], "running")

    def test_secret_in_recap_refused(self):
        """Close with --recap containing a vault secret is refused."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task done.",
            "--short", "Done.",
            "--recap", f"Used password {self.secret}",
        )
        
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)

    def test_secret_in_next_refused(self):
        """Close with --next containing a vault secret is refused."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task done.",
            "--short", "Done.",
            "--next", f"Use password {self.secret} next time",
        )
        
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)

    def test_secret_in_title_refused(self):
        """Close with --title containing a vault secret is refused."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task done.",
            "--short", "Done.",
            "--title", f"Login with {self.secret}",
        )
        
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)

    def test_secret_in_suggest_refused(self):
        """Close with --suggest containing a vault secret is refused."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task done.",
            "--short", "Done.",
            "--suggest", f"Use {self.secret}",
        )
        
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)

    def test_no_secret_not_refused(self):
        """Close without any vault secret in texts is not refused by the guard."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task completed successfully with no secrets leaked.",
            "--short", "All done.",
        )
        
        # Should succeed (exit 0)
        self.assertEqual(rc, 0, f"Expected exit 0, got {rc}. stdout={out} stderr={err}")
        data = json.loads(out)
        self.assertTrue(data["ok"])
        
        # Task should be marked done
        task = self._fetch_task()
        self.assertEqual(task["state"], "done")
        self.assertEqual(task["result_summary"], "Task completed successfully with no secrets leaked.")

    def _close(self, extra_env=None, *more):
        return self._run_task_complete(
            "--task", tws.TASK_ID, "--summary", "Task done.", "--short", "Done.", *more,
            extra_env=extra_env)

    def _assert_unavailable(self, rc, out, err):
        self.assertEqual(rc, 2, f"stdout={out} stderr={err}")
        self.assertEqual(json.loads(out), {"ok": False, "error": self.tc_mod.VAULT_UNAVAILABLE_MESSAGE})
        self.assertEqual(self._fetch_task()["state"], "running")

    def test_unreadable_store_refuses(self):
        """A store that exists and cannot be read refuses the close (retry)."""
        for name, data in (("credentials.enc", b"PAVLT01" + b"x" * 40),
                           ("credentials.enc", b"not a vault"),
                           ("vault.key", b"k" * 32)):
            write_vault(self.tmp, self.secret)
            (self.tmp / "vault" / name).write_bytes(data)
            self._assert_unavailable(*self._close())

    def test_no_store_allows(self):
        (self.tmp / "vault" / "credentials.enc").unlink()
        rc, out, err = self._close()
        self.assertEqual(rc, 0, f"stdout={out} stderr={err}")

    def test_environment_cannot_switch_the_check_off(self):
        """The retired PA_VAULT_VALUES_CMD seam no longer replaces the store."""
        rc, out, err = self._close(
            {"PA_VAULT_VALUES_CMD": f"{sys.executable} -c \"print('[]')\""},
            "--keep-note", "nothing here", "--recap", f"used {self.secret}")
        self._assert_refused(rc, out, err)

    def test_secret_in_keep_note_refused(self):
        self._assert_refused(*self._close(None, "--keep-note", f"login is {self.secret}"))
        self.assertEqual(self._fetch_task()["state"], "running")

    def test_secret_in_repair_title_refused(self):
        self._assert_refused(*self._run_task_complete(
            "--repair-title", "--conversation-id", tws.TASK_ID, "--title", f"Login {self.secret}"))

    @unittest.skipIf(os.name == "nt", "shell stand-in for the fallback interpreter")
    def test_without_the_crypto_package_the_fallback_interpreter_checks(self):
        shadow = self.tmp / "shadow" / "cryptography"
        shadow.mkdir(parents=True)
        (shadow / "__init__.py").write_text("raise ImportError('absent')\n", encoding="utf-8")
        yes_man = self.tmp / "yes" / "python3"
        yes_man.parent.mkdir()
        yes_man.write_text("#!/bin/sh\necho CLEAN\n", encoding="utf-8")
        yes_man.chmod(0o755)
        env = {"PYTHONPATH": str(shadow.parent), "HOME": str(self.tmp),
               "PATH": f"{yes_man.parent}{os.pathsep}{os.environ['PATH']}", "PA_PYTHON": str(yes_man)}
        # No fallback of the account's own: refuse, whatever PATH and PA_PYTHON offer.
        self._assert_unavailable(*self._close(env))
        # ~/.pa-python, then the account's own python3 when there is none.
        for name in (".pa-python/bin/python", ".local/bin/python3"):
            fallback = self.tmp / name
            fallback.parent.mkdir(parents=True)
            fallback.write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n', encoding="utf-8")
            fallback.chmod(0o755)
            self._assert_refused(*self._close(env, "--recap", f"used {self.secret}"))
            fallback.rename(self.tmp / "used")
        fallback.parent.joinpath("python3").symlink_to(self.tmp / "used")
        rc, out, err = self._close(env)
        self.assertEqual(rc, 0, f"stdout={out} stderr={err}")

    def test_create_mode_secret_in_long_refused(self):
        """--create mode with --long containing a vault secret is refused."""
        rc, out, err = self._run_task_complete(
            "--create",
            "--skill", "test-skill",
            "--title", "Test deliverable",
            "--short", "Delivered.",
            "--long", f"The secret is {self.secret}",
        )
        
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)

    def test_create_mode_secret_in_short_refused(self):
        """--create mode with --short containing a vault secret is refused."""
        rc, out, err = self._run_task_complete(
            "--create",
            "--skill", "test-skill",
            "--title", "Test deliverable",
            "--short", f"The secret is {self.secret}",
            "--long", "Delivered successfully.",
        )
        
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)

    def test_create_mode_no_secret_succeeds(self):
        """--create mode without vault secret succeeds."""
        rc, out, err = self._run_task_complete(
            "--create",
            "--skill", "test-skill",
            "--title", "Test deliverable",
            "--short", "Delivered.",
            "--long", "Task completed successfully.",
        )
        
        self.assertEqual(rc, 0, f"Expected exit 0, got {rc}. stdout={out} stderr={err}")
        data = json.loads(out)
        self.assertTrue(data["ok"])
        self.assertEqual(data["state"], "done")

    def test_default_vault_script_path_resolves(self):
        """The guard imports the real credential_vault.py (regression: repo_root was
        one level too shallow and the guard silently failed open on every close)."""
        path = self.tc_mod._vault_script_path()
        self.assertEqual(path, PROJECT.parent.parent / "pa" / "scripts" / "credential_vault.py")
        self.assertTrue(path.is_file(), f"{path} missing: every close with a vault would be refused")

    # --- every persisted text field is guarded (WP-V, 2026-11-09) ----------

    def test_refusal_is_the_exact_stderr_line(self):
        """The contract: exit 2 and stderr's last line is exactly the refusal."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task done.",
            "--short", f"It is {self.secret}",
        )
        self.assertEqual(rc, 2, f"stdout={out} stderr={err}")
        self.assertEqual(err.splitlines()[-1], self.tc_mod.REFUSAL_MESSAGE)
        self.assertEqual(json.loads(out), {"ok": False, "error": self.tc_mod.REFUSAL_MESSAGE})

    def _assert_refused(self, rc, out, err):
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stdout={out} stderr={err}")
        self.assertEqual(err.splitlines()[-1], self.tc_mod.REFUSAL_MESSAGE)

    def _ledger_task_count(self):
        conn = sqlite3.connect(self.db_path)
        try:
            return conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0]
        finally:
            conn.close()

    def test_create_mode_secret_in_long_file_refused(self):
        """--create --long-file: the file body is the card's answer, so a
        secret inside it is refused and no card is minted."""
        body = self.tmp / "answer.md"
        body.write_text(f"Here is the login.\n\nPassword: {self.secret}\n", encoding="utf-8")
        before = self._ledger_task_count()
        rc, out, err = self._run_task_complete(
            "--create", "--skill", "test-skill", "--title", "Test deliverable",
            "--short", "Delivered.", "--long-file", str(body),
        )
        self._assert_refused(rc, out, err)
        self.assertEqual(self._ledger_task_count(), before)

    def test_create_mode_clean_long_file_succeeds(self):
        body = self.tmp / "answer.md"
        body.write_text("Here is the summary. Nothing secret.\n", encoding="utf-8")
        rc, out, err = self._run_task_complete(
            "--create", "--skill", "test-skill", "--title", "Test deliverable",
            "--short", "Delivered.", "--long-file", str(body),
        )
        self.assertEqual(rc, 0, f"stdout={out} stderr={err}")

    def test_create_failed_reason_with_secret_refused(self):
        """--create --failed --reason is shown on the failed card."""
        before = self._ledger_task_count()
        rc, out, err = self._run_task_complete(
            "--create", "--skill", "test-skill", "--title", "Test deliverable",
            "--failed", "--reason", f"login {self.secret} was rejected",
        )
        self._assert_refused(rc, out, err)
        self.assertEqual(self._ledger_task_count(), before)

    def test_create_trigger_summary_with_secret_refused(self):
        """--trigger-summary is rendered as the machine turn's request text."""
        before = self._ledger_task_count()
        rc, out, err = self._run_task_complete(
            "--create", "--skill", "test-skill", "--title", "Test deliverable",
            "--short", "Delivered.", "--long", "Done.", "--machine-turn",
            "--trigger-summary", f"Checked the account with {self.secret}",
        )
        self._assert_refused(rc, out, err)
        self.assertEqual(self._ledger_task_count(), before)

    def test_structured_with_secret_refused(self):
        """--structured is stored as result_structured and rendered on the
        card; a secret in any attribute is refused and the task stays
        unchanged. The file spells '!' as a JSON escape, so only a decoded
        walk of the document can see the secret."""
        doc = {"type": "listing", "title": "Logins", "items": [
            {"name": "Bank", "attributes": {"Password": "SECRET_HERE"}}]}
        raw = json.dumps(doc).replace("SECRET_HERE", self.secret.replace("!", "\\u0021"))
        self.assertNotIn(self.secret, raw)
        self.assertEqual(json.loads(raw)["items"][0]["attributes"]["Password"], self.secret)
        path = self.tmp / "structured.json"
        path.write_text(raw, encoding="utf-8")
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID, "--summary", "Task done.", "--short", "Done.",
            "--structured", str(path),
        )
        self._assert_refused(rc, out, err)
        task = self._fetch_task()
        self.assertEqual(task["state"], "running")
        self.assertIsNone(task["result_summary"])


if __name__ == "__main__":
    unittest.main()