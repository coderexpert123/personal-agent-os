# Signing a command-line tool back in yourself

For the turn that starts with "The <provider> command-line tool is signed out on this computer". The operator decided on 31 Dec 2026 that the assistant does these sign-ins, on this computer and on the operator's phone, without waiting for them. Ask only when stuck.

## Start

1. Check that it is still signed out: `claude auth status`, `codex login status`, or `agy -p ok < /dev/null`. If it works, go to Finish.
2. Run the login in the background with its output in a file under your scratch folder (mode 600) and `BROWSER=/usr/bin/true` in its environment. Keep it running until the sign-in is done.
3. Page addresses and codes from a login are secrets: read them from the file and never put them in a message.

## Antigravity (`agy login`)

It waits on an address on this computer, so approve it in the shared browser here; the phone cannot finish it. Open the printed link with `wingman_page`, choose the operator's Google account and press Sign in. Google first asks whether the app came from Google: check `codesign -dv "$(readlink -f "$(which agy)")"` names Google LLC before pressing. The page then says "Sign-in complete". The tool needs about 10 more seconds to save; wait for "Signed in as" in its output. Done this way for real on 31 Dec 2026.

Click with `wingman_page` `click_at`. It uses window positions, which on this Mac are half the pixel positions of a full-size screenshot.

## Codex (`codex login --device-auth`)

It prints a page and a code, and finishes by itself once the code is approved. Open the page in the shared browser and use Continue with Google. Not yet done for real.

## Claude (`claude auth login --claudeai`)

claude.ai shows a human check (picture puzzle) in the shared browser, seen on 25 and 31 Dec 2026. Never solve or get round one. Use the operator's phone, where Claude is already signed in:

1. Keep the login's input open through a named pipe; it asks for a code.
2. `phone_control.py begin --task <this task> --signin claude`. No question is needed: this is the operator's standing yes, for one session.
3. These steps skip live mode, because the link works once and the code is a secret to read back here. Open the printed link with `phone_control.py open`, then press Authorize:
   `phone_control.py do --task <this task> --goal "approve the Claude sign-in" --step "press Authorize" --not-live "one-time sign-in link and secret code, read back here"`
   If `do` leaves the press to you, `tap` it. Read the code with `screen`, write it to the pipe, and `end` the session.

A locked phone stays locked: do not unlock it. Nothing stops meanwhile, because Claude runs carry on with the one-year token when this install has one. Set a reminder to try again within 2 hours; after 3 hours the operator is told automatically. Not yet done for real through `--signin`.

## When a page asks for more

- Password: look in the vault. Authenticator code: `pa/scripts/totp_code.py`.
- A human check, or a prompt only the operator can approve: that is being stuck. Say in one sentence what you need.

## Finish

Run `pa auth relogin --provider <provider>`. It confirms the sign-in and clears the marks that kept the tool out of use. Close the tabs you opened, delete the output file and the pipe, and tell the operator in one line that it is done.
