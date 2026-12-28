#!/usr/bin/env python3
"""On-request Google mail and contacts tool, plus PDF text.

Prints one JSON object on stdout. Anything google_auth prints goes to stderr.
Exit codes: 0 done, 1 failed, 2 bad request, 3 not connected, 4 locked PDF.
Nothing here deletes anything.
"""
import argparse
import base64
import contextlib
import html
import io
import json
import os
import re
import socket
import sys
from pathlib import Path

BODY_LIMIT = 50000
PDF_LIMIT = 200000
CONTACT_MASK = "names,phoneNumbers,emailAddresses,organizations,biographies"
NETWORK_WORDS = ("ssl", "eof", "connection", "timeout", "timed out", "network", "reset", "broken pipe")


class Stop(Exception):
    def __init__(self, error, code=1, detail=None):
        super().__init__(error)
        self.code = code
        self.payload = {"error": error}
        if detail:
            self.payload["detail"] = detail


def pa_home():
    return Path(os.environ.get("PA_HOME") or Path.home() / ".pa")


def service(api, version):
    home = pa_home()
    if not (home / "google-token.json").is_file():
        raise Stop("not-connected", 3)
    sys.path.insert(0, str(home))
    socket.setdefaulttimeout(60)
    import google_auth
    from googleapiclient.discovery import build
    try:
        creds = google_auth.get_credentials()
    except Exception as exc:
        text = str(exc).lower()
        if "last refresh error" in text and any(w in text.split("last refresh error", 1)[1].split("\n")[0]
                                                for w in NETWORK_WORDS):
            raise Stop("network", 1)
        if isinstance(exc, RuntimeError) or type(exc).__name__ == "RefreshError":
            raise Stop("not-connected", 3)
        raise
    return build(api, version, credentials=creds)


# ---- mail ---------------------------------------------------------------

def headers_of(message):
    found = {}
    for item in message.get("payload", {}).get("headers", []):
        found.setdefault(item.get("name", "").lower(), item.get("value", ""))
    return found


def walk(part):
    yield part
    for child in part.get("parts") or []:
        yield from walk(child)


def decode(data):
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))


def part_bytes(gmail, message_id, part):
    body = part.get("body") or {}
    if body.get("data"):
        return decode(body["data"])
    if body.get("attachmentId"):
        got = gmail.users().messages().attachments().get(
            userId="me", messageId=message_id, id=body["attachmentId"]).execute()
        return decode(got.get("data", ""))
    return b""


def plain_from_html(text):
    text = re.sub(r"(?is)<(script|style|head)\b.*?</\1>", " ", text)
    text = re.sub(r"(?i)<(br|/p|/div|/tr|/li|/h[1-6])\b[^>]*>", "\n", text)
    text = html.unescape(re.sub(r"(?s)<[^>]+>", " ", text))
    text = re.sub(r"[ \t\xa0]+", " ", text)
    return re.sub(r"\n\s*\n\s*", "\n\n", text).strip()


def body_text(gmail, message):
    plain, rich = [], []
    for part in walk(message.get("payload", {})):
        kind = part.get("mimeType", "")
        if part.get("filename") or kind not in ("text/plain", "text/html"):
            continue
        text = part_bytes(gmail, message["id"], part).decode("utf-8", "replace")
        (plain if kind == "text/plain" else rich).append(text)
    if any(t.strip() for t in plain):
        return "\n".join(plain).strip()
    return plain_from_html("\n".join(rich))


def summary_of(message):
    head = headers_of(message)
    return {
        "id": message.get("id"),
        "from": head.get("from", ""),
        "to": head.get("to", ""),
        "subject": head.get("subject", ""),
        "date": head.get("date", ""),
        "snippet": html.unescape(message.get("snippet", "")),
        "unread": "UNREAD" in (message.get("labelIds") or []),
    }


def mail_search(args):
    gmail = service("gmail", "v1")
    limit = max(1, min(args.max, 100))
    listed = gmail.users().messages().list(userId="me", q=args.query, maxResults=limit).execute()
    found = []
    for item in (listed.get("messages") or [])[:limit]:
        message = gmail.users().messages().get(
            userId="me", id=item["id"], format="metadata",
            metadataHeaders=["From", "To", "Subject", "Date"]).execute()
        found.append(summary_of(message))
    return {"messages": found}


def full_message(gmail, message_id):
    return gmail.users().messages().get(userId="me", id=message_id, format="full").execute()


def mail_read(args):
    gmail = service("gmail", "v1")
    message = full_message(gmail, args.id)
    text = body_text(gmail, message)
    result = summary_of(message)
    result["body"] = text[:BODY_LIMIT]
    result["truncated"] = len(text) > BODY_LIMIT
    result["attachments"] = [
        {"name": p["filename"], "type": p.get("mimeType", ""), "size": (p.get("body") or {}).get("size", 0)}
        for p in walk(message.get("payload", {})) if p.get("filename")]
    return result


def safe_name(name):
    """A plain file name: no folders, no hidden files, not too long."""
    name = str(name).replace("\\", "/").split("/")[-1]
    name = "".join(c for c in name if c.isprintable() and c != ":").strip().lstrip(". ")
    stem, suffix = os.path.splitext(name)
    suffix = suffix.encode("utf-8")[:20].decode("utf-8", "ignore")
    stem = stem.encode("utf-8")[:180].decode("utf-8", "ignore")
    return (stem + suffix) or "attachment"


def write_new(folder, name, data):
    """Write without ever replacing a file or following a link that is already there."""
    stem, suffix = os.path.splitext(name)
    for number in range(1, 1000):
        target = folder / (name if number == 1 else "%s (%d)%s" % (stem, number, suffix))
        if target.resolve().parent != folder and not target.is_symlink():
            raise Stop("unsafe-name", 1)
        try:
            handle = os.open(str(target), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            continue
        with os.fdopen(handle, "wb") as out:
            out.write(data)
        return str(target)
    raise Stop("too-many-copies", 1)


def mail_save(args):
    gmail = service("gmail", "v1")
    message = full_message(gmail, args.id)
    folder = Path(args.dir).expanduser() if args.dir else Path.home() / "Downloads" / "assistant"
    folder.mkdir(parents=True, exist_ok=True)
    folder = folder.resolve()
    saved = [write_new(folder, safe_name(p["filename"]), part_bytes(gmail, message["id"], p))
             for p in walk(message.get("payload", {})) if p.get("filename")]
    return {"folder": str(folder), "saved": saved}


# ---- contacts -----------------------------------------------------------

def contact_of(person):
    def values(key, field="value"):
        return [v[field] for v in person.get(key) or [] if v.get(field)]
    return {
        "resource": person.get("resourceName", ""),
        "name": (values("names", "displayName") or [""])[0],
        "phones": values("phoneNumbers"),
        "emails": values("emailAddresses"),
        "organization": (values("organizations", "name") or [""])[0],
    }


def search_contacts(people, text):
    # Google asks for one empty search first so that the real one sees recent changes.
    people.people().searchContacts(query="", readMask="names").execute()
    found = people.people().searchContacts(query=text, readMask=CONTACT_MASK, pageSize=30).execute()
    return [contact_of(r.get("person", {})) for r in found.get("results") or []]


def contacts_find(args):
    return {"contacts": search_contacts(service("people", "v1"), args.text)}


def phone_key(number):
    return re.sub(r"\D", "", number)[-10:]


def contacts_add(args):
    name = args.name.strip()
    if not name or not phone_key(args.phone):
        raise Stop("need-name-and-phone", 2)
    people = service("people", "v1")
    for known in search_contacts(people, name):
        if (known["name"].casefold() == name.casefold()
                and phone_key(args.phone) in [phone_key(p) for p in known["phones"]]):
            return {"added": False, "already_there": known}
    body = {"names": [{"unstructuredName": name}], "phoneNumbers": [{"value": args.phone}]}
    if args.email:
        body["emailAddresses"] = [{"value": args.email}]
    made = people.people().createContact(body=body).execute()
    back = people.people().get(resourceName=made["resourceName"], personFields=CONTACT_MASK).execute()
    return {"added": True, "contact": contact_of(back)}


# ---- PDF ----------------------------------------------------------------

def pdf_text(args):
    import pikepdf
    import pypdf
    path = Path(args.file).expanduser()
    if not path.is_file():
        raise Stop("no-such-file", 2)
    password = ""
    if args.password_file:
        try:
            password = Path(args.password_file).expanduser().read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            raise Stop("cannot-read-password-file", 2)
        # read_text already turns a Windows line end into "\n"; drop only that one.
        if password.endswith("\n"):
            password = password[:-1]
    try:
        # The unlocked copy stays in memory; it is never written to disk.
        opened = io.BytesIO()
        with pikepdf.open(str(path), password=password) as document:
            document.save(opened)
        opened.seek(0)
        pages = pypdf.PdfReader(opened).pages
        text = "\n".join(page.extract_text() or "" for page in pages)
    except pikepdf.PasswordError:
        raise Stop("locked", 4)
    except pikepdf.PdfError:
        raise Stop("not-a-readable-pdf", 1)
    return {"pages": len(pages), "text": text[:PDF_LIMIT], "truncated": len(text) > PDF_LIMIT}


# ---- command line -------------------------------------------------------

class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Stop("bad-request", 2, message)


def parse(argv):
    parser = Parser(prog="gtool", description="Google mail, contacts and PDF text.")
    areas = parser.add_subparsers(dest="area", required=True)

    mail = areas.add_parser("mail").add_subparsers(dest="verb", required=True)
    p = mail.add_parser("search")
    p.add_argument("query")
    p.add_argument("--max", type=int, default=20)
    p.set_defaults(run=mail_search)
    p = mail.add_parser("read")
    p.add_argument("id")
    p.set_defaults(run=mail_read)
    p = mail.add_parser("save")
    p.add_argument("id")
    p.add_argument("--dir")
    p.set_defaults(run=mail_save)

    contacts = areas.add_parser("contacts").add_subparsers(dest="verb", required=True)
    p = contacts.add_parser("find")
    p.add_argument("text")
    p.set_defaults(run=contacts_find)
    p = contacts.add_parser("add")
    p.add_argument("--name", required=True)
    p.add_argument("--phone", required=True)
    p.add_argument("--email")
    p.set_defaults(run=contacts_add)

    p = areas.add_parser("pdf-text")
    p.add_argument("file")
    p.add_argument("--password-file")
    p.set_defaults(run=pdf_text)
    return parser.parse_args(argv)


def main(argv=None):
    code = 0
    try:
        args = parse(sys.argv[1:] if argv is None else argv)
        with contextlib.redirect_stdout(sys.stderr):
            result = args.run(args)
    except Stop as stop:
        result, code = stop.payload, stop.code
    except Exception as exc:
        status = getattr(getattr(exc, "resp", None), "status", None)
        if status == 401 or type(exc).__name__ == "RefreshError":
            result, code = {"error": "not-connected"}, 3
        elif status:
            result, code = {"error": "google-refused", "status": int(status)}, 1
        elif isinstance(exc, (ConnectionError, socket.timeout, socket.gaierror)) or \
                type(exc).__name__ in ("ServerNotFoundError", "TransportError"):
            result, code = {"error": "network"}, 1
        else:
            result, code = {"error": "failed", "detail": type(exc).__name__}, 1
    sys.stdout.write(json.dumps(result, ensure_ascii=True) + "\n")
    return code


if __name__ == "__main__":
    sys.exit(main())
