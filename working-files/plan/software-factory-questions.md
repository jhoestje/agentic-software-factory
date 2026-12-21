# Software Factory - Open Decisions

Last updated: 2026-12-20. Established choices live in
`software-factory-plan.md`; this file contains only unresolved choices.
Keep proposals distinct from decisions.

## Next decisions

1. **Pilot:** Will the first story target the factory's own GitHub repository
   or another repo? Which representative story and PR destination?
2. **Integration:** Preserve agent commits by merge/cherry-pick, or consolidate
   them on the story branch? Who handles conflicts, and when does QA restart?
3. **Verification:** Which existing tests, new behavior checks, UI/API checks,
   build/lint, and independent QA evidence make a PR reviewable? How do we
   avoid tests that merely repeat the implementation?
4. **CoS routing:** Which signals warrant two independent architects rather
   than one? When must unclear product intent go to the human instead?
5. **Recovery:** Which event fields, artifacts and commit refs must be
   retained? How do leases, idempotency, retries, checkpoint selection and
   external-effect reconciliation work for a controlled re-drive?

## Before the first autonomous PR

- **Execution environment:** Define per-project checkout/setup, permitted
  commands, tool/browser/log access and read-only role isolation.
- **Failure paths:** Specify transitions and retry budgets for rejected
  plans, failed checks, QA rejection, integration conflicts, CI failures,
  agent crashes and answered clarifications.
- **Authority/security:** Define approvals for high-impact actions, secret
  isolation/redaction, and auth before LAN exposure. Localhost/no-auth is
  only the existing default, not a LAN security policy.
- **PR boundary:** Define how a reviewable PR is handed to the human,
  including feedback flow. For this assistant, the standing rule prohibits
  committing, pushing, and creating/changing PRs.

## Later or scope-dependent

- **Parallel code candidates:** When do multiple developers and
  `ConsensusStrategy` add value beyond the one-developer path?
- **Operations:** Set prompt/version tracking, cost/observability and
  intervention metrics at the level needed for the pilot; expand later.
- **Multi-project/SCM:** Add ADO support or multi-project controls when a
  selected target requires them; a `project_id` alone is not full isolation.
