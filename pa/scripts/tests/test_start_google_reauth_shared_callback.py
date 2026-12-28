"""start_google_reauth.py with the gateway's shared redirect URI.

Runs the real script as a subprocess over a temp PA_HOME, and feeds the state
it prints into the real gateway Worker (the other side of the contract).

Run: python -m pytest pa/scripts/tests/test_start_google_reauth_shared_callback.py -q
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "pa" / "scripts" / "start_google_reauth.py"
GATEWAY_JS = ROOT / "projects" / "voice-inbox" / "relay" / "gateway.js"
PYTHON = os.environ.get("PA_PYTHON") or sys.executable

GATEWAY = "https://gw.example"
SHARED = GATEWAY + "/connect"
SIGN_IN = GATEWAY + "/callback"
OTHER = "https://relay.example/api/v1/auth/callback"
CREDENTIALS = {"web": {"client_id": "x", "client_secret": "y",
                       "auth_uri": "https://accounts.google.com/o/oauth2/auth",
                       "token_uri": "https://oauth2.googleapis.com/token"}}

FORWARD_JS = """
const [, moduleUrl, state] = process.argv;
const { handleGateway } = await import(moduleUrl);
const store = {
  instances: JSON.stringify({ v: 1, instances: [{ instance_id: 'asha-mac', origins: ['https://asha.example'] }] }),
  'desc:asha-mac': JSON.stringify({ relay_origin: 'https://asha.example', direct_origin: 'https://direct.example' }),
};
const env = { DIRECTORY: { get: async (k) => store[k] ?? null } };
const url = 'https://gw.example/connect?' + new URLSearchParams({ state, code: 'c' });
const res = await handleGateway(new Request(url), env);
console.log(JSON.stringify({ status: res.status, location: res.headers.get('location') }));
"""


class SharedCallbackTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        (self.home / "google-credentials.json").write_text(json.dumps(CREDENTIALS), encoding="utf-8")
        self.configure(GATEWAY + "/", "asha-mac")

    def configure(self, url, instance_id):
        gateway = {"url": url}
        if instance_id is not None:
            gateway["instance_id"] = instance_id
        # JSON is valid YAML.
        (self.home / "config.yaml").write_text(json.dumps({"voice_inbox": {"gateway": gateway}}), encoding="utf-8")

    def run_script(self, redirect, *extra):
        proc = subprocess.run(
            [PYTHON, str(SCRIPT), "--no-send", "--redirect-uri", redirect, *extra],
            env={**os.environ, "PA_HOME": str(self.home)}, capture_output=True, text=True, timeout=60)
        return proc.returncode, json.loads(proc.stdout.strip().splitlines()[-1])

    def pending(self):
        path = self.home / "google-reauth-pending.json"
        return json.loads(path.read_text()) if path.exists() else []

    def test_shared_redirect_names_the_instance_in_the_state(self):
        code, out = self.run_script(SHARED)
        self.assertEqual(code, 0, out)
        query = parse_qs(urlsplit(out["auth_url"]).query)
        state = query["state"][0]
        self.assertRegex(state, r"^inst\.asha-mac\.[A-Za-z0-9_-]{32}$")
        self.assertEqual(out["state"], state)
        self.assertEqual(self.pending()[0]["state"], state)
        # The threat model rests on this: the gateway cannot exchange the code.
        self.assertIn("code_challenge", query)
        self.assertTrue(self.pending()[0]["code_verifier"])

    def test_shared_redirect_uses_pkce_whatever_the_library_default_is(self):
        site = self.home / "site"
        site.mkdir()
        (site / "sitecustomize.py").write_text(
            "from google_auth_oauthlib import flow\n"
            "original = flow.Flow.__init__\n"
            "def without_pkce(self, *args, **kwargs):\n"
            "    original(self, *args, **kwargs)\n"
            "    self.autogenerate_code_verifier = False\n"
            "flow.Flow.__init__ = without_pkce\n", encoding="utf-8")
        with unittest.mock.patch.dict(os.environ, {"PYTHONPATH": str(site)}):
            _, other = self.run_script(OTHER)
            _, shared = self.run_script(SHARED)
        self.assertNotIn("code_challenge", other["auth_url"])  # the stand-in works
        self.assertIn("code_challenge=", shared["auth_url"])
        self.assertTrue(self.pending()[-1]["code_verifier"])

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_the_real_gateway_forwards_the_real_state(self):
        _, out = self.run_script(SHARED)
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", FORWARD_JS, GATEWAY_JS.as_uri(), out["state"]],
            capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        res = json.loads(proc.stdout)
        self.assertEqual(res["status"], 302)
        target = urlsplit(res["location"])
        self.assertEqual((target.netloc, target.path), ("asha.example", "/api/v1/auth/callback"))
        self.assertEqual(parse_qs(target.query), {"state": [out["state"]], "code": ["c"]})

    def test_the_sign_in_redirect_is_refused(self):
        code, out = self.run_script(SIGN_IN)
        self.assertEqual(code, 1, out)
        self.assertIn("error", out)
        self.assertEqual(self.pending(), [])

    def test_the_sign_in_redirect_is_refused_even_with_a_reusable_pending_link(self):
        _, first = self.run_script(OTHER)
        entry = {**self.pending()[0], "redirect_uri": SIGN_IN}
        (self.home / "google-reauth-pending.json").write_text(json.dumps([entry]), encoding="utf-8")
        code, out = self.run_script(SIGN_IN, "--reuse-pending")
        self.assertEqual(code, 1, out)
        self.assertNotIn("auth_url", out)

    def test_other_redirect_has_no_prefix(self):
        code, out = self.run_script(OTHER)
        self.assertEqual(code, 0, out)
        self.assertFalse(out["state"].startswith("inst."))
        self.assertFalse(self.pending()[0]["state"].startswith("inst."))

    def test_missing_or_invalid_instance_id_is_an_error(self):
        for instance_id in (None, "Bad.Id"):
            self.configure(GATEWAY, instance_id)
            code, out = self.run_script(SHARED)
            self.assertEqual(code, 1, out)
            self.assertIn("instance_id", out["error"])
            self.assertEqual(self.pending(), [])

    def test_unreadable_config_means_no_gateway(self):
        (self.home / "config.yaml").write_text("{ not: [yaml", encoding="utf-8")
        code, out = self.run_script(SHARED)
        self.assertEqual(code, 0, out)
        self.assertFalse(out["state"].startswith("inst."))

    def test_reuse_does_not_cross_redirect_uris(self):
        _, first = self.run_script(OTHER)
        _, shared = self.run_script(SHARED, "--reuse-pending")
        self.assertFalse(shared["reused"])
        self.assertNotEqual(shared["state"], first["state"])
        _, again = self.run_script(SHARED, "--reuse-pending")
        self.assertTrue(again["reused"])
        self.assertEqual(again["state"], shared["state"])
        self.assertEqual(len(self.pending()), 2)


if __name__ == "__main__":
    unittest.main()
