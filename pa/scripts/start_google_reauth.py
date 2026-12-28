"""Start the Google OAuth flow: mint a consent URL and print it as JSON.

Telegram-elimination WP-05 (2026-11-14): renamed from
start_google_telegram_reauth.py and re-pointed onto the SURVIVING credential
family — client secrets default to `google-credentials.json`, pending state
to `google-reauth-pending.json` (the token stays `google-token.json`).
Delivery moved to the PWA: the telegram send arm is gone, `--no-send` is the
only mode, and a send request is refused with a JSON error.
"""
import argparse
import json
import os
import re
import secrets
import sys
import time
from pathlib import Path
from google_auth_oauthlib.flow import Flow

DEFAULT_SCOPES = [
    "https://www.googleapis.com/auth/chat.messages.readonly",
    "https://www.googleapis.com/auth/chat.spaces.readonly",
    "https://www.googleapis.com/auth/drive",
    "https://www.googleapis.com/auth/gmail.send",
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/gmail.compose",
    "https://www.googleapis.com/auth/documents",
    "https://www.googleapis.com/auth/contacts",
    "https://www.googleapis.com/auth/photoslibrary.readonly",
]


# AI-181 reauth-resume spec (2026-09-01, §2.1-2.2): the closed
# topic_resume vocabulary, validated at MINT time. Byte-identical rules and
# error strings to projects/telegram-bot/src/oauth.ts's
# validateTopicResumeAction (fire time) — both pinned by their own tests.
# Other resume_action types stay opaque exactly as before.
# WP-05 (2026-11-14): --resume-action-json stays PARSED BUT INERT — its only
# consumer was the telegram resume hook, retired with the bot; the payload is
# still validated and persisted so the finish script's echo contract and any
# future consumer keep working unchanged.
TOPIC_RESUME_MAX_PROMPT_CHARS = 500


def validate_topic_resume(action: dict) -> "str | None":
    """Return an error string, or None when the action is a valid topic_resume."""
    if set(action.keys()) != {"type", "prompt"}:
        return 'topic_resume must have exactly the keys "type" and "prompt"'
    prompt = action.get("prompt")
    if not isinstance(prompt, str):
        return "topic_resume.prompt must be a string"
    if not prompt.strip():
        return "topic_resume.prompt must not be empty"
    if "\n" in prompt or "\r" in prompt:
        return "topic_resume.prompt must be a single line"
    if len(prompt) > TOPIC_RESUME_MAX_PROMPT_CHARS:
        return f"topic_resume.prompt exceeds {TOPIC_RESUME_MAX_PROMPT_CHARS} characters"
    if prompt.lstrip().startswith("/"):
        return 'topic_resume.prompt must not start with "/"'
    return None


# The same shape the gateway accepts (relay/gateway-protocol.js INSTANCE_ID_RE).
INSTANCE_ID_RE = re.compile(r"[a-z0-9][a-z0-9-]{2,31}")


def gateway_config(pa_home: Path) -> dict:
    """voice_inbox.gateway from config.yaml; {} when absent or unreadable."""
    try:
        import yaml
        config = yaml.safe_load((pa_home / "config.yaml").read_text(encoding="utf-8"))
        gateway = config["voice_inbox"]["gateway"]
        return gateway if isinstance(gateway, dict) else {}
    except Exception:
        return {}


def main():
    parser = argparse.ArgumentParser(description="Start the Google OAuth flow: mint a consent URL and print it as JSON")
    parser.add_argument("--secrets-file", help="Path to Google client secrets JSON file")
    parser.add_argument("--state-file", help="Path to store pending authentication state")
    parser.add_argument("--redirect-uri", required=True, help="Registered redirect URI")
    parser.add_argument("--chat-id", help="[Inert since WP-05] kept for argv compatibility; stored as pending metadata, never used for delivery")
    parser.add_argument("--thread-id", type=int, help="[Inert since WP-05] stored as pending metadata")
    parser.add_argument("--resume-action-json", help="Opaque JSON payload returned after successful auth")
    parser.add_argument("--scopes-json", help="Optional JSON array of OAuth scopes")
    parser.add_argument("--resume-skill",
                        help="Sugar for --resume-action-json {\"type\":\"run_pa_skill\",\"skill\":NAME,...}; "
                             "ignored if --resume-action-json is also given")
    parser.add_argument("--no-send", action="store_true",
                        help="Mint and print only (delivery is the PWA's job). Omitting this flag is an error — the telegram send arm was removed (WP-05).")
    parser.add_argument("--reuse-pending", action="store_true",
                        help="Re-use an existing unexpired session with matching scopes instead of minting a new one")

    # Legacy arguments for backward compatibility with PA setup
    parser.add_argument("--retry-action", help="[Legacy] PA command to run after success")

    args = parser.parse_args()

    # WP-05 (2026-11-14): the telegram send arm is gone — delivery is the
    # PWA's job. A send request (no --no-send) is refused before anything is
    # written, so a caller that forgot the flag can never mint a link nobody
    # would ever see (the exact lost-link failure AI-147 fixed).
    if not args.no_send:
        print(json.dumps({"error": "telegram delivery removed; pass --no-send (delivery is the PWA's job now)"}))
        sys.exit(1)

    # Resolution logic for paths
    pa_home = Path(os.environ.get("PA_HOME", Path.home() / ".pa"))
    secrets_file = Path(args.secrets_file) if args.secrets_file else pa_home / "google-credentials.json"
    state_file = Path(args.state_file) if args.state_file else pa_home / "google-reauth-pending.json"

    if not secrets_file.exists():
        print(json.dumps({"error": f"Missing secrets file: {secrets_file}"}))
        sys.exit(1)

    try:
        scopes = DEFAULT_SCOPES
        if args.scopes_json:
            parsed_scopes = json.loads(args.scopes_json)
            if not isinstance(parsed_scopes, list) or not all(isinstance(scope, str) for scope in parsed_scopes):
                raise ValueError("--scopes-json must be a JSON array of strings")
            scopes = parsed_scopes

        resume_action = None
        if args.resume_action_json:
            resume_action = json.loads(args.resume_action_json)
            if not isinstance(resume_action, dict):
                raise ValueError("--resume-action-json must decode to a JSON object")
        elif args.resume_skill:
            # Sugar for the shape preflight.py builds and
            # projects/telegram-bot/src/oauth.ts:41 consumes (correction 17).
            resume_action = {
                "type": "run_pa_skill",
                "skill": args.resume_skill,
                "description": f"Retry {args.resume_skill}",
            }

        resume_skill_name = resume_action.get("skill") if isinstance(resume_action, dict) else None

        if isinstance(resume_action, dict) and resume_action.get("type") == "topic_resume":
            resume_error = validate_topic_resume(resume_action)
            if resume_error:
                print(json.dumps({"error": resume_error}))
                sys.exit(1)

        # The gateway has two redirect URIs that must never be shared: /callback
        # is its own sign-in, /connect forwards a code to an instance.
        gateway = gateway_config(pa_home)
        gateway_url = gateway.get("url")
        gateway_base = gateway_url.rstrip("/") if isinstance(gateway_url, str) else None
        if gateway_base is not None and args.redirect_uri == gateway_base + "/callback":
            print(json.dumps({"error": f"{args.redirect_uri} is the gateway's sign-in address; use {gateway_base}/connect"}))
            sys.exit(1)

        # Load existing + prune expired, for both the reuse and mint paths.
        all_pending = []
        if state_file.exists():
            try:
                all_pending = json.loads(state_file.read_text())
            except Exception:
                pass
        now = time.time()
        all_pending = [p for p in all_pending if p.get('expires_at', 0) > now]

        if args.reuse_pending:
            reusable = next((p for p in all_pending
                             if p.get('scopes') == scopes and p.get('redirect_uri') == args.redirect_uri), None)
            if reusable is not None:
                # AI-181: a re-mint carrying a NEW resume payload must not
                # silently keep the stale one — the second worker's
                # topic_resume would never fire (the exact silent dead-end
                # this feature exists to end). `reusable` is the same dict
                # object inside all_pending, so mutate + rewrite persists it.
                if resume_action is not None or args.retry_action is not None:
                    reusable["resume_action"] = resume_action
                    reusable["retry_action"] = args.retry_action
                    reusable["chat_id"] = args.chat_id
                    reusable["thread_id"] = args.thread_id
                    state_file.write_text(json.dumps(all_pending, indent=2))

                print(json.dumps({
                    "status": "ok",
                    "auth_url": reusable["auth_url"],
                    "auth_id": reusable["auth_id"],
                    # AI-220 auth broker Phase A: the caller (oauth-mint.ts)
                    # persists this into the broker row so the new
                    # /api/v1/auth/callback endpoint can find the request by
                    # state when Google redirects back — never a second,
                    # independently generated state value.
                    "state": reusable.get("state"),
                    "reused": True,
                    # WP-05: nothing is ever sent from this script any more —
                    # the field stays for output-contract compatibility.
                    "sent": False,
                }))
                return

        # The one redirect URI registered for every instance is the gateway's:
        # the state then names the instance the gateway must forward back to.
        state_arg = {}
        if gateway_base is not None and args.redirect_uri == gateway_base + "/connect":
            instance_id = gateway.get("instance_id")
            if not isinstance(instance_id, str) or not INSTANCE_ID_RE.fullmatch(instance_id):
                print(json.dumps({"error": "config.yaml voice_inbox.gateway.instance_id is missing or invalid"}))
                sys.exit(1)
            state_arg = {"state": f"inst.{instance_id}.{secrets.token_urlsafe(24)}"}

        flow = Flow.from_client_secrets_file(
            str(secrets_file),
            scopes=scopes,
            redirect_uri=args.redirect_uri
        )
        if state_arg:
            # The gateway sees this code and holds a client secret: PKCE is what
            # stops it exchanging the code, so never leave it to a library default.
            flow.autogenerate_code_verifier = True

        # prompt='consent' is LOAD-BEARING, not cosmetic (2026-08-25 incident).
        # Google issues a refresh token only on the FIRST authorization for a given
        # client+user; every later re-auth returns an ACCESS TOKEN ONLY unless consent
        # is forced. Without this, `access_type='offline'` alone silently yields
        # credentials that cannot refresh, and finish_google_reauth.py then
        # overwrote the good token with them — which is exactly how google-token.json
        # ended up with no refresh_token at all and every Gmail/Drive/Docs skill died.
        auth_url, state = flow.authorization_url(
            access_type='offline',
            include_granted_scopes='true',
            prompt='consent',
            **state_arg
        )

        pending = {
            "auth_id": secrets.token_hex(8),
            "state": state,
            "code_verifier": flow.code_verifier,
            "redirect_uri": args.redirect_uri,
            "scopes": scopes,
            "chat_id": args.chat_id,
            "thread_id": args.thread_id,
            "resume_action": resume_action,
            "retry_action": args.retry_action,
            "created_at": int(time.time()),
            # 12 hours (was 60 minutes): a 60-minute link minted by an
            # off-hours cron and dropped into a low-visibility topic was
            # never acted on before it expired (AI-147, review §2.1).
            "expires_at": int(time.time()) + 43200,
            # Persisted so --reuse-pending can re-send this session without
            # re-minting (correction 16 / step 2 of the WP-G spec).
            "auth_url": auth_url,
        }

        all_pending.append(pending)

        state_file.parent.mkdir(parents=True, exist_ok=True)
        state_file.write_text(json.dumps(all_pending, indent=2))

        print(json.dumps({
            "status": "ok",
            "auth_url": auth_url,
            "auth_id": pending["auth_id"],
            # AI-220 auth broker Phase A: surface the Flow's own `state` (the
            # OAuth CSRF nonce, already persisted in `pending` above) so the
            # caller (oauth-mint.ts) can copy it into the broker row —
            # `/api/v1/auth/callback` correlates a redirect purely by this
            # value, and this script is the only place that ever learns it.
            "state": pending["state"],
            "reused": False,
            # WP-05: nothing is ever sent from this script any more —
            # the field stays for output-contract compatibility.
            "sent": False,
        }))
    except Exception as e:
        print(json.dumps({"error": str(e)}))
        sys.exit(1)

if __name__ == "__main__":
    main()
