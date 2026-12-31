#!/usr/bin/env python3
"""Stars out saved passwords found in record files, in place, same byte length.

    scrub_saved_passwords.py [--full] [--dry-run] [--json] [--candidates-from FILE]

Nothing is deleted, moved, cut or lengthened. No value is ever printed, put on a
command line or written anywhere: state holds only times, sizes, paths and
keyed digests. Databases are changed through SQL only. Exit 0 when nothing
failed, 1 otherwise. PA_HOME/scrub-saved-passwords.json may hold
{"skip": ["service" | "service:field"], "extra_roots": [folder]}.

A run that is stopped (--max-minutes, SIGTERM, a crash) keeps its place in the
state file, and the next one goes on from there. Look at a --dry-run --full
first: "by_name" shows which saved entry was found how often, so a field that
is no secret stands out and can be put under "skip".
"""
from __future__ import annotations

import argparse
import fnmatch
import glob
import hashlib
import hmac
import json
import json.scanner
import multiprocessing
import os
import re
import signal
import sqlite3
import stat
import sys
import threading
import time
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from urllib.parse import quote, quote_plus

sys.path.insert(0, str(Path(__file__).resolve().parent))
import credential_vault  # noqa: E402

PREFIX = "scrub-saved-passwords"
EXCLUDED_DIRS = {"vault", "vault-key-backup", "browser-profile", "node_modules", ".git", "auth", "secrets",
                 "answers", "library"}
EXCLUDED_FILES = ("secrets.env*", "*.env", ".env*", "config.yaml*", "settings*.json", ".claude.json",
                  ".credentials.json", "auth.json", "*oauth*token*", "*oauth*creds*", "*credentials*",
                  "google-*.json", "*api-key*", "*token*.json", "*secret*.json", "jwt-secret*", "vapid.json",
                  "relay.json", "phone-control.json", "machines.json*", ".npmrc", ".netrc", ".pgpass", "*.pem", "*.key", "id_*", "saved-login-sites.json",
                  f"{PREFIX}.json", f"{PREFIX}-state.json*", f"{PREFIX}.lock",
                  "*-wal", "*-shm", "*-journal",
                  "*.gz", "*.zst", "*.zip", "*.xz", "*.bz2", "*.tar", "*.tgz", "*.apk", "*.jar")
SKIPPED_FIELDS = {"expiry", "issued", "number", "network", "last4", "base_url"}
# An extra field whose name does not say it is a secret is left when it reads as
# an address, a date, a phone number or plain words: those stand all over the records.
CHROME_PROFILE = "Local State"  # marks a browser profile, whose own databases are checksummed
SECRET_NAME = re.compile(r"pass|pwd|\bpw|psk|secret|token|key|api|pin|cvv|cvc|code|otp|answer|card_number", re.I)
PLAIN_VALUE = re.compile(r"\w+://\S+|[^@\s]+@[^@\s]+\.\w+|[\d\s+()./:-]+|\d{1,2}[ -]\w{3,9}[ -]\d{2,4}|[^\W\d_]+(?:[ .,'&-]+[^\W\d_]+)*\.?")
THINKING = ("thinking", "redacted_thinking")
CHUNK = 4 * 1024 * 1024
OVERLAP_BACK = 4096
TAIL_MIN = 1024 * 1024
SLACK_S = 5 * 60
OLD_S = 15 * 60
THINKING_YOUNG_S = 7 * 86400
SQLITE_HEADER = b"SQLite format 3\x00"
# A write-ahead log or rollback journal kept under another name: checksummed, so never written.
SQLITE_LOGS = (b"\x37\x7f\x06\x82", b"\x37\x7f\x06\x83", b"\xd9\xd5\x05\xf9\x20\xa1\x63\xd7")
PAGE_ROWS = 500
PAGE_BYTES = 8 * 1024 * 1024
CHECKPOINT_S = 30
POOL_BYTES = 200 * 1024 * 1024


def pa_home() -> Path:
    return Path(os.environ.get("PA_HOME") or (Path.home() / ".pa"))


# ---------------------------------------------------------------- values

def _weak(value: str) -> bool:
    kinds = set()
    for ch in value:
        kinds.add("lower" if ch.islower() else "upper" if ch.isupper() else "digit" if ch.isdigit() else "other")
    return len(kinds) < 2 or (kinds == {"lower", "digit"} and len(value) < 12)


def collect_values(store: dict, skip: set[str]) -> tuple[dict[str, str], list[str]]:
    """({value to star: its "service:field"}, "service:field" names left alone)."""
    entries = {s: e for s, e in store.items() if isinstance(e, dict)}
    usernames = {e["username"].strip().casefold() for e in entries.values()
                 if isinstance(e.get("username"), str) and e["username"].strip()}
    values: dict[str, str] = {}
    skipped: list[str] = []
    for service, entry in entries.items():
        fields = entry.get("fields")
        pairs = [("password", entry.get("password"))]
        pairs += list(fields.items()) if isinstance(fields, dict) else []
        for field, value in pairs:
            if not isinstance(value, str) or not value:
                continue
            card = field == "card_number" and value.isdigit() and len(value) >= 13
            if (service in skip or f"{service}:{field}" in skip or field in SKIPPED_FIELDS or len(value) < 8
                    or value.strip().casefold() in usernames
                    or (field != "password" and not SECRET_NAME.search(field) and PLAIN_VALUE.fullmatch(value.strip()))
                    or (not card and (value.isdigit() or _weak(value)))):
                skipped.append(f"{service}:{field}")
            else:
                values.setdefault(value, f"{service}:{field}")
    return dict(sorted(values.items())), sorted(set(skipped))


def value_forms(values: dict[str, str]) -> dict[bytes, str]:
    """{the bytes to look for: whose they are}, longest first."""
    named: dict[bytes, str] = {}
    for value, name in values.items():
        texts = [value]
        for flag in (True, False):
            once = json.dumps(value, ensure_ascii=flag)[1:-1]
            texts.append(once)
            texts.append(json.dumps(once, ensure_ascii=flag)[1:-1])
        # Python's way, the browser's (encodeURIComponent) and a sent form's.
        texts += [quote(value, safe=safe, errors="surrogatepass") for safe in ("", "!'()*")]
        texts.append(quote_plus(value, errors="surrogatepass"))
        for text in texts:
            named.setdefault(text.encode("utf-8", "surrogatepass"), name)
    return dict(sorted(named.items(), key=lambda item: (-len(item[0]), item[0])))


def find_spans(data: bytes, forms: dict[bytes, str]) -> list[tuple[int, int]]:
    """Where any form occurs, overlapping hits joined."""
    found = []
    for form in forms:
        at = data.find(form)
        while at >= 0:
            found.append((at, at + len(form)))
            at = data.find(form, at + 1)
    merged: list[tuple[int, int]] = []
    for start, end in sorted(found):
        if merged and start < merged[-1][1]:
            merged[-1] = (merged[-1][0], max(end, merged[-1][1]))
        else:
            merged.append((start, end))
    return merged


def star(data: bytes, forms: dict[bytes, str]) -> tuple[bytes, list[str]]:
    """(the data starred, whose value stood at each place)."""
    spans = find_spans(data, forms)
    if not spans:
        return data, []
    out = bytearray(data)
    for start, end in spans:
        out[start:end] = b"*" * (end - start)
    return bytes(out), [owner(data[start:end], forms) for start, end in spans]


def owner(found: bytes, forms: dict[bytes, str]) -> str:
    return forms.get(found) or next(name for form, name in forms.items() if form in found)


# ---------------------------------------------------------------- ordinary files

def _pread(fd: int, size: int, offset: int) -> bytes:
    if hasattr(os, "pread"):
        return os.pread(fd, size, offset)
    os.lseek(fd, offset, os.SEEK_SET)
    return os.read(fd, size)


def _pwrite(fd: int, data: bytes, offset: int) -> None:
    if hasattr(os, "pwrite"):
        os.pwrite(fd, data, offset)
        return
    os.lseek(fd, offset, os.SEEK_SET)
    os.write(fd, data)


def _open(path: str, write: bool) -> int:
    flags = (os.O_RDWR if write else os.O_RDONLY) | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    return os.open(path, flags)


def find_offsets(fd: int, start: int, size: int, forms: dict[bytes, str]) -> tuple[list[tuple[int, bytes]], int]:
    """([(offset, the bytes there)], how far the file was read)."""
    keep = max(len(f) for f in forms) - 1
    hits: list[tuple[int, bytes]] = []
    pos, tail = start, b""
    while pos < size:
        chunk = _pread(fd, min(CHUNK, size - pos), pos)
        if not chunk:
            break
        data = tail + chunk
        base = pos - len(tail)
        hits += [(base + a, data[a:b]) for a, b in find_spans(data, forms)]
        tail = data[-keep:] if keep else b""
        pos += len(chunk)
    merged: list[tuple[int, bytes]] = []
    for offset, found in sorted(hits, key=lambda h: (h[0], -len(h[1]))):
        if merged and offset < merged[-1][0] + len(merged[-1][1]):
            at, before = merged[-1]
            merged[-1] = (at, before + found[at + len(before) - offset:])
        else:
            merged.append((offset, found))
    return merged, pos


def _line_at(fd: int, offset: int, size: int) -> tuple[int, bytes]:
    step = 64 * 1024
    start = offset
    while start > 0:
        low = max(0, start - step)
        cut = _pread(fd, start - low, low).rfind(b"\n")
        if cut >= 0:
            start = low + cut + 1
            break
        start = low
    end = offset
    while end < size:
        block = _pread(fd, min(step, size - end), end)
        if not block:
            break
        cut = block.find(b"\n")
        if cut >= 0:
            end += cut
            break
        end += len(block)
    return start, _pread(fd, end - start, start)


def thinking_spans(line: bytes) -> list[tuple[int, int]] | None:
    """Byte ranges of the thinking content blocks of one JSON line; None if it is not JSON."""
    text = line.decode("utf-8", "surrogateescape")
    decoder = json.JSONDecoder()
    parse_object = decoder.parse_object
    spans: list[tuple[int, int]] = []

    def watch(s_and_end, *rest):
        value, end = parse_object(s_and_end, *rest)
        if isinstance(value, dict) and value.get("type") in THINKING:
            spans.append((s_and_end[1] - 1, end))
        return value, end

    decoder.parse_object = watch
    decoder.scan_once = json.scanner.py_make_scanner(decoder)
    try:
        decoder.raw_decode(text, len(text) - len(text.lstrip()))
    except (ValueError, RecursionError):
        return None

    def at(index: int) -> int:
        return len(text[:index].encode("utf-8", "surrogateescape"))

    return [(at(a), at(b)) for a, b in spans]


def _end_mark(fd: int, size: int, key: bytes) -> str:
    """A keyed digest of the bytes just before `size`: does the file still hold what was read?"""
    start = max(0, size - OVERLAP_BACK)
    return hmac.new(key, _pread(fd, size - start, start), hashlib.sha256).hexdigest()


def scrub_file(path: str, forms: dict[bytes, str], seen: list | None, signed: bool, dry: bool,
               key: bytes = b"") -> dict:
    """`signed`: a Claude transcript, whose young thinking blocks are left.
    `seen`: [inode, size read, end mark] of an earlier run, so only the new end is read."""
    fd = _open(path, False)
    try:
        before = os.fstat(fd)
        start = 0
        # The mark tells a log that grew from one that was emptied or rewritten and is longer now.
        if (seen and len(seen) == 3 and seen[0] == before.st_ino and before.st_size > seen[1]
                and _end_mark(fd, seen[1], key) == seen[2]):
            start = max(0, seen[1] - max(OVERLAP_BACK, len(next(iter(forms)))))
        hits, scanned = find_offsets(fd, start, before.st_size, forms)
        result = {"starred": 0, "deferred": 0, "names": []}
        if hits and _pread(fd, 8, 0).startswith(SQLITE_LOGS):
            return {**result, "remaining": True}
        if signed and hits and time.time() - before.st_mtime < THINKING_YOUNG_S:
            lines: dict[int, list | None] = {}
            kept = []
            for offset, found in hits:
                line_start, line = _line_at(fd, offset, before.st_size)
                if line_start not in lines:
                    spans = thinking_spans(line)
                    if spans is None and b"thinking" not in line:
                        spans = []
                    lines[line_start] = spans
                spans = lines[line_start]
                at = offset - line_start
                if spans is None or any(a <= at and at + len(found) <= b for a, b in spans):
                    result["deferred"] += 1
                else:
                    kept.append((offset, found))
            hits = kept
        if not hits or dry:
            result["starred"] = len(hits)
            result["names"] = [owner(found, forms) for _, found in hits]
            if scanned > TAIL_MIN and not dry:
                result["seen"] = [before.st_ino, scanned, _end_mark(fd, scanned, key)]
            return result
    finally:
        os.close(fd)

    fd = _open(path, True)
    try:
        now = os.fstat(fd)
        quiet = (now.st_mtime_ns, now.st_size) == (before.st_mtime_ns, before.st_size)
        for offset, found in hits:
            if _pread(fd, len(found), offset) == found:
                _pwrite(fd, b"*" * len(found), offset)
                result["starred"] += 1
                result["names"].append(owner(found, forms))
        if scanned > TAIL_MIN and now.st_ino == before.st_ino:
            result["seen"] = [now.st_ino, scanned, _end_mark(fd, scanned, key)]
        if (result["starred"] and quiet and time.time() - before.st_mtime > OLD_S
                and os.fstat(fd).st_size == before.st_size):
            os.utime(fd if os.utime in os.supports_fd else path, ns=(before.st_atime_ns, before.st_mtime_ns))
    finally:
        os.close(fd)
    return result


# ---------------------------------------------------------------- databases

class _Text(bytes):
    """A TEXT cell read as bytes, so it goes back as TEXT."""


def _name(identifier: str) -> str:
    return '"' + identifier.replace('"', '""') + '"'


def _mark(value) -> str:
    return "CAST(? AS TEXT)" if isinstance(value, _Text) else "?"


def is_sqlite(path: str) -> bool:
    fd = _open(path, False)
    try:
        return _pread(fd, 16, 0) == SQLITE_HEADER
    finally:
        os.close(fd)


def _database_has_hit(path: str, forms: dict[bytes, str]) -> bool:
    for part in (path, path + "-wal"):
        try:
            fd = _open(part, False)
        except FileNotFoundError:
            continue
        try:
            if find_offsets(fd, 0, os.fstat(fd).st_size, forms)[0]:
                return True
        finally:
            os.close(fd)
    return False


def _pages(con: sqlite3.Connection, table: str, keys: list[str], columns: list[str], paged: bool):
    """Rows in short reads, so another program's writes never wait for the whole table."""
    sql = f"SELECT {', '.join(_name(n) for n in keys + columns)} FROM {_name(table)}"
    after = None
    while True:
        where = f" WHERE {_name(keys[0])} > ?" if after is not None else ""
        order = f" ORDER BY {_name(keys[0])}" if paged else ""
        cursor = con.execute(sql + where + order, (after,) if after is not None else ())
        rows, size = [], 0
        for row in cursor:
            rows.append(row)
            size += sum(len(v) for v in row if isinstance(v, bytes))
            if paged and (len(rows) >= PAGE_ROWS or size >= PAGE_BYTES):
                break
        cursor.close()
        yield from rows
        if not paged or not rows:
            return
        after = rows[-1][0]


def _find_rows(con: sqlite3.Connection, table: str, keys: list[str], columns: list[str],
               forms: dict[bytes, str], paged: bool) -> tuple[list[tuple], list[str]]:
    """(the keys of the rows that hold a value, whose value each one is)."""
    rows, names = [], []
    con.text_factory = _Text
    try:
        for row in _pages(con, table, keys, columns, paged):
            found = [n for v in row[len(keys):] if isinstance(v, bytes) for n in star(v, forms)[1]]
            if found:
                rows.append(row[: len(keys)])
                names += found
    finally:
        con.text_factory = str
    return rows, names


def _star_rows(con: sqlite3.Connection, table: str, keys: list[str], columns: list[str],
               rows: list[tuple], forms: dict[bytes, str]) -> list[str]:
    """Stars the rows as they are now; the caller holds the write transaction."""
    names = []
    con.text_factory = _Text
    try:
        for key in rows:
            where = " AND ".join(f"{_name(k)} = {_mark(v)}" for k, v in zip(keys, key))
            picked = ", ".join(_name(c) for c in columns)
            row = con.execute(f"SELECT {picked} FROM {_name(table)} WHERE {where}", key).fetchone()
            new = {}
            for column, value in zip(columns, row or ()):
                if isinstance(value, bytes):
                    starred, found = star(value, forms)
                    if found:
                        names += found
                        new[column] = _Text(starred) if isinstance(value, _Text) else starred
            if new:
                sets = ", ".join(f"{_name(c)} = {_mark(v)}" for c, v in new.items())
                con.execute(f"UPDATE {_name(table)} SET {sets} WHERE {where}", [*new.values(), *key])
    finally:
        con.text_factory = str
    return names


def _rebuild(con: sqlite3.Connection, table: str) -> None:
    con.execute(f"INSERT INTO {_name(table)}({_name(table)}) VALUES('rebuild')")


def _drop_old_words(con: sqlite3.Connection, table: str) -> None:
    """Merges an FTS5 index in short steps until the words of replaced rows are gone from it."""
    con.execute(f"INSERT INTO {_name(table)}({_name(table)}, rank) VALUES('merge', -{PAGE_ROWS})")
    while True:
        before = con.total_changes
        con.execute(f"INSERT INTO {_name(table)}({_name(table)}, rank) VALUES('merge', {PAGE_ROWS})")
        if con.total_changes - before < 2:
            return


def scrub_database(path: str, forms: dict[bytes, str], dry: bool) -> dict:
    """The rows are looked for without a lock; only the changes are made under one."""
    result = {"starred": 0, "deferred": 0, "names": []}
    if not _database_has_hit(path, forms):
        return result
    if dry:
        # Merely reading a WAL database creates its -wal and -shm files; without a log there is nothing to miss.
        fd = _open(path, False)
        idle = _pread(fd, 1, 18) == b"\x02" and not os.path.exists(path + "-wal")
        os.close(fd)
        con = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro" + "&immutable=1" * idle, uri=True,
                              timeout=5, isolation_level=None)
    else:
        con = sqlite3.connect(path, timeout=5, isolation_level=None)
    try:
        if con.execute("PRAGMA encoding").fetchone()[0] != "UTF-8":
            raise sqlite3.DatabaseError("text is not UTF-8")  # starred bytes would be read as other letters
        if not dry:
            con.execute("PRAGMA secure_delete=ON")
        sql = dict(con.execute("SELECT name, sql FROM sqlite_schema WHERE type = 'table'").fetchall())
        tables = [(row[1], row[2], row[4]) for row in con.execute("PRAGMA main.table_list").fetchall()]
        work, external = [], []
        for table, kind, without_rowid in sorted(tables, key=lambda t: t[1] != "table"):
            if table.startswith("sqlite_") or kind not in ("table", "virtual"):
                continue
            definition = sql.get(table) or ""
            if kind == "virtual":
                if not re.search(r"\busing\s+fts5\b", definition, re.I):
                    continue
                content = re.search(r"\bcontent\s*=\s*('[^']*'|\"[^\"]*\"|\[[^\]]*\]|\w+)", definition, re.I)
                if content:
                    source = content.group(1).strip("'\"[]")
                    if source:
                        external.append((table, source.lower()))
                    continue  # external: rebuilt below; contentless: holds no text
            info = con.execute(f"PRAGMA table_xinfo({_name(table)})").fetchall()
            columns = [c[1] for c in info if c[6] == 0]
            if without_rowid and kind == "table":
                keys = [c[1] for c in sorted(info, key=lambda c: c[5]) if c[5]]
            else:
                lower = {c.lower() for c in columns}
                keys = [next(k for k in ("rowid", "_rowid_", "oid") if k not in lower)]
            paged = not (without_rowid and kind == "table")
            rows, names = _find_rows(con, table, keys, columns, forms, paged)
            if rows:
                work.append((table, kind, keys, columns, rows))
                result["names"] += names
        if dry:
            result["starred"] = len(result["names"])
            result["remaining"] = not work
            return result
        if work:
            con.execute("BEGIN IMMEDIATE")
            try:
                result["names"] = [n for table, _, keys, columns, rows in work
                                   for n in _star_rows(con, table, keys, columns, rows, forms)]
                changed = {table.lower() for table, *_ in work}
                plain = {table.lower() for table, kind, _ in tables if kind == "table"}
                for table, source in external:
                    if source in changed or source not in plain:  # not plain: a view over some table
                        _rebuild(con, table)
                con.execute("COMMIT")
            except BaseException:
                if con.in_transaction:
                    con.execute("ROLLBACK")
                raise
            result["starred"] = len(result["names"])
            for table, kind, *_ in work:
                if kind == "virtual":
                    _drop_old_words(con, table)
        try:
            con.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
        except sqlite3.Error:
            pass
        if work:
            _check(con)
    finally:
        con.close()
    result["remaining"] = _database_has_hit(path, forms)
    return result


def _check(con: sqlite3.Connection) -> None:
    bad = re.compile(r"malformed inverted index for FTS\d table \w+\.(.+)$")

    def problems() -> list[str]:
        return [str(row[0]) for row in con.execute("PRAGMA quick_check").fetchall() if row[0] != "ok"]

    for match in map(bad.search, problems()):
        if match:
            _rebuild(con, match.group(1))
    if problems():
        raise sqlite3.DatabaseError("the database check still finds damage")


# ---------------------------------------------------------------- which files

def _excluded_name(name: str) -> bool:
    low = name.lower()
    return any(fnmatch.fnmatchcase(low, pattern) for pattern in EXCLUDED_FILES)


def roots(extra: list[str], full: bool) -> list[str]:
    home = Path.home()
    claude, codex, gemini = home / ".claude", home / ".codex", home / ".gemini"
    found = [claude / n for n in ("projects", "file-history", "paste-cache", "shell-snapshots", "todos", "tasks",
                                  "plans", "history.jsonl")]
    found += [codex / n for n in ("sessions", "archived_sessions", "log", "history.jsonl")]
    found += [Path(p) for p in sorted(glob.glob(str(codex / "*.sqlite")))]
    found += [gemini / "tmp", gemini / "antigravity-cli" / "brain", gemini / "antigravity-cli" / "conversations"]
    found += [Path(p) for p in sorted(glob.glob(str(gemini / "antigravity-cli" / "*.db")))]
    found.append(pa_home())
    tmp = os.environ.get("PA_SCRUB_CLAUDE_TMP")  # tests point this away from the real one
    if tmp:
        found.append(Path(tmp))
    elif hasattr(os, "getuid"):
        found.append(Path(f"/private/tmp/claude-{os.getuid()}"))
    if full:
        found += [Path(os.path.expanduser(p)) for p in extra]
    return [os.path.realpath(p) for p in found if os.path.exists(p) and not (p.is_symlink() and p.is_file())]


def walk(root: str, unread: list[str]):
    """Files under a root; folders that may not be read go to `unread`."""
    if os.path.isfile(root):
        if not _excluded_name(os.path.basename(root)):
            yield root
        return

    def missed(err: OSError) -> None:
        if isinstance(err, PermissionError):
            unread.append(err.filename)

    for folder, dirs, files in os.walk(root, onerror=missed):
        if CHROME_PROFILE in files:
            dirs[:] = []
            continue
        dirs[:] = [d for d in dirs
                   if d.lower() not in EXCLUDED_DIRS and not os.path.islink(os.path.join(folder, d))]
        for name in files:
            if not _excluded_name(name):
                yield os.path.join(folder, name)


def allowed(path: str, all_roots: list[str]) -> bool:
    """Whether the rules let a named file be touched."""
    for root in all_roots:
        if path == root:
            return not _excluded_name(os.path.basename(path))
        if path.startswith(root + os.sep):
            parts = path[len(root) + 1:].split(os.sep)
            folders = [os.path.join(root, *parts[:n]) for n in range(len(parts))]
            if (not any(p.lower() in EXCLUDED_DIRS for p in parts[:-1]) and not _excluded_name(parts[-1])
                    and not any(os.path.exists(os.path.join(f, CHROME_PROFILE)) for f in folders)):
                return True
    return False


def _times(path: str) -> float:
    latest = 0.0
    for part in (path, path + "-wal"):
        try:
            st = os.lstat(part)
        except OSError:
            continue
        latest = max(latest, st.st_mtime, st.st_ctime)
    return latest


# ---------------------------------------------------------------- the run

_FORMS: dict[bytes, str] = {}
_KEY: list[bytes] = [b""]
_STOP: list[bool] = []


def _init(forms: dict[bytes, str], key: bytes) -> None:
    _FORMS.clear()
    _FORMS.update(forms)
    _KEY[0] = key
    parent = multiprocessing.parent_process()
    if parent:
        # A helper whose main process was killed would wait for work for ever.
        def watch() -> None:
            parent.join()
            os._exit(1)

        signal.signal(signal.SIGTERM, signal.SIG_DFL)
        threading.Thread(target=watch, daemon=True).start()


def process_one(task: tuple[str, list | None, bool, bool]) -> dict:
    path, seen, signed, dry = task
    try:
        if is_sqlite(path):
            return {"path": path, **scrub_database(path, _FORMS, dry)}
        return {"path": path, **scrub_file(path, _FORMS, seen, signed, dry, _KEY[0])}
    except FileNotFoundError:
        return {"path": path, "starred": 0, "deferred": 0, "names": []}
    except Exception:  # noqa: BLE001 - an error text may quote the file
        return {"path": path, "starred": 0, "deferred": 0, "names": [], "failed": True}


def _read_json(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _write_state(path: Path, state: dict) -> None:
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(state, handle)
    os.replace(tmp, path)


def _lock(path: Path):
    """An open handle holding the single-instance lock, or None."""
    handle = open(path, "a+b")
    try:
        if os.name == "nt":
            import msvcrt
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        return None
    return handle


def _clean(path: str, forms: dict[bytes, str]) -> str:
    return star(os.fsencode(path), forms)[0].decode("utf-8", "replace") if forms else path


def _report(args, report: dict, forms: dict[bytes, str]) -> None:
    for key in ("changed", "held_back", "failed", "excluded", "remaining"):
        report[key] = [_clean(p, forms) for p in report[key]]
    if args.json:
        print(json.dumps(report))
        return
    if report.get("busy"):
        print("Another run is already going.")
        return
    changed = "would change" if args.dry_run else "changed"
    print(f"files {changed}: {len(report['changed'])}, occurrences starred: {report['starred']}, "
          f"deferred: {report['deferred']}, held back: {len(report['held_back'])}, failed: {len(report['failed'])}")
    if report["unfinished"]:
        print("  stopped before the end; the next run goes on from here")
    for name, count in report["by_name"].items():
        print(f"  {name}: {count}")
    for key, label in (("changed", changed), ("held_back", "held back"), ("failed", "failed"),
                       ("excluded", "left alone by the rules"), ("remaining", "a value may still be in here")):
        for path in report[key]:
            print(f"  {label}: {path}")
    for entry in report["skipped"]:
        print(f"  not looked for: {entry}")


def run(args) -> int:
    started = time.time()
    home = pa_home()
    report = {"ok": True, "changed": [], "starred": 0, "deferred": 0, "held_back": [], "failed": [],
              "excluded": [], "remaining": [], "skipped": [], "by_name": {}, "full": False,
              "unfinished": False, "dry_run": args.dry_run}
    settings_path = home / f"{PREFIX}.json"
    settings = _read_json(settings_path) if settings_path.exists() else {}
    if settings is None:
        print(f"scrub: {PREFIX}.json is not readable JSON", file=sys.stderr)
        return 1

    if credential_vault.STORE_PATH.exists() and not credential_vault.KEY_PATH.exists():
        print("scrub: the saved logins have no key file", file=sys.stderr)
        return 1
    try:
        store = credential_vault._load_store()
    except (Exception, SystemExit):  # noqa: BLE001 - the error may hold stored text
        print("scrub: the saved logins could not be read", file=sys.stderr)
        return 1
    values, report["skipped"] = collect_values(store, set(settings.get("skip") or []))
    if not values:
        _report(args, report, {})
        return 0
    forms = value_forms(values)
    key = credential_vault.KEY_PATH.read_bytes()
    digest = hmac.new(key,
                      b"\x00".join(v.encode("utf-8", "surrogatepass") for v in values), hashlib.sha256).hexdigest()

    lock = None
    if not args.dry_run:
        lock = _lock(home / f"{PREFIX}.lock")
        if lock is None:
            report["busy"] = True
            _report(args, report, forms)
            return 0
    try:
        state_path = home / f"{PREFIX}-state.json"
        state = _read_json(state_path) or {}
        named = args.candidates_from is not None
        # Where a stopped run got to: files up to "path" are done, unless they changed since it started.
        sweep = state.get("sweep") if not named and not args.full else None
        if not isinstance(sweep, dict) or sweep.get("digest") != digest:
            sweep = {}
        full = args.full or (not named and (state.get("digest") != digest or "last_run" not in state
                                            or bool(sweep.get("full"))))
        report["full"] = full
        kept = sweep or ({} if full else state)
        remembered = dict(kept.get("files") or {})
        pending = dict(kept.get("pending") or {})
        reached, since = sweep.get("path", ""), sweep.get("started", started)
        extra = []
        for folder in settings.get("extra_roots") or []:
            parts = Path(os.path.realpath(os.path.expanduser(folder))).parts
            closed = any(p.lower() in EXCLUDED_DIRS - {"library"} for p in parts)
            (report["excluded"] if closed else extra).append(folder)
        all_roots = roots(extra, full)
        ledger = os.path.realpath(home / "voice-inbox" / "ledger.sqlite")
        try:
            ledger_id = (os.stat(ledger).st_dev, os.stat(ledger).st_ino)
        except OSError:
            ledger_id = None

        if named:
            lines = Path(args.candidates_from).read_text(encoding="utf-8").splitlines()
            paths = [os.path.abspath(os.path.expanduser(line.strip())) for line in lines if line.strip()]
        else:
            paths = [p for root in all_roots for p in walk(root, report["remaining"])]
            if os.path.exists(ledger) and ledger not in paths:
                paths.append(ledger)

        claude_projects = os.path.realpath(Path.home() / ".claude" / "projects") + os.sep
        cutoff = float(state.get("last_run", 0)) - SLACK_S
        tasks = []
        to_read = 0
        for path in sorted(dict.fromkeys(paths)):
            try:
                st = os.lstat(path)
            except OSError:
                if named:
                    report["excluded"].append(path)
                continue
            if named:
                # A symlink anywhere on the way resolves elsewhere: left alone.
                real = os.path.realpath(path)
                if (st.st_dev, st.st_ino) == ledger_id or real == ledger:
                    report["held_back"].append(path)
                    continue
                if not stat.S_ISREG(st.st_mode) or not allowed(real, all_roots):
                    report["excluded"].append(path)
                    continue
                path = real
            if (st.st_dev, st.st_ino) == ledger_id:  # by identity: the disk may not mind upper case
                report["held_back"].append(path)  # one writer only
                continue
            if not stat.S_ISREG(st.st_mode):
                continue
            waiting = pending.get(path)
            if not (full or named or _times(path) >= cutoff or waiting == "failed"
                    or (waiting == "deferred" and started - st.st_mtime >= THINKING_YOUNG_S)):
                continue
            if path <= reached and _times(path) < since - SLACK_S:
                continue
            seen = remembered.get(path) if not (waiting or named) and path.endswith((".jsonl", ".log")) else None
            signed = path.endswith(".jsonl") and path.startswith(claude_projects)
            tasks.append((path, seen, signed, args.dry_run))
            to_read += st.st_size - (seen[1] if seen else 0)

        # The files not reached yet go first, so every run gets further.
        tasks.sort(key=lambda task: (task[0] <= reached, task[0]))

        def notes() -> dict:
            # A path can hold a value too; such a file is simply read again.
            def keep(path: str) -> bool:
                return os.path.lexists(path) and not find_spans(os.fsencode(path), forms)

            return {"files": {p: v for p, v in remembered.items() if keep(p)},
                    "pending": {p: v for p, v in pending.items() if keep(p)}}

        def checkpoint() -> None:
            if not args.dry_run and not named:
                _write_state(state_path, {**state, "sweep": {
                    "digest": digest, "full": full, "started": since, "path": reached, **notes()}})

        _init(forms, key)
        _STOP.clear()
        signal.signal(signal.SIGTERM, lambda *_: _STOP.append(True))
        deadline = started + args.max_minutes * 60 if args.max_minutes else None
        saved = time.time()
        pool = None
        if tasks and (full and not named or to_read > POOL_BYTES):
            pool = ProcessPoolExecutor(max_workers=max(1, (os.cpu_count() or 1) - 2), initializer=_init,
                                       initargs=(forms, key))
        names: Counter = Counter()
        try:
            for result in pool.map(process_one, tasks, chunksize=8) if pool else map(process_one, tasks):
                path = result["path"]
                report["starred"] += result["starred"]
                report["deferred"] += result["deferred"]
                names.update(result["names"])
                if result["starred"]:
                    report["changed"].append(path)
                if result.get("remaining"):
                    report["remaining"].append(path)
                pending.pop(path, None)
                remembered.pop(path, None)
                if result.get("failed"):
                    report["failed"].append(path)
                    pending[path] = "failed"
                elif result["deferred"]:
                    pending[path] = "deferred"
                elif result.get("seen") and path.endswith((".jsonl", ".log")):
                    remembered[path] = result["seen"]
                if path > reached and not find_spans(os.fsencode(path), forms):
                    reached = path
                now = time.time()
                if path != tasks[-1][0] and (_STOP or (deadline and now >= deadline)):
                    report["unfinished"] = True
                    break
                if now - saved >= CHECKPOINT_S:
                    checkpoint()
                    saved = time.time()
        finally:
            if pool:
                pool.shutdown(cancel_futures=True)

        report["by_name"] = dict(names.most_common())
        report["ok"] = not report["failed"]
        if report["unfinished"]:
            checkpoint()
        elif not args.dry_run and not named:
            _write_state(state_path, {"last_run": started, "digest": digest, **notes()})
        _report(args, report, forms)
        return 0 if report["ok"] else 1
    finally:
        if lock is not None:
            lock.close()


def main(argv: list[str] | None = None) -> int:
    credential_vault._refuse_member()
    ap = argparse.ArgumentParser(description="Star out saved passwords found in record files.")
    ap.add_argument("--full", action="store_true", help="look at every file, extra folders included")
    ap.add_argument("--dry-run", action="store_true", help="count only; write nothing")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--max-minutes", type=float, help="stop after this long; the next run goes on from there")
    ap.add_argument("--candidates-from", help="only the files listed, one path per line")
    args = ap.parse_args(argv)
    try:
        os.nice(10)
    except (AttributeError, OSError):
        pass
    try:
        return run(args)
    except Exception as err:  # noqa: BLE001 - an error text may quote a file
        print(f"scrub: failed ({err.__class__.__name__})", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
