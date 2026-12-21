# Agent Team Design - Working Notes

Status: active design; update after each decision.
Last updated: 2026-12-20

## Resume here

Read `software-factory-plan.md` for the current vision and established
decisions, then `software-factory-questions.md` for unresolved choices.
`Michelin-starred-kitchen-factory.docx` is read-only reference material:
never edit it. Its self-merge example is not a requirement; humans retain
PR review and merge.

Local repository is connected to
`https://github.com/jhoestje/agentic-software-factory.git`:
`main` tracks `origin/main`. Git uses SHA-256 here (as on the remote).
Remote `README.md` and `.gitignore` are checked out; `working-files/` is
local and untracked. No commit or push has been made.

Next design topic: choose the first pilot target/story, then settle the
integration method, verification bar, CoS routing signals and recovery policy.
Do not confuse the factory's GitHub home with the repo the factory first
works on. Keep accepted decisions in the plan, unanswered choices in the
question list, and only short-term context here.

## Current recommendations (not yet accepted)

- Ship one story through CoS -> architect -> independent plan review ->
  one developer -> integration -> independent QA -> reviewable PR before
  adding parallel code candidates or consensus.
- Use explicit risk evidence for CoS one-vs-two architect routing; ask the
  human about product intent, rather than resolving it by agent vote.
- Persist ordered per-story events with decisions, versions, repo SHAs and
  sanitized artifact references. Inspection replay is side-effect-free;
  re-drive starts a new linked attempt after reconciling external effects.
- Make the first pipeline recoverable (leases, idempotent transitions,
  bounded retries) and give agents a reproducible setup and independent
  verification contract; do not defer these until after parallelism.

## Restart practice

Update this file with only the next action and active recommendations. Move
accepted decisions into the plan; keep unresolved choices in the question
list. Do not turn a recommendation into an accepted decision without user
confirmation. Keep the Michelin Kitchen `.docx` read-only. This assistant
does not commit, push, or create/change PRs.
