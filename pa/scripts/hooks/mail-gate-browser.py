#!/usr/bin/env python3
"""Claude PreToolUse hook: a mail typed into Gmail in the browser skips the mail gate.

Refuses (exit 2) a browse_step call that presses Send in Gmail. It reads the words of
the call, not the page, so a call that does not name Gmail passes. Everything else, and
anything it cannot read, goes through (exit 0): a fault here must not stop all browsing.
Installed by the settings entry in CLAUDE.md beside this file (section mail-gate).
"""

import json
import re
import subprocess
import sys
from pathlib import Path

ADDRESS = re.compile(r"\S+@\S+")  # a code sent to a Gmail address says nothing about the page
GMAIL = re.compile(r"\bgmail\b", re.I)
GMAIL_LINK = re.compile(r"\bmail\.google\.com\b", re.I)  # may hold an address: ?authuser=you@example.com
PRESS = r"(?:press|click|tap|hit)(?:[pt]?ing)?\b"
SENDS = r"(?:send\b|(?:ctrl|control|cmd|command|\u2318)[\s+-]*(?:enter|return)\b)"  # the keys send in Gmail too
SEND = re.compile(r"(?<!\w)" + SENDS, re.I)
# "do not press Send" and "do not open, send, or change" are no press; "do not change it, click Send" is one.
NOT_SEND = re.compile(
    r"\b(?:not|never|without|before|don.t)\b(?:\s+(?:you\s+)?" + PRESS + r")?"
    r"(?:[\s,]+(?!forget\b|" + PRESS + r")\w+){0,3}(?:\s+|,\s+(?=send,))['\"\u2018\u201c]?" + SENDS, re.I)
CODE = re.compile(r"\bsend (?:me )?(?:a )?(?:new )?(?:(?:verification|security|sign-in|login) )?code\b", re.I)  # signing in


def presses_send_in_gmail(call: dict) -> bool:
    steps = [call.get("step")] + (call["steps"] if isinstance(call.get("steps"), list) else [])
    if isinstance(call.get("pick"), dict):
        steps.append(call["pick"].get("name"))
    steps = [step for step in steps if isinstance(step, str) and step.strip()] or [str(call.get("goal"))]
    values = call["values"].values() if isinstance(call.get("values"), dict) else ()
    links = [value for value in values if isinstance(value, str) and value.startswith("http")]
    where = " ".join([str(call.get("goal")), str(call.get("url_match")), *steps, *links])
    return bool(GMAIL_LINK.search(where) or GMAIL.search(ADDRESS.sub(" ", where))) and any(
        SEND.search(NOT_SEND.sub(" ", CODE.sub(" ", step))) for step in steps)


def main() -> int:
    try:
        # Bytes: read as text, a curly quote in the mail is a fault on Windows, and the call would go through.
        refused = presses_send_in_gmail(json.loads(sys.stdin.buffer.read())["tool_input"])
    except Exception:
        return 0
    if not refused:
        return 0
    try:  # the text and the commands have one home, the hook for the Gmail connector
        subprocess.run(["sh", Path(__file__).resolve().with_name("mail-gate.sh").as_posix()],
                       stdin=subprocess.DEVNULL, timeout=5)
    except Exception:
        print("Send mail with pa/scripts/mail_gate.py, not in the browser.", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
