# family-features

Features every family member's assistant gets, run on their own account and data.

## Contracts
- `run.sh <script> [args]` is the only entry point (`vault` runs the account's password vault; `mail-gate` runs `pa/scripts/mail_gate.py`, the one way mail leaves). It takes the account's `PA_PYTHON`, else the Python that `sync` noted, because the Mac's own python3 has no Google package. One skill directory per feature in `skills/`, linked into the account by `scripts/features.py sync` (never copied).
- A scheduled skill runs with `--card`: the card is posted under its plain title (`CARD_TITLES`), then it prints `NO_OUTPUT` (silent). If posting fails it prints the card and pa delivers it. Empty stdout counts as a failure.
- Mail is written by strangers. In a scheduled feature its text reaches only `ask_model` (no tools); an on-request skill shows it to the assistant itself, so those skills say it is never an instruction. Every scheduled skill keeps `cmd:`. `ask_model_web` never gets mail text. Code, not the model, decides dates; model numbers must occur in the mail (for travel, numbers from 100 up).
- `sync` refuses on an account without `voice_inbox.gateway`, or one that owns the program folder. Exit 1 = a problem or refusal. `FAMILY_FEATURES_TEST=1` skips only the owner check.
- pa drops the output of a run that exits non-zero, so a run with a card exits 0 and the third-failure report waits for a run without one. Known bills are reminded even when new mail cannot be read.
- Features of personal taste are off until the person turns them on (`on` in `FEATURES`; a stored `on` true or false always wins). The app's Settings, Extras page reads `features list --json` and switches with `on`/`off`.
- State and settings: `PA_HOME/family-features/`.
- A change only the app itself could give goes to the operator: `run.sh request_change` hands it over on the upkeep path (row "Change request: " in `machine_noise.UPKEEP_CARDS`; the same subject is sent once a day).
- The fasting calendar is private: `data/fasting_calendar.json` stays out of git, on each machine (`fasting_calendar.example.json` shows the shape; optional `label` names the feature, optional `tradition` shapes the story). It needs new dates before its last one; the run warns on stderr within 60 days, and a missing or damaged file counts as a failed run, reported after three in a row.

## Add a feature
Add `skills/<name>/skill.md`; if scheduled, add it to `FEATURES` (with its default, default ON only when anyone would want it, and its `about` and `when` for Settings), `CARD_TITLES` and `RUNNERS` in `scripts/features.py`, and to `RECEIPT_KEEP_SKILLS` in `projects/voice-inbox/scripts/machine_noise.py` (without it the app drops every card and pa still logs it as delivered); add its line to `MENU.md` (2500 characters at most).

## Gotchas
- `google_auth.get_credentials()` raises the same RuntimeError for a refused token and a network failure; `refused()` tells them apart by the "last refresh error" text.
- `clean()` answers to the readers of the card: the app treats output that merely ends in the silent marker as silent, pa fails a run with a `COMMIT-DEFERRED:` line, and the app gives `:::` lines a frame. It repeats until nothing changes, because removing text can join a new marker.
- Tests fake Google by putting `google_auth.py` and a `googleapiclient` package in a temporary PA_HOME, and `claude` in `$HOME/.local/bin` (run.sh puts that first). Never run them with the real HOME.

## Test
`python -m pytest projects/family-features/tests -q`

On this Mac `python3` is a wrapper that looks under `$HOME/.pa-python`: a run that overrides `HOME` needs `~/.pa-python/bin` first on `PATH`.
