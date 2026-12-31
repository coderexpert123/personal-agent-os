#!/usr/bin/env python3
"""Give a family member's macOS account what a new family instance needs.

    sudo family_member.py {check|apply} --account <macuser> --name <FirstName>
        --operator-name <Name> --operator-number <+E.164> [--operator-alias X]...
        --phone {android|iphone} --email <their google address>
    sudo family_member.py {check|apply} --account <macuser> --name <FirstName> --only upkeep

"upkeep" sends the upkeep alerts of the family instance to the operator: the
root parent makes the mailboxes under LINK_ROOT and adds the account to the
operator's machine list, and the account part links its side and, last, makes
<PA_HOME>/bus/upkeep/, the folder that switches it on.

Idempotent. The root parent reads the two shared Google files from the
operator's PA home and edits the local-port firewall list; everything else runs
in the target account (--in-account), which receives the file contents on stdin.

--in-account with HOME pointing at a temp directory is the test seam.
FAMILY_MEMBER_PA_CMD replaces `node <framework>/pa/dist/bin/pa.js` there.
"""
import argparse
import contextlib
import datetime
import hashlib
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import time
from pathlib import Path

import yaml

FRAMEWORK = Path(__file__).resolve().parents[2]
ANCHOR = Path("/etc/pf.anchors/com.pa.local-ports")
ANCHOR_NAME = "com.apple/pa-local"
ADB_PORT = 5037  # the operator's adb server, which holds the operator's phone
LINK_ROOT = Path("/Users/Shared/pa-link")  # the only place two accounts both reach (macOS folder) pii-scan:ignore-line
NAME_RE = re.compile(r"[a-z][a-z0-9-]{0,31}")  # pa's machine names
SLUG_RE = re.compile(r"[a-z][a-z0-9-]{0,30}")  # pa's profile names
MAILBOX_RIGHTS = ("list,add_file,search,delete,add_subdirectory,delete_child,readattr,writeattr,readextattr,"
                  "writeextattr,readsecurity,file_inherit,directory_inherit")
SHARED_FILES = ("google-credentials.json", "google_auth.py")
REDIRECT_KEY = "GOOGLE_AUTH_REDIRECT_URI"

OK, MISSING, FAILED = "OK", "MISSING", "FAILED"

RULES = {
    "decides-own-account": (
        "{name} decides everything for {name}'s own account on this computer: connecting Google, WhatsApp or any "
        "other account or service, settings, skills, reminders and files. When {name} asks for a set-up, do it in "
        "this turn and show only the step {name} has to press. Never send {name} to {op} for permission or for a "
        "set-up you can do here. This covers every service with a sign-in: open its page in this account's own browser "
        "yourself, ask for a password or one-time code in a hidden box (pa auth request --shape S3, then pa auth "
        "wait), finish the connection and test it. Never hand over a list of steps while you can do them."),
    "request-is-the-yes": (
        "When {name} asks you to send a message or do something, that request is the permission: do not ask again "
        "whether to go ahead. Ask only when the person or the content is unclear, before a payment, or before "
        "deleting something that cannot be brought back."),
    "google-connect": (
        "When {name} wants Google Contacts, Gmail, Drive, Docs or Photos and ~/.pa/google-token.json does not "
        "exist, show the Google button in the same turn: pa auth request --shape S1 --provider google with the task "
        "id and a plain prompt, then pa auth wait. Tell {name} first: choose {email}; if Google says it has not "
        "verified this app, tap Advanced, then the 'Go to' link; tick every box and tap Continue. Afterwards import "
        "the contacts with the WhatsApp integration's import_google.py and finish what {name} asked for."),
    "books-for-them": (
        "When {name} asks to book or buy something (flight, train, bus, hotel, tickets, an order), do not stop at a "
        "list of options: open the site in this account's own browser (pa browser ensure --headless, also for "
        "payment, never --headed: no visible window opens for this account), pick the best option and say why in one "
        "line, ask once for traveller details not already saved (name as on the ID, date of birth, mobile, email) "
        "and save them, fill the form and pay yourself. If the site wants a sign-in before payment (some do), use "
        "{name}'s mobile number and ask for its code in a secure box, or use a site needing no account. Payment "
        "details: use what is saved; the vault command is {python} {vault} (list, then get). If nothing is saved, "
        "ask in a secure box, never in chat: pa auth request --shape S4 --provider payment --task <task id> --prompt "
        "'<question>', then pa auth wait <request id> --timeout 600, which gives the answer file. Every box and yes "
        "below uses these two commands. Ask for a UPI ID, or card number, expiry and name on card (no CVV), and save "
        "with the vault command: set --service my-payment --field-stdin details < <answer file>. Never save a CVV, "
        "PIN or one-time code, delete each answer file once used, and never put payment details in a reply, note or "
        "summary. Before EVERY payment get a yes, with amount, payee and item written in the question: for a card "
        "--shape S4 'Pay <amount> to <payee> for <item>? Type the CVV to pay, or no', otherwise --shape S5. Only the "
        "CVV or approved=true is a yes; no, silence or a timeout means do not pay, and a late answer needs asking "
        "again. One yes covers one press at that amount. A later message that only repeats that a box was answered is not a new request to pay. Ask for a bank's one-time code with --shape S3 and wait in "
        "this turn, because the bank page dies when it ends; for a UPI request, tell {name} to approve it in their "
        "UPI app. Press pay once; if the result is unclear or this is a retry, check the site's bookings and "
        "{name}'s messages first and never pay twice. If the site or bank refuses this browser at payment, or {name} "
        "would rather type it, show the payment page on the live screen and stay while they pay. If a site blocks "
        "the browser altogether, say so at once and give a direct link."),
    "change-requests": (
        "When {name} asks for something only a change to the app itself could give (a feature, screen or "
        "integration, or a fault in the app), do not just say it is not built: in the same turn run /bin/sh "
        "'{framework}/projects/family-features/run.sh' request_change --subject '<few words>' --wanted '<what "
        "{name} asked>'. Tell {name} it was sent to {op} only if it printed SENT or ALREADY SENT."),
}
# The assistant engine that answers by default (agy) reads its tools from this
# file; an empty one leaves it with no browser, so it can only search.
AGY_TOOLS_FILE = (".gemini", "config", "mcp_config.json")
AGY_TOOLS = {
    "jev-browser-wingman": {"command": "jev-browser-wingman", "args": ["mcp"], "disabled": False},
    "pa-mcp": {"command": "pa", "args": ["mcp", "serve"], "disabled": False},
}
PHONE_RULES = {
    "android": (
        "{name}'s phone may have the family version of the app, which has no Phone control switch: Android refuses "
        "that part when it is installed from a link. Unless phone control already works, never tell {name} to look "
        "for it in Settings; it is added once, with the phone on a cable, by {op}'s assistant. Until then, use a "
        "one-tap WhatsApp link."),
    "iphone": (
        "{name} uses an iPhone. The assistant cannot operate an iPhone and there is no Phone control for it: never "
        "offer or mention it as something to switch on. For messages, use a one-tap WhatsApp link."),
}

NO_ADB_STUB = """#!/bin/sh
# This host's adb server holds the operator's own phone. This account must
# never reach it, so its "adb" only ever reports that nothing is attached.
echo 'List of devices attached'
"""


# -- shared helpers -----------------------------------------------------------

def rules_for(name, op, email, phone):
    texts = dict(RULES, **{"phone-control": PHONE_RULES[phone]})
    # The python running this set-up: an account's PA_PYTHON may not be set.
    python = shlex.quote(sys.executable)
    vault = shlex.quote(str(FRAMEWORK / "pa" / "scripts" / "credential_vault.py"))
    return {suffix: text.replace("{name}", name).replace("{op}", op).replace("{email}", email)
            .replace("{python}", python).replace("{vault}", vault).replace("{framework}", str(FRAMEWORK))
            for suffix, text in texts.items()}


def firewall_add_uid(text, uid):
    """The anchor text with `uid` in its `user { ... }` lists; unchanged if fine.

    Each rule line blocks one set of ports for every account except their owner.
    An account listed nowhere is new and goes into every list. One listed
    somewhere is only added to the line guarding the operator's adb server; any
    other line it is missing from guards its own ports. The operator is the one
    account absent from that line on purpose, so never pass the operator's uid.
    """
    lists = re.compile(r"(\buser\s*\{)([^}]*)(\})")
    guards_phone = re.compile(rf"\bport\s*(?:\{{[^}}]*\b{ADB_PORT}\b[^}}]*\}}|=?\s*{ADB_PORT}\b)")
    lines = text.split("\n")
    rules = {}
    for i, line in enumerate(lines):
        match = None if line.lstrip().startswith("#") else lists.search(line)
        if match:
            rules[i] = match.group(2).replace(",", " ").split()
    if not rules:
        raise ValueError("the firewall file has no 'user { ... }' list")
    known = any(str(uid) in users for users in rules.values())
    for i, users in rules.items():
        if str(uid) in users or (known and not guards_phone.search(lines[i])):
            continue
        lines[i] = lists.sub(lambda m: f"{m.group(1)} {' '.join(users + [str(uid)])} {m.group(3)}",
                             lines[i], count=1)
    return "\n".join(lines)


def timestamp():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")


def atomic_write(path, data, mode):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".family-tmp")
    tmp.unlink(missing_ok=True)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def read_bytes(path):
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return b""


def mode_of(path, default=0o600):
    return path.stat().st_mode & 0o777 if path.exists() else default


# -- the in-account part ------------------------------------------------------

class _RulesLoader(yaml.SafeLoader):
    """pa rewrites the rules file as YAML 1.2, where dates, yes/no, 12:30, 0_66
    and = are plain strings. Only the 1.2 null, bool and number forms are typed."""

    yaml_implicit_resolvers = {}


for _tag, _pattern, _first in (
        ("null", r"^(?:~|null|Null|NULL|)$", ["~", "n", "N", ""]),
        ("bool", r"^(?:true|True|TRUE|false|False|FALSE)$", list("tTfF")),
        ("int", r"^[-+]?(?:0|[1-9][0-9]*)$", list("-+0123456789")),
        ("float", r"^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$", list("-+.0123456789"))):
    _RulesLoader.add_implicit_resolver("tag:yaml.org,2002:" + _tag, re.compile(_pattern), _first)


@contextlib.contextmanager
def rules_lock(path):
    """The lock pa takes around its own rewrites (proper-lockfile: a directory
    beside the file, refreshed while held, stale after 10 seconds)."""
    lock = Path(os.path.realpath(path) + ".lock")
    lock.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + 15
    while True:
        try:
            lock.mkdir()
            break
        except FileExistsError:
            if time.monotonic() > deadline:
                raise RuntimeError("feedback-rules.yaml is in use; run apply again") from None
            with contextlib.suppress(OSError):
                if time.time() - lock.stat().st_mtime > 10:
                    lock.rmdir()
                    continue
            time.sleep(0.1)
    try:
        yield
    finally:
        with contextlib.suppress(OSError):
            lock.rmdir()


class Account:
    def __init__(self, args, shared):
        self.args = args
        self.shared = shared
        self.home = Path(os.environ["HOME"])
        self.pa = self.home / ".pa"
        self.restart_needed = False
        self.gateway_url = self.instance_id = None

    def backup(self, path):
        directory = self.pa / "backups"
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        target = directory / f"{path.name}.{timestamp()}"
        if path.is_dir():
            shutil.move(str(path), str(target))
        elif path.exists():
            atomic_write(target, path.read_bytes(), 0o600)
        return target

    def rewrite(self, path, data, mode):
        if path.exists():
            self.backup(path)
        atomic_write(path, data, mode)

    # 1. instance
    def check_instance(self):
        try:
            config = yaml.safe_load((self.pa / "config.yaml").read_text(encoding="utf-8"))
            gateway = config["voice_inbox"]["gateway"]
            url, instance_id = gateway["url"], gateway["instance_id"]
        except Exception:
            url = instance_id = None
        if not (isinstance(url, str) and url and isinstance(instance_id, str) and instance_id):
            return MISSING, "config.yaml has no voice_inbox.gateway url and instance_id; create the instance first"
        self.gateway_url, self.instance_id = url.rstrip("/"), instance_id
        return OK, "gateway instance is configured"

    # 2. rules
    def load_rules(self):
        raw = read_bytes(self.pa / "feedback-rules.yaml").decode("utf-8")
        if not raw.strip():
            return []
        try:
            data = json.loads(raw)
        except ValueError:
            data = yaml.load(raw, Loader=_RulesLoader)
        if not (isinstance(data, dict) and data.get("version") == 1 and isinstance(data.get("rules"), list)):
            raise ValueError("feedback-rules.yaml is not a version 1 rules file; left untouched")
        return data["rules"]

    def rule_states(self):
        """(rules, suffixes with no row at all, suffixes with only inactive rows)."""
        rules = self.load_rules()
        absent, inactive = [], []
        for suffix in (*RULES, "phone-control"):
            rows = [r for r in rules if isinstance(r, dict)
                    and (str(r.get("key")) == suffix or str(r.get("key")).endswith("-" + suffix))]
            if not rows:
                absent.append(suffix)
            elif not any(r.get("status") == "active" and r.get("superseded_by") is None
                         and r.get("scope") == "global" for r in rows):
                inactive.append(suffix)
        return rules, absent, inactive

    def check_rules(self):
        _, absent, inactive = self.rule_states()
        if absent:
            return MISSING, "no rule for " + ", ".join(absent)
        if inactive:
            return FAILED, "rule exists but is retired or not active, not rewritten: " + ", ".join(inactive)
        return OK, f"{len(RULES) + 1} rules are active"

    def fix_rules(self):
        with rules_lock(self.pa / "feedback-rules.yaml"):
            self.add_missing_rules()

    def add_missing_rules(self):
        rules, absent, _ = self.rule_states()
        if not absent:
            return
        texts = rules_for(self.args.name, self.args.operator_name, self.args.email, self.args.phone)
        slug = re.sub(r"[^a-z0-9]+", "-", self.args.name.lower()).strip("-")[:40].strip("-") or "member"
        now = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        for suffix in absent:
            key = f"{slug}-{suffix}"
            rules.append({
                "id": "r-" + hashlib.sha256(key.encode()).hexdigest()[:11], "key": key, "text": texts[suffix],
                "scope": "global", "status": "active", "check": None,
                "origin": {"thread_id": None, "message_id": None, "refId": None, "ts": now, "decision_ids": []},
                "created_at": now, "superseded_by": None,
            })
        path = self.pa / "feedback-rules.yaml"
        data = json.dumps({"version": 1, "rules": rules}, indent=2, ensure_ascii=False) + "\n"
        self.rewrite(path, data.encode("utf-8"), mode_of(path))

    # 3. notes
    def check_notes(self):
        text = read_bytes(self.home / "CLAUDE.md").decode("utf-8", "replace")
        if any(line.startswith("#") and "decides for this account" in line for line in text.splitlines()):
            return OK, "CLAUDE.md has the section"
        return MISSING, "CLAUDE.md has no 'decides for this account' section"

    def fix_notes(self):
        path = self.home / "CLAUDE.md"
        old = read_bytes(path)
        name = self.args.name
        meaning = rules_for(name, self.args.operator_name, self.args.email, self.args.phone)["decides-own-account"]
        section = (
            f"## {name} decides for this account\n\n{meaning}\n\n"
            "The standing rules are in ~/.pa/feedback-rules.yaml.\n\n"
            "Limits that stay: the shared program is read only, other people's folders are off limits, and a payment "
            f"or a deletion that cannot be undone needs {name}'s yes.\n")
        gap = b"" if not old else (b"\n" if old.endswith(b"\n") else b"\n\n")
        self.rewrite(path, old + gap + section.encode("utf-8"), mode_of(path, 0o644))

    # 3b. browser tools
    def agy_tools(self):
        """(path, the file's parsed content, names of the servers it lacks)."""
        path = self.home.joinpath(*AGY_TOOLS_FILE)
        raw = read_bytes(path).decode("utf-8")
        data = json.loads(raw) if raw.strip() else {}
        if isinstance(data, dict) and data.get("mcpServers") is None:
            data["mcpServers"] = {}  # an absent or null list has nothing to lose
        if not (isinstance(data, dict) and isinstance(data["mcpServers"], dict)):
            raise ValueError("mcp_config.json is not a tools file; left untouched")
        return path, data, [name for name in AGY_TOOLS if name not in data["mcpServers"]]

    def check_browser(self):
        _, data, absent = self.agy_tools()
        if absent:
            return MISSING, "the default assistant engine lacks " + ", ".join(absent)
        servers = data["mcpServers"]
        off = [n for n in AGY_TOOLS if not isinstance(servers[n], dict) or servers[n].get("disabled")]
        if off:
            return FAILED, "listed but switched off or unreadable, not changed: " + ", ".join(off)
        return OK, "the default assistant engine has the browser tools"

    def fix_browser(self):
        path, data, absent = self.agy_tools()
        data["mcpServers"].update({name: AGY_TOOLS[name] for name in absent})
        self.rewrite(path, (json.dumps(data, indent=2) + "\n").encode("utf-8"), mode_of(path))

    # 3c. features
    def features_sync(self, *flags):
        """(exit code, its output lines) of the shared program's features.py sync."""
        script = FRAMEWORK / "projects" / "family-features" / "scripts" / "features.py"
        done = subprocess.run(
            [sys.executable, str(script), "sync", *flags], cwd=self.home,
            env=dict(os.environ, HOME=str(self.home), PA_HOME=str(self.pa)),
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)
        lines = (done.stdout.strip() or done.stderr.strip()).splitlines()
        return done.returncode, [line.strip() for line in lines if line.strip()] or ["no output"]

    def check_features(self):
        if not (FRAMEWORK / "projects" / "family-features" / "skills").is_dir():
            return FAILED, "the features are not in this program version"
        code, lines = self.features_sync("--check")
        if code != 0:
            return MISSING, "; ".join(lines[:3])[:400]
        return OK, "all features are in place"

    def fix_features(self):
        code, lines = self.features_sync()
        if code != 0:
            raise RuntimeError(f"features sync failed (exit {code}): {'; '.join(lines[-3:])[:400]}")

    # 4. whatsapp
    def whatsapp_installed(self):
        try:
            data = json.loads((self.pa / "integrations" / "installed.json").read_text(encoding="utf-8"))
            return "whatsapp" in data["integrations"]
        except Exception:
            return False

    def whatsapp_trouble(self):
        """Why pa refuses to run the installed skill, or None when it does run."""
        data = json.loads((self.pa / "integrations" / "installed.json").read_text(encoding="utf-8"))
        health = data["integrations"]["whatsapp"].get("health") or {}
        return str(health.get("detail") or "no detail")[:200] if health.get("status") == "degraded" else None

    def check_whatsapp(self):
        if not self.whatsapp_installed():
            return MISSING, "the WhatsApp integration is not installed"
        trouble = self.whatsapp_trouble()
        if trouble:
            return MISSING, f"installed, but pa will not run it: {trouble}"
        return OK, "integration is installed"

    def fix_whatsapp(self):
        # Installed but unhealthy: only look again. `add` starts an assistant
        # worker in this account, so phone-isolation has to be in place by now.
        verb = "check" if self.whatsapp_installed() else "add"
        skill = self.pa / "skills" / "whatsapp-reply"
        moved = self.backup(skill) if verb == "add" and skill.exists() else None
        override = os.environ.get("FAMILY_MEMBER_PA_CMD")
        command = shlex.split(override) if override else ["node", str(FRAMEWORK / "pa" / "dist" / "bin" / "pa.js")]
        env = dict(os.environ, PA_HOME=str(self.pa))
        # sudo's short PATH has neither the Homebrew node nor the account's own AI tools.
        env["PATH"] = os.pathsep.join([env.get("PATH", "/usr/bin:/bin"), str(self.home / ".local" / "bin"),
                                       "/opt/homebrew/bin", "/usr/local/bin"])
        source = 'if [ -f "$HOME/.pa/service-env.sh" ]; then . "$HOME/.pa/service-env.sh"; fi; exec "$@"'
        try:
            done = subprocess.run(["/bin/sh", "-c", source, "sh", *command, "integration", verb, "whatsapp"],
                                  cwd=self.home, env=env, stdin=subprocess.DEVNULL, capture_output=True,
                                  text=True, timeout=1800)
            if not self.whatsapp_installed():
                last = (done.stdout + done.stderr).strip().splitlines()[-1:] or ["no output"]
                raise RuntimeError(f"integration add failed (exit {done.returncode}): {last[0][:200]}")
        except Exception:
            # Once pa records the install, the skill there is pa's own.
            if moved and not self.whatsapp_installed():
                if skill.exists():
                    self.backup(skill)
                shutil.move(str(moved), str(skill))
            raise
        # pa exits 3 for "installed, but unhealthy".
        trouble = self.whatsapp_trouble()
        if trouble:
            raise RuntimeError(f"installed, but pa will not run it: {trouble}")

    # 5. operator contact
    def aliases(self):
        wanted = {}
        for alias in (self.args.operator_name, *self.args.operator_alias):
            wanted.setdefault(alias.lower(), alias)
        return list(wanted.values())

    def contact_states(self):
        """(aliases not stored, aliases stored with another number)."""
        path = self.pa / "integrations" / "whatsapp" / "data" / "contacts.json"
        raw = read_bytes(path)
        stored = {}
        for contact in (json.loads(raw)["contacts"] if raw else []):
            stored.setdefault(contact["alias"].lower(), contact.get("phone"))
        absent = [a for a in self.aliases() if a.lower() not in stored]
        other = [a for a in self.aliases()
                 if a.lower() in stored and stored[a.lower()] != self.args.operator_number]
        return absent, other

    def check_contact(self):
        if not self.whatsapp_installed():
            return MISSING, "WhatsApp is not installed, so it has no contacts"
        absent, other = self.contact_states()
        if absent:
            return MISSING, "no contact for " + ", ".join(absent)
        if other:
            return FAILED, "stored with a different number, not overwritten: " + ", ".join(other)
        return OK, "the operator is saved under every name"

    def fix_contact(self):
        if not self.whatsapp_installed():
            return
        script = self.pa / "integrations" / "whatsapp" / "src" / "contacts.py"
        env = {k: v for k, v in os.environ.items() if k != "CONTACTS_FILE"}
        for alias in self.contact_states()[0]:
            done = subprocess.run(
                [sys.executable, str(script), "add", alias, self.args.operator_number,
                 "--name", self.args.operator_name],
                cwd=self.home, env=env, capture_output=True, text=True, timeout=60)
            if done.returncode != 0:
                raise RuntimeError(f"contacts.py add failed for {alias} (exit {done.returncode})")

    # 6. google files
    def stale_google_files(self):
        stale = []
        for name in SHARED_FILES:
            path = self.pa / name
            if not path.exists() or path.read_bytes() != self.shared[name].encode("utf-8") or mode_of(path) != 0o600:
                stale.append(name)
        return stale

    def check_google_files(self):
        stale = self.stale_google_files()
        if stale:
            return MISSING, "absent, different or not private: " + ", ".join(stale)
        return OK, "both files match the operator's"

    def fix_google_files(self):
        for name in self.stale_google_files():
            path = self.pa / name
            data = self.shared[name].encode("utf-8")
            if path.exists() and path.read_bytes() == data:
                os.chmod(path, 0o600)
            else:
                self.rewrite(path, data, 0o600)

    # 7. google callback
    def redirect_lines(self):
        """(secrets.env split on newlines, indexes of the redirect lines, wanted line)."""
        lines = read_bytes(self.pa / "secrets.env").split(b"\n")
        pattern = re.compile(rb"\s*(?:export\s+)?" + REDIRECT_KEY.encode() + rb"\s*=")
        found = [i for i, line in enumerate(lines) if pattern.match(line)]
        return lines, found, f"{REDIRECT_KEY}={self.gateway_url}/connect".encode("utf-8")

    def check_callback(self):
        lines, found, wanted = self.redirect_lines()
        if len(found) == 1 and lines[found[0]].rstrip(b"\r") == wanted and mode_of(self.pa / "secrets.env") == 0o600:
            return OK, "secrets.env points at the shared connect address"
        return MISSING, "secrets.env does not hold exactly one shared connect line, private to the account"

    def fix_callback(self):
        path = self.pa / "secrets.env"
        lines, found, wanted = self.redirect_lines()
        if found:
            first = found[0]
            lines[first] = wanted + (b"\r" if lines[first].endswith(b"\r") else b"")
            lines = [line for i, line in enumerate(lines) if i not in found[1:]]
            data = b"\n".join(lines)
        else:
            old = b"\n".join(lines)
            data = old + (b"" if not old or old.endswith(b"\n") else b"\n") + wanted + b"\n"
        if data == read_bytes(path):
            os.chmod(path, 0o600)
            return
        self.rewrite(path, data, 0o600)
        self.restart_needed = True

    # 8. phone isolation
    def phone_control_ok(self):
        try:
            adb = Path(json.loads((self.pa / "voice-inbox" / "phone-control.json").read_text())["adb"])
            return (adb.name == "no-adb.sh" and os.access(adb, os.X_OK)
                    and "List of devices attached" in adb.read_text())
        except Exception:
            return False

    def adb_port(self):
        """(port to use, whether service-env.sh already exports it in full)."""
        text = read_bytes(self.pa / "service-env.sh").decode("utf-8", "replace")

        def last(key):
            found = re.findall(rf"^\s*export\s+{key}=[\"']?([^\"'\s#;]*)", text, re.M)
            return found[-1] if found else None

        port = last("ANDROID_ADB_SERVER_PORT")
        if not (port and port.isdigit() and int(port) != ADB_PORT):
            return str(5100 + os.getuid() - 500), False
        return port, last("ADB_SERVER_SOCKET") == f"tcp:127.0.0.1:{port}"

    def check_isolation(self):
        problems = []
        if not self.phone_control_ok():
            problems.append("phone-control.json does not point at a no-adb stub")
        if not self.adb_port()[1]:
            problems.append("service-env.sh does not set a separate adb server")
        return (MISSING, "; ".join(problems)) if problems else (OK, "the operator's phone is out of reach")

    def fix_isolation(self):
        if not self.phone_control_ok():
            stub = self.pa / "bin" / "no-adb.sh"
            if read_bytes(stub) != NO_ADB_STUB.encode():
                self.rewrite(stub, NO_ADB_STUB.encode(), 0o700)
            os.chmod(stub, 0o700)
            control = json.dumps({"adb": str(stub), "devices": ["app-link-only"]}, indent=2) + "\n"
            self.rewrite(self.pa / "voice-inbox" / "phone-control.json", control.encode(), 0o600)
        port, complete = self.adb_port()
        if not complete:
            path = self.pa / "service-env.sh"
            # The lines added below win; a line that also sets something else stays.
            kept = [line for line in read_bytes(path).splitlines(keepends=True)
                    if not re.fullmatch(rb"\s*export\s+(ANDROID_ADB_SERVER_PORT|ADB_SERVER_SOCKET)=[^\s;&|]*\s*", line)]
            data = b"".join(kept)
            if data and not data.endswith(b"\n"):
                data += b"\n"
            data += (f"export ANDROID_ADB_SERVER_PORT={port}\n"
                     f"export ADB_SERVER_SOCKET=tcp:127.0.0.1:{port}\n").encode()
            self.rewrite(path, data, mode_of(path))
            self.restart_needed = True

    # 9. upkeep alerts go to the operator
    def upkeep_folder(self):
        return self.pa / "bus" / "upkeep"

    def upkeep_blocker(self):
        """Why a notice stored now would not be sent, or None."""
        config = yaml.safe_load((self.pa / "config.yaml").read_text(encoding="utf-8"))
        job = (config.get("maintenance") or {}).get("bus-ingest") or {}
        if job.get("enabled") is False:
            return "the bus-ingest job is switched off in config.yaml"
        now = datetime.datetime.now(datetime.timezone.utc)

        def age(value):
            return now - datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))

        try:
            state = json.loads((self.pa / "maintenance-state.json").read_text(encoding="utf-8"))
            recent = age(state["jobs"]["bus-ingest"]["lastRunAt"]) <= datetime.timedelta(minutes=10)
        except Exception:
            recent = False
        if not recent:
            return "the bus-ingest job has not run in the last 10 minutes"
        for notice in self.upkeep_folder().glob("bus-*.json"):
            try:
                waited = age(json.loads(notice.read_text(encoding="utf-8"))["ts"])
            except FileNotFoundError:
                continue  # the job just moved it to done/
            except Exception:
                waited = datetime.timedelta(seconds=time.time() - notice.stat().st_mtime)
            if waited > datetime.timedelta(hours=1):
                return "a notice has been waiting for over an hour"
        return None

    def machine_lists(self, link):
        """(path, the machine list as it is, the list as it has to be)."""
        path = self.pa / "bus" / "machines.json"
        raw = read_bytes(path)
        old = json.loads(raw) if raw else {"version": 2, "machines": {}}
        if not (isinstance(old, dict) and old.get("version") == 2 and isinstance(old.get("machines"), dict)):
            raise ValueError("machines.json is not a version 2 machine list; left untouched")
        machines = dict(old["machines"])
        me, operator = link["machine"], link["operatorMachine"]
        for name, entry in machines.items():
            if not isinstance(entry, dict):
                continue
            if name != me and entry.get("self") is True:
                raise ValueError(f"machines.json names this computer {name}, not {me}; left untouched")
            if name != operator and entry.get("upkeep") == "send":
                raise ValueError(f"machines.json already sends upkeep to {name}; left untouched")
        machines[me] = {**(machines.get(me) or {}), "profile": link["profile"], "self": True}
        entry = {**(machines.get(operator) or {}), "profile": link["operatorProfile"], "transport": "local",
                 "paHome": link["operatorPaHome"], "upkeep": "send"}
        entry.pop("route", None)
        # A parent's install takes receipts only; a full peer keeps what it has.
        if link["accepts"] == "upkeep":
            entry["accepts"] = "receipts"
        machines[operator] = entry
        return path, old, {**old, "machines": machines}

    def operator_mailbox_link(self, link):
        """(the link in this account, the mailbox it has to point at)."""
        path = self.pa / "bus" / "spool" / link["operatorMachine"]
        if os.path.lexists(path) and not path.is_symlink():
            raise ValueError(f"bus/spool/{link['operatorMachine']} is not a link; left untouched")
        return path, str(Path(link["paHome"]) / "bus" / "spool" / link["operatorMachine"])

    def check_upkeep(self):
        link = self.shared.get("link")
        if not link:
            return MISSING, "no link to the operator; see the link line above"
        blocker = self.upkeep_blocker()
        if blocker:
            return FAILED, blocker
        _, old, new = self.machine_lists(link)
        path, target = self.operator_mailbox_link(link)
        folder = self.upkeep_folder()
        problems = []
        if new != old:
            problems.append("machines.json is not set up")
        if not (path.is_symlink() and os.readlink(path) == target):
            problems.append("the mailbox link is absent or wrong")
        if not (folder.is_dir() and mode_of(folder) == 0o700):
            problems.append("bus/upkeep is not there")
        return (MISSING, "; ".join(problems)) if problems else (OK, "upkeep alerts go to the operator")

    def fix_upkeep(self):
        link = self.shared.get("link")
        if not link:
            raise RuntimeError("no link to the operator; see the link line above")
        (self.pa / "bus" / "spool").mkdir(parents=True, exist_ok=True, mode=0o700)
        listed, old, new = self.machine_lists(link)
        if new != old:
            self.rewrite(listed, (json.dumps(new, indent=2) + "\n").encode("utf-8"), 0o600)
        path, target = self.operator_mailbox_link(link)
        if not (path.is_symlink() and os.readlink(path) == target):
            path.unlink(missing_ok=True)
            path.symlink_to(target)
        # Prove this account can post to the operator before anything is held back for it.
        probe = Path(link["operatorPaHome"]) / "bus" / "spool" / link["machine"] / f".family-probe-{os.getpid()}"
        os.close(os.open(probe, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
        probe.unlink()
        folder = self.upkeep_folder()
        folder.mkdir(mode=0o700, exist_ok=True)  # last: this switches it on
        folder.chmod(0o700)

    def run(self, apply):
        # The whatsapp install starts an assistant worker in this account. The
        # operator's phone must be out of its reach by then, and it records
        # where google_auth.py is, so both of those come first.
        items = [
            ("instance", self.check_instance, None),
            ("phone-isolation", self.check_isolation, self.fix_isolation),
            ("google-files", self.check_google_files, self.fix_google_files),
            ("google-callback", self.check_callback, self.fix_callback),
            ("rules", self.check_rules, self.fix_rules),
            ("notes", self.check_notes, self.fix_notes),
            ("browser-tools", self.check_browser, self.fix_browser),
            ("features", self.check_features, self.fix_features),
            ("whatsapp", self.check_whatsapp, self.fix_whatsapp),
            ("operator-contact", self.check_contact, self.fix_contact),
            ("upkeep", self.check_upkeep, self.fix_upkeep),
        ]
        if self.args.only == "upkeep":
            items = [item for item in items if item[0] in ("instance", "upkeep")]
        all_ok = True
        for item, check, fix in items:
            try:
                state, detail = check()
                if apply and fix and state == MISSING:
                    fix()
                    state, detail = check()
            except Exception as error:
                state, detail = FAILED, str(error)
            print(f"{state}  {item}: {detail}", flush=True)
            all_ok = all_ok and state == OK
            if state != OK and (item == "instance" or (apply and item == "phone-isolation")):
                return 1
        if self.restart_needed:
            print("restart the account's voice-inbox service")
        return 0 if all_ok else 1


# -- the root parent ----------------------------------------------------------

def firewall_item(uid, apply):
    if not ANCHOR.exists():
        return OK, "no local-port rules on this host"
    old = ANCHOR.read_text(encoding="utf-8")
    new = firewall_add_uid(old, uid)
    if new == old:
        return OK, "the account is in the local-port rules"
    if not apply:
        return MISSING, "the account is not in the local-port rules"
    candidate = ANCHOR.with_name(ANCHOR.name + ".family-new")
    atomic_write(candidate, new.encode("utf-8"), 0o644)
    try:
        if subprocess.run(["/sbin/pfctl", "-nf", str(candidate)], capture_output=True).returncode != 0:
            return FAILED, "pfctl rejected the new rules; nothing changed"
        atomic_write(ANCHOR.with_name(f"{ANCHOR.name}.before-{timestamp()}"), old.encode("utf-8"), 0o644)
        os.replace(candidate, ANCHOR)
    finally:
        candidate.unlink(missing_ok=True)
    if subprocess.run(["/sbin/pfctl", "-a", ANCHOR_NAME, "-f", str(ANCHOR)], capture_output=True).returncode != 0:
        atomic_write(ANCHOR, old.encode("utf-8"), 0o644)
        return FAILED, "pfctl could not load the new rules; the old file is back"
    return OK, "added the account to the local-port rules"


@contextlib.contextmanager
def acting_as_owner(source):
    """As root, take the rights of the account owning `source`. Every account can
    write beside LINK_ROOT and the operator's files are its own, so a link swapped
    in under a path must never be followed with root's rights."""
    if os.getuid() != 0:  # the tests
        yield
        return
    import pwd
    uid, group, groups = os.stat(source).st_uid, os.getegid(), os.getgroups()
    own = pwd.getpwuid(uid).pw_gid
    os.setgroups([own])
    os.setegid(own)
    os.seteuid(uid)
    try:
        yield
    finally:
        os.seteuid(0)
        os.setegid(group)
        os.setgroups(groups[:16])  # the most macOS takes


def own_folder(folder, owner):
    """Whether `folder` itself, not what a link points at, is a folder of `owner`."""
    found = os.lstat(folder)
    return stat.S_ISDIR(found.st_mode) and found.st_uid == owner


def others_with_rights(folder, accounts):
    """Names other than `accounts` in the folder's permission rules."""
    listed = subprocess.run(["/bin/ls", "-lde", str(folder)], capture_output=True, text=True, check=True).stdout
    return sorted(set(re.findall(r"^\s*\d+: (?:user|group):(.+?) (?:inherited )?(?:allow|deny) ", listed, re.M)) - set(accounts))


def link_item(source, args, apply):
    """(state, detail, link): the mailboxes between the operator and the account
    and the operator's side of them. link, for the account part, only when OK.
    Runs with the operator's rights (acting_as_owner)."""
    import pwd
    source = Path(source)
    listed = source / "bus" / "machines.json"
    raw = listed.read_bytes()
    doc = json.loads(raw)
    if not (isinstance(doc, dict) and doc.get("version") == 2 and isinstance(doc.get("machines"), dict)):
        return FAILED, "the operator's machines.json is not a version 2 machine list", None
    machines = doc["machines"]
    entries = {name: entry for name, entry in machines.items() if isinstance(entry, dict)}
    selves = [name for name, entry in entries.items() if entry.get("self") is True]
    if len(selves) != 1 or entries[selves[0]].get("profile") not in ("personal", "work"):
        return FAILED, "the operator's machines.json does not say which computer this is", None
    operator, own = selves[0], entries[selves[0]]["profile"]
    slug = re.sub(r"[^a-z0-9-]", "-", args.name.lower())
    if not SLUG_RE.fullmatch(slug) or slug in ("personal", "work", operator.lower()):
        return FAILED, f"the name gives '{slug}', which is reserved or cannot be a profile name", None
    theirs, ours = LINK_ROOT / slug, LINK_ROOT / own
    peers = [name for name, entry in entries.items() if entry.get("profile") == slug]
    if len(peers) > 1 or (not peers and slug in machines):
        return FAILED, f"the operator's machines.json has clashing entries for {slug}; left untouched", None
    peer = peers[0] if peers else slug
    entry = entries.get(peer) or {"profile": slug, "transport": "local", "paHome": str(theirs), "accepts": "upkeep"}
    if entry.get("transport") != "local" or entry.get("paHome") != str(theirs):
        return FAILED, f"the entry {peer} does not point at {theirs}; left untouched", None
    if not (NAME_RE.fullmatch(peer) and NAME_RE.fullmatch(operator)):
        return FAILED, "the operator's machines.json has a machine name pa would refuse", None

    boxes = [ours / "bus" / "spool" / peer, theirs / "bus" / "spool" / operator]
    above = [LINK_ROOT, *(folder for home in (ours, theirs)
                          for folder in (home, home / "bus", home / "bus" / "spool"))]
    # The shared folder is writable by every account: never act through a planted
    # link, nor in a folder whose maker could still change it or its rules.
    owner = os.stat(source).st_uid
    accounts = (pwd.getpwuid(owner).pw_name, args.account)
    for folder in above + boxes:
        if os.path.lexists(folder) and not own_folder(folder, owner):
            return FAILED, f"{folder} is not a real folder of the operator's account; left untouched", None
    # Two members with one first name, or a mistyped name: a mailbox is one account's.
    for box in boxes:
        others = others_with_rights(box, accounts) if box.exists() else []
        if others:
            return FAILED, f"the mailbox {box} already belongs to {', '.join(others)}; use another --name", None
    local = source / "bus" / "spool" / peer
    if os.path.lexists(local) and not local.is_symlink():
        return FAILED, f"bus/spool/{peer} of the operator is a real folder, not a link; left untouched", None

    link = {"machine": peer, "profile": slug, "accepts": entry.get("accepts"), "operatorMachine": operator,
            "operatorProfile": own, "paHome": str(theirs), "operatorPaHome": str(ours)}
    linked = local.is_symlink() and os.readlink(local) == str(boxes[0])
    if not apply:
        ready = all(f.is_dir() and mode_of(f) == 0o700 and f.stat().st_uid == owner for f in above + boxes)
        if ready and linked and peers:
            return OK, "the mailboxes and the operator's entry are in place", link
        return MISSING, "the mailboxes or the operator's entry are not set up", None

    for folder in above + boxes:
        with contextlib.suppress(FileExistsError):
            folder.mkdir(mode=0o700)
        if not own_folder(folder, owner):  # planted since the check above
            return FAILED, f"{folder} is not a real folder of the operator's account; left untouched", None
        folder.chmod(0o700)
    # Adding a rule twice does not double it, so every run does every one.
    rules = [(f"user:{args.account} allow search", folder) for folder in above]
    rules += [(f"user:{user} allow {MAILBOX_RIGHTS}", box)
              for box in boxes for user in accounts]
    for rule, folder in rules:
        if subprocess.run(["/bin/chmod", "+a", rule, str(folder)], capture_output=True).returncode != 0:
            return FAILED, f"chmod could not add a permission to {folder}", None

    (source / "bus" / "spool").mkdir(mode=0o700, exist_ok=True)
    if not linked:
        local.unlink(missing_ok=True)
        local.symlink_to(boxes[0])
    if not peers:
        (source / "backups").mkdir(mode=0o700, exist_ok=True)
        atomic_write(source / "backups" / f"machines.json.{timestamp()}", raw, 0o600)
        machines[peer] = entry
        atomic_write(listed, (json.dumps(doc, indent=2) + "\n").encode("utf-8"), 0o600)
    return OK, "the mailboxes and the operator's entry are in place", link


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Set up a family member's account for a family instance")
    parser.add_argument("mode", choices=["check", "apply"])
    parser.add_argument("--account", required=True)
    parser.add_argument("--name", required=True)
    parser.add_argument("--only", choices=["upkeep"], help="do just this part")
    parser.add_argument("--operator-name")
    parser.add_argument("--operator-number")
    parser.add_argument("--operator-alias", action="append", default=[])
    parser.add_argument("--phone", choices=sorted(PHONE_RULES))
    parser.add_argument("--email")
    parser.add_argument("--from", dest="source", help="the operator's PA home (default ~$SUDO_USER/.pa)")
    parser.add_argument("--in-account", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    absent = [flag for flag, value in (("--operator-name", args.operator_name), ("--operator-number", args.operator_number),
                                       ("--phone", args.phone), ("--email", args.email)) if value is None]
    if absent and not args.only:
        parser.error("the following arguments are required: " + ", ".join(absent))
    if args.operator_number is not None and not re.fullmatch(r"\+\d{8,15}", args.operator_number):
        parser.error("--operator-number must be + followed by 8 to 15 digits")
    return args


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    args = parse_args(argv)
    if args.in_account:
        if os.geteuid() == 0:
            print("FAILED  account: --in-account must not run as root")
            return 1
        return Account(args, json.load(sys.stdin)).run(args.mode == "apply")

    if os.geteuid() != 0:
        print("FAILED  account: run this with sudo")
        return 1
    import pwd  # not available on Windows; only the root parent needs it
    try:
        account = pwd.getpwnam(args.account)
        if account.pw_uid == 0:
            raise ValueError("the account must not be root")
        source = args.source or os.path.join(pwd.getpwnam(os.environ["SUDO_USER"]).pw_dir, ".pa")
        if account.pw_uid in (os.stat(source).st_uid, FRAMEWORK.stat().st_uid):
            raise ValueError("this is the operator's own account; it would lose its phone")
        shared = {name: (Path(source) / name).read_bytes().decode("utf-8") for name in SHARED_FILES}
    except (KeyError, OSError, ValueError) as error:
        print(f"FAILED  account: {error}")
        return 1
    # First: the in-account part starts an assistant worker, and until this rule
    # is loaded that worker could reach the operator's adb server and browser.
    state = OK
    if not args.only:
        try:
            state, detail = firewall_item(account.pw_uid, args.mode == "apply")
        except Exception as error:
            state, detail = FAILED, str(error)
        print(f"{state}  firewall: {detail}", flush=True)
        if args.mode == "apply" and state != OK:
            return 1
    try:
        with acting_as_owner(source):
            linked, detail, link = link_item(source, args, args.mode == "apply")
    except Exception as error:
        linked, detail, link = FAILED, str(error), None
    print(f"{linked}  link: {detail}", flush=True)
    child = subprocess.run(
        ["sudo", "-u", args.account, "-H", sys.executable, str(Path(__file__).resolve()), *argv, "--in-account"],
        input=json.dumps({**shared, "link": link}), text=True, cwd="/")
    if child.returncode not in (0, 1):
        print(f"FAILED  account: the part that runs as {args.account} did not finish (exit {child.returncode})")
    return 0 if child.returncode == 0 and state == OK and linked == OK else 1


if __name__ == "__main__":
    sys.exit(main())
