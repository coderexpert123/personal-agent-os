"""scrub_saved_passwords.py against a scratch HOME, PA_HOME and vault. Every value here is made up.

Assertions are boolean on purpose: a failure text never prints a value.
Run: python -m unittest discover -s pa/scripts/tests -p "test_scrub_saved_passwords.py"
"""
import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from urllib.parse import quote, quote_plus

SCRIPTS = Path(__file__).resolve().parents[1]
VAULT = SCRIPTS / "credential_vault.py"
SCRUB = SCRIPTS / "scrub_saved_passwords.py"
SITE = str(Path(importlib.util.find_spec("cryptography").origin).parents[1])

PW = 'Invented-Pw!7q"x\\z&9=\u00fc'
OTHER_PW = "Made-Up-Phrase_42%two"
CARD = "1234" * 4


def forms(value: str) -> list[str]:
    out = [value, quote(value, safe=""), quote(value, safe="!'()*"), quote_plus(value)]
    for flag in (True, False):
        once = json.dumps(value, ensure_ascii=flag)[1:-1]
        out += [once, json.dumps(once, ensure_ascii=flag)[1:-1]]
    return list(dict.fromkeys(out))


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(os.path.realpath(tmp.name))
        self.home, self.pa, self.tmp_root = root / "home", root / "pa", root / "claude-tmp"
        for d in (self.home, self.pa, self.tmp_root):
            d.mkdir()
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("PA_")}
        self.env.update(HOME=str(self.home), USERPROFILE=str(self.home), PA_HOME=str(self.pa),
                        PA_SCRUB_CLAUDE_TMP=str(self.tmp_root),
                        PA_VAULT_REPO_KEY_DIR=str(root / "repo-key"),
                        PA_VAULT_BACKUP_DIR=str(root / "drive" / "backup"),
                        PYTHONPATH=SITE, PYTHONUTF8="1")
        self.save("library-site", PW)

    def save(self, service, password, username="sam.example", **fields):
        args = [sys.executable, str(VAULT), "set", "--service", service, "--username", username, "--password-stdin"]
        for name in fields:
            args += ["--field-stdin", name]
        done = subprocess.run(args, env=self.env, input="".join(f"{v}\n" for v in [password, *fields.values()]),
                              capture_output=True, text=True, encoding="utf-8", timeout=60)
        self.assertTrue(done.returncode == 0, "the scratch vault could not be written")

    def scrub(self, *args, code=None, expect=0, env=None):
        command = [sys.executable, "-c", code] if code else [sys.executable, str(SCRUB)]
        done = subprocess.run([*command, "--json", *args], env=env or self.env, capture_output=True, text=True,
                              encoding="utf-8", timeout=120)
        output = done.stdout + done.stderr
        for value in (PW, OTHER_PW, CARD):
            self.assertTrue(not any(f in output for f in forms(value)), "a value showed in the output")
        self.assertTrue(done.returncode == expect, f"exit {done.returncode}: {done.stderr[-500:]}")
        return json.loads(done.stdout) if done.stdout.strip() else None

    def put(self, relative, text, age=0.0, base=None):
        path = (base or self.home) / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode("utf-8") if isinstance(text, str) else text)
        if age:
            os.utime(path, (time.time() - age, time.time() - age))
        return path

    def has(self, path, value=PW):
        data = path.read_bytes()
        return any(f.encode("utf-8") in data for f in forms(value))

    def state(self):
        return self.pa / "scrub-saved-passwords-state.json"


class Files(Base):
    def test_every_form_is_starred_with_size_and_json_kept(self):
        for index, form in enumerate(forms(PW)):
            path = self.put(f".codex/log/{index}.log", f"before {form} after\n")
            size = path.stat().st_size
            self.scrub("--full")
            expected = f"before {'*' * len(form.encode('utf-8'))} after\n".encode()
            self.assertTrue(path.read_bytes() == expected, f"form {index} not starred")
            self.assertTrue(path.stat().st_size == size, "size changed")
        record = json.dumps({"a": PW, "b": json.dumps({"c": PW}), "u": quote(PW, safe="")}, ensure_ascii=False)
        path = self.put(".claude/history.jsonl", record + "\n")
        report = self.scrub("--full")
        self.assertTrue(report["starred"] == 3 and report["changed"] == [str(path)])
        parsed = json.loads(path.read_text(encoding="utf-8"))
        self.assertTrue(set(parsed["a"]) == {"*"} and set(json.loads(parsed["b"])["c"]) == {"*"})

    def test_every_root_is_looked_at(self):
        places = [".claude/projects/a/x.txt", ".claude/file-history/x", ".claude/paste-cache/x",
                  ".claude/shell-snapshots/x", ".claude/todos/x", ".claude/tasks/x", ".claude/plans/x",
                  ".codex/sessions/x", ".codex/archived_sessions/x", ".codex/history.jsonl", ".gemini/tmp/x",
                  ".gemini/antigravity-cli/brain/x", ".gemini/antigravity-cli/conversations/x"]
        paths = [self.put(p, PW) for p in places]
        paths += [self.put("notes.txt", PW, base=self.pa), self.put("x.txt", PW, base=self.tmp_root)]
        outside = self.put("Documents/x.txt", PW)
        extra = self.put("extra/x.txt", PW)
        (self.pa / "scrub-saved-passwords.json").write_text(json.dumps({"extra_roots": [str(extra.parent)]}))
        self.scrub()
        self.assertTrue(not any(self.has(p) for p in [*paths, extra]), "a root was missed")
        self.assertTrue(self.has(outside), "a folder outside the roots was changed")

    def test_weak_and_id_values_are_left_and_named(self):
        self.save("tax-site", "AB12-CD34-EF56", username="clerk")
        self.save("portal", OTHER_PW, username="AB12-CD34-EF56")
        weak = {"short": "Ab1!xyz", "digits": "1" * 14, "oneclass": "onlylowercaseletters",
                "lowdigit": "abc123def", "expiry": "Aa1!-invented-date", "base_url": "https://Sample.example/A1"}
        self.save("shop", "Kept-Out-By-List-77", card_number=CARD, **weak)
        (self.pa / "scrub-saved-passwords.json").write_text(json.dumps({"skip": ["shop:password"]}))
        left = ["AB12-CD34-EF56", "Kept-Out-By-List-77", *weak.values()]
        path = self.put(".codex/log/a.log", "\n".join([*left, CARD, OTHER_PW]) + "\n")
        report = self.scrub()
        text = path.read_text(encoding="utf-8")
        self.assertTrue(all(value in text.splitlines() for value in left), "a skipped value was starred")
        self.assertTrue(CARD not in text and OTHER_PW not in text)
        expected = sorted([f"shop:{n}" for n in weak] + ["shop:password", "tax-site:password"])
        self.assertTrue(report["skipped"] == expected, str(report["skipped"]))

    def test_fields_that_are_no_secret_are_left_and_the_rest_is_counted_by_name(self):
        plain = {"login_url": "https://Sample-Login.example/Start", "email": "Sam@Mail-Sample.example",
                 "holder": "Sam Q. Example", "birthday": "01 Jan 1970", "opened": "1970-01-01", "phone": "+00 (0)00 000-000"}
        self.save("shop", OTHER_PW, member_pin="Pin Words Here", **plain)
        path = self.put(".codex/log/a.log", "\n".join([*plain.values(), "Pin Words Here", OTHER_PW, PW, PW]))
        report = self.scrub("--dry-run", "--full")
        self.assertTrue(report["by_name"] == {"library-site:password": 2, "shop:password": 1, "shop:member_pin": 1},
                        str(report["by_name"]))
        self.scrub()
        lines = path.read_text(encoding="utf-8").splitlines()
        self.assertTrue(lines[: len(plain)] == list(plain.values()), "a field that is no secret was starred")
        self.assertTrue(set("".join(lines[len(plain):])) == {"*"})

    def test_a_browser_profile_under_any_name_is_left(self):
        inside = self.put("scratch/chrome-7/Default/x.log", PW, base=self.pa)
        self.put("scratch/chrome-7/Local State", "{}", base=self.pa)
        names = self.put("list.txt", str(inside), base=self.pa)
        self.scrub()
        self.scrub("--candidates-from", str(names))
        self.assertTrue(self.has(inside), "a browser profile was changed")

    def test_an_extra_folder_inside_a_closed_one_is_left(self):
        path = self.put("vault/sub/x.txt", PW)
        (self.pa / "scrub-saved-passwords.json").write_text(json.dumps({"extra_roots": [str(path.parent)]}))
        report = self.scrub("--full")
        self.assertTrue(self.has(path) and report["excluded"] == [str(path.parent)])

    def test_a_copy_of_a_database_log_is_reported_not_written(self):
        path = self.put("backups/a.sqlite-wal.bak", b"\x37\x7f\x06\x82" + PW.encode("utf-8"), base=self.pa)
        report = self.scrub()
        self.assertTrue(self.has(path) and report["remaining"] == [str(path)])

    def test_modified_time_of_an_old_file_is_kept(self):
        path = self.put(".codex/log/a.log", PW, age=3600)
        before = path.stat().st_mtime_ns
        self.scrub()
        self.assertTrue(not self.has(path))
        self.assertTrue(path.stat().st_mtime_ns == before, "mtime moved")

    def test_a_file_that_grows_while_scanned_loses_nothing(self):
        path = self.put(".codex/log/a.log", PW + "\n", age=3600)
        old = path.stat().st_mtime_ns
        names = self.put("list.txt", str(path), base=self.pa)
        code = (
            "import sys; sys.path.insert(0, %r); import scrub_saved_passwords as s\n"
            "real = s.find_offsets\n"
            "def grow(*a):\n"
            "    out = real(*a)\n"
            "    open(%r, 'ab').write(b'a later line\\n')\n"
            "    return out\n"
            "s.find_offsets = grow\n"
            "sys.exit(s.main(sys.argv[1:]))\n"
        ) % (str(SCRIPTS), str(path))
        report = self.scrub("--candidates-from", str(names), code=code)
        stars = "*" * len(PW.encode("utf-8"))
        self.assertTrue(report["starred"] == 1)
        self.assertTrue(path.read_bytes() == f"{stars}\na later line\n".encode(), "bytes were lost")
        self.assertTrue(path.stat().st_mtime_ns != old, "a changed file must keep its new time")

    def test_bytes_that_changed_since_the_scan_are_left(self):
        path = self.put(".codex/log/a.log", PW + "\n")
        names = self.put("list.txt", str(path), base=self.pa)
        other = "n" * len(PW.encode("utf-8"))
        code = (
            "import sys; sys.path.insert(0, %r); import scrub_saved_passwords as s\n"
            "real = s.find_offsets\n"
            "def change(*a):\n"
            "    out = real(*a)\n"
            "    open(%r, 'r+b').write(%r)\n"
            "    return out\n"
            "s.find_offsets = change\n"
            "sys.exit(s.main(sys.argv[1:]))\n"
        ) % (str(SCRIPTS), str(path), other.encode())
        report = self.scrub("--candidates-from", str(names), code=code)
        self.assertTrue(report["starred"] == 0)
        self.assertTrue(path.read_bytes() == f"{other}\n".encode(), "newer bytes were overwritten")

    def test_excluded_files_stay_byte_for_byte(self):
        names = ["secrets.env", "secrets.env.bak", "prod.env", ".env.local", "config.yaml", "config.yaml.bak",
                 "settings.local.json", ".claude.json", ".credentials.json", "auth.json", "x-oauth-token.txt",
                 "x_oauth_creds.json", "my-credentials.txt", "google-sample.json", "an-api-key.txt", "a.pem",
                 "a.key", "id_sample", "saved-login-sites.json", "a.db-wal", "a.db-shm", "a.db-journal", "a.gz",
                 "a.zst", "a.zip", "a.xz", "a.bz2", "a.tar", "a.tgz", "a.apk", "a.jar", "jwt-secret", "vapid.json",
                 "relay.json", "phone-control.json", "machines.json", "sample-token.json", ".npmrc", ".netrc"]
        names += [f"{d}/x.txt" for d in ("vault-key-backup", "browser-profile", "node_modules", ".git", "auth",
                                         "secrets", "answers", "Library", "deep/er/auth")]
        paths = [self.put(n, PW, base=self.pa / "sub") for n in names]
        paths.append(self.put("vault/x.txt", PW, base=self.pa))
        target = self.put("target.txt", PW)
        link = self.pa / "link.txt"
        if os.name != "nt":
            link.symlink_to(target)
        control = self.put("control.txt", PW, base=self.pa / "sub")
        self.scrub()
        self.assertTrue(not self.has(control))
        changed = [p.name for p in [*paths, target] if p.read_bytes() != PW.encode("utf-8")]
        self.assertTrue(not changed, f"excluded files changed: {changed}")
        listed = self.put("list.txt", f"{paths[0]}\n{target}\n{paths[-1]}\n", base=self.tmp_root)
        report = self.scrub("--candidates-from", str(listed))
        self.assertTrue(report["starred"] == 0 and len(report["excluded"]) == 3)

    def test_the_ledger_is_held_back(self):
        ledger = self.pa / "voice-inbox" / "ledger.sqlite"
        ledger.parent.mkdir()
        con = sqlite3.connect(ledger)
        con.execute("create table t (a text)")
        con.execute("insert into t values (?)", (PW,))
        con.commit()
        con.close()
        before = ledger.read_bytes()
        report = self.scrub()
        self.assertTrue(ledger.read_bytes() == before, "the ledger was written")
        self.assertTrue(report["held_back"] == [str(ledger)])
        # Another name for the same file: a hard link, and other letter case where the disk ignores it.
        names = [self.pa / "voice-inbox" / "copy.sqlite", self.pa / "Voice-Inbox" / "Ledger.sqlite"]
        os.link(ledger, names[0])
        names = [p for p in names if p.exists()]
        listed = self.put("list.txt", "\n".join(map(str, names)), base=self.pa)
        report = self.scrub("--candidates-from", str(listed))
        self.assertTrue(ledger.read_bytes() == before, "the ledger was written under another name")
        self.assertTrue(len(report["held_back"]) == len(names))
        self.scrub("--full")
        self.assertTrue(ledger.read_bytes() == before, "the ledger was written through a link")

    def test_young_thinking_blocks_wait_and_old_ones_are_starred(self):
        line = json.dumps({"message": {"content": [
            {"type": "thinking", "thinking": f"it is {PW}", "signature": "s"},
            {"type": "redacted_thinking", "data": PW},
            {"type": "text", "text": f"it is {PW}"}]}}, ensure_ascii=False) + "\n"
        young = self.put(".claude/projects/p/a.jsonl", line, age=3600)
        elsewhere = self.put(".codex/sessions/a.jsonl", line)
        report = self.scrub()
        self.assertTrue(report["deferred"] == 2, str(report["deferred"]))
        content = json.loads(young.read_text(encoding="utf-8"))["message"]["content"]
        self.assertTrue(PW in content[0]["thinking"] and content[1]["data"] == PW, "a signed block changed")
        self.assertTrue(PW not in content[2]["text"])
        self.assertTrue(not self.has(elsewhere))
        # Now a week old, and nothing else would bring it back: its times are before the last run.
        os.utime(young, (time.time() - 8 * 86400,) * 2)
        state = json.loads(self.state().read_text())
        state["last_run"] = time.time() + 3600
        self.state().write_text(json.dumps(state))
        report = self.scrub()
        self.assertTrue(report["starred"] == 2 and not report["full"] and not self.has(young))

    def test_a_later_run_reads_the_new_end_of_a_big_log(self):
        path = self.put(".codex/sessions/big.jsonl", "x" * (2 * 1024 * 1024) + "\n")
        self.scrub()
        self.assertTrue(str(path) in json.loads(self.state().read_text())["files"])
        with open(path, "r+b") as handle:
            handle.write(PW.encode("utf-8"))  # below the remembered size: a later run does not reread it
            handle.seek(0, os.SEEK_END)
            handle.write(f"{PW}\n".encode("utf-8"))
        report = self.scrub()
        self.assertTrue(not report["full"] and report["starred"] == 1)
        data = path.read_bytes()
        self.assertTrue(data.startswith(PW.encode("utf-8")) and not data.endswith(f"{PW}\n".encode("utf-8")))
        self.assertTrue(self.scrub("--full")["starred"] == 1)

    def test_a_log_that_was_emptied_and_grew_again_is_read_from_the_start(self):
        path = self.put(".codex/sessions/big.jsonl", "x" * (2 * 1024 * 1024) + "\n")
        self.scrub()
        with open(path, "r+b") as handle:  # the same file, not a new one
            handle.truncate()
            handle.write(PW.encode("utf-8") + b"y" * (3 * 1024 * 1024))
        self.assertTrue(self.scrub()["starred"] == 1 and not self.has(path))

    def test_a_value_longer_than_the_overlap_is_found_at_the_new_end(self):
        long = "Long-Made-Up_" * 700
        self.save("library-site", long)
        path = self.put(".codex/sessions/big.jsonl", "x" * (2 * 1024 * 1024) + long[:-9])
        self.scrub()
        with open(path, "ab") as handle:
            handle.write(long[-9:].encode())
        self.assertTrue(self.scrub()["starred"] == 1)

    def test_a_stopped_run_is_carried_on_not_started_again(self):
        paths = [self.put(f".codex/log/{n:02}.log", PW) for n in range(20)]
        place = ""
        for _ in range(3):
            report = self.scrub("--max-minutes", "0.000001")
            self.assertTrue(report["full"] and report["unfinished"])
            before, place = place, json.loads(self.state().read_text())["sweep"]["path"]
            self.assertTrue(place > before, "a stopped run did not get further")
        self.put(".codex/log/00.log", PW)  # done already, and changed since
        sweep = json.loads(self.state().read_text())
        report = self.scrub()
        self.assertTrue(report["full"] and not report["unfinished"] and not any(self.has(p) for p in paths))
        # A file that was done and did not change since is not read again.
        sweep["sweep"].update(started=time.time() + 3600, path=str(paths[9]))
        self.state().write_text(json.dumps(sweep))
        for path in paths:
            path.write_bytes(PW.encode("utf-8"))
        self.assertTrue(self.scrub()["starred"] == 10)
        self.assertTrue(not self.scrub()["full"])

    def test_a_path_that_holds_a_value_is_not_noted(self):
        secret = "Path-Safe_42x"
        self.save("library-site", secret)
        path = self.put(f".codex/sessions/{secret}.jsonl", "x" * (2 * 1024 * 1024))
        con = sqlite3.connect(self.pa / f"{secret}.sqlite")
        con.execute("create table t (a text unique)")
        con.close()
        report = self.scrub()
        self.assertTrue(secret not in self.state().read_text() + json.dumps(report))

    def test_a_changed_password_means_a_full_scan(self):
        path = self.put(".codex/log/a.log", OTHER_PW)
        self.scrub()
        state = json.loads(self.state().read_text())
        state["last_run"] = time.time() + 3600
        self.state().write_text(json.dumps(state))
        self.assertTrue(not self.scrub()["full"])
        self.save("library-site", OTHER_PW)
        report = self.scrub()
        self.assertTrue(report["full"] and report["starred"] == 1 and not self.has(path, OTHER_PW))
        text = self.state().read_text()
        self.assertTrue(OTHER_PW not in text)
        if os.name != "nt":
            self.assertTrue(self.state().stat().st_mode & 0o777 == 0o600)

    def test_dry_run_writes_nothing(self):
        path = self.put(".codex/log/a.log", PW)
        db = self.pa / "a.sqlite"
        con = sqlite3.connect(db)
        con.execute("create table t (a text)")
        con.execute("insert into t values (?)", (PW,))
        con.commit()
        con.execute("pragma journal_mode=wal")
        con.close()
        before = (path.read_bytes(), db.read_bytes(), sorted(p.name for p in self.pa.iterdir()))
        report = self.scrub("--dry-run")
        self.assertTrue(report["starred"] == 2)
        self.assertTrue((path.read_bytes(), db.read_bytes(), sorted(p.name for p in self.pa.iterdir())) == before)

    @unittest.skipIf(os.name == "nt", "uses fcntl")
    def test_a_second_run_steps_aside(self):
        import fcntl
        path = self.put(".codex/log/a.log", PW)
        with open(self.pa / "scrub-saved-passwords.lock", "a+b") as handle:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
            report = self.scrub()
        self.assertTrue(report["busy"] and self.has(path))

    def test_member_accounts_are_refused(self):
        path = self.put(".codex/log/a.log", PW)
        self.scrub(expect=2, env={**self.env, "PA_WORKER_TENANT_ROLE": "member"})
        self.assertTrue(self.has(path))


class Databases(Base):
    def db(self, name="a.sqlite"):
        con = sqlite3.connect(self.pa / name)
        self.addCleanup(con.close)
        return con

    def clean_bytes(self, name="a.sqlite"):
        data = b"".join(p.read_bytes() for p in self.pa.glob(name + "*") if not p.name.endswith("-shm"))
        return PW.encode("utf-8") not in data

    def test_tables_keep_type_and_length(self):
        con = self.db()
        con.execute("create table t (id integer primary key, a text, b blob, n integer)")
        con.execute("create table w (k text primary key, v text) without rowid")
        con.execute("insert into t values (7, ?, ?, 5)", (f"a {PW} z", b"\x00" + PW.encode("utf-8") + b"\xff"))
        con.execute("insert into w values (?, ?)", (f"key {PW}", PW))
        con.commit()
        con.close()
        report = self.scrub()
        self.assertTrue(report["starred"] == 4, str(report["starred"]))
        con = self.db()
        stars = "*" * len(PW.encode("utf-8"))
        self.assertTrue(con.execute("select id, a, b, n from t").fetchone()
                        == (7, f"a {stars} z", b"\x00" + stars.encode() + b"\xff", 5))
        self.assertTrue(con.execute("select k, v from w").fetchone() == (f"key {stars}", stars))
        self.assertTrue(con.execute("pragma quick_check").fetchone()[0] == "ok")
        self.assertTrue(self.clean_bytes(), "the value is still in the file")

    def test_both_kinds_of_search_tables(self):
        con = self.db()
        con.execute("create virtual table own using fts5(body)")
        con.execute("create table notes (id integer primary key, body text)")
        con.execute("create virtual table ext using fts5(body, content='notes', content_rowid='id')")
        con.execute("insert into own(body) values (?)", (f"the word is {PW}",))
        con.execute("insert into notes values (1, ?)", (f"the word is {PW}",))
        con.execute("insert into ext(ext) values('rebuild')")
        con.commit()
        con.close()
        self.assertTrue(self.scrub()["starred"] == 2)
        con = self.db()
        for table in ("own", "ext"):
            hits = con.execute(f"select count(*) from {table} where {table} match 'invented'").fetchone()[0]
            self.assertTrue(hits == 0, f"{table} still finds the old word")
            self.assertTrue(con.execute(f"select count(*) from {table} where {table} match 'word'").fetchone()[0] == 1)
        self.assertTrue(PW not in con.execute("select body from own").fetchone()[0])
        self.assertTrue(con.execute("pragma quick_check").fetchone()[0] == "ok")

    def test_other_programs_can_write_while_a_database_is_searched(self):
        for mode in ("delete", "wal"):
            name = f"{mode}.sqlite"
            con = self.db(name)
            con.execute(f"pragma journal_mode={mode}")
            con.execute("create table t (a text)")
            con.executemany("insert into t values (?)", [(f"row {i}",) for i in range(3000)] + [(PW,)])
            con.commit()
            names = self.put("list.txt", str(self.pa / name), base=self.tmp_root)
            code = (
                "import sqlite3, sys; sys.path.insert(0, %r); import scrub_saved_passwords as s\n"
                "real, calls = s.star, []\n"
                "def star(*a):\n"
                "    calls.append(1)\n"
                "    if len(calls) == 1500:\n"
                "        con = sqlite3.connect(%r, timeout=0)\n"
                "        con.execute(\"insert into t values ('written meanwhile')\"); con.commit(); con.close()\n"
                "    return real(*a)\n"
                "s.star = star\n"
                "sys.exit(s.main(sys.argv[1:]))\n"
            ) % (str(SCRIPTS), str(self.pa / name))
            self.assertTrue(self.scrub("--candidates-from", str(names), code=code)["starred"] == 1)
            self.assertTrue(con.execute("select count(*) from t where a = 'written meanwhile'").fetchone()[0] == 1)

    def test_the_words_of_a_starred_row_leave_the_search_index(self):
        self.save("library-site", "Zq7Invented9Word3")
        con = self.db()
        con.execute("create virtual table own using fts5(body)")
        con.executemany("insert into own(body) values (?)", [(f"line {i}",) for i in range(2000)])
        con.execute("insert into own(body) values ('it is Zq7Invented9Word3')")
        con.commit()
        con.close()
        self.assertTrue(b"zq7invented9word3" in (self.pa / "a.sqlite").read_bytes())
        self.scrub()
        data = (self.pa / "a.sqlite").read_bytes()
        self.assertTrue(b"q7invented9word3" not in data and b"q7Invented9Word3" not in data)

    def test_a_utf16_database_is_reported_not_garbled(self):
        con = self.db()
        con.execute("pragma encoding='UTF-16le'")
        con.execute("create table t (a text, b blob)")
        con.execute("insert into t values (?, ?)", (PW, PW.encode("utf-8")))
        con.commit()
        self.assertTrue(self.scrub(expect=1)["failed"] == [str(self.pa / "a.sqlite")])
        self.assertTrue(con.execute("select a from t").fetchone()[0] == PW)

    def test_what_cannot_be_starred_is_reported(self):
        con = self.db()
        con.execute("create virtual table old using fts4(body)")
        con.execute("insert into old values (?)", (PW,))
        con.commit()
        con.close()
        self.assertTrue(self.scrub()["remaining"] == [str(self.pa / "a.sqlite")])

    def test_other_damage_found_by_the_check_is_a_failure(self):
        con = self.db()
        con.execute("create table t (a text)")
        con.execute("insert into t values (?)", (PW,))
        con.commit()
        con.close()
        with open(self.pa / "a.sqlite", "r+b") as handle:
            handle.seek(36)
            handle.write((3).to_bytes(4, "big"))  # says there are free pages; there are none
        self.assertTrue(self.scrub(expect=1)["failed"] == [str(self.pa / "a.sqlite")])

    def test_a_wal_database_another_connection_holds_open(self):
        con = self.db()
        con.execute("pragma journal_mode=wal")
        con.execute("pragma wal_autocheckpoint=0")
        con.execute("create table t (a text)")
        con.execute("insert into t values (?)", (PW,))
        con.commit()
        self.assertTrue(PW.encode("utf-8") not in (self.pa / "a.sqlite").read_bytes(), "setup: only in the wal")
        self.assertTrue(self.scrub()["starred"] == 1)
        self.assertTrue(PW not in con.execute("select a from t").fetchone()[0])
        self.assertTrue(self.clean_bytes(), "the value is still in the database or its wal")


if __name__ == "__main__":
    unittest.main()
