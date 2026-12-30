#!/usr/bin/env python3
"""Read a public web page: Lightpanda first, a fresh headless Chrome as backup.

    python3 pa/scripts/read_page.py <url> [--max-chars N]
    python3 pa/scripts/read_page.py --install

Exit 0 text on stdout, 1 both readers failed, 2 address refused.
"""

import argparse
import contextlib
import functools
import hashlib
import ipaddress
import os
import platform
import re
import select
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import urllib.request
from urllib.parse import urlsplit

DEFAULT_BIN = "~/.pa/tools/lightpanda/lightpanda"
ASSET_URL = "https://github.com/lightpanda-io/browser/releases/download/1.0.11/lightpanda-aarch64-macos"
ASSET_SHA256 = "0abcfce928daa82d7ff7235351abc5b3f4fe906f5ce7a87d3765cced1e01ca53"
BLOCK_MARKERS = ("403 forbidden", "access denied", "rush hour", "prove your humanity",
                 "just a moment", "enable javascript", "can't be reached", "can\u2019t be reached")


def lightpanda_bin():
    return os.environ.get("PA_LIGHTPANDA_BIN") or os.path.expanduser(DEFAULT_BIN)


def child_env():
    """The only variables a reader process sees, so no secrets are inherited."""
    names = ("HOME", "PATH", "LANG", "SYSTEMROOT", "TEMP", "TMP")
    return {k: os.environ[k] for k in names if os.environ.get(k)}


def resolve_public(host):
    """(addresses, None) when every address of host is public, else ([], why). Resolves afresh."""
    name = host.lower().rstrip(".")
    if name == "localhost" or name.endswith((".localhost", ".local", ".ts.net")):
        return [], f"local host name {host}"
    # Browsers read a host ending in a number as IPv4, octal and hex included.
    if re.fullmatch(r"[0-9]+|0x[0-9a-f]*", name.rsplit(".", 1)[-1]) and ":" not in name:
        try:
            ipaddress.IPv4Address(name)
        except ValueError:
            return [], f"ambiguous numeric address {host}"
    addresses = []
    try:
        infos = socket.getaddrinfo(name, None)
        for info in infos:
            ip = ipaddress.ip_address(info[4][0].split("%")[0])
            ip = getattr(ip, "ipv4_mapped", None) or ip
            if not ip.is_global or ip.is_multicast:
                return [], f"{host} is not a public address ({ip})"
            addresses.append(str(ip))
    except (OSError, UnicodeError, ValueError):
        return [], f"cannot resolve {host}"
    return (addresses, None) if addresses else ([], f"cannot resolve {host}")


@functools.lru_cache(maxsize=None)
def host_refusal(host):
    """None when every address of host is public, else why it is refused."""
    return resolve_public(host)[1]


def url_refusal(url):
    # Browsers read "\" as "/", so Python would see a different host than they do.
    if "\\" in url or any(c <= " " for c in url):
        return "malformed address"
    try:
        parts = urlsplit(url)
        host = parts.hostname
    except ValueError:
        return "malformed address"
    if parts.scheme not in ("http", "https") or not host:
        return "only http and https addresses are read"
    return host_refusal(host)


def judge(text):
    """Why this page text is not a usable read, or None."""
    body = text.strip()
    if len(body) < 500:
        return f"result too short ({len(body)} chars)"
    if len(body) < 2000:
        for marker in BLOCK_MARKERS:
            if marker in body.lower():
                return f"block page ({marker})"
    return None


def fetch_lightpanda(url):
    """(text, None) or (None, reason)."""
    binary = lightpanda_bin()
    if not os.path.isfile(binary):
        return None, "binary missing"
    command = [binary, "fetch", "--dump", "markdown", "--wait-until", "networkidle", "--wait-ms", "12000",
               "--block-private-networks", "--block-cidrs", "100.64.0.0/10", url]
    try:
        result = subprocess.run(command, capture_output=True, encoding="utf-8", errors="replace", timeout=45,
                                env={**child_env(), "LIGHTPANDA_DISABLE_TELEMETRY": "true"})
    except subprocess.TimeoutExpired:
        return None, "timeout"
    except OSError as error:
        return None, f"cannot run: {error}"
    if result.returncode != 0:
        return None, f"exit code {result.returncode}"
    reason = judge(result.stdout)
    return (None, reason) if reason else (result.stdout, None)


def request_ok(url):
    return url.startswith(("data:", "blob:")) or url_refusal(url) is None


def connect_ip(ip, port):
    """A socket to exactly this address; no name is looked up again."""
    sock = socket.socket(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.settimeout(15)
        sock.connect((ip, port))
    except OSError:
        sock.close()
        raise
    return sock


def relay(client, upstream, both_ways):
    other = {upstream: client, client: upstream}
    watched = [upstream, client] if both_ways else [upstream]
    while True:
        ready = select.select(watched, [], [], 30)[0]
        if not ready:
            return
        for source in ready:
            data = source.recv(65536)
            if not data:
                return
            other[source].sendall(data)


class ProxyHandler(socketserver.StreamRequestHandler):
    """Chrome's only way out: each host is resolved, checked and dialled here."""
    rbufsize = 0
    timeout = 30

    def reply(self, status):
        self.wfile.write(f"HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())

    def handle(self):
        with contextlib.suppress(OSError, ValueError):
            self.forward()

    def forward(self):
        words = self.rfile.readline(65537).decode("latin-1").split()
        headers = []
        for line in iter(lambda: self.rfile.readline(65537), b""):
            if line in (b"\r\n", b"\n"):
                break
            headers.append(line.decode("latin-1").rstrip("\r\n"))
        if len(words) != 3:
            return
        method, target, _ = words
        tunnel = method == "CONNECT"
        parts = urlsplit("//" + target if tunnel else target)
        host, port = parts.hostname, parts.port or (443 if tunnel else 80)
        if not host or not (tunnel or parts.scheme == "http"):
            return self.reply("403 Forbidden")
        addresses, refusal = resolve_public(host)
        if refusal:
            return self.reply("403 Forbidden")
        for ip in addresses:
            try:
                upstream = connect_ip(ip, port)
                break
            except OSError:
                pass
        else:
            return self.reply("502 Bad Gateway")
        with upstream:
            if tunnel:
                self.wfile.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
                return relay(self.connection, upstream, True)
            # One request per connection, so a later one cannot ride to this address.
            dropped = ("connection", "proxy-connection", "keep-alive", "proxy-authorization")
            kept = [h for h in headers if h.split(":")[0].strip().lower() not in dropped]
            path = (parts.path or "/") + ("?" + parts.query if parts.query else "")
            head = [f"{method} {path} HTTP/1.1", *kept, "Connection: close", "", ""]
            upstream.sendall("\r\n".join(head).encode("latin-1"))
            length = next((int(h.split(":", 1)[1]) for h in kept if h.lower().startswith("content-length:")), 0)
            while length > 0:
                data = self.rfile.read(min(length, 65536))
                if not data:
                    return
                upstream.sendall(data)
                length -= len(data)
            relay(self.connection, upstream, False)


class Proxy(socketserver.ThreadingTCPServer):
    daemon_threads = True
    block_on_close = False


@contextlib.contextmanager
def checking_proxy():
    """Address of a loopback proxy that only reaches public hosts."""
    server = Proxy(("127.0.0.1", 0), ProxyHandler)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()


@contextlib.contextmanager
def minimal_environ():
    """The Playwright driver inherits os.environ, so narrow it while that starts."""
    saved, kept = dict(os.environ), child_env()
    os.environ.clear()
    os.environ.update(kept)
    try:
        yield
    finally:
        os.environ.clear()
        os.environ.update(saved)


def fetch_chrome(url):
    """(text, None) or (None, reason). Fresh profile, never the signed-in browser."""
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        return None, "playwright not available"
    bad_hops = []

    # Routing never sees a redirected request, so those are checked as they are
    # sent and a refused one discards the whole read.
    def watch(request):
        if request.redirected_from and not request_ok(request.url):
            bad_hops.append(request.url)

    try:
        with checking_proxy() as proxy, contextlib.ExitStack() as cleanup:
            manager = sync_playwright()
            with minimal_environ():
                p = manager.start()
            cleanup.callback(p.stop)
            # Loopback must go through the proxy too, and WebRTC must not bypass it.
            options = {"headless": True, "env": child_env(), "proxy": {"server": proxy},
                       "args": ["--proxy-bypass-list=<-loopback>",
                                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]}
            try:
                browser = p.chromium.launch(channel="chrome", **options)
            except Exception:
                browser = p.chromium.launch(**options)
            try:
                context = browser.new_context(service_workers="block")
                context.route("**/*", lambda r: r.continue_() if request_ok(r.request.url) else r.abort())
                context.route_web_socket("**/*", lambda ws: ws.close())
                context.on("request", watch)
                page = context.new_page()
                response = page.goto(url, wait_until="load", timeout=30000)
                page.wait_for_timeout(3000)
                status = response.status if response else 0
                text = page.inner_text("body")
            finally:
                browser.close()
    except Exception as error:
        if bad_hops:
            return None, "redirected to a refused address"
        return None, (str(error).strip().splitlines() or [type(error).__name__])[0]
    if bad_hops:
        return None, "redirected to a refused address"
    if status >= 400:
        return None, f"HTTP {status}"
    reason = judge(text)
    return (None, reason) if reason else (text, None)


def install_lightpanda():
    if sys.platform != "darwin" or platform.machine() != "arm64":
        print("Lightpanda is installed only on macOS arm64; the reader uses Chrome here.", file=sys.stderr)
        return 0
    target = lightpanda_bin()
    partial = None
    try:
        os.makedirs(os.path.dirname(target) or ".", exist_ok=True)
        digest = hashlib.sha256()
        with urllib.request.urlopen(ASSET_URL, timeout=120) as response, \
                tempfile.NamedTemporaryFile(dir=os.path.dirname(target) or ".", delete=False) as out:
            partial = out.name
            for chunk in iter(lambda: response.read(1 << 20), b""):
                digest.update(chunk)
                out.write(chunk)
        if digest.hexdigest() != ASSET_SHA256:
            print(f"Digest mismatch, nothing installed: got {digest.hexdigest()}", file=sys.stderr)
            return 1
        os.chmod(partial, 0o755)
        os.replace(partial, target)
    except OSError as error:
        print(f"Install failed: {error}", file=sys.stderr)
        return 1
    finally:
        if partial and os.path.exists(partial):
            os.unlink(partial)
    print(f"Lightpanda installed at {target} (digest verified)")
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description="Read a public web page")
    parser.add_argument("url", nargs="?")
    parser.add_argument("--max-chars", type=int, default=60000)
    parser.add_argument("--install", action="store_true", help="install the pinned Lightpanda binary")
    args = parser.parse_args(argv)
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    if args.install:
        return install_lightpanda()
    if not args.url:
        parser.error("a url is required")
    refusal = url_refusal(args.url)
    if refusal:
        print(f"refused: {refusal}", file=sys.stderr)
        return 2
    reasons = []
    for name, reader in (("lightpanda", fetch_lightpanda), ("chrome", fetch_chrome)):
        text, reason = reader(args.url)
        if text is not None:
            if len(text) > args.max_chars:
                text = text[:max(args.max_chars, 0)] + "\n[cut]"
            sys.stdout.write(text if text.endswith("\n") else text + "\n")
            print(f"read with {name}", file=sys.stderr)
            return 0
        reasons.append(f"{name}: {reason}")
    print("both readers failed (" + "; ".join(reasons) + ")", file=sys.stderr)
    print("use the browser tool (Wingman) for this page", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
