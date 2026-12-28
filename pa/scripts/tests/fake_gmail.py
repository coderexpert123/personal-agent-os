"""A local HTTP server that stands in for Google in the mail gate tests.

Not named test_*, so it is not collected.
"""

from __future__ import annotations

import base64
import email
import email.policy
import json
import os
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PREFIX = "/gmail/v1/users/me"


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _reply(self, status, body):
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _error(self, status, message):
        self._reply(status, {"error": {"code": status, "message": message}})

    def do_GET(self):
        fake = self.server.fake
        path = urllib.parse.urlsplit(self.path).path
        if path == PREFIX + "/profile":
            return self._reply(200, {"emailAddress": fake.own})
        if path.startswith(PREFIX + "/messages/"):
            found = fake._message(path.rsplit("/", 1)[1])
            if found:
                return self._reply(200, found)
        self._error(404, "Not Found")

    def do_POST(self):
        fake = self.server.fake
        path = urllib.parse.urlsplit(self.path).path
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if path == "/token":
            return self._token(dict(urllib.parse.parse_qsl(body.decode("ascii"))))
        if path != PREFIX + "/messages/send":
            return self._error(404, "Not Found")
        with fake._lock:
            fake.posts += 1
            step = fake.next.pop(0) if fake.next else None
        if isinstance(step, int):
            return self._error(step, "refused by the fake")
        payload = json.loads(body)
        raw = base64.urlsafe_b64decode(payload["raw"])
        with fake._lock:
            number = len(fake.sent) + 1
            item = {
                "id": "m%d" % number,
                "threadId": fake.sent_thread or payload.get("threadId") or "t%d" % number,
                "raw": raw,
                "message": email.message_from_bytes(raw, policy=email.policy.default),
            }
            fake.sent.append(item)
        if step == "drop":
            self.close_connection = True
            return None
        self._reply(200, {"id": item["id"], "threadId": item["threadId"]})

    def _token(self, form):
        fake = self.server.fake
        with fake._lock:
            fake.token_forms.append(form)
            refuse = bool(fake.next) and fake.next[0] == "refuse-token"
            if refuse:
                fake.next.pop(0)
        if refuse:
            return self._reply(400, {"error": "invalid_grant",
                                     "error_description": "Token has been expired or revoked."})
        self._reply(200, {"access_token": "a-token", "expires_in": 3600, "scope": form.get("scope", "")})


class FakeGmail:
    def __init__(self, own="owner@example.com"):
        self.own = own
        self.sent = []
        self.posts = 0
        self.token_forms = []
        self.parents = {}
        self.next = []
        self.sent_copy_to = None
        self.sent_thread = None  # where Google files the next mails, whatever was asked
        self._lock = threading.Lock()
        self._server = None

    def __enter__(self):
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self._server.daemon_threads = True
        self._server.fake = self
        self.url = "http://127.0.0.1:%d" % self._server.server_address[1]
        self.api = self.url + PREFIX
        threading.Thread(target=self._server.serve_forever, args=(0.05,), daemon=True).start()
        return self

    def __exit__(self, *exc):
        self._server.shutdown()
        self._server.server_close()

    def write_token(self, pa_home):
        with open(os.path.join(str(pa_home), "google-token.json"), "w", encoding="utf-8") as handle:
            json.dump({
                "token": "old-token",
                "refresh_token": "r-secret",
                "client_id": "c-id",
                "client_secret": "c-secret",
                "token_uri": self.url + "/token",
            }, handle)

    def _message(self, message_id):
        headers = None
        if message_id in self.parents:
            parent = self.parents[message_id]
            headers, thread_id = list(parent["headers"].items()), parent["threadId"]
        for item in self.sent:
            if item["id"] == message_id:
                message, thread_id = item["message"], item["threadId"]
                headers = []
                for name in ("To", "Cc", "Bcc"):
                    value = str(message[name]) if message[name] else None
                    if name == "To" and self.sent_copy_to is not None:
                        value = self.sent_copy_to
                    if value:
                        headers.append((name, value))
        if headers is None:
            return None
        return {"id": message_id, "threadId": thread_id,
                "payload": {"headers": [{"name": n, "value": v} for n, v in headers]}}
