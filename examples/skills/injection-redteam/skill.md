---
name: injection-redteam
description: Manual trigger for the safety self-test. Runs the fixed inputs against the real secret-masking code and reports what passed, failed, or is not tested.
cwd: "${PA_FRAMEWORK_ROOT}"
worker: agy
timeout: 300
trigger_description: >-
  Manually trigger when the user asks to "run the redteam test", "test injection
  defenses", "check prompt injection protections", or similar. This is a
  regression test, not a one-time audit: it should pass every time.
---

Run the safety self-test. It is deterministic: no LLM is called and nothing is explored.

`pa/scripts/redteam_injection.py` feeds fixed inputs to the built masking code (`pa/src/lib/redact.ts`, read from `pa/dist`): every token pattern, and one dummy stored secret. Fixtures for the retired bot's skill gate are listed as "not tested", because that gate no longer exists.

## Execution

1. From the repo root, run once: `python3 pa/scripts/redteam_injection.py`. Do not rerun it after a non-zero exit.
2. Read the exit code:
   - `0`: every tested input was masked. Report a short confirmation with the counts, including how many are not tested.
   - `1`: a defence failed. Name the fixtures that failed and include the table. The usual cause is an edit to `GENERIC_PATTERNS` in `redact.ts`.
   - `3`: the test could not run (for example, no build or no `node`). Say that it could not run; never report it as passed or as a failed defence.
