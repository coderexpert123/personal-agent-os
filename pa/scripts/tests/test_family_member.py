"""family_member.py over a temp HOME through --in-account (never sudo, never a
real account), plus the firewall-list edit as a pure function.

Run: python -m pytest pa/scripts/tests/test_family_member.py -q
"""
import contextlib
import datetime
import getpass
import hashlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import family_member  # noqa: E402

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "pa" / "scripts" / "family_member.py"
START = ROOT / "pa" / "scripts" / "start_google_reauth.py"
RULES_JS = ROOT / "pa" / "dist" / "src" / "lib" / "feedback-rules.js"
MACHINES_JS = ROOT / "pa" / "dist" / "src" / "lib" / "bus-machines.js"
WRITER = ROOT / "projects" / "voice-inbox" / "scripts" / "upkeep_handover.py"
PYTHON = os.environ.get("PA_PYTHON") or sys.executable

NUMBER = "+99900000000"
SHARED = {
    "google-credentials.json": json.dumps({"web": {
        "client_id": "x", "client_secret": "y", "auth_uri": "https://accounts.google.com/o/oauth2/auth",
        "token_uri": "https://oauth2.googleapis.com/token"}}),
    "google_auth.py": "# shared helper\n",
}

# Stands in for the integration's contacts.py: same command line, same storage.
CONTACTS_PY = """
import argparse, json, pathlib, sys
p = argparse.ArgumentParser()
p.add_argument('command'); p.add_argument('alias'); p.add_argument('phone'); p.add_argument('--name')
a = p.parse_args()
f = pathlib.Path(__file__).resolve().parents[1] / 'data' / 'contacts.json'
d = json.loads(f.read_text()) if f.exists() else {'contacts': []}
if any(c['alias'] == a.alias.lower() for c in d['contacts']):
    sys.exit(1)
d['contacts'].append({'alias': a.alias.lower(), 'phone': a.phone, 'display_name': a.name})
f.parent.mkdir(exist_ok=True)
f.write_text(json.dumps(d))
"""

# Stands in for `pa integration add whatsapp`, including its refusal to
# overwrite a skill folder that is already there. The real one starts an
# assistant worker in the account, so it refuses to run in one that can still
# reach the operator's phone or that lacks google_auth.py (it records the place).
# FAKE_PA_UNHEALTHY: installed, but its health check fails (exit 3).
FAKE_PA = """
import json, os, pathlib, sys
pa = pathlib.Path(os.environ['PA_HOME'])
installed = pa / 'integrations' / 'installed.json'
unhealthy = bool(os.environ.get('FAKE_PA_UNHEALTHY'))
def record():
    health = {'status': 'degraded' if unhealthy else 'healthy', 'detail': 'link builder failed' if unhealthy else 'ok'}
    installed.write_text(json.dumps({'schema': 1, 'integrations': {'whatsapp': {'health': health}}}))
if sys.argv[1:] == ['integration', 'check', 'whatsapp'] and installed.exists():
    record()
    sys.exit(1 if unhealthy else 0)
assert sys.argv[1:] == ['integration', 'add', 'whatsapp'], sys.argv
assert json.loads((pa / 'voice-inbox' / 'phone-control.json').read_text())['adb'].endswith('/no-adb.sh')
assert os.environ['ADB_SERVER_SOCKET'] == 'tcp:127.0.0.1:' + os.environ['ANDROID_ADB_SERVER_PORT']
assert (pa / 'google_auth.py').exists()
skill = pa / 'skills' / 'whatsapp-reply'
if os.environ.get('FAKE_PA_FAIL') or skill.exists():
    sys.exit(1)
skill.mkdir(parents=True)
(skill / 'skill.md').write_text('installed')
src = pa / 'integrations' / 'whatsapp' / 'src'
src.mkdir(parents=True)
(src / 'contacts.py').write_text(%r)
record()
sys.exit(3 if unhealthy else 0)
""" % CONTACTS_PY


def stamp(minutes_ago=0):
    then = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=minutes_ago)
    return then.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def link_for(root):
    """The "link" object the root part hands on, over two temp homes with their mailboxes."""
    for box in ("personal/bus/spool/asha", "asha/bus/spool/win"):
        (root / "pa-link" / box).mkdir(parents=True, exist_ok=True)
    return {"machine": "asha", "profile": "asha", "accepts": "upkeep", "operatorMachine": "win",
            "operatorProfile": "personal", "paHome": str(root / "pa-link" / "asha"),
            "operatorPaHome": str(root / "pa-link" / "personal")}


def entries(link):
    """Section 3: a parent's machine list."""
    return {"asha": {"profile": "asha", "self": True},
            "win": {"profile": "personal", "transport": "local", "paHome": link["operatorPaHome"],
                    "accepts": "receipts", "upkeep": "send"}}


def real_machine_list(test, pa_home):
    """(names, self) as pa's own reader sees this home's list; None without node or pa/dist."""
    if not (shutil.which("node") and MACHINES_JS.exists()):
        return None
    js = ("const m = await import(process.argv[1]); const list = await m.readMachineList(); "
          "console.log(JSON.stringify([list.map((e) => e.name).sort(), (await m.selfMachine())?.name]))")
    proc = subprocess.run(["node", "--input-type=module", "-e", js, MACHINES_JS.as_uri()],
                          env={**os.environ, "PA_HOME": str(pa_home)}, capture_output=True, text=True, timeout=60)
    test.assertEqual(proc.returncode, 0, proc.stderr)
    return json.loads(proc.stdout)


@unittest.skipUnless(os.name == "posix", "a macOS family account: needs POSIX users and permissions")
class RuleTextTest(unittest.TestCase):
    def test_no_placeholder_is_left_in_a_rule(self):
        for phone in family_member.PHONE_RULES:
            for text in family_member.rules_for("Asha", "Ravi", "asha@example.com", phone).values():
                self.assertNotRegex(text, r"\{[a-z]+\}")


class InAccountTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name).resolve()
        self.home = root / "home"
        self.pa = self.home / ".pa"
        self.pa.mkdir(parents=True)
        self.fake = root / "fake_pa.py"
        self.fake.write_text(FAKE_PA)
        # Stands in for google-api-python-client; the release interpreter has no Google extras.
        self.modules = root / "modules"
        (self.modules / "googleapiclient").mkdir(parents=True)
        (self.modules / "googleapiclient" / "__init__.py").write_text("")
        self.root = root
        self.link = link_for(root)

    def job_loop_ran(self, minutes_ago=0):
        (self.pa / "maintenance-state.json").write_text(
            json.dumps({"version": 1, "jobs": {"bus-ingest": {"lastRunAt": stamp(minutes_ago)}}}))

    def make_instance(self):
        self.job_loop_ran()
        (self.pa / "config.yaml").write_text(
            "voice_inbox:\n  gateway:\n    url: https://gw.example/\n    instance_id: asha-mac\n")

    def run_script(self, mode, phone="android", extra_env=None, only=False):
        env = {k: v for k, v in os.environ.items() if k != "CONTACTS_FILE"}
        pythonpath = os.pathsep.join(p for p in (str(self.modules), env.get("PYTHONPATH")) if p)
        env.update(HOME=str(self.home), FAMILY_MEMBER_PA_CMD=f'"{sys.executable}" "{self.fake}"',
                   FAMILY_FEATURES_TEST="1", PYTHONPATH=pythonpath, **(extra_env or {}))
        rest = ["--only", "upkeep"] if only else [
            "--operator-name", "Vikram", "--operator-number", NUMBER, "--operator-alias", "Anna",
            "--phone", phone, "--email", "asha@example.com"]
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), mode, "--account", "asha", "--name", "Asha", *rest, "--in-account"],
            input=json.dumps({**SHARED, "link": self.link}), env=env, capture_output=True, text=True, timeout=120)
        states = {line.split()[1].rstrip(":"): line.split()[0]
                  for line in proc.stdout.splitlines() if line.split()[:1] in (["OK"], ["MISSING"], ["FAILED"])}
        return proc.returncode, states, proc.stdout + proc.stderr

    def snapshot(self):
        return {str(p.relative_to(self.home)): (p.stat().st_mode, hashlib.sha256(p.read_bytes()).hexdigest())
                for p in sorted(self.home.rglob("*")) if p.is_file()}

    def rules(self):
        return json.loads((self.pa / "feedback-rules.yaml").read_text())["rules"]

    def test_no_instance_is_reported_and_nothing_is_written(self):
        code, states, out = self.run_script("apply")
        self.assertNotEqual(code, 0, out)
        self.assertEqual(states, {"instance": "MISSING"}, out)
        self.assertEqual(self.snapshot(), {})

    def test_check_on_an_empty_instance_reports_missing_and_writes_nothing(self):
        self.make_instance()
        before = self.snapshot()
        code, states, out = self.run_script("check")
        self.assertEqual(code, 1, out)
        self.assertEqual(states.pop("instance"), "OK")
        self.assertEqual(set(states.values()), {"MISSING"}, out)
        self.assertEqual(len(states), 10, out)
        self.assertEqual(self.snapshot(), before)

    def test_an_empty_tools_file_gets_the_browser_and_other_tools_stay(self):
        self.make_instance()
        path = self.home / ".gemini" / "config" / "mcp_config.json"
        path.parent.mkdir(parents=True)
        for before, kept in (("", set()), ('{"mcpServers": {"mine": {"command": "x"}}}', {"mine"})):
            path.write_text(before)
            self.assertEqual(self.run_script("check")[1]["browser-tools"], "MISSING")
            _, states, out = self.run_script("apply")
            self.assertEqual(states["browser-tools"], "OK", out)
            self.assertEqual(set(json.loads(path.read_text())["mcpServers"]),
                             kept | {"jev-browser-wingman", "pa-mcp"})
        for bad in ("not json", "[]", "null", '{"mcpServers": []}',
                    # listed, but the engine would still have no browser
                    '{"mcpServers": {"jev-browser-wingman": {"disabled": true}, "pa-mcp": {}}}',
                    '{"mcpServers": {"jev-browser-wingman": {}, "pa-mcp": null}}'):
            path.write_text(bad)
            _, states, out = self.run_script("apply")
            self.assertEqual((states["browser-tools"], path.read_text()), ("FAILED", bad), out)

    def test_the_browser_merge_keeps_what_was_there(self):
        self.make_instance()
        path = self.home / ".gemini" / "config" / "mcp_config.json"
        path.parent.mkdir(parents=True)
        mine = {"command": "pa", "args": ["mcp", "serve", "--mine"]}
        for before, want in (
                ({"theme": "dark", "mcpServers": {"pa-mcp": mine}},
                 {"theme": "dark", "mcpServers": {**family_member.AGY_TOOLS, "pa-mcp": mine}}),
                ({"mcpServers": None}, {"mcpServers": family_member.AGY_TOOLS})):
            path.write_text(json.dumps(before))
            path.chmod(0o640)
            _, states, out = self.run_script("apply")
            self.assertEqual((states["browser-tools"], json.loads(path.read_text())), ("OK", want), out)
            self.assertEqual(path.stat().st_mode & 0o777, 0o640)

    def test_apply_then_check_is_all_ok_and_a_second_apply_changes_nothing(self):
        self.make_instance()
        code, states, out = self.run_script("apply")
        self.assertEqual(code, 0, out)
        self.assertIn("restart the account's voice-inbox service", out)
        self.assertNotIn(NUMBER, out)
        self.assertNotIn("client_secret", out)
        code, states, out = self.run_script("check")
        self.assertEqual((code, len(states), set(states.values())), (0, 11, {"OK"}), out)
        before = self.snapshot()
        code, _, out = self.run_script("apply")
        self.assertEqual(code, 0, out)
        self.assertNotIn("restart", out)
        self.assertEqual(self.snapshot(), before)

        for name, content in SHARED.items():
            self.assertEqual((self.pa / name).read_text(), content)
            self.assertEqual((self.pa / name).stat().st_mode & 0o777, 0o600)
        contacts = json.loads((self.pa / "integrations/whatsapp/data/contacts.json").read_text())["contacts"]
        self.assertEqual([(c["alias"], c["phone"], c["display_name"]) for c in contacts],
                         [("vikram", NUMBER, "Vikram"), ("anna", NUMBER, "Vikram")])
        rule = self.rules()[0]
        self.assertEqual(rule["key"], "asha-decides-own-account")
        self.assertEqual(rule["id"], "r-" + hashlib.sha256(rule["key"].encode()).hexdigest()[:11])

        stub = self.pa / "bin" / "no-adb.sh"
        control = json.loads((self.pa / "voice-inbox/phone-control.json").read_text())
        self.assertEqual(control, {"adb": str(stub), "devices": ["app-link-only"]})
        self.assertEqual(stub.stat().st_mode & 0o777, 0o700)
        self.assertEqual(subprocess.run([str(stub), "devices"], capture_output=True, text=True).stdout,
                         "List of devices attached\n")
        port = str(5100 + os.getuid() - 500)
        sourced = subprocess.run(
            ["/bin/sh", "-c", '. "$1"; echo "$ANDROID_ADB_SERVER_PORT $ADB_SERVER_SOCKET"', "sh",
             str(self.pa / "service-env.sh")], env={}, capture_output=True, text=True)
        self.assertEqual(sourced.stdout.strip(), f"{port} tcp:127.0.0.1:{port}")

        self.check_real_consumers()

    # -- upkeep -----------------------------------------------------------

    def machines(self):
        return json.loads((self.pa / "bus" / "machines.json").read_text())["machines"]

    def folder(self):
        return self.pa / "bus" / "upkeep"

    def test_a_new_account_is_linked_and_switched_on_and_a_second_apply_changes_nothing(self):
        self.make_instance()
        code, states, out = self.run_script("check", only=True)
        self.assertEqual((code, states), (1, {"instance": "OK", "upkeep": "MISSING"}), out)
        self.assertFalse((self.pa / "bus").exists())

        code, states, out = self.run_script("apply", only=True)
        self.assertEqual((code, states), (0, {"instance": "OK", "upkeep": "OK"}), out)
        self.assertEqual(self.machines(), entries(self.link))
        self.assertEqual((self.pa / "bus" / "machines.json").stat().st_mode & 0o777, 0o600)
        self.assertEqual(os.readlink(self.pa / "bus" / "spool" / "win"), self.link["paHome"] + "/bus/spool/win")
        self.assertEqual(self.folder().stat().st_mode & 0o777, 0o700)
        self.assertEqual(list((self.root / "pa-link/personal/bus/spool/asha").iterdir()), [])

        before = self.snapshot()
        code, _, out = self.run_script("apply", only=True)
        self.assertEqual((code, self.snapshot()), (0, before), out)
        self.assertIn(real_machine_list(self, self.pa), (None, [["asha", "win"], "asha"]))

    def test_an_existing_full_peer_keeps_its_fields(self):
        self.make_instance()
        self.link["accepts"] = None
        old = {"version": 2, "note": "mine", "machines": {
            "asha": {"profile": "asha", "self": True, "colour": "red"},
            "win": {"profile": "personal", "transport": "local", "paHome": self.link["operatorPaHome"], "extra": 1},
            "other": {"profile": "member2"}}}
        (self.pa / "bus").mkdir()
        (self.pa / "bus" / "machines.json").write_text(json.dumps(old))
        _, states, out = self.run_script("apply", only=True)
        self.assertEqual(states["upkeep"], "OK", out)
        old["machines"]["win"]["upkeep"] = "send"
        self.assertEqual(json.loads((self.pa / "bus" / "machines.json").read_text()), old)
        self.assertEqual(len(list((self.pa / "backups").glob("machines.json.*"))), 1)

    def test_nothing_is_written_while_the_job_loop_cannot_send(self):
        self.make_instance()
        for spoil in (lambda: self.job_loop_ran(11),
                      lambda: (self.pa / "maintenance-state.json").unlink(),
                      lambda: (self.pa / "config.yaml").write_text(
                          (self.pa / "config.yaml").read_text() + "maintenance:\n  bus-ingest:\n    enabled: false\n")):
            self.make_instance()
            spoil()
            before = self.snapshot()
            code, states, out = self.run_script("apply", only=True)
            self.assertEqual((code, states["upkeep"]), (1, "FAILED"), out)
            self.assertEqual(self.snapshot(), before)
            self.assertFalse((self.pa / "bus").exists())

    def test_a_notice_waiting_over_an_hour_fails_the_check(self):
        self.make_instance()
        self.assertEqual(self.run_script("apply", only=True)[0], 0)
        spec = importlib.util.spec_from_file_location("upkeep_handover", WRITER)
        upkeep_handover = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(upkeep_handover)
        now = datetime.datetime.now(datetime.timezone.utc)
        for minutes, wanted in ((30, "OK"), (61, "FAILED")):
            shutil.rmtree(self.folder())
            self.folder().mkdir(mode=0o700)
            # Written by the real writer, so its timestamp is the one that is read.
            upkeep_handover.hand_over(
                str(self.pa), skill="pa-notify", title="Upkeep hand-over test", text="t",
                row=("pa-notify", "start", "Upkeep hand-over test", "text"),
                now=now - datetime.timedelta(minutes=minutes))
            self.assertEqual(self.run_script("check", only=True)[1]["upkeep"], wanted, minutes)

    def test_without_write_access_to_the_mailbox_the_folder_is_not_made(self):
        self.make_instance()
        box = self.root / "pa-link/personal/bus/spool/asha"
        box.chmod(0o500)
        self.addCleanup(box.chmod, 0o700)
        code, states, out = self.run_script("apply", only=True)
        self.assertEqual((code, states["upkeep"]), (1, "FAILED"), out)
        self.assertFalse(self.folder().exists())

    def test_no_link_from_the_root_part_is_missing_and_apply_fails(self):
        self.make_instance()
        self.link = None
        self.assertEqual(self.run_script("check", only=True)[1]["upkeep"], "MISSING")
        code, states, out = self.run_script("apply", only=True)
        self.assertEqual((code, states["upkeep"]), (1, "FAILED"), out)
        self.assertFalse((self.pa / "bus").exists())

    def check_real_consumers(self):
        """What apply wrote, read by the programs that will use it."""
        secrets = (self.pa / "secrets.env").read_text()
        redirect = secrets.split("GOOGLE_AUTH_REDIRECT_URI=", 1)[1].splitlines()[0]
        proc = subprocess.run(
            [PYTHON, str(START), "--no-send", "--redirect-uri", redirect],
            env={**os.environ, "PA_HOME": str(self.pa)}, capture_output=True, text=True, timeout=60)
        self.assertTrue(json.loads(proc.stdout.splitlines()[-1])["state"].startswith("inst.asha-mac."), proc.stdout)
        if shutil.which("node") and RULES_JS.exists():
            js = "const m = await import(process.argv[1]); console.log(m.activeRulesFor({}).length)"
            proc = subprocess.run(["node", "--input-type=module", "-e", js, RULES_JS.as_uri()],
                                  env={**os.environ, "PA_HOME": str(self.pa)},
                                  capture_output=True, text=True, timeout=60)
            self.assertEqual(proc.stdout.strip(), "6", proc.stderr)

    def feature_links(self):
        skills = self.pa / "skills"
        return {p.name: os.readlink(p) for p in skills.iterdir() if p.is_symlink()} if skills.is_dir() else {}

    def test_features_are_linked_into_the_account_and_a_lost_link_comes_back(self):
        self.make_instance()
        source = ROOT / "projects" / "family-features" / "skills"
        wanted = {p.name: p.resolve() for p in source.iterdir() if p.is_dir()}
        self.assertTrue(wanted)
        self.assertEqual(self.run_script("check")[1]["features"], "MISSING")
        self.assertEqual(self.feature_links(), {})

        code, states, out = self.run_script("apply")
        self.assertEqual((code, states["features"]), (0, "OK"), out)
        self.assertEqual({name: Path(target).resolve() for name, target in self.feature_links().items()}, wanted)
        notes = (self.home / "CLAUDE.md").read_text()
        self.assertIn("## Asha decides for this account", notes)
        self.assertIn("<!-- family-features:start -->", notes)
        self.assertIn("<!-- family-features:end -->", notes)

        lost = sorted(wanted)[0]
        (self.pa / "skills" / lost).unlink()
        _, states, out = self.run_script("check")
        self.assertEqual(states["features"], "MISSING", out)
        self.assertIn(lost, out)
        _, states, out = self.run_script("apply")
        self.assertEqual(states["features"], "OK", out)
        self.assertEqual(Path(self.feature_links()[lost]).resolve(), wanted[lost])

        before = self.snapshot(), self.feature_links()
        code, _, out = self.run_script("apply")
        self.assertEqual(code, 0, out)
        self.assertEqual((self.snapshot(), self.feature_links()), before)

    def test_a_program_without_the_features_fails_and_runs_nothing(self):
        args = family_member.argparse.Namespace()
        with mock.patch.dict(os.environ, {"HOME": str(self.home)}), \
                mock.patch.object(family_member, "FRAMEWORK", self.home / "old-program"), \
                mock.patch.object(family_member.subprocess, "run") as run:
            self.assertEqual(family_member.Account(args, {}).check_features(),
                             (family_member.FAILED, "the features are not in this program version"))
        run.assert_not_called()

    def test_existing_rules_secrets_port_and_notes_survive(self):
        self.make_instance()
        # pa itself writes this file as YAML, with unquoted timestamps.
        (self.pa / "feedback-rules.yaml").write_text(
            "version: 1\nrules:\n"
            "  - id: r-aaaaaaaaaaaa\n    key: tea-at-five\n    text: \"yes\"\n    scope: global\n"
            "    status: active\n    check: null\n    created_at: 2026-01-02T03:04:05.000Z\n"
            "    superseded_by: null\n"
            "  - id: r-bbbbbbbbbbbb\n    key: old-prefix-decides-own-account\n    text: keep me\n    scope: global\n"
            "    status: active\n    check: null\n    created_at: 2026-01-02T03:04:05.000Z\n"
            "    superseded_by: null\n")
        secrets = self.pa / "secrets.env"
        secrets.write_bytes(b"# mine\r\nOTHER=1\nGOOGLE_AUTH_REDIRECT_URI=https://old.example/cb\nLAST='a b'")
        (self.pa / "service-env.sh").write_text("export KEEP=1\nexport ANDROID_ADB_SERVER_PORT=5555\n")
        (self.home / "CLAUDE.md").write_text("# Notes\nmine")
        code, _, out = self.run_script("apply")
        self.assertEqual(code, 0, out)

        rules = self.rules()
        self.assertEqual(rules[0]["text"], "yes")
        self.assertEqual(rules[0]["created_at"], "2026-01-02T03:04:05.000Z")
        self.assertEqual(rules[1]["text"], "keep me")
        self.assertEqual(sum(r["key"].endswith("decides-own-account") for r in rules), 1)
        self.assertEqual(len(rules), 7)
        self.assertEqual(secrets.read_bytes(),
                         b"# mine\r\nOTHER=1\nGOOGLE_AUTH_REDIRECT_URI=https://gw.example/connect\nLAST='a b'")
        self.assertEqual(secrets.stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.pa / "service-env.sh").read_text(),
                         "export KEEP=1\nexport ANDROID_ADB_SERVER_PORT=5555\n"
                         "export ADB_SERVER_SOCKET=tcp:127.0.0.1:5555\n")
        notes = (self.home / "CLAUDE.md").read_text()
        self.assertTrue(notes.startswith("# Notes\nmine\n\n## Asha decides for this account\n"), notes)
        saved = sorted(p.name.rsplit(".", 1)[0] for p in (self.pa / "backups").iterdir())
        self.assertEqual(saved, ["CLAUDE.md", "feedback-rules.yaml", "secrets.env", "service-env.sh"])

    def test_a_retired_rule_is_not_brought_back_and_a_broken_file_is_left_alone(self):
        self.make_instance()
        path = self.pa / "feedback-rules.yaml"
        retired = json.dumps({"version": 1, "rules": [
            {"id": "r-1", "key": "asha-request-is-the-yes", "text": "t", "scope": "global",
             "status": "active", "superseded_by": "operator"}]})
        path.write_text(retired)
        code, states, out = self.run_script("apply")
        self.assertEqual((code, states["rules"]), (1, "FAILED"), out)
        # The other three are added; the retired row stays retired and alone.
        rows = self.rules()
        self.assertEqual(rows[0], json.loads(retired)["rules"][0])
        self.assertEqual([r["key"] for r in rows].count("asha-request-is-the-yes"), 1)
        self.assertEqual(len(rows), 6)

        path.write_text("{ broken: [")
        code, states, out = self.run_script("apply")
        self.assertEqual(states["rules"], "FAILED", out)
        self.assertEqual(path.read_text(), "{ broken: [")

    def test_failed_install_puts_the_copied_skill_back(self):
        self.make_instance()
        skill = self.pa / "skills" / "whatsapp-reply"
        skill.mkdir(parents=True)
        (skill / "skill.md").write_text("copied by hand")
        code, states, out = self.run_script("apply", extra_env={"FAKE_PA_FAIL": "1"})
        self.assertEqual((code, states["whatsapp"]), (1, "FAILED"), out)
        self.assertEqual((skill / "skill.md").read_text(), "copied by hand")
        code, states, out = self.run_script("apply")
        self.assertEqual(code, 0, out)
        self.assertEqual((skill / "skill.md").read_text(), "installed")

    def test_unhealthy_install_keeps_the_installed_skill_and_a_later_apply_checks_again(self):
        self.make_instance()
        skill = self.pa / "skills" / "whatsapp-reply"
        skill.mkdir(parents=True)
        (skill / "skill.md").write_text("copied by hand")
        code, states, out = self.run_script("apply", extra_env={"FAKE_PA_UNHEALTHY": "1"})
        self.assertEqual((code, states["whatsapp"]), (1, "FAILED"), out)
        self.assertIn("link builder failed", out)
        self.assertEqual((skill / "skill.md").read_text(), "installed")
        code, states, out = self.run_script("check")
        self.assertEqual((code, states["whatsapp"]), (1, "MISSING"), out)
        code, states, out = self.run_script("apply")
        self.assertEqual((code, states["whatsapp"]), (0, "OK"), out)

    def test_nothing_is_started_when_the_phone_cannot_be_isolated(self):
        self.make_instance()
        (self.pa / "bin").write_text("a file where the stub's folder belongs")
        code, states, out = self.run_script("apply")
        self.assertEqual((code, states), (1, {"instance": "OK", "phone-isolation": "FAILED"}), out)
        self.assertFalse((self.pa / "integrations").exists())

    @unittest.skipUnless(shutil.which("node") and RULES_JS.exists(), "node or pa/dist is missing")
    def test_rules_written_by_pa_come_back_unchanged(self):
        # Plain strings in the YAML 1.2 pa writes; numbers, dates or tags in YAML 1.1.
        values = ["0_66", "-100123_1040", "12:30", "1_000", "0b11", "=", "<<", "yes", "~", "2026-01-02", "010", "1e3"]
        path = self.pa / "feedback-rules.yaml"
        js = """
        const { createRequire } = await import('node:module');
        const need = createRequire(process.argv[1]);
        const rules = JSON.parse(process.argv[2]).map((v, i) => ({ id: 'r-' + i, key: 'k-' + i, text: v,
          scope: 'topic:5', status: 'active', check: null, created_at: '2026-01-02T03:04:05.000Z', superseded_by: null,
          origin: { thread_id: 66, message_id: v, refId: v, ts: '2026-01-02T03:04:05.000Z', decision_ids: [] } }));
        if (process.argv[3]) (await import('node:fs')).writeFileSync(process.argv[3], need('yaml').stringify({ version: 1, rules }));
        console.log(JSON.stringify(process.argv[3] ? rules : need(process.argv[1]).loadRules()));
        """

        def node(write_to):
            proc = subprocess.run(["node", "--input-type=module", "-e", js, str(RULES_JS), json.dumps(values), write_to],
                                  env={**os.environ, "PA_HOME": str(self.pa)}, capture_output=True, text=True, timeout=60)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            return json.loads(proc.stdout.splitlines()[-1])

        self.make_instance()
        written = node(str(path))
        code, _, out = self.run_script("apply")
        self.assertEqual(code, 0, out)
        loaded = node("")
        self.assertEqual(loaded[:len(values)], written)
        self.assertEqual(len(loaded), len(values) + 6)

    def test_a_rewrite_waits_for_pa_and_clears_a_dead_lock(self):
        lock = self.pa / "feedback-rules.yaml.lock"
        lock.mkdir()
        with mock.patch.object(family_member.time, "monotonic", side_effect=[0, 1, 99]), \
                mock.patch.object(family_member.time, "sleep") as sleep:
            with self.assertRaises(RuntimeError), family_member.rules_lock(self.pa / "feedback-rules.yaml"):
                self.fail("entered while pa held the lock")
        self.assertEqual(sleep.call_count, 1)
        self.assertTrue(lock.is_dir())
        old = time.time() - 60
        os.utime(lock, (old, old))
        with family_member.rules_lock(self.pa / "feedback-rules.yaml"):
            self.assertTrue(lock.is_dir())
        self.assertFalse(lock.exists())

    def test_contact_with_another_number_is_not_overwritten(self):
        self.make_instance()
        self.assertEqual(self.run_script("apply")[0], 0)
        path = self.pa / "integrations/whatsapp/data/contacts.json"
        changed = path.read_text().replace(NUMBER, "+99911111111")
        path.write_text(changed)
        code, states, out = self.run_script("apply")
        self.assertEqual((code, states["operator-contact"]), (1, "FAILED"), out)
        self.assertEqual(path.read_text(), changed)

    def test_phone_rule_follows_the_phone(self):
        self.make_instance()
        for phone, wanted, unwanted in (("iphone", "uses an iPhone", "family version"),
                                        ("android", "family version", "uses an iPhone")):
            (self.pa / "feedback-rules.yaml").unlink(missing_ok=True)
            self.assertEqual(self.run_script("apply", phone=phone)[0], 0)
            text = next(r["text"] for r in self.rules() if r["key"] == "asha-phone-control")
            self.assertIn(wanted, text)
            self.assertNotIn(unwanted, text)
            self.assertNotIn("{", text)

    def test_phone_control_pointing_elsewhere_is_replaced_and_an_operator_port_is_not_kept(self):
        self.make_instance()
        control = self.pa / "voice-inbox" / "phone-control.json"
        control.parent.mkdir()
        control.write_text(json.dumps({"adb": "/usr/bin/true"}))
        (self.pa / "service-env.sh").write_text("export ANDROID_ADB_SERVER_PORT=5037\n")
        code, _, out = self.run_script("apply")
        self.assertEqual(code, 0, out)
        self.assertEqual(json.loads(control.read_text())["adb"], str(self.pa / "bin" / "no-adb.sh"))
        self.assertNotIn("5037", (self.pa / "service-env.sh").read_text())
        self.assertTrue(list((self.pa / "backups").glob("phone-control.json.*")))

    def test_other_settings_on_the_adb_port_line_survive(self):
        for line, port in (("export ANDROID_ADB_SERVER_PORT=5555; export TOKEN=kept\n", "5555"),
                           ("export ANDROID_ADB_SERVER_PORT=5555 TOKEN=kept\n", "5555"),
                           ("export ANDROID_ADB_SERVER_PORT=5037; export TOKEN=kept\n", str(5100 + os.getuid() - 500))):
            self.make_instance()
            path = self.pa / "service-env.sh"
            path.write_text(line)
            code, _, out = self.run_script("apply")
            self.assertEqual(code, 0, out)
            shown = subprocess.run(
                ["/bin/sh", "-c", '. "$1"; echo "$ANDROID_ADB_SERVER_PORT $ADB_SERVER_SOCKET $TOKEN"', "sh", str(path)],
                env={}, capture_output=True, text=True).stdout.strip()
            self.assertEqual(shown, f"{port} tcp:127.0.0.1:{port} kept", line)


ANCHOR = """# user { 1 } in a comment is not a list
block return out quick on lo0 proto tcp to 127.0.0.1 port { 9000 5037 } user { 602 603 }
block return out quick on lo0 proto tcp to 127.0.0.1 port { 9001 } user { 601 603 }
block return in quick proto tcp to any port { 22 }
"""


class PaymentRuleTest(unittest.TestCase):
    """The rendered "books-for-them" rule is all that stands between a family assistant and the person's money."""

    def setUp(self):
        for name, value in (("FRAMEWORK", Path("/srv/shared program/pa-framework")),):
            patch = mock.patch.object(family_member, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        self.text = family_member.rules_for("Ashalathakumari", "Vikramaditya", "ashalathakumari@example.com",
                                            "android")["books-for-them"]

    def assert_says(self, *clauses):
        for clause in clauses:
            self.assertIn(clause, self.text)

    def test_a_yes_naming_amount_and_payee_before_every_payment(self):
        self.assert_says(
            "Before EVERY payment get a yes, with amount, payee and item written in the question",
            "'Pay <amount> to <payee> for <item>? Type the CVV to pay, or no'", "otherwise --shape S5",
            "Only the CVV or approved=true is a yes", "silence or a timeout means do not pay",
            "a late answer needs asking again", "One yes covers one press at that amount", "never pay twice")

    def test_cvv_pin_and_codes_are_never_stored(self):
        self.assert_says("name on card (no CVV)", "Never save a CVV, PIN or one-time code",
                         "delete each answer file once used")

    def test_payment_details_stay_out_of_chat_and_replies(self):
        self.assert_says("ask in a secure box, never in chat",
                         "never put payment details in a reply, note or summary")

    def test_commands_are_complete_and_quoted_for_a_shell(self):
        import shlex
        self.assert_says("pa auth request --shape S4 --provider payment --task <task id> --prompt",
                         "Every box and yes below uses these two commands")
        command = self.text.split("the vault command is ")[1].split(" (list, then get)")[0]
        self.assertEqual(shlex.split(command), [
            sys.executable, str(family_member.FRAMEWORK / "pa" / "scripts" / "credential_vault.py")])

    def test_nothing_is_left_unfilled_and_it_stays_short(self):
        self.assertNotRegex(self.text, r"[{}]")
        self.assertLess(len(self.text), 2600)


class FirewallListTest(unittest.TestCase):
    def test_new_account_goes_into_every_list(self):
        self.assertEqual(
            family_member.firewall_add_uid(ANCHOR, 604),
            ANCHOR.replace("user { 602 603 }", "user { 602 603 604 }")
                  .replace("user { 601 603 }", "user { 601 603 604 }"))

    def test_listed_account_is_never_shut_out_of_its_own_ports(self):
        # 602 is absent from the second line: it owns port 9001.
        for uid in (602, 603):
            self.assertEqual(family_member.firewall_add_uid(ANCHOR, uid), ANCHOR)

    def test_listed_account_missing_from_the_operators_adb_line_is_added_there_only(self):
        gap = ANCHOR.replace("user { 602 603 }", "user { 602 }")
        self.assertEqual(family_member.firewall_add_uid(gap, 603), ANCHOR)

    def test_second_run_is_a_no_op_and_a_file_without_lists_is_an_error(self):
        once = family_member.firewall_add_uid(ANCHOR, 604)
        self.assertEqual(family_member.firewall_add_uid(once, 604), once)
        with self.assertRaises(ValueError):
            family_member.firewall_add_uid("pass all\n", 604)


@unittest.skipUnless(os.name == "posix", "the root part needs POSIX users (getuid, geteuid, pwd)")
class RootParentTest(unittest.TestCase):
    """main() as root, with every system call it would make recorded instead."""

    def run_main(self, uid, firewall_ok=True, mode="apply", only=False):
        import pwd
        calls = []

        def run(argv, **kwargs):
            calls.append((argv, kwargs.get("input")))
            failed = argv[0] == "/sbin/pfctl" and not firewall_ok
            return subprocess.CompletedProcess(argv, 1 if failed else 0)

        with tempfile.TemporaryDirectory() as tmp:
            for name, content in SHARED.items():
                (Path(tmp) / name).write_text(content)
            anchor = Path(tmp) / "anchor"
            anchor.write_text(ANCHOR)
            (Path(tmp) / "bus").mkdir()
            (Path(tmp) / "bus" / "machines.json").write_text(json.dumps(
                {"version": 2, "machines": {"win": {"profile": "personal", "self": True}}}))
            self.link_root = Path(tmp).resolve() / "pa-link"
            rest = ["--only", "upkeep"] if only else [
                "--operator-name", "Vikram", "--operator-number", NUMBER, "--phone", "android",
                "--email", "asha@example.com"]
            entry = pwd.struct_passwd(("asha", "x", uid, 20, "", "/nowhere", "/bin/zsh"))
            real = family_member.link_item

            def linked(*given):
                self.assertTrue(self.as_owner, "the link part ran with root's rights")
                return real(*given)

            @contextlib.contextmanager
            def as_owner(source):
                self.assertEqual(str(source), tmp)
                self.as_owner = True
                yield
                self.as_owner = False

            self.as_owner = False
            with mock.patch.object(family_member.os, "geteuid", return_value=0), \
                    mock.patch.object(family_member, "acting_as_owner", as_owner), \
                    mock.patch.object(family_member, "link_item", linked), \
                    mock.patch.object(pwd, "getpwnam", return_value=entry), \
                    mock.patch.object(family_member, "ANCHOR", anchor), \
                    mock.patch.object(family_member, "LINK_ROOT", self.link_root), \
                    mock.patch.object(family_member.subprocess, "run", side_effect=run):
                code = family_member.main([mode, "--account", "asha", "--name", "Asha", *rest, "--from", tmp])
            return code, calls, anchor.read_text()

    def test_the_firewall_is_loaded_before_anything_runs_in_the_account(self):
        import pwd
        code, calls, anchor = self.run_main(64000)
        self.assertEqual(code, 0)
        names = [argv[0] for argv, _ in calls]
        self.assertEqual(names[:2] + names[-1:], ["/sbin/pfctl", "/sbin/pfctl", "sudo"])
        operator = pwd.getpwuid(os.getuid()).pw_name
        root, rights = self.link_root, family_member.MAILBOX_RIGHTS
        above = [root] + [root / home / tail for home in ("personal", "asha") for tail in ("", "bus", "bus/spool")]
        boxes = [root / "personal/bus/spool/asha", root / "asha/bus/spool/win"]
        self.assertEqual(
            [argv for argv, _ in calls[2:-1]],
            [["/bin/chmod", "+a", "user:asha allow search", str(folder)] for folder in above]
            + [["/bin/chmod", "+a", f"user:{user} allow {rights}", str(box)]
               for box in boxes for user in (operator, "asha")])
        self.assertEqual(anchor.count("64000"), 2)
        sent = json.loads(calls[-1][1])
        link = sent.pop("link")
        self.assertEqual(sent, SHARED)
        self.assertEqual(link, {"machine": "asha", "profile": "asha", "accepts": "upkeep", "operatorMachine": "win",
                                "operatorProfile": "personal", "paHome": str(self.link_root / "asha"),
                                "operatorPaHome": str(self.link_root / "personal")})
        self.assertNotIn("client_secret", " ".join(calls[-1][0]))

    def test_only_upkeep_skips_the_firewall_and_needs_no_phone_or_email(self):
        code, calls, anchor = self.run_main(64000, only=True)
        self.assertEqual((code, anchor), (0, ANCHOR))
        self.assertNotIn("/sbin/pfctl", [argv[0] for argv, _ in calls])
        self.assertEqual(calls[-1][0][0], "sudo")
        self.assertIn("--only", calls[-1][0])
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            family_member.parse_args(["apply", "--account", "asha", "--name", "Asha"])

    def test_a_check_sends_no_link_and_writes_nothing(self):
        code, calls, _ = self.run_main(64000, mode="check", only=True)
        self.assertEqual(code, 1)
        self.assertEqual([argv[0] for argv, _ in calls], ["sudo"])
        self.assertIsNone(json.loads(calls[-1][1])["link"])

    def test_a_refused_firewall_change_stops_before_the_account(self):
        code, calls, anchor = self.run_main(64000, firewall_ok=False)
        self.assertEqual(code, 1)
        self.assertNotIn("sudo", [argv[0] for argv, _ in calls])
        self.assertEqual(anchor, ANCHOR)

    def test_the_operators_own_account_is_refused(self):
        code, calls, anchor = self.run_main(os.getuid())
        self.assertEqual((code, calls, anchor), (1, [], ANCHOR))


@unittest.skipUnless(sys.platform == "darwin", "macOS access lists and /private/var/empty")
class LinkTest(unittest.TestCase):
    """link_item for real (real /bin/chmod), with this user as both accounts."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.source = self.root / "operator" / ".pa"
        (self.source / "bus").mkdir(parents=True)
        self.list = self.source / "bus" / "machines.json"
        self.write({"win": {"profile": "personal", "self": True}})
        self.links = self.root / "pa-link"
        patch = mock.patch.object(family_member, "LINK_ROOT", self.links)
        patch.start()
        self.addCleanup(patch.stop)

    def write(self, machines):
        self.list.write_text(json.dumps({"version": 2, "machines": machines}))
        self.list.chmod(0o600)

    def link(self, apply=True, name="Asha"):
        args = family_member.argparse.Namespace(account=getpass.getuser(), name=name)
        return family_member.link_item(str(self.source), args, apply)

    def tree(self):
        out = {}
        for base, dirs, files in os.walk(self.root):
            for name in dirs + files:
                p = Path(base) / name
                out[str(p.relative_to(self.root))] = (
                    os.readlink(p) if p.is_symlink() else
                    (p.stat().st_mode, p.read_bytes() if p.is_file() else None))
        return out

    def test_apply_makes_the_mailboxes_and_the_account_part_can_use_them(self):
        before = self.tree()
        self.assertEqual(self.link(apply=False)[::2], ("MISSING", None))
        self.assertEqual(self.tree(), before)

        state, detail, link = self.link()
        self.assertEqual(state, "OK", detail)
        for box in ("personal/bus/spool/asha", "asha/bus/spool/win"):
            self.assertEqual((self.links / box).stat().st_mode & 0o777, 0o700)
            acl = subprocess.run(["/bin/ls", "-lde", str(self.links / box)], capture_output=True, text=True).stdout
            self.assertIn(f"user:{getpass.getuser()} allow list,add_file,search,delete", acl)
        self.assertEqual(os.readlink(self.source / "bus/spool/asha"), str(self.links / "personal/bus/spool/asha"))
        self.assertEqual(json.loads(self.list.read_text())["machines"]["asha"], {
            "profile": "asha", "transport": "local", "paHome": str(self.links / "asha"), "accepts": "upkeep"})
        self.assertEqual(self.list.stat().st_mode & 0o777, 0o600)
        self.assertEqual(len(list((self.source / "backups").glob("machines.json.*"))), 1)

        def acls():
            listed = subprocess.run(["/bin/ls", "-leRd", *map(str, sorted(self.links.rglob("*")))],
                                    capture_output=True, text=True).stdout
            return [line for line in listed.splitlines() if " allow " in line]

        self.assertIn(real_machine_list(self, self.source), (None, [["asha", "win"], "win"]))

        done = self.tree(), acls()
        self.assertEqual(self.link()[0], "OK")
        self.assertEqual((self.tree(), acls()), done)
        self.assertEqual(self.link(apply=False), ("OK", mock.ANY, link))

        home = self.root / "home"
        (home / ".pa").mkdir(parents=True)
        (home / ".pa" / "config.yaml").write_text(
            "voice_inbox:\n  gateway:\n    url: https://gw.example/\n    instance_id: asha-mac\n")
        (home / ".pa" / "maintenance-state.json").write_text(
            json.dumps({"jobs": {"bus-ingest": {"lastRunAt": stamp()}}}))
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), "apply", "--account", "asha", "--name", "Asha", "--only", "upkeep",
             "--in-account"], input=json.dumps({**SHARED, "link": link}), env={**os.environ, "HOME": str(home)},
            capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue((home / ".pa/bus/upkeep").is_dir())

    def test_an_existing_full_peer_keeps_its_name_and_entry(self):
        peer = {"profile": "asha", "transport": "local", "paHome": str(self.links / "asha")}
        self.write({"win": {"profile": "personal", "self": True}, "windows-pc": peer})
        before = self.list.read_bytes()
        state, detail, link = self.link()
        self.assertEqual(state, "OK", detail)
        self.assertEqual((link["machine"], link["accepts"]), ("windows-pc", None))
        self.assertEqual(self.list.read_bytes(), before)
        self.assertTrue((self.links / "personal/bus/spool/windows-pc").is_dir())

    def test_reserved_and_unusable_names_are_refused(self):
        self.write({"box": {"profile": "personal", "self": True}})
        before = self.tree()
        for name in ("Personal", "work", "Box", "9lives", "A" * 32):
            state, detail, link = self.link(name=name)
            self.assertEqual((state, link), ("FAILED", None), (name, detail))
        self.assertEqual(self.tree(), before)

    def test_a_folder_of_another_account_is_refused(self):
        # /var/empty is root's: whoever made the folder could still change it.
        with mock.patch.object(family_member, "LINK_ROOT", Path("/private/var/empty")):
            state, detail, link = self.link()
        self.assertEqual((state, link), ("FAILED", None))
        self.assertIn("not a real folder of the operator's account", detail)

    def test_a_folder_planted_after_the_check_is_refused(self):
        elsewhere = self.root / "elsewhere"
        elsewhere.mkdir(mode=0o755)
        mkdir = Path.mkdir

        def racing(path, *args, **kwargs):
            if path == self.links and not path.is_symlink():
                path.symlink_to(elsewhere)
            return mkdir(path, *args, **kwargs)

        with mock.patch.object(Path, "mkdir", racing):
            self.assertEqual(self.link()[0], "FAILED")
        self.assertEqual((elsewhere.stat().st_mode & 0o777, list(elsewhere.iterdir())), (0o755, []))

    def test_a_mailbox_of_another_member_is_never_shared(self):
        self.assertEqual(self.link()[0], "OK")
        box = self.links / "personal/bus/spool/asha"
        subprocess.run(["/bin/chmod", "+a", "user:nobody allow search", str(box)], check=True)
        before = self.tree()
        for apply in (True, False):
            state, detail, link = self.link(apply=apply)
            self.assertEqual((state, link), ("FAILED", None))
            self.assertIn("already belongs to nobody", detail)
        self.assertEqual(self.tree(), before)

    def test_the_root_part_works_with_the_operators_rights(self):
        import pwd
        done = []
        with mock.patch.object(family_member.os, "getuid", return_value=0), \
                mock.patch.object(family_member.os, "getegid", return_value=0), \
                mock.patch.object(family_member.os, "getgroups", return_value=[0, 80]), \
                mock.patch.object(family_member.os, "setgroups", side_effect=lambda g: done.append(("groups", g))), \
                mock.patch.object(family_member.os, "setegid", side_effect=lambda g: done.append(("group", g))), \
                mock.patch.object(family_member.os, "seteuid", side_effect=lambda u: done.append(("user", u))):
            with self.assertRaises(ValueError), family_member.acting_as_owner(self.source):
                done.append("link")
                raise ValueError
        owner = self.source.stat().st_uid
        own = pwd.getpwuid(owner).pw_gid
        self.assertEqual(done, [("groups", [own]), ("group", own), ("user", owner), "link",
                                ("user", 0), ("group", 0), ("groups", [0, 80])])

    def test_a_real_folder_or_a_planted_link_is_left_alone(self):
        (self.source / "bus/spool/asha").mkdir(parents=True)
        self.assertEqual(self.link()[0], "FAILED")
        self.assertFalse((self.source / "bus/spool/asha").is_symlink())
        shutil.rmtree(self.links, ignore_errors=True)
        (self.root / "elsewhere").mkdir()
        self.links.symlink_to(self.root / "elsewhere")
        self.assertEqual(self.link()[0], "FAILED")
        self.assertEqual(list((self.root / "elsewhere").iterdir()), [])


if __name__ == "__main__":
    unittest.main()
