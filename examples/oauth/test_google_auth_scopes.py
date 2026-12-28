"""E2E: get_credentials() must load the token with its OWN granted scopes,
minus the rights to send or draft mail (those belong to pa/scripts/mail_gate.py).

Red-first test for the ALL_SCOPES override defect: passing ALL_SCOPES to
from_authorized_user_file replaces the scopes the token was actually
granted, so refreshing a Drive-only token sends a scope superset and
Google answers invalid_scope.

Only synthetic tokens in a temp PA_HOME are used here — never a real
token file.
"""

import datetime
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path

import google_auth_httplib2
import httplib2
from google.oauth2 import credentials as gcredentials
from googleapiclient.discovery import build
from googleapiclient.errors import HttpError

DRIVE_SCOPE = "https://www.googleapis.com/auth/drive"
EXPIRED = "2000-01-01T00:00:00Z"
GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me"

_GOOGLE_AUTH = Path(__file__).resolve().parent / "google_auth.py"


def _token_json(scopes, token="x", expiry=EXPIRED):
    info = {
        "token": token,
        "refresh_token": "r",
        "token_uri": "https://oauth2.googleapis.com/token",
        "client_id": "c",
        "client_secret": "s",
        "expiry": expiry,
    }
    if scopes is not None:
        info["scopes"] = list(scopes)
    return info


class GoogleAuthScopesTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="gscope-test-")
        self.addCleanup(self._tmp.cleanup)
        self.pa_home = Path(self._tmp.name)
        # Restore the caller's PA_HOME, not just pop it: this machine runs
        # with PA_HOME set, and a same-process combined run must not lose it
        # for suites that follow this one.
        self._orig_pa_home = os.environ.get("PA_HOME")
        os.environ["PA_HOME"] = str(self.pa_home)

        def _restore_pa_home():
            if self._orig_pa_home is None:
                os.environ.pop("PA_HOME", None)
            else:
                os.environ["PA_HOME"] = self._orig_pa_home

        self.addCleanup(_restore_pa_home)

        # Fresh import AFTER PA_HOME is set: PA_HOME and TOKEN_FILE are read
        # at module import time.
        spec = importlib.util.spec_from_file_location(
            "google_auth_under_test", _GOOGLE_AUTH
        )
        self.ga = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.ga)

        self.refresh_calls = []
        self.refresh_side_effect = None  # per-test hook, runs before success

        self._orig_refresh = gcredentials.Credentials.refresh

        def fake_refresh(creds_self, request=None):
            self.refresh_calls.append(list(creds_self.scopes or []))
            if self.refresh_side_effect is not None:
                self.refresh_side_effect(creds_self)
            # Never hit the network: hand back a valid token. Naive UTC
            # matches google-auth's internal datetime convention.
            creds_self.token = "fresh-token"
            creds_self.expiry = datetime.datetime.utcnow() + datetime.timedelta(
                hours=1
            )

        gcredentials.Credentials.refresh = fake_refresh
        self.addCleanup(
            setattr, gcredentials.Credentials, "refresh", self._orig_refresh
        )

    def _write_token(self, scopes, **kw):
        self.ga.TOKEN_FILE.write_text(
            json.dumps(_token_json(scopes, **kw)), encoding="utf-8"
        )

    def test_refresh_uses_token_file_scopes_not_all_scopes(self):
        self._write_token([DRIVE_SCOPE])
        creds = self.ga.get_credentials()
        self.assertEqual(self.refresh_calls, [[DRIVE_SCOPE]])
        self.assertEqual(creds.scopes, [DRIVE_SCOPE])

    def _without_mail_write(self):
        return [
            s for s in self.ga.ALL_SCOPES
            if not s.endswith(("/gmail.send", "/gmail.compose"))
        ]

    def _saved_scopes(self):
        return json.loads(self.ga.TOKEN_FILE.read_text(encoding="utf-8"))["scopes"]

    def test_expired_full_token_is_refreshed_without_mail_write(self):
        self._write_token(self.ga.ALL_SCOPES)
        self.ga.get_credentials()
        self.assertEqual(self.refresh_calls, [self._without_mail_write()])
        self.assertEqual(self._saved_scopes(), self._without_mail_write())

    def test_valid_full_token_is_replaced_at_once(self):
        # What a fresh sign-in leaves behind: valid for an hour, with send rights.
        self._write_token(self.ga.ALL_SCOPES, token="wide", expiry="2999-01-01T00:00:00Z")
        creds = self.ga.get_credentials()
        self.assertEqual(creds.token, "fresh-token")
        self.assertEqual(self._saved_scopes(), self._without_mail_write())
        self.ga.get_credentials()
        self.assertEqual(len(self.refresh_calls), 1)

    def test_failed_narrowing_keeps_reading_and_still_refuses_to_send(self):
        self._write_token(self.ga.ALL_SCOPES, token="wide", expiry="2999-01-01T00:00:00Z")

        def fail(creds_self):
            raise ValueError("invalid_client")

        self.refresh_side_effect = fail
        creds = self.ga.get_credentials()
        self.assertEqual(creds.token, "wide")
        with self.assertRaisesRegex(RuntimeError, "mail_gate.py"):
            creds.before_request(None, "POST", GMAIL + "/messages/send", {})

    def test_only_mail_writes_are_refused(self):
        self._write_token([DRIVE_SCOPE], token="t", expiry="2999-01-01T00:00:00Z")
        creds = self.ga.get_credentials()
        for method, url in (
            ("POST", GMAIL + "/messages/send?alt=json"),
            ("POST", GMAIL.replace("/gmail/", "/upload/gmail/") + "/messages/send"),
            ("POST", GMAIL + "/drafts"),
            ("PUT", GMAIL + "/drafts/r1"),
        ):
            with self.subTest(refused=url), self.assertRaisesRegex(RuntimeError, "mail_gate.py"):
                creds.before_request(None, method, url, {})
        for method, url in (
            ("GET", GMAIL + "/messages?q=in:sent"),
            ("GET", GMAIL + "/drafts"),
            ("POST", "https://www.googleapis.com/drive/v3/files?alt=json"),
        ):
            with self.subTest(allowed=url):
                headers = {}
                creds.before_request(None, method, url, headers)
                self.assertEqual(headers["authorization"], "Bearer t")

    def _batch(self, creds):
        """Read one mail through a real Gmail batch request; returns the addresses it posted to."""
        posted = []

        class Wire:
            def request(self, uri, method="GET", body=None, headers=None, **kwargs):
                posted.append(uri)
                return httplib2.Response({"status": "503"}), b""

        http = google_auth_httplib2.AuthorizedHttp(creds, http=Wire())
        gmail = build("gmail", "v1", http=http, static_discovery=True)
        batch = gmail.new_batch_http_request()
        batch.add(gmail.users().messages().get(userId="me", id="m1"))
        try:
            batch.execute(http=http)
        except HttpError:  # the 503 above: it got as far as the wire
            pass
        return posted

    def test_batch_waits_for_a_token_that_cannot_send(self):
        # A batch hides the addresses inside it, so only the token can stop a send in there.
        self._write_token(self.ga.ALL_SCOPES, token="wide", expiry="2999-01-01T00:00:00Z")

        def fail(creds_self):
            raise ValueError("invalid_client")

        self.refresh_side_effect = fail
        wide = self.ga.get_credentials()
        self.assertEqual(wide.token, "wide")
        with self.assertRaisesRegex(RuntimeError, "batch.*mail_gate.py"):
            self._batch(wide)
        for path in ("/batch", "/batch/gmail/v1", "/batch?x=1"):
            with self.subTest(refused=path), self.assertRaisesRegex(RuntimeError, "batch"):
                wide.before_request(None, "POST", "https://www.googleapis.com" + path, {})
        wide.before_request(None, "POST", "https://www.googleapis.com/batch/drive/v3", {})

        self.refresh_side_effect = None
        narrow = self.ga.get_credentials()
        self.assertEqual(self._batch(narrow), ["https://gmail.googleapis.com/batch"])
        self.assertEqual(len(self._batch(self.ga.get_credentials())), 1)

    def test_batch_is_refused_when_the_file_names_no_rights(self):
        # Without a list Google answers a refresh with everything that was ever granted.
        self._write_token(None, token="t", expiry="2999-01-01T00:00:00Z")
        with self.assertRaisesRegex(RuntimeError, "batch"):
            self._batch(self.ga.get_credentials())

    def test_token_with_only_mail_write_is_refused_plainly(self):
        self._write_token([s for s in self.ga.ALL_SCOPES if s.endswith(("/gmail.send", "/gmail.compose"))])
        with self.assertRaisesRegex(RuntimeError, "only the rights to send or draft mail.*mail_gate.py"):
            self.ga.get_credentials()
        self.assertEqual(self.refresh_calls, [])

    def test_reread_fallback_uses_token_file_scopes(self):
        # Concurrent-refresh fallback: our refresh fails (non-transient)
        # right after another "process" saved a valid drive-only token; the
        # re-read must adopt the file's own scopes, not ALL_SCOPES.
        self._write_token([DRIVE_SCOPE])

        def concurrent_refresh_then_fail(creds_self):
            self._write_token(
                [DRIVE_SCOPE],
                token="concurrent-token",
                expiry="2999-01-01T00:00:00Z",
            )
            raise ValueError("invalid_grant")

        self.refresh_side_effect = concurrent_refresh_then_fail
        creds = self.ga.get_credentials()
        self.assertEqual(creds.scopes, [DRIVE_SCOPE])
        self.assertEqual(creds.token, "concurrent-token")


if __name__ == "__main__":
    unittest.main()
