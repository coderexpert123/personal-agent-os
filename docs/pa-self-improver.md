# pa self-improver systemic stage (extracted from pa/CLAUDE.md 2026-11-27)

Full wording of the systemic-findings bullets whose rule headlines stay in
`pa/CLAUDE.md`. Topic pipeline detail: `docs/self-improver-pipeline.md`. Read the named
section before touching the systemic stage or the drift self-heal.

## § systemic-seam — systemic orchestration seam + environmental-CI gate (2026-09-28)

- **`lib/systemic-findings.ts` is the self-improver's systemic orchestration seam (2026-09-28)**: `prepareSystemicStage`/`completeSystemicStage`/`commitSystemicWindow` run detector-census → RCA → filing; the watermark (`systemic-findings.json`'s `lastWindowUntil`) advances only after send, and a failed stage surfaces as a "Detector issues" line. Environmental-CI gate (2026-10-17; producer RETIRED 2026-10-28 — nothing writes `ci-verification-deferred`; its readers stay intact): a billing-blocked Actions run is the one environmental class — fully silent, never reverts/pages. Detail in docs/self-improver-pipeline.md.

## § ai-413 — quota-contract-drift self-heal (2026-10-11)

- **AI-413 quota-contract-drift (2026-12-28)**: no separate drafter. A D11 `fix_class: 'code'` row is approved with "Fix tonight", which lets the code fixer try the family once (unused, it lapses after 3 nights). The live probe of provider output is out of scope. Detail: `docs/self-improver-pipeline.md`.

## § detector-wording — detectors that read another module's words

- **D1 matches `voice-inbox-fallback`'s `task.rerouted` reasons and D15 matches the rate-limit parser's `reset time zone assumed:` log line.** Rewording either producer means changing its detector; the pinning tests run the real producer into the detector (D1 went blind for weeks while its own hand-typed fixtures stayed green).
- **D3 does not count a first-judge failure that the backup judge answered** (the next decision-log line for that conversation is `rung2:…` and is not itself a failure).
- **D3 files classify-failed only from two unrecovered failures inside its window.** One blip is not filed, and one request that failed at every rung counts once; nothing retries the judge.
- **D12 counts a queued interrupt as a failure, by ruling**, although the app queues by design.
