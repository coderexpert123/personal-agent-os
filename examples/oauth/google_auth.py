"""
Shared Google OAuth module for all PA projects.

Token:       ~/.pa/google-token.json
Credentials: ~/.pa/google-credentials.json

To re-authenticate (e.g. after revocation):
    python3 ~/.pa/reauth_google.py   # (Windows: python ~/.pa/reauth_google.py)

The sign-in covers all scopes used across PA projects, but the credentials
handed out here never carry the rights to send or draft mail: Google itself
refuses a send made with them. Mail goes out through pa/scripts/mail_gate.py
in the pa-framework folder, which checks the recipients and keeps a record.
"""

import json
import os
import re
import tempfile
import time
from pathlib import Path
from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from googleapiclient.discovery import build

PA_HOME = Path(os.environ.get("PA_HOME", Path.home() / ".pa"))
TOKEN_FILE = PA_HOME / "google-token.json"
CREDENTIALS_FILE = PA_HOME / "google-credentials.json"

ALL_SCOPES = [
    "https://www.googleapis.com/auth/chat.messages.readonly",
    "https://www.googleapis.com/auth/chat.spaces.readonly",
    "https://www.googleapis.com/auth/contacts",
    "https://www.googleapis.com/auth/drive",
    "https://www.googleapis.com/auth/photoslibrary.readonly",
    "https://www.googleapis.com/auth/gmail.send",
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/gmail.compose",
    "https://www.googleapis.com/auth/documents",
]

MAIL_WRITE_SCOPES = (
    "https://www.googleapis.com/auth/gmail.send",
    "https://www.googleapis.com/auth/gmail.compose",
)
_MAIL_WRITE_URL = re.compile(r"/gmail/v1/users/[^/?]+/(?:messages/send|drafts)")
_MAIL_BATCH_URL = re.compile(r"^https?://[^/]+/batch(?:/gmail(?:/[^?]*)?)?/?(?:\?|$)")


class _MailWriteOnly(RuntimeError):
    """The token file holds nothing this module may hand out."""


def _lacks_mail_write(scopes):
    """True only when the rights are known: no list can mean every right ever granted."""
    return bool(scopes) and not any(scope in MAIL_WRITE_SCOPES for scope in scopes)


class _SharedCredentials(Credentials):
    """The shared sign-in: may read mail, never send or draft it."""

    _cannot_send = False  # True once the access token in hand is known to lack those rights

    def refresh(self, request):
        super().refresh(request)
        self._cannot_send = _lacks_mail_write(self.scopes)

    def before_request(self, request, method, url, headers):
        if method.upper() != "GET" and _MAIL_WRITE_URL.search(url):
            raise RuntimeError(
                "The shared Google sign-in cannot send or draft mail. Signing in again "
                "will not change that. Send it with pa/scripts/mail_gate.py in the "
                "pa-framework folder: 'show' first, then 'send' once the operator approves."
            )
        super().before_request(request, method, url, headers)
        # A batch hides the addresses inside it, so here only the token can stop a send.
        # Checked last: the line above may just have replaced an expired token.
        if not self._cannot_send and _MAIL_BATCH_URL.search(url):
            raise RuntimeError(
                "This Google token could still send mail, so batch requests are refused with it. "
                "Make the requests one at a time, or try again once the token has been refreshed. "
                "Mail goes out through pa/scripts/mail_gate.py in the pa-framework folder."
            )


def _load():
    """Return (credentials, narrowed) for the token file, without mail-write rights.

    The scopes come from the token file, not ALL_SCOPES: refreshing a token
    granted only a subset (e.g. just drive) with a superset fails with
    invalid_scope. `narrowed` is True when the file still listed a mail-write
    right, so its access token still carries it and must be refreshed now.
    """
    info = json.loads(TOKEN_FILE.read_text(encoding="utf-8"))
    stored = info.get("scopes") or []
    if isinstance(stored, str):
        stored = stored.split()
    kept = [scope for scope in stored if scope not in MAIL_WRITE_SCOPES]
    if stored and not kept:
        raise _MailWriteOnly(
            f"{TOKEN_FILE} holds only the rights to send or draft mail, and this module never hands "
            "those out. Send mail with pa/scripts/mail_gate.py in the pa-framework folder. For "
            "anything else, sign in again with all rights: "
            f"python3 \"{PA_HOME / 'reauth_google.py'}\" (Windows: python)"
        )
    if kept:
        info["scopes"] = kept
    creds = _SharedCredentials.from_authorized_user_info(info)
    creds._cannot_send = _lacks_mail_write(stored)
    return creds, len(kept) != len(stored)


def get_credentials():
    """Return valid Google credentials, auto-refreshing and saving if needed."""
    creds = None
    narrowed = False

    if TOKEN_FILE.exists():
        # Retry the read: a concurrent process may be mid-_save(), and a
        # partial read of the JSON used to fail the whole run.
        for attempt in range(1, 4):
            try:
                creds, narrowed = _load()
                break
            except _MailWriteOnly:
                raise
            except Exception as e:
                print(f"[google_auth] Token load failed (attempt {attempt}/3): {e}", flush=True)
                if attempt < 3:
                    time.sleep(0.5)

    last_error = None
    if creds and creds.refresh_token and (creds.expired or narrowed):
        _TRANSIENT_KEYWORDS = ('ssl', 'eof', 'connection', 'timeout', 'network', 'reset', 'broken pipe')
        for attempt in range(5):
            try:
                creds.refresh(Request())
                _save(creds)
                print(f"[google_auth] Token refreshed. New expiry: {creds.expiry}", flush=True)
                break
            except Exception as e:
                last_error = str(e)
                err_str = last_error.lower()
                is_transient = any(kw in err_str for kw in _TRANSIENT_KEYWORDS)
                if is_transient and attempt < 4:
                    wait = min(30, 2 ** (attempt + 1))
                    print(f"[google_auth] Refresh failed (attempt {attempt + 1}/5, retrying in {wait}s): {e}", flush=True)
                    time.sleep(wait)
                else:
                    print(f"[google_auth] Refresh failed: {e}", flush=True)
                    creds = None
                    break

        # Another process may have refreshed successfully while we were
        # failing — a stale failure here used to raise even though a valid
        # token was on disk.
        if (not creds or not creds.valid) and TOKEN_FILE.exists():
            try:
                reread, _ = _load()
                if reread.valid:
                    creds = reread
                    print("[google_auth] Refresh failed; using concurrently refreshed token file", flush=True)
            except Exception:
                pass

    if not creds or not creds.valid:
        message = "Google token is missing or invalid"
        if last_error:
            message += f" (last refresh error: {last_error})"
        raise RuntimeError(
            f"{message}.\n"
            f"Run to re-authenticate: python3 \"{PA_HOME / 'reauth_google.py'}\" (Windows: python)"
        )

    return creds


def _save(creds):
    # Atomic write: concurrent skill processes read this file constantly, and
    # a non-atomic write let them load a half-written JSON.
    fd, tmp_path = tempfile.mkstemp(dir=str(TOKEN_FILE.parent), prefix=".google-token-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(creds.to_json())
        os.replace(tmp_path, TOKEN_FILE)
    except Exception:
        try:
            os.remove(tmp_path)
        except OSError:
            pass
        raise


def get_gmail_service():
    return build("gmail", "v1", credentials=get_credentials())


def get_drive_service():
    return build("drive", "v3", credentials=get_credentials())


def get_docs_service():
    return build("docs", "v1", credentials=get_credentials())
