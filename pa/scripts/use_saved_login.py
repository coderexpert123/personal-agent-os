#!/usr/bin/env python3
"""Run a command with a saved login, without the value ever being shown.

    use_saved_login.py --service X [--what password|username|<field>] (--env NAME | --stdin) -- command args...

The command gets the value in the environment variable NAME, or once on its
stdin followed by a newline. Its output is passed through with the value
(plain, JSON-escaped, URL-quoted) turned into asterisks. Exit code: the
command's own; 1 nothing saved under that name, 2 usage, 127 not started.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import threading
from pathlib import Path
from urllib.parse import quote, quote_plus

sys.path.insert(0, str(Path(__file__).resolve().parent))
import credential_vault  # noqa: E402


def value_forms(value: str) -> list[bytes]:
    """The ways the value may appear in output, longest first."""
    texts = [value]
    texts += [json.dumps(value, ensure_ascii=flag)[1:-1] for flag in (True, False)]
    # Python's way, the browser's (encodeURIComponent) and a sent form's.
    texts += [quote(value, safe=safe, errors="surrogatepass") for safe in ("", "!'()*")]
    texts.append(quote_plus(value, errors="surrogatepass"))
    return sorted({t.encode("utf-8", "surrogatepass") for t in texts if t}, key=len, reverse=True)


def mask(buffer: bytes, forms: list[bytes]) -> tuple[bytes, bytes]:
    """(what can be written now, what may be the start of a value)."""
    for form in forms:
        buffer = buffer.replace(form, b"*" * len(form))
    keep = 0
    for form in forms:
        for n in range(min(len(form) - 1, len(buffer)), keep, -1):
            if buffer.endswith(form[:n]):
                keep = n
                break
    return buffer[: len(buffer) - keep], buffer[len(buffer) - keep :]


def _pump(source, target, forms: list[bytes]) -> None:
    held = b""
    broken = False
    while True:
        chunk = os.read(source.fileno(), 65536)
        if chunk:
            out, held = mask(held + chunk, forms)
        else:
            out, held = held, b""
        if out and not broken:
            try:
                target.write(out)
                target.flush()
            except OSError:
                broken = True  # keep draining, so the command is not blocked
        if not chunk:
            return


def _fail(code: int, message: str) -> int:
    print(f"use_saved_login: {message}", file=sys.stderr)
    return code


def main(argv: list[str] | None = None) -> int:
    credential_vault._refuse_member()
    argv = list(sys.argv[1:] if argv is None else argv)
    usage = "use_saved_login.py --service X [--what F] (--env NAME | --stdin) -- command args..."
    if "--" not in argv:
        return _fail(2, f"usage: {usage}")
    split = argv.index("--")
    ap = argparse.ArgumentParser(usage=usage, allow_abbrev=False)
    ap.add_argument("--service", required=True)
    ap.add_argument("--what", default="password")
    how = ap.add_mutually_exclusive_group(required=True)
    how.add_argument("--env")
    how.add_argument("--stdin", action="store_true")
    args = ap.parse_args(argv[:split])
    command = argv[split + 1 :]
    if not command or (args.env is not None and (not args.env or "=" in args.env)):
        return _fail(2, f"usage: {usage}")

    try:
        entry = credential_vault._load_store().get(args.service) or {}
    except (Exception, SystemExit):  # noqa: BLE001 - the error may hold stored text
        return _fail(1, "the saved logins could not be read")
    if args.what in ("password", "username"):
        value = entry.get(args.what)
    else:
        value = (entry.get("fields") or {}).get(args.what)
    if not isinstance(value, str) or not value:
        return _fail(1, f"no saved {args.what} for {args.service!r}")

    env = dict(os.environ)
    if args.env is not None:
        env[args.env] = value
    try:
        child = subprocess.Popen(
            command,
            env=env,
            stdin=subprocess.PIPE if args.stdin else None,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except (OSError, ValueError):
        return _fail(127, "the command could not be started")

    forms = value_forms(value)
    pumps = [
        threading.Thread(target=_pump, args=(child.stdout, sys.stdout.buffer, forms)),
        threading.Thread(target=_pump, args=(child.stderr, sys.stderr.buffer, forms)),
    ]
    for pump in pumps:
        pump.start()
    if args.stdin:
        try:
            child.stdin.write(value.encode("utf-8", "surrogatepass") + b"\n")
            child.stdin.close()
        except OSError:
            pass  # the command closed its input first
    for pump in pumps:
        pump.join()
    code = child.wait()
    return code if code >= 0 else 128 - code


if __name__ == "__main__":
    sys.exit(main())
