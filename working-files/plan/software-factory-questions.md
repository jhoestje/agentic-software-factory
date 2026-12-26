# Software Factory - Open Decisions

Last updated: 2026-12-24. Established choices live in
`software-factory-plan.md`; this file contains only unresolved choices.
Keep proposals distinct from decisions.

## Next decisions

1. **Pilot repository:** Which GitHub repository will hold `sample-task-api`?
2. **Event details:** Which event fields and artifacts are kept, and for how
   long? How are
   existing branches or PRs detected so a restart does not duplicate them?
3. **Agent harnesses:** Role access and Docker isolation are agreed (plan Q31,
   Q32). Still open: exact manifest fields, shared-vs-role-only skills, and
   how harness versions are recorded with each run.

## Before the first autonomous PR

- **Execution environment:** Define the container image per project, how
  dependencies are installed before the network is cut off, how worktrees are
  mounted, and how logs and screenshots are collected.
- **Failure paths:** Limits, conflicts and crashes are agreed (plan Q33,
  Q35, Q36). Still open: CI failures on the PR, and resuming after a
  clarification is answered.
- **Authority/security:** Define approvals for high-impact actions, secret
  isolation/redaction, and auth before LAN exposure. Localhost/no-auth is
  only the existing default, not a LAN security policy.
- **PR boundary:** Define how a reviewable PR is handed to the human,
  including feedback flow. For this assistant, the standing rule prohibits
  committing, pushing, and creating/changing PRs.

## Later or scope-dependent

- **Automated merge:** Human merge is agreed for now, as a replaceable step.
  What evidence would justify automating it (for example, QA verdicts matching
  human reviews), for which kinds of change, and how is it switched off or a
  bad merge reverted?
- **Parallel code candidates:** When do multiple developers and
  `ConsensusStrategy` add value beyond the one-developer path?
- **Operations:** Set prompt/version tracking, cost/observability and
  intervention metrics at the level needed for the pilot; expand later.
- **Multi-project/SCM:** Add ADO support or multi-project controls when a
  selected target requires them; a `project_id` alone is not full isolation.
