#!/usr/bin/env python3
"""Print the Devin CLI's session-start usage status line, non-interactively.

The Devin CLI (v3000.11.x) has NO usage subcommand: `/usage` and the status
banner are interactive-only, and `devin -p /usage` reads as a PROMPT - a
billed agent turn (quota-sources.ts pollDevinUsage therefore has no default
command). The banner itself renders from the account-status cache the CLI
maintains at `%LOCALAPPDATA%\\devin\\cli\\user_status.<identity>.bin` - a JSON
envelope whose base64 `payload` is a protobuf. Field mapping pinned by direct
observation 2026-11-16 (banner ground truth `Pro · 40% remaining (resets in
17h 16m)` captured from a real interactive session at 20:13 local, cache
re-decoded seconds later):

    13.1.2  plan name                    -> "Pro"
    13.14   remaining percent, 0..100    -> 40   (was 100 earlier the same day)
    13.17   reset epoch, UTC seconds     -> fetch + 62,193 s == "17h 16m"

The second window is the WEEKLY one (13.15 remaining, 13.18 reset; confirmed
17 Dec 2026 when a weekly-quota refusal arrived while 13.14 read 100): a second
stdout line `<Plan> weekly · N% remaining (resets in ...)`. Protobuf omits a
zero, so 13.14 / 13.15 ABSENT beside a plausible reset epoch means 0% left
(a fully spent window), not an error. No plausible 13.18 = no second line. Field
numbers in an unannotated protobuf can shift with CLI updates: every value
is range/sanity-checked and the script FAILS CLOSED (non-zero exit, note on
stderr) rather than print a wrong number - the pa parser treats a non-zero
exit as `spawn-failed`, never `headroom: 0`.

stdout carries ONLY the status lines (the daily one, then the weekly one when present):
    Pro · 40% remaining (resets in 17h 16m)
    Pro weekly · 68% remaining (resets in 3d 2h)
(the shape pa/src/lib/model-router/quota-sources.ts parseDevinUsage binds).

Usage (the config.yaml quota command):
    <python> -I pa/scripts/devin-usage-print.py
"""

import base64
import datetime
import glob
import json
import os
import struct
import sys
import time

INT64_MAX = 2**63 - 1


def die(note):
    print(f"devin-usage-print: {note}", file=sys.stderr)
    sys.exit(1)


def read_varint(buf, i):
    shift = val = 0
    while True:
        if i >= len(buf):
            raise ValueError("truncated varint")
        c = buf[i]
        i += 1
        val |= (c & 0x7F) << shift
        if not c & 0x80:
            return val, i
        shift += 7
        if shift > 70:
            raise ValueError("varint too long")


def fields(buf):
    """One protobuf level: {field_number: value} - last varint wins."""
    out = {}
    i = 0
    while i < len(buf):
        key, i = read_varint(buf, i)
        fnum, wt = key >> 3, key & 7
        if fnum == 0:
            raise ValueError("field 0")
        if wt == 0:
            val, i = read_varint(buf, i)
            out[fnum] = val
        elif wt == 1:
            out[fnum] = struct.unpack("<q", buf[i:i + 8])[0]
            i += 8
        elif wt == 5:
            out[fnum] = struct.unpack("<i", buf[i:i + 4])[0]
            i += 4
        elif wt == 2:
            ln, i = read_varint(buf, i)
            i += ln  # bytes: skipped; only varint leaves matter here
        else:
            raise ValueError(f"wire type {wt}")
    return out


def sub(buf, fnum):
    """The bytes of a length-delimited field, re-scanned as a message."""
    return raw_field(buf, fnum)


def raw_field(buf, fnum):
    """The raw bytes of a length-delimited field (nested message OR string)."""
    i = 0
    while i < len(buf):
        key, i = read_varint(buf, i)
        _, wt = key >> 3, key & 7
        if wt == 0:
            _, i = read_varint(buf, i)
        elif wt == 1:
            i += 8
        elif wt == 5:
            i += 4
        elif wt == 2:
            ln, i = read_varint(buf, i)
            if key >> 3 == fnum:
                return buf[i:i + ln]
            i += ln
        else:
            raise ValueError(f"wire type {wt}")
    raise KeyError(fnum)


def fmt_reset(reset, now):
    """The "(resets ...)" clause; a past reset keeps the reading, no invented expiry."""
    if reset <= now:
        return "resets soon"
    secs = int(reset - now)
    days, rem = divmod(secs, 86_400)
    hours, rem = divmod(rem, 3_600)
    minutes = rem // 60
    if days > 0:
        dur = f"{days}d {hours}h"
    elif hours > 0:
        dur = f"{hours}h {minutes}m"
    else:
        dur = f"{minutes}m"
    return f"resets in {dur}"


def main():
    # The pa parser matches the MIDDLE DOT (U+00B7) byte-exact; piped stdout
    # on Windows defaults to cp1252, which would emit 0xB7 and decode as U+FFFD.
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except AttributeError:
        pass
    override = os.environ.get("DEVIN_USER_STATUS_PATH")
    if override:
        cands = [override]  # test seam: a fixture file stands in for the cache
    else:
        pattern = os.path.join(os.environ.get("LOCALAPPDATA", ""), "devin", "cli", "user_status.*.bin")
        cands = sorted(glob.glob(pattern), key=os.path.getmtime, reverse=True)
    if not cands:
        die("no user_status cache found (has the Devin CLI ever signed in on this machine?)")
    path = cands[0]
    env = json.load(open(path, encoding="utf-8"))
    fetched = env.get("fetched_at_secs")
    if not isinstance(fetched, int):
        die(f"{os.path.basename(path)}: no fetched_at_secs")
    payload = base64.b64decode(env.get("payload", ""))
    if not payload:
        die(f"{os.path.basename(path)}: empty payload")

    top = fields(payload)
    acct = sub(payload, 13)
    plan_msg = sub(acct, 1)
    try:
        plan = raw_field(plan_msg, 2).decode("utf-8")  # a STRING field, not a varint
    except (KeyError, UnicodeDecodeError):
        plan = None
    if not isinstance(plan, str) or not plan:
        die(f"{os.path.basename(path)}: plan name (13.1.2) missing - CLI update moved the schema?")
    # 14 (remaining pct) and 17 (reset epoch) are fields OF the account
    # submessage 13 (observed nested: 13.14 / 13.17), not top-level siblings.
    acct_fields = fields(acct)
    now = time.time()
    name = os.path.basename(path)

    def plausible(e):
        return isinstance(e, int) and 1_700_000_000 < e < INT64_MAX - 1000

    def window(label, pct_field, reset_field, required):
        """One window's output line, or None when optional and absent.
        protobuf omits a zero, so an absent percent beside a plausible reset
        means 0% left; a present percent outside 0..100 always fails closed."""
        remaining = acct_fields.get(pct_field)
        reset = acct_fields.get(reset_field)
        if not plausible(reset):
            if required:
                die(f"{name}: reset epoch ({reset_field}) = {reset!r} not a plausible epoch")
            return None
        if remaining is None:
            remaining = 0
        if not isinstance(remaining, int) or not 0 <= remaining <= 100:
            die(f"{name}: remaining percent ({pct_field}) = {remaining!r} out of range")
        return f"{label} · {remaining}% remaining ({fmt_reset(reset, now)})"

    # Print nothing until every check has passed.
    lines = [window(plan, 14, 17, True)]
    weekly = window(f"{plan} weekly", 15, 18, False)
    if weekly:
        lines.append(weekly)
    for line in lines:
        print(line)

    age_h = (now - fetched) / 3600
    print(f"cache fetched {age_h:.1f}h ago", file=sys.stderr)


if __name__ == "__main__":
    main()
