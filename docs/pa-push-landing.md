# pa push landing gate (extracted from pa/CLAUDE.md 2026-11-27)

Full wording of the push-landing bullet whose rule headline stays in `pa/CLAUDE.md`.
Read this before touching `handleSkillResult`, the push skill or landing gates.

## § push-landing — pa run push success requires the landing (2026-11-23)

- **Push landing gate (`commands/run.ts`, 2026-11-23 incident meta 20261123-033903-f87144)**: `pa run push` success requires the landing — in `handleSkillResult`'s honest-failure chain (after strict_output, before COMMIT-DEFERRED), a `push`-named skill with `result.success === true` runs `verifyPushLandingDetail` (`rev-parse HEAD` + `ls-remote <remote> refs/heads/<branch>`, 30 s each, sync) and downgrades `not-landed`/`unverifiable` to the honest failure, exitCode kept as-is. Name-keyed `PUSH_LANDING_SKILL = 'push'`, EXACT equality only — `push-public` (different remote) and every other skill stay byte-identical; `landed` means the remote tip is HEAD (covers nothing-to-push) or holds the HEAD recorded before the worker started, so a commit made while the run waits on CI does not undo the upload. The `git_workflow.refs` map applies only to a repo that has its remotes (the trunk); any other repo, such as the data repo, is checked against `origin` and its current branch. Repo root: `PA_RUN_PUSH_LANDING_REPO` (test seam + ops override) → skill frontmatter `cwd` → `repoRootFromModule(__filename)`. Pinned: `tests/run-push-landing.test.ts`.
