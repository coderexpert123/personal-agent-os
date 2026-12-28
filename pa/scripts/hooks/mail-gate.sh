#!/bin/sh
# Claude PreToolUse hook: email leaves through pa/scripts/mail_gate.py, never
# through the Gmail connector's own send tools. Installed by the settings entry
# in pa/scripts/hooks/CLAUDE.md (section mail-gate). Always refuses (exit 2):
# the settings matcher, or mail-gate-browser.py, decides what reaches it.
cat >/dev/null 2>&1
gate="${0%/hooks/*}/mail_gate.py"
cat >&2 <<EOF
Mail may not be sent this way. Send it through the mail gate, which lets out only what the operator approved and keeps a record:
1. Write the mail to a JSON file: {"to": ["a@example.com"], "cc": [], "bcc": [], "subject": "...", "body": "...", "attachments": ["/full/path"], "reply_to_message_id": ""}
   Plain text only. To forward, put the original text in the body and attach its files. To send a saved draft, copy its text here.
2. python3 "$gate" show <mail.json>
3. Give the operator that card word for word and wait for their yes.
4. python3 "$gate" send <mail.json> --draft <draft-id> --approved "<the operator's words>" --task <task-id>
Do not type it into Gmail in the browser or on the phone instead.
EOF
exit 2
