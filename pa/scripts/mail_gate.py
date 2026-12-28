#!/usr/bin/env python3
"""The mail gate: show a mail as a card, send only what matches it, keep a record.

    python3 mail_gate.py show <mail.json> [--task <task-id>]
    python3 mail_gate.py send <mail.json> --draft <id> --approved "<words>" --task <task-id>
    python3 mail_gate.py log [--days 30] [--to <address>] [--json]
    python3 mail_gate.py check

Scripts with fixed recipients call send_declared(). No setting turns a check off.
Exit codes: 0 done, 2 usage, 3 refused, 4 nothing was sent, 5 look in Sent.
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import email
import email.policy
import hashlib
import http.client
import json
import mimetypes
import os
import re
import sqlite3
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from email import encoders
from email.mime.base import MIMEBase
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.utils import formataddr, getaddresses

GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me"   # tests replace this attribute
SEND_SCOPES = ("https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/gmail.readonly")
HTTP_TIMEOUT = 60
DUPLICATE_WINDOW = timedelta(days=7)
OWN_ADDRESS_WINDOW = timedelta(hours=20)     # mail whose only recipient is the account itself
DRAFT_MAX_AGE = timedelta(days=7)
STORE_WAIT = 10                              # seconds to wait for a store another process holds

_ADDRESS = re.compile(r"[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+")
_MESSAGE_ID = re.compile(r"[A-Za-z0-9]*")
_KEYS = ("to", "cc", "bcc", "subject", "body", "attachments", "reply_to_message_id")
_RECIPIENTS = (("To", "to"), ("Cc", "cc"), ("Bcc", "bcc"))

_SCHEMA = """
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
CREATE TABLE IF NOT EXISTS drafts (
  draft_id       TEXT PRIMARY KEY,
  shown_at       TEXT NOT NULL,
  envelope       TEXT NOT NULL,
  task           TEXT,
  session        TEXT,
  dispatch       TEXT
);
CREATE TABLE IF NOT EXISTS sends (
  send_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at             TEXT NOT NULL,
  settled_at     TEXT,
  state          TEXT NOT NULL CHECK (state IN ('sending','sent','failed','unknown')),
  kind           TEXT NOT NULL CHECK (kind IN ('approved','declared')),
  sender         TEXT,
  draft_id       TEXT,
  send_key       TEXT NOT NULL,
  to_json        TEXT NOT NULL,
  cc_json        TEXT NOT NULL,
  bcc_json       TEXT NOT NULL,
  subject        TEXT NOT NULL,
  body_sha256    TEXT NOT NULL,
  attachments    TEXT NOT NULL,
  message_id     TEXT,
  thread_id      TEXT,
  verified       INTEGER,
  task           TEXT,
  session        TEXT,
  dispatch       TEXT,
  approved_words TEXT,
  resend_reason  TEXT,
  detail         TEXT
);
CREATE INDEX IF NOT EXISTS sends_key_at ON sends(send_key, at);
"""


class Usage(Exception):
    """A wrong command or mail file (exit 2)."""


class Refused(Exception):
    """The gate will not let this out (exit 3)."""


class GateFault(Exception):
    """Something broke and nothing was sent (exit 4)."""


class OutcomeUnknown(Exception):
    """Look in Sent: the answer was lost, or the sent copy differs (exit 5)."""


class ApiError(Exception):
    """A request to Google failed. status is None when no usable answer came."""

    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def pa_home() -> str:
    return os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(moment: datetime) -> str:
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _local(stamp: str) -> str:
    moment = datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    return moment.astimezone().strftime("%d %b %Y %H:%M")


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _json(value) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def _say(text, stream=None):
    """Print without ever raising: after a send, a broken pipe must not read as a fault."""
    try:
        print(text, file=stream or sys.stdout)
    except Exception:
        pass


def _warn(text):
    _say("Warning: " + text, sys.stderr)


def _context(task):
    env = os.environ
    return {
        "task": task,
        "session": env.get("PA_WORKER_RESOURCE") or env.get("CLAUDE_CODE_SESSION_ID") or None,
        "dispatch": env.get("PA_WORKER_DISPATCH_ID") or None,
    }


# -- the mail file ----------------------------------------------------------

def _clean_body(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n").rstrip() + "\n"


def _unshowable(text):
    """True when a card could not show this as it is: line breaks, escape codes, turned text direction."""
    return any(unicodedata.category(c) == "Cc" or c in "\u2028\u2029\u202a\u202b\u202c\u202d\u202e"
               "\u2066\u2067\u2068\u2069" for c in text)


def _address(entry, field):
    """One entry, one address: (address as typed, name)."""
    if not isinstance(entry, str):
        raise Usage(f"'{field}' must be a list of addresses.")
    if _unshowable(entry):
        raise Usage(f"'{field}' entry {entry!r} holds a control character.")
    found = getaddresses([entry])
    if len(found) != 1 or not _ADDRESS.fullmatch(found[0][1]):
        raise Usage(f"'{field}' entry {entry!r} must hold exactly one address, "
                    "like a@example.com or Name <a@example.com>.")
    name, address = found[0]
    # A mail program decodes "=?...?=", so the reader would see another name than the card shows.
    if "@" in unicodedata.normalize("NFKC", name) or "=?" in name:
        raise Usage(f"'{field}' entry {entry!r} has a name that can pass for another address. "
                    "Use a plain name, or the address alone.")
    return address, name


def _string_list(data, key):
    value = data.get(key, [])
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise Usage(f"'{key}' must be a list of strings.")
    return value


def _text(data, key):
    value = data.get(key)
    if not isinstance(value, str) or not value.strip():
        raise Usage(f"'{key}' is required and must not be blank.")
    try:
        value.encode("utf-8")
    except UnicodeError:
        raise Usage(f"'{key}' holds a character that cannot be sent.") from None
    return value


def read_mail(data: dict) -> dict:
    """Check a mail and read its files once: the hashed bytes are the sent bytes."""
    if not isinstance(data, dict):
        raise Usage("The mail file must hold one JSON object.")
    for key in data:
        if key not in _KEYS:
            raise Usage(f"Unknown key '{key}' in the mail. Allowed: {', '.join(_KEYS)}.")
    mail = {}
    seen = set()
    for _, field in _RECIPIENTS:
        mail[field] = [_address(entry, field) for entry in _string_list(data, field)]
        for address, _name in mail[field]:
            if address.lower() in seen:
                raise Usage(f"{address} is on the mail twice.")
            seen.add(address.lower())
    if not mail["to"]:
        raise Usage("'to' needs at least one address.")
    mail["subject"] = _text(data, "subject").strip()
    if len(mail["subject"].splitlines()) != 1:
        raise Usage("'subject' must be one line.")
    if any(unicodedata.category(c) == "Cc" and c != "\t" for c in mail["subject"]):
        raise Usage("'subject' holds a control character.")
    mail["body"] = _clean_body(_text(data, "body"))
    mail["attachments"] = []
    for entry in _string_list(data, "attachments"):
        path = os.path.expanduser(entry)
        if not os.path.isabs(path):
            raise Usage(f"Attachment {entry!r} needs a full path.")
        if _unshowable(os.path.basename(path)):
            raise Usage(f"Attachment {entry!r} has a control character in its name.")
        try:
            with open(path, "rb") as handle:
                content = handle.read()
        except (OSError, ValueError) as error:
            raise Usage(f"Attachment {entry!r} cannot be read ({type(error).__name__}).") from None
        mail["attachments"].append((os.path.basename(path), content, _sha(content)))
    reply = data.get("reply_to_message_id", "")
    if not isinstance(reply, str) or not _MESSAGE_ID.fullmatch(reply):
        raise Usage("'reply_to_message_id' must be letters and digits only.")
    mail["reply_to_message_id"] = reply
    return mail


def _envelope(mail):
    envelope = {
        field: sorted([address.lower(), name] for address, name in mail[field])
        for _, field in _RECIPIENTS
    }
    envelope["subject"] = mail["subject"]
    envelope["body_sha256"] = _sha(mail["body"].encode("utf-8"))
    envelope["attachments"] = [[name, sha] for name, _, sha in mail["attachments"]]
    envelope["reply_to_message_id"] = mail["reply_to_message_id"]
    return envelope


def draft_id(mail: dict) -> str:
    return _sha(_json(_envelope(mail)).encode("utf-8"))[:12]


def _send_key(envelope):
    recipients = sorted(address for _, field in _RECIPIENTS for address, _name in envelope[field])
    return _sha(_json({
        "recipients": recipients,
        "subject": envelope["subject"],
        "body_sha256": envelope["body_sha256"],
    }).encode("utf-8"))


def _addresses(envelope):
    """The address set of each recipient field, names left out."""
    return {field: sorted(address for address, _name in envelope[field]) for _, field in _RECIPIENTS}


def _listed(values):
    return ", ".join(values) if values else "(none)"


def _differences(before, after, word="shown"):
    """One line per field that differs. before and after hold the same keys."""
    lines = []
    fields = _RECIPIENTS + (("Subject", "subject"), ("Text", "body_sha256"),
                            ("Attachments", "attachments"), ("Reply to", "reply_to_message_id"))
    for label, field in fields:
        if field not in before or before[field] == after[field]:
            continue
        if field == "body_sha256":
            lines.append("Text: changed")
            continue
        old, new = before[field], after[field]
        if field == "attachments":
            old, new = ([f"{name} ({sha[:8]})" for name, sha in value] for value in (old, new))
        elif field in ("to", "cc", "bcc"):
            old, new = ([item if isinstance(item, str) else
                         (f"{item[1]} <{item[0]}>" if item[1] else item[0]) for item in value]
                        for value in (old, new))
        if field in ("subject", "reply_to_message_id"):
            old, new = old or "(none)", new or "(none)"
        else:
            old, new = _listed(old), _listed(new)
        lines.append(f"{label}: {word} {old}; now {new}")
    return lines


# -- the store --------------------------------------------------------------

def _store_path():
    return os.path.join(pa_home(), "mail-sends.sqlite")


@contextlib.contextmanager
def _store():
    path = _store_path()
    os.close(os.open(path, os.O_RDWR | os.O_CREAT, 0o600))  # before SQLite, so -wal is private too
    os.chmod(path, 0o600)
    deadline = time.monotonic() + STORE_WAIT
    db = sqlite3.connect(path, timeout=STORE_WAIT, isolation_level=None)
    try:
        db.row_factory = sqlite3.Row
        while True:
            try:
                db.executescript(_SCHEMA)
                break
            except sqlite3.OperationalError as error:
                # Two first opens can collide on the WAL switch without waiting.
                if "locked" not in str(error) or time.monotonic() >= deadline:
                    raise
                time.sleep(0.05)
        yield db
    finally:
        db.close()


def _recent(db, send_key, window):
    """The newest send of the same mail inside the window that did or may have gone."""
    return db.execute(
        "SELECT * FROM sends WHERE send_key = ? AND state IN ('sending','sent','unknown') "
        "AND at >= ? ORDER BY send_id DESC LIMIT 1",
        (send_key, _iso(_now() - window)),
    ).fetchone()


def _reserve(row: dict, window: timedelta, resend: str | None) -> int:
    """Look for a repeat and record 'sending' in one write transaction."""
    with _store() as db:
        db.execute("BEGIN IMMEDIATE")
        found = _recent(db, row["send_key"], window)
        if found and not resend:
            db.execute("ROLLBACK")
            when = _local(found["at"])
            if found["state"] == "sent":
                what = (f"The same mail (recipients, subject and text) already went out on {when}, "
                        f"message {found['message_id']}.")
            else:
                what = f"The same mail was started on {when} and its outcome is not known. Look in Sent first."
            raise Refused(what + " To send it again on purpose, give a resend reason (--resend).")
        row = dict(row, resend_reason=resend if found else None)
        columns = ", ".join(row)
        marks = ", ".join("?" for _ in row)
        cursor = db.execute(f"INSERT INTO sends ({columns}) VALUES ({marks})", list(row.values()))
        db.execute("COMMIT")
        return cursor.lastrowid


def _settle(send_id: int, **fields) -> None:
    sets = ", ".join(f"{name} = ?" for name in fields)
    with _store() as db:
        done = db.execute(f"UPDATE sends SET {sets} WHERE send_id = ?", [*fields.values(), send_id])
        if done.rowcount != 1:
            raise sqlite3.DatabaseError("the record of this send is gone")


def _fallback(entry):
    try:
        path = os.path.join(pa_home(), "mail-sends-fallback.jsonl")
        handle = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            os.write(handle, (json.dumps(entry) + "\n").encode("ascii"))
        finally:
            os.close(handle)
    except Exception as error:
        _warn(f"the fallback record could not be written either ({type(error).__name__}).")


# -- Google -----------------------------------------------------------------

def _call(method, url, token=None, payload=None, form=None):
    """One request, never repeated: a repeated send is a second mail."""
    headers = {}
    data = None
    if token:
        headers["Authorization"] = "Bearer " + token
    if form is not None:
        data = urllib.parse.urlencode(form).encode("ascii")
    elif payload is not None:
        data = json.dumps(payload).encode("ascii")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as error:
        try:
            detail = json.loads(error.read())
            detail = detail.get("error_description") or detail["error"]["message"]
        except Exception:
            detail = error.reason
        raise ApiError(error.code, str(detail)) from None
    except (OSError, http.client.HTTPException, ValueError) as error:
        raise ApiError(None, f"no usable answer ({type(error).__name__})") from None


def _access_token() -> str:
    """A short-lived token with the send right, asked for this run and never saved."""
    path = os.path.join(pa_home(), "google-token.json")
    try:
        with open(path, encoding="utf-8-sig") as handle:
            info = json.load(handle)
        url = info["token_uri"]
        form = {key: info[key] for key in ("client_id", "client_secret", "refresh_token")}
    except (OSError, ValueError, KeyError, TypeError):
        raise GateFault(f"No Google sign-in on this computer ({path}). Nothing was sent.") from None
    form.update(grant_type="refresh_token", scope=" ".join(SEND_SCOPES))
    try:
        answer = _call("POST", url, form=form)
    except ApiError as error:
        if error.status is None or error.status >= 500:
            raise GateFault(f"Could not sign in to Google: {error}. Nothing was sent.") from None
        raise GateFault(f"Google refused the sign-in: {error}. Sign in again with reauth_google.py. "
                        "Nothing was sent.") from None
    if "scope" in answer and SEND_SCOPES[0] not in str(answer["scope"]).split():
        raise GateFault("This Google sign-in has no right to send mail. Nothing was sent.")
    if not answer.get("access_token"):
        raise GateFault("Google gave no access token. Nothing was sent.")
    return answer["access_token"]


def _own_address(token: str) -> str:
    try:
        return _call("GET", GMAIL_API + "/profile", token)["emailAddress"].lower()
    except ApiError as error:
        raise GateFault(f"Google did not say which address sends: {error}. Nothing was sent.") from None


def _headers(answer):
    return {h["name"].lower(): " ".join(h["value"].split()) for h in answer["payload"]["headers"]}


def _header_addresses(value):
    return [address.lower() for _, address in getaddresses([value]) if "@" in address] if value else []


def _metadata(token, message_id, *names):
    query = urllib.parse.urlencode([("format", "metadata")] + [("metadataHeaders", n) for n in names])
    return _call("GET", f"{GMAIL_API}/messages/{message_id}?{query}", token)


def _parent(token: str, message_id: str) -> dict:
    """The mail being answered."""
    try:
        answer = _metadata(token, message_id, "From", "Reply-To", "To", "Cc", "Subject", "Date",
                           "Message-ID", "References")
    except ApiError as error:
        raise GateFault(f"The mail being answered could not be read: {error}. Nothing was sent.") from None
    found = _headers(answer)
    people = _header_addresses(found.get("reply-to") or found.get("from"))
    people += _header_addresses(found.get("to")) + _header_addresses(found.get("cc"))
    return {
        "message_id": found.get("message-id", ""),
        "references": found.get("references", ""),
        "thread_id": answer["threadId"],
        "subject": found.get("subject", ""),
        "from": found.get("from", ""),
        "date": found.get("date", ""),
        "people": list(dict.fromkeys(people)),
    }


# -- the mail itself --------------------------------------------------------

def _build(mail, thread):
    text = MIMEText(mail["body"], "plain", "utf-8")
    if mail["attachments"]:
        message = MIMEMultipart()
        message.attach(text)
        for name, data, _ in mail["attachments"]:
            kind = mimetypes.guess_type(name)[0] or "application/octet-stream"
            if kind.startswith(("message/", "multipart/")):
                kind = "application/octet-stream"
            part = MIMEBase(*kind.split("/", 1))
            part.set_payload(data)
            encoders.encode_base64(part)
            shown = name if name.isascii() else ("utf-8", "", name)
            part.add_header("Content-Disposition", "attachment", filename=shown)
            message.attach(part)
    else:
        message = text
    for header, field in (("To", "to"), ("Cc", "cc"), ("Bcc", "bcc")):
        if mail[field]:
            message[header] = ", ".join(formataddr((name, addr)) for addr, name in mail[field])
    message["Subject"] = mail["subject"]
    if thread and thread["message_id"]:
        message["In-Reply-To"] = thread["message_id"]
        message["References"] = (thread["references"] + " " + thread["message_id"]).strip()
    return message.as_bytes()


def _check_built(raw, mail):
    """Read the finished bytes back: what leaves must be what was checked."""
    built = email.message_from_bytes(raw, policy=email.policy.default)
    for header, field in (("To", "to"), ("Cc", "cc"), ("Bcc", "bcc")):
        value = built[header]
        # Names count too: the reader sees them. Folding a long line may change its spaces.
        found = sorted((a.addr_spec.lower(), a.display_name.split()) for a in value.addresses) if value else []
        if found != sorted((addr.lower(), name.split()) for addr, name in mail[field]):
            raise GateFault(f"the built mail has a different {header} line; nothing was sent")
    if str(built["Subject"]).strip() != mail["subject"]:
        raise GateFault("the built mail has a different subject; nothing was sent")
    if _clean_body(built.get_body(("plain",)).get_content()) != mail["body"]:
        raise GateFault("the built mail has a different text; nothing was sent")
    files = [(p.get_filename(), _sha(p.get_payload(decode=True))) for p in built.iter_attachments()]
    if files != [(name, sha) for name, _, sha in mail["attachments"]]:
        raise GateFault("the built mail has different attachments; nothing was sent")


def _prepare(mail, thread):
    """Build once. The bytes that were checked are the bytes _deliver posts."""
    raw = _build(mail, thread)
    _check_built(raw, mail)
    mail["raw"] = raw


def _deliver(mail: dict, token: str, *, kind: str, own_only: bool, thread: dict | None = None,
             sender: str | None = None, draft: str | None = None, approved: str | None = None,
             resend: str | None = None, task: str | None = None) -> dict:
    """Record, send once, settle the record, read the sent copy back."""
    envelope = _envelope(mail)
    context = _context(task)
    row = dict(
        context, at=_iso(_now()), state="sending", kind=kind, sender=sender, draft_id=draft,
        send_key=_send_key(envelope), to_json=_json(envelope["to"]), cc_json=_json(envelope["cc"]),
        bcc_json=_json(envelope["bcc"]), subject=envelope["subject"], body_sha256=envelope["body_sha256"],
        attachments=_json(envelope["attachments"]), approved_words=approved,
    )
    send_id, store_fault = None, None
    try:
        send_id = _reserve(row, OWN_ADDRESS_WINDOW if own_only else DUPLICATE_WINDOW, resend)
    except (sqlite3.Error, OSError) as error:
        store_fault = f"{type(error).__name__}: {error}"
        if not (kind == "declared" and own_only):
            raise GateFault(f"The send record could not be written ({store_fault}). Nothing was sent.") from None
        _warn(f"the send record could not be written ({store_fault}); own-address mail goes out anyway.")

    def record(state, message_id=None, thread_id=None, detail=None):
        """Settle the row; without a usable store, leave a fallback line. Never raises."""
        if send_id is not None:
            try:
                _settle(send_id, state=state, settled_at=_iso(_now()), message_id=message_id,
                        thread_id=thread_id, detail=detail)
                return
            except Exception as error:
                detail = f"{type(error).__name__}: {error}"
                _warn(f"the result ({state}) could not be stored ({detail}).")
        _fallback(dict(
            context, at=row["at"], state=state, sender=sender, to=envelope["to"], cc=envelope["cc"],
            bcc=envelope["bcc"], subject=envelope["subject"], body_sha256=envelope["body_sha256"],
            message_id=message_id, thread_id=thread_id, detail=detail or store_fault,
        ))

    payload = {"raw": base64.urlsafe_b64encode(mail["raw"]).decode("ascii")}
    if thread:
        payload["threadId"] = thread["thread_id"]

    # From here on, only a clear 4xx refusal may be reported as "nothing was sent".
    lost = ("No answer came back, so the mail may or may not have gone. Look in Sent before trying "
            "again; if it is not there, use --resend.")
    try:
        answer = _call("POST", GMAIL_API + "/messages/send", token, payload)
        message_id, thread_id = answer["id"], answer.get("threadId")
        if not message_id:
            raise ValueError("no message id")
    except ApiError as error:
        if error.status is not None and 400 <= error.status < 500 and error.status != 408:
            record("failed", detail=f"{error.status}: {error}")
            raise GateFault(f"Google refused the mail: {error}. Nothing was sent.") from None
        record("unknown", detail=f"{error.status}: {error}")
        raise OutcomeUnknown(lost) from None
    except Exception as error:
        record("unknown", detail=type(error).__name__)
        raise OutcomeUnknown(lost) from None
    record("sent", message_id, thread_id)

    verified, detail, note, wrong = None, None, "The sent copy could not be read back.", []
    try:
        copy = _headers(_metadata(token, message_id, "To", "Cc", "Bcc"))
        seen = {field: sorted(_header_addresses(copy.get(field))) for _, field in _RECIPIENTS}
        expected = _addresses(envelope)
        if seen == expected:
            verified, note = 1, "The sent copy shows the same To, Cc and Bcc."
        elif expected["bcc"] and not seen["bcc"] and seen == dict(expected, bcc=[]):
            verified, detail, note = 1, "Bcc not visible in the sent copy", "Bcc not visible in the sent copy"
        else:
            verified = 0
            wrong = _differences(expected, seen, "declared" if kind == "declared" else "shown")
    except Exception:
        pass
    if thread and thread_id != thread["thread_id"]:  # known from the send itself, read back or not
        verified = 0
        wrong.append("Conversation: the reply is not in the conversation it answers")
    if send_id is not None and verified is not None:
        try:
            _settle(send_id, verified=verified, detail=detail)
        except Exception as error:
            _warn(f"the read-back result could not be stored ({type(error).__name__}).")
    if verified == 0:
        raise OutcomeUnknown("The mail WAS sent, but the sent copy is not as it should be: "
                             + "; ".join(wrong) + ". Tell the operator now.")
    return {"message_id": message_id, "thread_id": thread_id, "verified": verified, "note": note}


# -- declared senders -------------------------------------------------------

def _config_path():
    return os.path.join(pa_home(), "mail-gate.json")


def _declared() -> dict | None:
    """The hand-written recipient lists, or None when there is no file."""
    path = _config_path()
    try:
        with open(path, encoding="utf-8-sig") as handle:
            data = json.load(handle)
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as error:
        raise GateFault(f"{path} cannot be read ({type(error).__name__}). Nothing was sent.") from None
    wrong = GateFault(f"{path} has the wrong shape. Nothing was sent.")
    if not isinstance(data, dict) or set(data) != {"senders"} or not isinstance(data["senders"], dict):
        raise wrong
    senders = {}
    for name, lists in data["senders"].items():
        if not isinstance(lists, dict) or not set(lists) <= {"to", "cc", "bcc"} or not lists.get("to"):
            raise wrong
        try:
            senders[name] = {
                field: sorted({_address(entry, field)[0].lower() for entry in _string_list(lists, field)})
                for _, field in _RECIPIENTS
            }
        except Usage:
            raise wrong from None
    return senders


def send_declared(sender: str, mail: dict, *, resend: str | None = None, task: str | None = None) -> dict:
    """For scripts that send fixed mail: recipients must equal the declared lists."""
    mail = read_mail(mail)
    token = _access_token()
    own = _own_address(token)
    found = _addresses(_envelope(mail))
    own_only = [address for values in found.values() for address in values] == [own]
    if not own_only:
        senders = _declared()
        if not senders or sender not in senders:
            raise Refused(f"No declared recipients for '{sender}' in {_config_path()}.")
        lines = _differences(senders[sender], found, "declared")
        if lines:
            raise Refused(f"'{sender}' may only write to its declared recipients.\n" + "\n".join(lines))
    thread = _parent(token, mail["reply_to_message_id"]) if mail["reply_to_message_id"] else None
    _prepare(mail, thread)
    return _deliver(mail, token, kind="declared", own_only=own_only, thread=thread, sender=sender,
                    resend=resend, task=task)


# -- commands ---------------------------------------------------------------

def _load(path):
    try:
        with open(path, encoding="utf-8-sig") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as error:
        raise Usage(f"Cannot read the mail file {path}: {error}") from None
    return read_mail(data)


def _bare_subject(subject):
    subject = " ".join(subject.split())
    while subject[:3].lower() == "re:":
        subject = subject[3:].lstrip()
    return subject.casefold()


def _card(mail, parent, own):
    def people(field):
        return ", ".join(f"{name} <{address}>" if name else address for address, name in mail[field])

    lines = [f"{label}: {people(field)}" for label, field in _RECIPIENTS if mail[field]]
    lines.append(f"Subject: {mail['subject']}")
    if parent:
        lines.append("Reply to: " + " \u00b7 ".join(
            part for part in (parent["from"], parent["subject"], parent["date"]) if part))
        here = {own} | {address.lower() for _, field in _RECIPIENTS for address, _name in mail[field]}
        left = [address for address in parent["people"] if address not in here]
        if left:
            lines.append("Left out of this reply: " + ", ".join(left))
    if mail["attachments"]:
        lines.append("Attachments: " + ", ".join(
            f"{name} ({-(-len(data) // 1024)} KB)" for name, data, _ in mail["attachments"]))
    body = mail["body"].rstrip("\n")
    return "\n".join(lines) + f"\n\n---\n\n{body}\n\n---\n\nDraft id: {draft_id(mail)}"


def _show(args):
    mail = _load(args.mail)
    parent = own = None
    if not mail["reply_to_message_id"] and mail["subject"][:3].lower() == "re:":
        raise Refused("The subject says this is a reply, but the mail does not say what it answers, so it would "
                      "start a new conversation. Put the id of that mail in reply_to_message_id, or drop the Re:.")
    if mail["reply_to_message_id"]:
        token = _access_token()
        own = _own_address(token)
        parent = _parent(token, mail["reply_to_message_id"])
        if _bare_subject(mail["subject"]) != _bare_subject(parent["subject"]):
            raise Refused(f"A reply keeps the subject of the mail it answers: {parent['subject']}. "
                          "A different subject starts a new thread.")
    envelope = _envelope(mail)
    context = _context(args.task)
    with _store() as db:
        db.execute(
            "INSERT OR REPLACE INTO drafts (draft_id, shown_at, envelope, task, session, dispatch) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (draft_id(mail), _iso(_now()), _json(envelope), context["task"], context["session"],
             context["dispatch"]))
        found = _recent(db, _send_key(envelope), DUPLICATE_WINDOW)
    print(_card(mail, parent, own))
    if found and found["state"] == "sent":
        print(f"Note: the same mail already went out on {_local(found['at'])} (message {found['message_id']}).")
    elif found:
        print(f"Note: the same mail was started on {_local(found['at'])} and its outcome is not known.")


def _send(args):
    mail = _load(args.mail)
    if not args.approved.strip():
        raise Usage("--approved needs the operator's words.")
    if os.environ.get("PA_WORKER_RESOURCE") and not (args.task or "").strip():
        raise Usage("Add --task <task-id>, so the record says which task sent this.")
    with _store() as db:
        shown = db.execute("SELECT * FROM drafts WHERE draft_id = ?", (args.draft,)).fetchone()
    if not shown:
        raise Refused(f"Draft {args.draft} was never shown. Run show, give the operator the card, then send.")
    if shown["shown_at"] < _iso(_now() - DRAFT_MAX_AGE):
        raise Refused(f"Draft {args.draft} was shown more than 7 days ago. Show it again.")
    lines = _differences(json.loads(shown["envelope"]), _envelope(mail))
    if lines:
        raise Refused("This is not the mail that was shown.\n" + "\n".join(lines))
    token = _access_token()
    own = _own_address(token)
    thread = _parent(token, mail["reply_to_message_id"]) if mail["reply_to_message_id"] else None
    _prepare(mail, thread)
    recipients = [address for values in _addresses(_envelope(mail)).values() for address in values]
    result = _deliver(mail, token, kind="approved", own_only=recipients == [own], thread=thread,
                      draft=args.draft, approved=args.approved, resend=(args.resend or "").strip() or None,
                      task=args.task)
    _say(f"Sent {_local(_iso(_now()))}. Message {result['message_id']}.")
    _say(result["note"])


def _log(args):
    with _store() as db:
        rows = db.execute(
            "SELECT sends.*, drafts.dispatch AS shown_dispatch FROM sends "
            "LEFT JOIN drafts ON drafts.draft_id = sends.draft_id "
            "WHERE sends.at >= ? ORDER BY sends.send_id DESC",
            (_iso(_now() - timedelta(days=args.days)),)).fetchall()
    selected = []
    for row in map(dict, rows):
        same_turn = bool(row["dispatch"]) and row.pop("shown_dispatch") == row["dispatch"]
        row.pop("shown_dispatch", None)
        recipients = [address for column in ("to_json", "cc_json", "bcc_json")
                      for address, _name in json.loads(row[column])]
        if args.to and args.to.strip().lower() not in recipients:
            continue
        selected.append((row, recipients, same_turn))
    if args.json:
        print(json.dumps([row for row, _, _ in selected], indent=2, ensure_ascii=False))
        return
    for row, recipients, same_turn in selected:
        line = "  ".join((
            _local(row["at"]), row["state"], row["sender"] or "approved", ", ".join(recipients),
            f"\"{row['subject']}\"", row["message_id"] or "-", row["task"] or "-"))
        print(line + (" \u00b7 shown and sent in the same turn" if same_turn else ""))


def _check(args):
    own = _own_address(_access_token())
    with _store():
        pass
    senders = _declared()
    print(f"Sends as: {own}")
    print(f"Record store opens: {_store_path()}")
    if not senders:
        print(f"Declared senders: none ({_config_path()})")
        return
    for name, lists in senders.items():
        print(f"Declared sender {name}: " + "; ".join(
            f"{label} {_listed(lists[field])}" for label, field in _RECIPIENTS))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="mail_gate.py", description="Send mail only as it was shown.")
    commands = parser.add_subparsers(dest="command", required=True)
    show = commands.add_parser("show", help="print the mail as a card")
    show.add_argument("mail", help='JSON file, plain text only: {"to": ["a@example.com"], "cc": [], "bcc": [], '
                                   '"subject": "...", "body": "...", "attachments": ["/full/path"], '
                                   '"reply_to_message_id": ""}')
    show.add_argument("--task")
    send = commands.add_parser("send", help="send the mail that was shown")
    send.add_argument("mail")
    send.add_argument("--draft", required=True)
    send.add_argument("--approved", required=True, help="the operator's words")
    send.add_argument("--task")
    send.add_argument("--resend", help="why the same mail goes again")
    log = commands.add_parser("log", help="what was sent")
    log.add_argument("--days", type=int, default=30)
    log.add_argument("--to")
    log.add_argument("--json", action="store_true")
    commands.add_parser("check", help="check the setup; sends nothing")
    return parser


_COMMANDS = {"show": _show, "send": _send, "log": _log, "check": _check}
_EXITS = {Usage: 2, Refused: 3, GateFault: 4, OutcomeUnknown: 5}


def main(argv: list[str] | None = None) -> int:
    try:
        args = build_parser().parse_args(argv)
    except SystemExit as stop:
        return stop.code
    try:
        _COMMANDS[args.command](args)
    except tuple(_EXITS) as error:
        _say(str(error), sys.stderr)
        return _EXITS[type(error)]
    except Exception as error:  # _deliver lets nothing unexpected out once the send has started
        _say(f"Mail gate fault ({type(error).__name__}): {error}. Nothing was sent.", sys.stderr)
        return 4
    return 0


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    sys.exit(main())
