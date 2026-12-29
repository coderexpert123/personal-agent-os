#!/usr/bin/env python3
"""Store an upkeep alert of a family install for the operator (stdlib only).

The folder <PA_HOME>/bus/upkeep/ is the switch: only family_member.py creates
it. hand_over writes one file per alert per day; the bus-ingest job sends it.
What crosses (title, text) is masked and capped here; `full` stays in this
account. Which cards are upkeep is machine_noise.upkeep().

The id is a hash of install, day, skill, title and, for a title-only row, the
text with each digit run as "#" (not for
machine_noise.ID_BY_TITLE_ONLY rows), plus the random <folder>/.salt so another
account cannot predict it. A notice that was refused or expired does not hold
its id: the next one counts on.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import secrets
import sys
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import machine_noise  # noqa: E402  (sibling module; also loaded by file path in tests)

TITLE_MAX = 120
TEXT_MAX = 800
FULL_MAX = 4000

_VI_ID = re.compile(r"\bvi-[0-9a-f]{12}\b")
_EMAIL = re.compile(r"[\w.%+-]+@[\w-]+(?:\.[\w-]+)+")
# A path starting at a home folder or a drive letter. A following word group
# that still holds a slash belongs to it (folder names with spaces).
_PATH = re.compile(
    r"""(?<![\w])(?:~(?=[/\\])|\$HOME\b|\$\{HOME\}|%USERPROFILE%|/(?:Users|home|root|var/root|Volumes|private)(?![\w.-])|[A-Za-z]:[\\/])"""
    r"""[^\s"'<>|]*(?: (?:[^\s/\\"'<>|]+ ){0,3}[^\s/\\"'<>|]*[/\\][^\s"'<>|]*)*""")
_LINK = re.compile(r"\b(?:[a-z][a-z0-9+.-]*://|www\.|mailto:)\S+", re.IGNORECASE)
# Digits, in groups split by one space or dash. Dates and times are matched
# first and kept.
_DATE = (r"(?<![\d-])(?:(?:19|20)\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])"
         r"|(?:0?[1-9]|[12]\d|3[01])-(?:0?[1-9]|1[0-2])-(?:19|20)\d\d)(?![\d-])")
_TIME = r"(?<!\d)(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?!\d)"
_DIGITS = re.compile(rf"(?P<keep>{_DATE}|{_TIME})|\d+(?:[ -](?!{_DATE}|{_TIME})\d+)*")
_SALT = re.compile(rb"[0-9a-f]{32}")


def _folder(pa_home: str) -> str:
    return os.path.join(pa_home, "bus", "upkeep")


def enabled(pa_home: str) -> bool:
    return os.path.isdir(_folder(pa_home))


def _number(found: re.Match) -> str:
    digits = sum(c.isdigit() for c in found[0])
    return "(number)" if not found["keep"] and digits >= 7 else found[0]


def _mask(value: str) -> str:
    value = value.replace("\r\n", "\n").replace("\t", " ")
    value = "".join(c for c in value if c == "\n" or unicodedata.category(c) != "Cc")
    value = _LINK.sub("(link)", value)
    value = _VI_ID.sub("(task)", value)
    value = _EMAIL.sub("(address)", value)
    value = _PATH.sub("(path)", value)
    return _DIGITS.sub(_number, value)


def _head(value: str) -> str:
    """The start of a long text, without the word the cut went through: masking
    takes quadratic time, and the caller gives up after 5 seconds."""
    if len(value) <= FULL_MAX:
        return value
    head = value[:FULL_MAX]
    whole = head.rsplit(None, 1)[0] if head.strip() else ""
    return whole if FULL_MAX - len(whole) < 300 else head  # one endless word is kept


def _create(folder: str, final: str, content: str, *, replace: bool = False) -> bool:
    """Write a new file, 0600, whole or not at all, also after a power cut. False
    when it already exists."""
    temporary = os.path.join(folder, f".{secrets.token_hex(8)}.tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        try:
            (os.replace if replace else os.link)(temporary, final)  # a link never overwrites
        except FileExistsError:
            return False
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temporary)
    return True


def _salt(folder: str) -> str:
    """The install's random part of an id; the first writer makes it. A damaged one
    is replaced: that costs at most a second notice of an alert, while refusing
    would lose every later alert. OSError when it cannot be read."""
    path = os.path.join(folder, ".salt")
    if not os.path.exists(path):
        _create(folder, path, secrets.token_hex(16))  # a loser reads the winner's
    for repaired in (False, True):
        with open(path, "rb") as fh:
            value = fh.read().strip()
        if _SALT.fullmatch(value):
            return value.decode("ascii")
        if not repaired:
            _create(folder, path, secrets.token_hex(16), replace=True)
    raise OSError("the .salt file is damaged")


def _delivered(path: str) -> bool:
    """Whether this filed notice reached the operator. OSError when unreadable."""
    with open(path, "rb") as fh:
        content = fh.read()
    try:
        return json.loads(content)["outcome"] == "delivered"
    except (ValueError, KeyError, TypeError):
        return False


def _claim(folder: str, key: str) -> tuple[str, bool]:
    """(id, repeat): a repeat while the notice waits or once it was delivered;
    otherwise the first id of this alert that no file holds."""
    count = 0
    while True:
        material = f"{key}|{count}".encode("utf-8", "surrogatepass")
        ident = "bus-" + hashlib.sha256(material).hexdigest()[:12]
        if os.path.exists(os.path.join(folder, ident + ".json")):
            return ident, True
        try:
            if _delivered(os.path.join(folder, "done", ident + ".json")):
                return ident, True
        except FileNotFoundError:
            return ident, False
        count += 1


def hand_over(pa_home: str, *, skill: str, title: str, text: str, row: tuple,
              withhold: bool = False, now: datetime | None = None) -> dict:
    """Store the alert; {"id", "repeat"}. OSError when it cannot be stored.
    withhold keeps only the row's needle: no title or text of the alert."""
    skill, title = skill.strip(), title.strip()
    now = now or datetime.now(timezone.utc)
    folder = _folder(pa_home)
    parts = [os.path.realpath(pa_home), now.astimezone().strftime("%Y-%m-%d"), skill, title]
    if row[3] == "title" and row[2] not in machine_noise.ID_BY_TITLE_ONLY:
        said = re.sub(r"\d+", "#", text).encode("utf-8", "surrogatepass")
        parts.append(hashlib.sha256(said).hexdigest())
    parts.append(_salt(folder))
    ident, repeat = _claim(folder, "|".join(parts))
    if repeat:
        return {"id": ident, "repeat": True}
    if withhold:  # the original holds a saved password: keep none of it
        shown, body = row[2].strip(), ""
        full = {"title": shown, "text": "(text withheld: it held a saved password)"}
    else:
        shown = _mask(_head(title).replace("\n", " "))[:TITLE_MAX]
        body = _mask(_head(text))[:TEXT_MAX] if row[3] == "text" else ""
        full = {"title": title[:FULL_MAX], "text": text[:FULL_MAX]}
    record = {
        "v": 1,
        "id": ident,
        "ts": now.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "skill": skill,
        "title": shown,
        "text": body,
        "full": full,
        "attempts": 0,
        "nextAt": None,
        "outcome": None,
    }
    final = os.path.join(folder, ident + ".json")
    return {"id": ident, "repeat": not _create(folder, final, json.dumps(record))}
