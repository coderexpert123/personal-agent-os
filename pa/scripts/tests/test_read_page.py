"""Offline tests for pa/scripts/read_page.py: fake reader, fake resolver, loopback only."""

import contextlib
import http.server
import importlib.util
import io
import os
import socket
import tempfile
import sys
import threading
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = os.environ.get("READ_PAGE_UNDER_TEST") or str(Path(__file__).resolve().parents[1] / "read_page.py")
spec = importlib.util.spec_from_file_location("read_page_under_test", SCRIPT)
rp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rp)

PUBLIC = "http://public.test/page"
LONG = "word " * 200
ADDRESSES = {"public.test": ["93.184.216.34"], "mixed.test": ["93.184.216.34", "10.0.0.1"],
             "cgnat.test": ["100.100.1.1"], "mapped.test": ["::ffff:127.0.0.1"]}
# These resolve to a public address here, so only the address rules can refuse them.
RULE_ONLY = ["localhost", "a.localhost", "printer.local", "x.ts.net",
             "0177.0.0.1", "0x7f.0.0.1", "2130706433", "127.1", "1.2.3.04"]
ADDRESSES.update({name: ["93.184.216.34"] for name in RULE_ONLY})


def fake_resolver(host, *_args, **_kwargs):
    ips = ADDRESSES.get(host, [host])
    return [(None, None, None, "", (ip, 0)) for ip in ips]


def clear_cache():
    if hasattr(rp, "host_refusal"):
        rp.host_refusal.cache_clear()


@unittest.skipIf(sys.platform == "win32", "the fake reader is a /bin/sh script")
class Readers(unittest.TestCase):
    def setUp(self):
        clear_cache()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.bin = self.dir / "lightpanda"
        patcher = mock.patch("socket.getaddrinfo", fake_resolver)
        patcher.start()
        self.addCleanup(patcher.stop)

    def fake(self, out="", code=0, extra=""):
        (self.dir / "out").write_text(out, encoding="utf-8")
        self.bin.write_text(f'#!/bin/sh\necho "$@" > "{self.dir}/args"\n/usr/bin/env > "{self.dir}/env"\n'
                            f'{extra}\n/bin/cat "{self.dir}/out"\nexit {code}\n')
        self.bin.chmod(0o755)

    def run_main(self, url=PUBLIC, chrome=("chrome text " * 100, None), env=None, args=()):
        out, err = io.StringIO(), io.StringIO()
        fake_chrome = mock.Mock(return_value=chrome)
        with mock.patch.dict(os.environ, {"PA_LIGHTPANDA_BIN": str(self.bin), **(env or {})}), \
                mock.patch.object(rp, "LIGHTPANDA_BIN", str(self.bin), create=True), \
                mock.patch.object(rp, "fetch_chrome", fake_chrome), \
                mock.patch("sys.argv", ["read_page.py", url, *args]), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = rp.main() or 0
            except SystemExit as exit_:
                code = exit_.code
        return code, out.getvalue(), err.getvalue(), fake_chrome

    def test_good_first_result_is_used(self):
        self.fake(LONG)
        code, out, err, chrome = self.run_main()
        self.assertEqual((code, out.strip(), err.strip()), (0, LONG.strip(), "read with lightpanda"))
        chrome.assert_not_called()
        args = (self.dir / "args").read_text()
        self.assertIn("--block-private-networks", args)
        self.assertIn("--block-cidrs 100.64.0.0/10", args)

    def test_bad_first_results_fall_back(self):
        cases = {"missing": None, "thin": ("tiny", 0), "nonzero": (LONG, 1),
                 "blocked": ("403 Forbidden " + LONG, 0),
                 "curly": ("This site can\u2019t be reached " + LONG, 0)}
        for name, case in cases.items():
            with self.subTest(name):
                self.bin.unlink(missing_ok=True)
                if case:
                    self.fake(*case)
                code, out, err, chrome = self.run_main()
                self.assertEqual((code, err.strip()), (0, "read with chrome"))
                self.assertTrue(out.startswith("chrome text"))
                chrome.assert_called_once()

    def test_long_page_mentioning_access_denied_is_kept(self):
        self.fake("access denied " + LONG * 3)
        code, _, err, chrome = self.run_main()
        self.assertEqual((code, err.strip()), (0, "read with lightpanda"))
        chrome.assert_not_called()

    def test_max_chars_cuts(self):
        self.fake(LONG)
        self.assertEqual(self.run_main(args=("--max-chars", "10"))[1], LONG[:10] + "\n[cut]\n")

    def test_both_fail(self):
        self.fake("", 1)
        code, out, err, _ = self.run_main(chrome=(None, "HTTP 503"))
        self.assertEqual((code, out), (1, ""))
        self.assertIn("exit code 1", err)
        self.assertIn("HTTP 503", err)
        self.assertIn("use the browser tool (Wingman) for this page", err)

    def test_refused_addresses_run_neither_reader(self):
        urls = ["http://127.0.0.1:9222", "http://[::1]/", "http://0.0.0.0/", "http://100.100.1.1/",
                "http://192.168.1.1/", "http://[fc00::1]/", "http://[fe80::1]/", "http://224.0.0.1/",
                *[f"http://{name}/" for name in RULE_ONLY], "ftp://public.test/", "http://mixed.test/",
                "http://cgnat.test/", "http://mapped.test/", "http://127.0.0.1\\@public.test/",
                "file:///etc/passwd", "data:text/plain,x", "about:blank"]
        for url in urls:
            with self.subTest(url):
                clear_cache()
                self.fake(LONG)
                code, out, err, chrome = self.run_main(url)
                self.assertEqual((code, out), (2, ""))
                self.assertTrue(err.startswith("refused:"), err)
                self.assertFalse((self.dir / "args").exists(), "lightpanda ran")
                chrome.assert_not_called()

    def test_non_utf8_stdout_does_not_traceback(self):
        self.fake("\u0926 " + LONG)
        raw = io.BytesIO()
        out = io.TextIOWrapper(raw, encoding="ascii")
        with mock.patch.dict(os.environ, {"PA_LIGHTPANDA_BIN": str(self.bin)}), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(rp.main([PUBLIC]), 0)
        out.flush()
        self.assertIn("\u0926".encode(), raw.getvalue())

    def test_child_env_keeps_windows_basics_only(self):
        extra = {"SYSTEMROOT": "r", "TEMP": "t", "TMP": "u", "MY_SECRET_TOKEN": "hunter2"}
        with mock.patch.dict(os.environ, extra):
            env = rp.child_env()
        self.assertEqual([env.get(k) for k in ("SYSTEMROOT", "TEMP", "TMP")], ["r", "t", "u"])
        self.assertNotIn("MY_SECRET_TOKEN", env)

    def test_secrets_do_not_reach_the_child(self):
        self.fake(LONG)
        self.run_main(env={"MY_SECRET_TOKEN": "hunter2"})
        env = (self.dir / "env").read_text()
        self.assertNotIn("hunter2", env)
        self.assertIn("LIGHTPANDA_DISABLE_TELEMETRY=true", env)


class Install(unittest.TestCase):
    def install(self, payload, system="darwin", machine="arm64", pinned=None):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        folder = Path(tmp.name)
        target = folder / "lightpanda"
        download = mock.Mock(side_effect=lambda *a, **k: io.BytesIO(payload))
        with mock.patch.dict(os.environ, {"PA_LIGHTPANDA_BIN": str(target)}), \
                mock.patch("urllib.request.urlopen", download), mock.patch("sys.platform", system), \
                mock.patch("platform.machine", return_value=machine), \
                mock.patch.object(rp, "ASSET_SHA256", pinned or rp.__dict__.get("ASSET_SHA256"), create=True), \
                mock.patch("sys.argv", ["read_page.py", "--install"]), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            try:
                code = rp.main() or 0
            except SystemExit as exit_:
                code = exit_.code
        return code, sorted(p.name for p in folder.iterdir()), download

    def test_digest_mismatch_installs_nothing(self):
        code, files, download = self.install(b"tampered")
        self.assertEqual((code, files), (1, []))
        self.assertEqual([c.args[0] for c in download.call_args_list],
                         ["https://github.com/lightpanda-io/browser/releases/download/1.0.11/lightpanda-aarch64-macos"])

    def test_matching_digest_installs_executable(self):
        import hashlib
        modes = []
        real = os.replace

        def replace(source, target):
            modes.append(os.stat(source).st_mode & 0o777)
            real(source, target)

        with mock.patch("os.replace", replace):
            code, files, _ = self.install(b"binary", pinned=hashlib.sha256(b"binary").hexdigest())
        self.assertEqual((code, files), (0, ["lightpanda"]))
        if os.name != "nt":
            self.assertEqual(modes, [0o755])

    def test_other_platforms_download_nothing(self):
        for system, machine in (("linux", "arm64"), ("darwin", "x86_64")):
            with self.subTest(system=system, machine=machine):
                code, files, download = self.install(b"x", system, machine)
                self.assertEqual((code, files), (0, []))
                download.assert_not_called()


def serve(case, routes):
    """A loopback web server; returns (port, paths it was asked for)."""
    hits = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            hits.append(self.path)
            status, headers, body = routes.get(self.path, (404, {}, ""))
            self.send_response(status)
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body.encode())

        def log_message(self, *_args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    case.addCleanup(server.server_close)
    case.addCleanup(server.shutdown)
    return server.server_port, hits


PUBLIC_IP = "93.184.216.34"
SECRET = (200, {"Content-Type": "text/plain"}, "internal secret " * 100)
WORDS = (200, {"Content-Type": "text/plain"}, "public words " * 80)


class Loopback(unittest.TestCase):
    """site.test is "public" and its address leads to the test server; private.test is not."""

    def setUp(self):
        clear_cache()
        self.addCleanup(clear_cache)
        self.lookups = {"site.test": [PUBLIC_IP], "private.test": ["127.0.0.1"]}
        self.dialled = []
        real_lookup, real_connect = socket.getaddrinfo, getattr(rp, "connect_ip", None)

        def lookup(host, *args, **kwargs):
            answers = self.lookups.get(host)
            if answers is None:
                return real_lookup(host, *args, **kwargs)
            ip = answers.pop(0) if len(answers) > 1 else answers[0]
            return [(None, None, None, "", (ip, 0))]

        def connect(ip, port):
            self.dialled.append(ip)
            return real_connect("127.0.0.1" if ip == PUBLIC_IP else ip, port)

        for patcher in (mock.patch("socket.getaddrinfo", lookup),
                        mock.patch.object(rp, "connect_ip", connect, create=True)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def rebind(self):
        """First answer public (the early check), every later one private."""
        self.lookups["rebind.test"] = [PUBLIC_IP, "127.0.0.1"]


class ProxyServer(Loopback):
    """Raw requests to the proxy; no browser needed."""

    def ask(self, request, follow=b""):
        with rp.checking_proxy() as address:
            host, port = address[len("http://"):].split(":")
            self.assertEqual(host, "127.0.0.1")
            with socket.socket() as sock:
                sock.settimeout(5)
                sock.connect((host, int(port)))
                sock.sendall(request.encode())
                reply = sock.recv(65536)
                if follow and b" 200 " in reply:
                    sock.sendall(follow)
                    reply = b""
                for chunk in iter(lambda: sock.recv(65536), b""):
                    reply += chunk
        return reply.decode()

    def test_http_reaches_only_the_checked_address(self):
        port, hits = serve(self, {"/page?q=1": WORDS})
        reply = self.ask(f"GET http://site.test:{port}/page?q=1 HTTP/1.1\r\nHost: site.test\r\n\r\n")
        self.assertIn("public words", reply)
        self.assertEqual((hits, self.dialled), (["/page?q=1"], [PUBLIC_IP]))

    def test_connect_tunnels_to_the_checked_address(self):
        port, hits = serve(self, {"/page": WORDS})
        reply = self.ask(f"CONNECT site.test:{port} HTTP/1.1\r\n\r\n", b"GET /page HTTP/1.0\r\n\r\n")
        self.assertIn("public words", reply)
        self.assertEqual((hits, self.dialled), (["/page"], [PUBLIC_IP]))

    def test_dials_the_address_it_checked(self):
        port, _ = serve(self, {"/page": WORDS})
        self.rebind()
        self.ask(f"GET http://rebind.test:{port}/page HTTP/1.1\r\n\r\n")
        self.assertEqual(self.dialled, [PUBLIC_IP])

    def test_refused_targets_are_never_dialled(self):
        port, hits = serve(self, {"/secret": SECRET})
        self.rebind()
        self.assertIsNone(rp.url_refusal(f"http://rebind.test:{port}/secret"))
        for host in ("rebind.test", "private.test", "127.0.0.1", "[::1]", "localhost", "0177.0.0.1"):
            for request in (f"GET http://{host}:{port}/secret HTTP/1.1", f"CONNECT {host}:{port} HTTP/1.1"):
                with self.subTest(request):
                    self.assertTrue(self.ask(request + "\r\n\r\n").startswith("HTTP/1.1 403"))
        self.assertEqual((hits, self.dialled), ([], []))


def chrome_available():
    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            try:
                p.chromium.launch(channel="chrome", headless=True).close()
            except Exception:
                p.chromium.launch(headless=True).close()
        return True
    except Exception:
        return False


@unittest.skipUnless(chrome_available(), "needs Python Playwright and a Chrome or Chromium")
class RealChrome(Loopback):
    """Real Chrome, through the real proxy. Chrome alone cannot resolve .test names."""

    def site(self, routes):
        port, hits = serve(self, routes)
        return f"http://site.test:{port}", hits

    def test_page_is_read_through_the_proxy(self):
        base, hits = self.site({"/page": WORDS})
        text, reason = rp.fetch_chrome(base + "/page")
        self.assertIsNone(reason)
        self.assertIn("public words", text)
        self.assertIn("/page", hits)
        self.assertIn(PUBLIC_IP, self.dialled)

    def test_http_error_is_not_a_read(self):
        base, _ = self.site({"/gone": (404, {"Content-Type": "text/plain"}, "missing page " * 80)})
        self.assertEqual(rp.fetch_chrome(base + "/gone"), (None, "HTTP 404"))

    def test_redirect_never_reaches_the_private_target(self):
        port, secret_hits = serve(self, {"/secret": SECRET})
        base, hits = self.site({"/start": (302, {"Location": f"http://private.test:{port}/secret"}, "")})
        self.assertEqual(rp.fetch_chrome(base + "/start"), (None, "redirected to a refused address"))
        self.assertEqual((hits[0], secret_hits), ("/start", []))

    def test_redirect_to_loopback_never_reaches_it(self):
        port, secret_hits = serve(self, {"/secret": SECRET})
        base, _ = self.site({"/start": (302, {"Location": f"http://127.0.0.1:{port}/secret"}, "")})
        self.assertIsNone(rp.fetch_chrome(base + "/start")[0])
        self.assertEqual(secret_hits, [])

    def test_rebinding_never_reaches_the_server(self):
        port, hits = serve(self, {"/secret": SECRET})
        self.rebind()
        text, reason = rp.fetch_chrome(f"http://rebind.test:{port}/secret")
        self.assertIsNone(text)
        self.assertIn("ERR_HTTP_RESPONSE_CODE_FAILURE", reason)  # the proxy's 403
        self.assertEqual(hits, [])

    def test_refused_subresource_is_never_requested(self):
        port, secret_hits = serve(self, {"/secret": SECRET})
        page = "<p>" + "public words " * 80 + f"</p><iframe src=http://private.test:{port}/secret></iframe>"
        base, _ = self.site({"/page": (200, {"Content-Type": "text/html"}, page)})
        text, reason = rp.fetch_chrome(base + "/page")
        self.assertIsNone(reason)
        self.assertIn("public words", text)
        self.assertEqual(secret_hits, [])

    def test_driver_and_chrome_get_no_secrets_and_chrome_is_fenced(self):
        import asyncio
        from playwright.sync_api import BrowserType
        real_launch, real_spawn = BrowserType.launch, asyncio.create_subprocess_exec
        launches, drivers = [], []

        def launch(browser_type, *args, **kwargs):
            launches.append(kwargs)
            return real_launch(browser_type, *args, **kwargs)

        def spawn(*args, **kwargs):
            drivers.append(kwargs.get("env"))
            return real_spawn(*args, **kwargs)

        base, _ = self.site({"/page": WORDS})
        with mock.patch.dict(os.environ, {"MY_SECRET_TOKEN": "hunter2"}):
            before = dict(os.environ)
            with mock.patch.object(BrowserType, "launch", launch), \
                    mock.patch("asyncio.create_subprocess_exec", spawn):
                self.assertIsNone(rp.fetch_chrome(base + "/page")[1])
            self.assertEqual(dict(os.environ), before, "environment not restored")
        self.assertTrue(launches and drivers)
        for env in drivers + [kwargs.get("env") for kwargs in launches]:
            self.assertIsNotNone(env, "a child inherited the whole environment")
            self.assertNotIn("MY_SECRET_TOKEN", env)
        for kwargs in launches:
            self.assertTrue(kwargs["proxy"]["server"].startswith("http://127.0.0.1:"))
            self.assertIn("--proxy-bypass-list=<-loopback>", kwargs["args"])
            self.assertIn("--force-webrtc-ip-handling-policy=disable_non_proxied_udp", kwargs["args"])


if __name__ == "__main__":
    unittest.main()
