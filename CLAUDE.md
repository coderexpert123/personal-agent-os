# pa-framework

pa agent-orchestration CLI (`pa/`) + the voice-inbox PWA app (`projects/voice-inbox/`); the data repo is the separate `pa-work-data`. Topology source of truth: `docs/repo-topology.md`. Plan records live in `plans/`.

Sub-brains — read before touching the area:

- `pa/CLAUDE.md` before touching `pa/**`
- `projects/voice-inbox/CLAUDE.md` before touching `projects/voice-inbox/**`

Landing discipline: claim paths before editing (`pa claim`), commit by pathspec (`git commit -m "..." -- <paths>`), never push — the nightly cadence owns pushes.

Everything committed here goes public the same night, after a privacy check; one hit stops the whole release. So samples, tests, comments and notes use invented people and neutral cases: no real surname, no bank or payment app by name (the list is in `pa/scripts/pii_ci_scan.py`; `BHIM` and `Google Pay` pass), no account sums, no family or health matter. Check first: `python3 pa/scripts/pii_ci_scan.py`.
