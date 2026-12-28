#!/usr/bin/env python3
"""
Turn selection for memory-consolidation Step 1 (idle-brain-consolidation briefs, 2026-11-06).

Deterministic companion to the memory-consolidation skill. No LLM involvement.
stdlib only. Deliberate LOCAL TWIN of the read-only ledger pattern in
projects/voice-inbox/scripts/migrate_inbox_turns_to_archive.py — pa scripts
must not import across into projects/voice-inbox/scripts.

Two operations:

  (default) SELECT — scan the live conversation archive and write every turn
      whose timestamp is strictly newer than the watermark to
      ~/.pa/consolidation-turns-pending.jsonl (full original JSON lines,
      archive order), minus this run's seen-guard exclusions, plus any
      previously held turns whose conversation has since been viewed.
      Excluded turns move to ~/.pa/consolidation-turns-held.jsonl (the raw
      line kept verbatim); a selection snapshot lands in
      ~/.pa/consolidation-turns-pending.meta.json for --commit. The
      watermark itself is NEVER written here.

  --commit  COMMIT — advance the watermark from the snapshot: to the newest
      examined timestamp, or to the selection moment when a first run found
      nothing. Run ONCE at the end of a completed consolidation run.

Watermark: ~/.pa/conversation-history.turn-watermark.json, shape
{"lastTurnTs": "<ISO-8601 UTC>"}; absent/unreadable = first run, and the
window is the trailing FIRST_RUN_WINDOW_HOURS hours. Timestamp-based, never
line-count-based: the archive rotates before appending, so a count watermark
would break on rotation (unlike Step 1B's never-rotated archive, which
counts lines). The boundary is EXCLUSIVE (turn_ts > watermark): the commit
writes the newest examined timestamp verbatim, so an inclusive boundary
would re-emit that turn on every following run.

App conversations (2026-12-16): the archive above is written by the retired
Telegram bot only, so an install whose conversations live in the app had
nothing to read and every night reported success. SELECT therefore also reads
the operator's own app messages from the voice-inbox ledger: one user line per
message plus, when it was answered, one assistant line with the short answer,
each carrying "conversation" and "lane". They have their own watermark,
"lastLedgerTs" in the same file, start LEDGER_FIRST_RUN_DAYS back, and are
read oldest-first at most LEDGER_MAX_MESSAGES a run, so a backlog drains over
a few nights (`ledger_remaining` says how much is left). Members' messages and
skill cards are never read.

Seen-guard (operator rule: only conversations whose latest answer has been
seen). A fresh turn is EXCLUDED when ALL hold:
  - rec["via"] == "route"        (voice-inbox origin; plain Telegram turns
                                  carry no via and proceed)
  - rec["thread_id"] is not None (thread-less routed turns cannot be mapped
                                  to a conversation and proceed)
  - str(thread_id) is in the unseen-threads set — the tails of routed_to
      keys of conversations whose conversation_meta.viewed_at is NULL or
      earlier than updated_at. Only keys whose chat part is a numeric id
      other than '0' count: '0_...' keys are PWA lanes whose turns never
      reach this archive and whose thread numbers collide with real
      Telegram threads; thread '0' itself is the general catch-all and is
      exempt (same spirit as the topic-merge pass).
The archive carries NO conversation identifier on any turn (verified
2026-11-06), so the mapping is thread-level. App lines do carry one, and are
held per conversation under the guard key "conv:<conversation id>". Ledger absent / unreadable /
schema-less = fallback OPEN on the fresh side (nothing excluded,
ledger_ok: false) and fail-HELD on the held side (promotions wait for a
readable ledger). Consolidation is never blocked by a guard error.

Output: exactly one machine-readable line
CONSOLIDATION_TURNS_RESULT: {json} (same convention as
TOPIC_CONSOLIDATION_RESULT in topic_consolidation.py). Exit 0 on every
handled path (fail-open guard conditions included); exit 2 for a commit
without a snapshot or a bad invocation; a traceback (exit 1) means a true
crash — the skill falls back to wholesale reading on a non-zero selector
exit and skips the commit.
"""

import argparse
import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

# Configured operator-local timezone — PA_TZ_OFFSET_MINUTES minutes east of
# UTC, default (and invalid-input fallback) 0 = UTC. Same convention as the
# TS ist.ts helpers and topic_brains.py. (Historically this constant was a
# hardcoded fixed-offset tzinfo; it was env-ized and renamed when the
# framework's built-in default became UTC.)
def _configured_tz() -> timezone:
    raw = os.environ.get("PA_TZ_OFFSET_MINUTES")
    if raw is None or raw == "":
        return timezone.utc
    try:
        return timezone(timedelta(minutes=int(raw)))
    except ValueError:
        return timezone.utc


LOCAL_TZ = _configured_tz()

ARCHIVE_NAME = "conversation-history.jsonl"
WATERMARK_NAME = "conversation-history.turn-watermark.json"
PENDING_NAME = "consolidation-turns-pending.jsonl"
HELD_NAME = "consolidation-turns-held.jsonl"
META_NAME = "consolidation-turns-pending.meta.json"
LEDGER_REL = ("voice-inbox", "ledger.sqlite")
FIRST_RUN_WINDOW_HOURS = 24
LEDGER_FIRST_RUN_DAYS = 14
LEDGER_MAX_MESSAGES = 300
ANSWER_CONTEXT_CHARS = 600
CONV_GUARD = "conv:"

_CHAT_KEY_RE = re.compile(r"^-?\d+$")


def pa_home(explicit=None):
    home = explicit or os.environ.get("PA_HOME") or "~/.pa"
    return os.path.expanduser(home)


def home_path(home, name):
    return os.path.join(home, name)


def ledger_path_for(home):
    return os.path.join(home, *LEDGER_REL)


def parse_ts(value):
    """ISO-8601 string -> aware UTC datetime; None on anything unparseable."""
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def iso_z(dt):
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def read_watermark(path, field="lastTurnTs"):
    """{"lastTurnTs": iso, "lastLedgerTs": iso} -> datetime; None when
    absent/corrupt (first run)."""
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    return parse_ts(data.get(field))


def write_watermark(path, dt, ledger_dt=None):
    tmp = path + ".tmp"
    data = {}
    if dt is not None:
        data["lastTurnTs"] = iso_z(dt)
    if ledger_dt is not None:
        data["lastLedgerTs"] = iso_z(ledger_dt)
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh)
        fh.write("\n")
    os.replace(tmp, path)


def unseen_routed_threads(ledger_path):
    """Thread tails of conversations whose latest answer is not yet seen.

    Returns (threads, ok): threads is a set of digit strings; ok is False
    when the ledger is absent, unreadable or schema-less (fail-open).
    Conversations absent from conversation_meta are treated as seen
    (fallback open per conversation).
    """
    if not os.path.exists(ledger_path):
        return set(), False
    uri = "file:" + Path(ledger_path).as_posix() + "?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=3)
    except sqlite3.Error:
        return set(), False
    try:
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' "
            "AND name IN ('tasks','conversation_meta')").fetchone()
        if not row or row["n"] < 2:
            return set(), False
        unseen_by_conversation = {}
        for row in conn.execute(
                "SELECT conversation_id, viewed_at, updated_at FROM conversation_meta"):
            viewed = parse_ts(row["viewed_at"])
            updated = parse_ts(row["updated_at"])
            unseen_by_conversation[row["conversation_id"]] = (
                viewed is None or (updated is not None and viewed < updated))
        threads = {CONV_GUARD + cid for cid, unseen in unseen_by_conversation.items() if unseen}
        for row in conn.execute(
                "SELECT DISTINCT conversation_id, routed_to FROM tasks "
                "WHERE routed_to IS NOT NULL AND routed_to != ''"):
            if not unseen_by_conversation.get(row["conversation_id"], False):
                continue
            parts = row["routed_to"].rsplit("_", 1)
            if len(parts) != 2:
                continue
            chat, tail = parts
            if not _CHAT_KEY_RE.match(chat) or chat == "0":
                continue  # '0_...' rows are PWA lanes — not this archive
            if not tail.isdigit() or tail == "0":
                continue  # thread 0 is the general catch-all — exempt
            threads.add(tail)
        return threads, True
    except sqlite3.Error:
        return set(), False
    finally:
        try:
            conn.close()
        except sqlite3.Error:
            pass


def guard_key(rec):
    """What the held file and the seen-guard know this turn by."""
    if rec.get("via") == "app":
        return CONV_GUARD + str(rec.get("conversation"))
    return str(rec.get("thread_id"))


def turn_is_guarded(rec, unseen_threads):
    """True when this turn belongs to a not-yet-seen voice-inbox conversation
    (see the module docstring for the exact rule)."""
    if rec.get("via") == "app":
        return guard_key(rec) in unseen_threads
    if rec.get("via") != "route" or rec.get("thread_id") is None:
        return False
    return guard_key(rec) in unseen_threads


def scan_ledger(ledger_path, cutoff):
    """(examined, remaining, newest_dt): the operator's app messages created
    after `cutoff`, oldest first, at most LEDGER_MAX_MESSAGES, as
    (dt, raw_line, rec) lines in the archive's shape. `newest_dt` is the last
    message taken. An absent or older-schema ledger reads as nothing."""
    if not os.path.exists(ledger_path):
        return [], 0, None
    try:
        conn = sqlite3.connect("file:" + Path(ledger_path).as_posix() + "?mode=ro", uri=True, timeout=3)
    except sqlite3.Error:
        return [], 0, None
    try:
        conn.row_factory = sqlite3.Row
        columns = {r["name"] for r in conn.execute("PRAGMA table_info(tasks)")}
        if not {"task_id", "conversation_id", "routed_to", "source", "state", "request_text",
                "created_at", "updated_at"} <= columns:
            return [], 0, None
        answer = "COALESCE(%s)" % ", ".join(
            [c for c in ("result_short", "result_summary") if c in columns] + ["NULL", "NULL"])
        tenant = ""
        if any(r["name"] == "role" for r in conn.execute("PRAGMA table_info(tenants)")):
            tenant = " AND tenant_id IN (SELECT tenant_id FROM tenants WHERE role = 'operator')"
        rows = []
        for r in conn.execute(
                "SELECT task_id, conversation_id, routed_to, state, request_text, created_at, "
                "updated_at, " + answer + " AS answer FROM tasks "
                "WHERE source IN ('voice', 'text')" + tenant):
            created = parse_ts(r["created_at"])
            if created is not None and created > cutoff and (r["request_text"] or "").strip():
                rows.append((created, r))
    except sqlite3.Error:
        return [], 0, None
    finally:
        conn.close()
    rows.sort(key=lambda pair: (pair[0], pair[1]["task_id"]))
    taken = rows[:LEDGER_MAX_MESSAGES]
    examined = []
    for created, r in taken:
        base = {"via": "app", "conversation": r["conversation_id"] or r["task_id"],
                "lane": r["routed_to"], "message_id": r["task_id"]}
        lines = [(created, "user", r["request_text"])]
        answered = parse_ts(r["updated_at"])
        if r["state"] == "done" and answered is not None and (r["answer"] or "").strip():
            lines.append((answered, "assistant", r["answer"].strip()[:ANSWER_CONTEXT_CHARS]))
        for dt, role, text in lines:
            rec = dict(base, timestamp=iso_z(dt), role=role, text=text)
            examined.append((dt, json.dumps(rec, ensure_ascii=False), rec))
    return examined, len(rows) - len(taken), (taken[-1][0] if taken else None)


def scan_archive(archive_path, cutoff):
    """(examined, skipped_unparseable, archive_missing); examined is a list of
    (dt, raw_line, rec) with dt >= cutoff, in archive order. raw_line keeps
    the turn byte-verbatim for the pending file."""
    examined = []
    skipped = 0
    if not os.path.exists(archive_path):
        return examined, skipped, True
    with open(archive_path, encoding="utf-8", errors="replace") as fh:
        for raw in fh:
            line = raw.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                skipped += 1
                continue
            if not isinstance(rec, dict):
                skipped += 1
                continue
            dt = parse_ts(rec.get("timestamp"))
            if dt is None:
                skipped += 1
                continue
            if dt <= cutoff:
                continue
            examined.append((dt, line, rec))
    return examined, skipped, False


def read_held(path):
    """Held-file entries; each is a dict with at least a str 'line'."""
    entries = []
    if not os.path.exists(path):
        return entries
    try:
        with open(path, encoding="utf-8") as fh:
            for raw in fh:
                line = raw.strip()
                if not line:
                    continue
                try:
                    entries.append(json.loads(line))
                except ValueError:
                    continue
    except OSError:
        return []
    return [e for e in entries if isinstance(e, dict) and isinstance(e.get("line"), str)]


def write_held(path, entries):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        for entry in entries:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
    os.replace(tmp, path)


def _turn_key(thread_id, dt):
    return (str(thread_id), iso_z(dt))


def run_select(home, now=None):
    now = now or datetime.now(timezone.utc)
    watermark_path = home_path(home, WATERMARK_NAME)
    pending_path = home_path(home, PENDING_NAME)
    held_path = home_path(home, HELD_NAME)
    meta_path = home_path(home, META_NAME)
    archive_path = home_path(home, ARCHIVE_NAME)

    watermark = read_watermark(watermark_path)
    first_run = watermark is None
    cutoff = watermark if not first_run else now - timedelta(hours=FIRST_RUN_WINDOW_HOURS)

    examined, skipped, archive_missing = scan_archive(archive_path, cutoff)
    max_examined = max((dt for dt, _line, _rec in examined), default=None)
    ledger_before = read_watermark(watermark_path, "lastLedgerTs")
    ledger_turns, ledger_remaining, ledger_newest = scan_ledger(
        ledger_path_for(home), ledger_before or now - timedelta(days=LEDGER_FIRST_RUN_DAYS))
    examined = examined + ledger_turns
    unseen_threads, ledger_ok = unseen_routed_threads(ledger_path_for(home))
    held_before = read_held(held_path)

    # Held rotations first: promote entries whose thread is no longer unseen.
    # On a failed ledger read, keep everything held (fail-HELD — an unknown
    # seen-state never silently releases a held turn).
    promoted = []
    promoted_keys = set()
    still_held = []
    for entry in held_before:
        key = (str(entry.get("thread")), str(entry.get("ts")))
        if ledger_ok and str(entry.get("thread")) not in unseen_threads:
            promoted.append(entry["line"])
            promoted_keys.add(key)
        else:
            still_held.append(entry)

    included = []
    newly_excluded = []
    for dt, line, rec in examined:
        if _turn_key(guard_key(rec), dt) in promoted_keys:
            continue  # already riding the promoted copy — never write twice
        if ledger_ok and turn_is_guarded(rec, unseen_threads):
            newly_excluded.append((dt, line, rec))
        else:
            included.append((dt, line, rec))

    held_keys = {(str(e.get("thread")), str(e.get("ts"))) for e in held_before}
    for dt, line, rec in newly_excluded:
        key = _turn_key(guard_key(rec), dt)
        if key in held_keys:
            continue  # already parked by an earlier run
        held_keys.add(key)
        still_held.append({
            "held_since": iso_z(now),
            "thread": guard_key(rec),
            "ts": iso_z(dt),
            "line": line,
        })
    write_held(held_path, still_held)

    with open(pending_path, "w", encoding="utf-8") as fh:
        for line in promoted:
            fh.write(line + "\n")
        for _dt, line, _rec in included:
            fh.write(line + "\n")

    # Result-line keys are snake_case (same convention as TOPIC_CONSOLIDATION_RESULT).
    meta = {
        "generated_at": iso_z(now),
        "first_run": first_run,
        "max_examined_ts": iso_z(max_examined) if max_examined else None,
        "max_ledger_ts": iso_z(ledger_newest) if ledger_newest else None,
        "ledger_messages": sum(1 for _dt, _line, rec in ledger_turns if rec["role"] == "user"),
        "ledger_remaining": ledger_remaining,
        "examined": len(examined),
        "included": len(included),
        "excluded_unseen": len(newly_excluded),
        "promoted": len(promoted),
        "skipped_unparseable": skipped,
        "ledger_ok": ledger_ok,
        "archive_missing": archive_missing,
        "held_total": len(still_held),
    }
    tmp = meta_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(meta, fh)
        fh.write("\n")
    os.replace(tmp, meta_path)

    result = dict(meta)
    result.update({
        "ok": True,
        "mode": "select",
        "watermark_before": iso_z(watermark) if watermark else None,
        "pending_path": pending_path,
        # camelCase aliases of the two guard-state counts (the selector
        # contract WP-1's tests pin); snake_case above stays canonical.
        "excludedUnseen": meta["excluded_unseen"],
        "ledgerOk": meta["ledger_ok"],
    })
    return result


def run_commit(home, now=None):
    now = now or datetime.now(timezone.utc)
    meta_path = home_path(home, META_NAME)
    watermark_path = home_path(home, WATERMARK_NAME)
    try:
        with open(meta_path, encoding="utf-8") as fh:
            meta = json.load(fh)
    except (OSError, ValueError):
        meta = None
    if not isinstance(meta, dict):
        return {"ok": False, "mode": "commit", "committed": False,
                "error": "no selection snapshot — run the selector first"}
    previous = read_watermark(watermark_path)
    max_examined = parse_ts(meta.get("max_examined_ts"))
    if max_examined is not None:
        new_wm = max_examined
    elif meta.get("first_run"):
        new_wm = parse_ts(meta.get("generated_at")) or now
    else:
        new_wm = previous  # nothing examined on a later run — unchanged
    ledger_previous = read_watermark(watermark_path, "lastLedgerTs")
    ledger_wm = parse_ts(meta.get("max_ledger_ts")) or ledger_previous
    committed = (new_wm is not None and new_wm != previous) or ledger_wm != ledger_previous
    if new_wm is not None or ledger_wm is not None:
        write_watermark(watermark_path, new_wm, ledger_wm)
    return {
        "ok": True,
        "mode": "commit",
        "committed": committed,
        "watermark_before": iso_z(previous) if previous else None,
        "watermark_after": iso_z(new_wm) if new_wm else None,
        "ledger_watermark_after": iso_z(ledger_wm) if ledger_wm else None,
        "held_total": meta.get("held_total"),
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--commit", action="store_true",
                        help="advance the watermark from the last selection snapshot")
    parser.add_argument("--pa-home", default=None, help="override PA_HOME (tests)")
    args = parser.parse_args(argv)
    home = pa_home(args.pa_home)
    if args.commit:
        result = run_commit(home)
    else:
        result = run_select(home)
    print("CONSOLIDATION_TURNS_RESULT: " + json.dumps(result, ensure_ascii=False))
    return 0 if result.get("ok") else 2


if __name__ == "__main__":
    # A Windows pipe defaults to cp1252, which cannot print a rupee sign.
    for _stream in (sys.stdout, sys.stderr):
        _stream.reconfigure(encoding="utf-8", errors="replace")
    sys.exit(main())
