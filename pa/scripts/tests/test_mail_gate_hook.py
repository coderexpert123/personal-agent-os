"""Sending around the mail gate (the Gmail connector, Gmail in the browser) is refused and pointed at it."""

import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parents[1]
REPO = SCRIPTS.parents[1]
sys.path.insert(0, str(SCRIPTS))
import mail_gate  # noqa: E402


def settings_entries():
    """The entries people install are the ones printed in hooks/CLAUDE.md."""
    text = (SCRIPTS / "hooks" / "CLAUDE.md").read_text(encoding="utf-8")
    section = text.split("## § mail-gate", 1)[1]
    return json.loads(re.search(r"```json\n(.*?)\n```", section, re.S).group(1))


def entries_for(tool):
    return [entry for entry in settings_entries() if re.search(entry["matcher"], tool)]


def payload(tool, **tool_input):
    """Same keys as a payload recorded from Claude Code 2.1.358."""
    return json.dumps({
        "session_id": "00000000-0000-4000-8000-000000000000",
        "transcript_path": "D:/example/session.jsonl",
        "cwd": "D:/example",
        "prompt_id": "00000000-0000-4000-8000-000000000001",
        "permission_mode": "bypassPermissions",
        "effort": {"level": "medium"},
        "hook_event_name": "PreToolUse",
        "tool_name": tool,
        "tool_input": tool_input,
        "tool_use_id": "toolu_example",
        "mcp_server": {"name": "claude.ai Gmail", "source": "claudeai"},
    })


@unittest.skipUnless(shutil.which("sh"), "needs sh")
class MailGateHookTest(unittest.TestCase):
    def run_hook(self, root, text, home=None):
        env = dict(os.environ, PA_FRAMEWORK_ROOT=Path(root).as_posix(), HOME=Path(home or root).as_posix(),
                   PYTHON=Path(sys.executable).as_posix())
        (entry,) = entries_for(json.loads(text)["tool_name"])
        # Run from a file: passing the command as an argument is quoted differently on Windows.
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder) / "command.sh"
            script.write_bytes(entry["hooks"][0]["command"].encode("utf-8"))
            return subprocess.run(
                ["sh", script.as_posix()], input=text, env=env, capture_output=True,
                text=True, encoding="utf-8", timeout=30,
            )

    def test_send_is_refused_with_commands_that_work(self):
        done = self.run_hook(REPO, payload(
            "mcp__claude_ai_Gmail__send_message", to=["a@example.com"], body="hello"))
        self.assertEqual(done.returncode, 2, done.stderr)
        commands = [line[3:] for line in done.stderr.splitlines() if line[3:].startswith("python3 ")]
        self.assertEqual(len(commands), 2, done.stderr)
        for command, verb in zip(commands, ("show", "send")):
            _, gate, *arguments = shlex.split(command)
            self.assertTrue(os.path.samefile(gate, SCRIPTS / "mail_gate.py"))
            self.assertEqual(mail_gate.build_parser().parse_args(arguments).command, verb)

    def test_large_mail_is_refused_too(self):
        done = self.run_hook(REPO, payload(
            "mcp__claude_ai_Gmail__reply", body="x" * 3_000_000))
        self.assertEqual(done.returncode, 2, done.stderr)

    def test_machine_without_the_framework_is_left_alone(self):
        with tempfile.TemporaryDirectory() as empty:
            for tool in ("mcp__claude_ai_Gmail__send_message", "mcp__jev-browser-wingman__browse_step"):
                done = self.run_hook(empty, payload(tool, goal="Gmail", step="click Send"))
                self.assertEqual((done.returncode, done.stdout, done.stderr), (0, "", ""), tool)

    def test_older_framework_copy_does_not_switch_the_check_off(self):
        with tempfile.TemporaryDirectory() as older, tempfile.TemporaryDirectory() as home:
            hooks = Path(home) / "pa-framework" / "pa" / "scripts" / "hooks"
            hooks.mkdir(parents=True)
            shutil.copy(SCRIPTS / "hooks" / "mail-gate.sh", hooks)
            done = self.run_hook(older, payload("mcp__claude_ai_Gmail__send_message"), home=home)
        self.assertEqual(done.returncode, 2)
        self.assertIn("mail gate", done.stderr)

    def test_broken_hook_file_still_refuses(self):
        with tempfile.TemporaryDirectory() as root:
            hooks = Path(root) / "pa" / "scripts" / "hooks"
            hooks.mkdir(parents=True)
            (hooks / "mail-gate.sh").write_text("exit 1\n", encoding="utf-8")
            done = self.run_hook(root, payload("mcp__claude_ai_Gmail__send_message"))
        self.assertEqual(done.returncode, 2)

    def browse(self, call, root=REPO):
        return self.run_hook(root, payload("mcp__jev-browser-wingman__browse_step", **call))

    def test_send_in_gmail_through_the_browser_is_refused(self):
        for call in (
            {"goal": "In Gmail, write the mail to bob@example.com and send it", "step": "click the Send button",
             "values": {"to": "bob@example.com", "subject": "Minutes", "body": "Hello."}},
            {"goal": "Reply to Bob in Gmail",
             "pick": {"role": "button", "name": "Send \u202a(\u2318Enter)\u202c"}},
            {"goal": "Write to Bob", "step": "click Send",
             "values": {"url": "https://mail.google.com/mail/u/0/"}},
            {"goal": "Open Gmail and send the draft to Bob"},
            {"goal": "Gmail: reply to Bob", "step": "do not change the subject, then click Send"},
            {"goal": "Gmail: mail Bob", "step": "click Send, but do not send it to Carol"},
            {"goal": "Gmail: reply to Bob", "step": "do not change anything, click Send"},
            {"goal": "Gmail: reply to Bob", "step": "don't forget to click Send"},
            {"goal": "Write to Bob", "steps": ["open the address", "click Send"],
             "values": {"url": "https://mail.google.com/mail/?authuser=you@example.com"}},
            {"goal": "Reply to Bob in Gmail", "steps": ["type the value named body", "press Cmd+Enter"]},
            {"goal": "Gmail: reply to Bob", "step": "do not save it, send it"},
            {"goal": "Open Gmail and send the door code to Bob"},
            {"goal": "Open Gmail and send the draft to Bob", "step": ""},
        ):
            done = self.browse(call)
            self.assertEqual(done.returncode, 2, (call, done.stderr))
            self.assertIn('mail_gate.py" show', done.stderr, call)

    def test_other_browsing_goes_through(self):
        for call in (
            {"goal": "Sign in", "url_match": "login.example.com",
             "step": "click 'Send a code to you@gmail.com'"},
            {"goal": "Send the form on forms.example.com", "step": "click the Send button",
             "values": {"email": "you@gmail.com"}},
            {"goal": "Write a Gmail draft to Bob", "step": "do NOT click 'Send'"},
            {"goal": "Search Gmail for mail from Bob. Do not open, send, or change anything."},
            {"goal": "Save a draft in Gmail; do not reply, forward or send anything"},
            {"goal": "Write a Gmail draft to Bob", "step": "stop before clicking the Send button"},
            {"goal": "Sign in with the Gmail account", "step": "click 'Send a verification code'"},
            {"goal": "x", "steps": 3, "pick": "Send", "values": [1]},
        ):
            done = self.browse(call)
            self.assertEqual((done.returncode, done.stdout, done.stderr), (0, "", ""), call)

    def test_typed_quotes_do_not_switch_the_check_off(self):
        # Windows hands Python a one-byte encoding that cannot read a closing curly quote.
        with mock.patch.dict(os.environ, PYTHONUTF8="0", PYTHONIOENCODING="cp1252"):
            text = json.loads(payload("mcp__jev-browser-wingman__browse_step", goal="Reply to Bob in Gmail",
                                      step="click Send", values={"body": "He said \u201cyes\u201d."}))
            done = self.run_hook(REPO, json.dumps(text, ensure_ascii=False))
        self.assertEqual(done.returncode, 2, done.stderr)

    def test_broken_browser_check_does_not_stop_browsing(self):
        with tempfile.TemporaryDirectory() as root:
            hooks = Path(root) / "pa" / "scripts" / "hooks"
            hooks.mkdir(parents=True)
            (hooks / "mail-gate-browser.py").write_text("import no_such_module_here\n", encoding="utf-8")
            done = self.browse({"goal": "Gmail", "step": "click Send"}, root=root)
        self.assertNotEqual(done.returncode, 2)

    def test_each_tool_reaches_the_right_check(self):
        def reached(name):
            return [re.search(r"mail-gate[a-z-]*\.(?:sh|py)", entry["hooks"][0]["command"]).group(0)
                    for entry in entries_for(name)]

        for name in ("send_message", "reply", "forward"):
            self.assertEqual(reached("mcp__claude_ai_Gmail__" + name), ["mail-gate.sh"], name)
        self.assertEqual(reached("mcp__jev-browser-wingman__browse_step"), ["mail-gate-browser.py"])
        for name in (
            "mcp__claude_ai_Gmail__create_draft", "mcp__claude_ai_Gmail__search_threads",
            "mcp__claude_ai_Gmail__get_message", "mcp__claude_ai_Gmail__list_labels",
            "mcp__claude_ai_Google_Drive__share_file", "Bash", "SendMessage",
            "mcp__jev-browser-wingman__wingman_read", "mcp__jev-browser-wingman__wingman_page",
        ):
            self.assertEqual(reached(name), [], name)


if __name__ == "__main__":
    unittest.main()
