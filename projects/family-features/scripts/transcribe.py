#!/usr/bin/env python3
"""Turn an audio or video file into text with Groq's Whisper service.

Exit codes: 0 done, 1 failed, 2 bad request, 3 no key set up, 5 file too large.
The key is read from the environment or PA_HOME/secrets.env and never shown.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

URL = "https://api.groq.com/openai/v1/audio/transcriptions"
MODEL = "whisper-large-v3"
LIMIT = 24 * 1024 * 1024
ACCEPTED = "flac mp3 mp4 mpeg mpga m4a ogg opus wav webm".split()  # what the service takes; others are converted


class Stop(Exception):
    def __init__(self, message, code=1):
        super().__init__(message)
        self.code = code


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def api_key():
    value = os.environ.get("GROQ_API_KEY", "").strip()
    if value:
        return value
    home = Path(os.environ.get("PA_HOME") or Path.home() / ".pa")
    try:
        lines = (home / "secrets.env").read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        lines = []
    for line in lines:
        name, equals, rest = line.strip().partition("=")
        name = name.strip()
        if name.startswith("export "):
            name = name[len("export "):].strip()
        if equals and name == "GROQ_API_KEY":
            value = rest.strip().strip("\"'")
    if not value:
        raise Stop("Turning speech into text is not set up yet: the Groq key is missing.", 3)
    return value


def target():
    """The service address, and an opener that will not send the key anywhere else."""
    override = os.environ.get("FAMILY_FEATURES_GROQ_URL", "")
    if not override:
        return URL, urllib.request.build_opener(NoRedirect)
    parts = urllib.parse.urlsplit(override)
    if parts.scheme != "http" or parts.hostname != "127.0.0.1" or "@" in parts.netloc or "\\" in override:
        raise Stop("The test address is not allowed.", 2)
    return override, urllib.request.build_opener(NoRedirect, urllib.request.ProxyHandler({}))


def shrink(source, folder):
    """Make a small mono copy with the Mac's own converter. None if that is not possible."""
    small = Path(folder) / "audio.m4a"
    try:
        subprocess.run(
            ["afconvert", "-f", "m4af", "-d", "aac@22050", "-c", "1", "-b", "32000",
             str(source.resolve()), str(small)],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=900)
    except (OSError, subprocess.SubprocessError):
        return None
    return small if small.is_file() else None


def multipart(fields, filename, data):
    boundary = uuid.uuid4().hex
    chunks = []
    for name, value in fields:
        chunks.append(('--%s\r\nContent-Disposition: form-data; name="%s"\r\n\r\n%s\r\n'
                       % (boundary, name, value)).encode("utf-8"))
    chunks.append(('--%s\r\nContent-Disposition: form-data; name="file"; filename="%s"\r\n'
                   'Content-Type: application/octet-stream\r\n\r\n' % (boundary, filename)).encode("utf-8"))
    chunks.append(data)
    chunks.append(("\r\n--%s--\r\n" % boundary).encode("utf-8"))
    return b"".join(chunks), "multipart/form-data; boundary=" + boundary


def send(path, language):
    key = api_key()
    url, opener = target()
    fields = [("model", MODEL), ("response_format", "json")]
    if language:
        fields.append(("language", language))
    suffix = "".join(c for c in path.suffix.lower() if c.isalnum())
    body, kind = multipart(fields, "audio." + (suffix or "m4a"), path.read_bytes())
    request = urllib.request.Request(url, data=body, method="POST", headers={
        "Authorization": "Bearer " + key, "Content-Type": kind, "User-Agent": "family-features"})
    try:
        with opener.open(request, timeout=600) as reply:
            return json.loads(reply.read().decode("utf-8"))["text"].strip()
    except urllib.error.HTTPError as exc:
        if exc.code == 401:
            raise Stop("The speech service did not accept the key.", 3)
        if exc.code == 429:
            raise Stop("The speech service is busy just now. Please try again in a while.")
        raise Stop("The speech service could not read this file (code %d)." % exc.code)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        raise Stop("I could not reach the speech service, or its answer made no sense. Please try again.")


def transcribe(path, language):
    if not path.is_file():
        raise Stop("I cannot find that file.", 2)
    fits = path.stat().st_size <= LIMIT
    if fits and path.suffix.lower().lstrip(".") in ACCEPTED:
        return send(path, language)
    api_key()  # say "not set up" before spending minutes on converting
    with tempfile.TemporaryDirectory() as folder:
        small = shrink(path, folder)
        if small is None and fits:
            raise Stop("I cannot read this kind of file. Please send it as an MP3, M4A or MP4 file.")
        if small is None or small.stat().st_size > LIMIT:
            raise Stop("This recording is too large for me. Please send it in shorter parts.", 5)
        return send(small, language)


def main(argv=None):
    parser = argparse.ArgumentParser(prog="transcribe", description="Audio or video file to text.")
    parser.add_argument("file")
    parser.add_argument("--language", help="two-letter code such as en, hi or ta")
    args = parser.parse_args(argv)
    if args.language and not (args.language.isalpha() and len(args.language) <= 3):
        parser.error("--language takes a short code such as en, hi or ta")
    try:
        text = transcribe(Path(args.file).expanduser(), args.language)
    except Stop as stop:
        sys.stderr.write(str(stop) + "\n")
        return stop.code
    sys.stdout.buffer.write((text + "\n").encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
