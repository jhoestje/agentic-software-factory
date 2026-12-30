# Software Factory - Open Decisions

Last updated: 2026-12-29. Established choices live in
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

## Chief of Staff coordinator scope (decide as we go)

The CoS is moving from a one-shot triage answer to an active coordinator.
Each item below is an open choice, not a commitment; ordering suggestion was
spawn → scope → visibility → grouping → topology.

- **Worker spawning — DECIDED 2026-12-29:** Option (b). The CoS has scoped
  `role_status`/`start_role` tools via `AgentSpawner` and
  `POST /jobs/:id/start-role` (triage only): the Hub validates the role
  against the catalog, resolves `config/agents/*.json` by role, stays
  idempotent against online agents plus a 15s per-role cooldown, and spawns
  each agent in its own console window (`cmd /c start`, detached on
  non-Windows). Spawned agents inherit the Hub's environment and keep
  polling if the Hub exits. Still open: whether spawned agents should be
  reaped when the Hub exits, and per-job spawn caps.
- **Write scope — DECIDED 2026-12-29:** Built both guards. `scope` (write
  globs, `protected` still wins inside scope) is refused at `write` time in
  `developer.ts`; `maxFileLines` refuses `finish` on a changed file over the
  cap (lockfiles/binaries excluded). Conventional feature directories stay
  convention-only via `rules`/`scope` — no enforcement added.
- **CoS visibility — DEFERRED 2026-12-29, option later:** A
  `list_stories`-style tool (sibling stories, open questions, queue depth)
  stays out for now; revisit if buffering becomes useful. Would be the
  prerequisite for grouping; ties to the "Connectors" bullet below.
- **Story grouping — DECIDED 2026-12-29:** No. One run per story; the
  pipeline stays as it is. The "Connectors" bullet below keeps the
  source-grouping question for connectors only.
- **Topology selection — DECIDED 2026-12-29:** Keep the fixed sequential
  pipeline (triage → planning → plan-review → development → verification).
  No parallel swarm; the one-vs-two-architects stub
  (`agents/chief-of-staff/policies/routing.yaml`) remains the only planned
  fork. Relates to "Parallel code candidates" below.
- **Autopilot merge:** The spec's "CoS authorizes autonomous merge" conflicts
  with the standing human-merge rule — stays human until evidence says
  otherwise; see "Automated merge" below.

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

Automated merge, post-merge sampling, connectors, skill mining and scale were
deferred on 2026-12-26 until the single-story path works. They are part of the
long-term goal (plan Q40); see `blueprint-comparison.md`.

- **Automated merge:** Human merge is agreed for now, as a replaceable step.
  What evidence would justify automating it (for example, QA verdicts matching
  human reviews), for which kinds of change, and how is it switched off or a
  bad merge reverted?
- **Post-merge sampling:** Once merging is automated, how many merged changes
  does the human check, how often, and how do findings become better rules or
  skills?
- **Connectors:** Which outside sources (such as Slack, Linear or email) may add
  stories? How are they authenticated and treated as untrusted, and how are
  related reports grouped without losing their sources or acceptance criteria?
- **Skill mining:** How are repeated human corrections found and turned into
  skills, and who approves a skill before agents use it?
- **Scale:** What throughput is the goal, and what hardware or cloud models
  would it need?
- **Parallel code candidates:** When do multiple developers and
  `ConsensusStrategy` add value beyond the one-developer path?
- **Operations:** Set prompt/version tracking, cost/observability and
  intervention metrics at the level needed for the pilot; expand later.
- **Multi-project/SCM:** Add ADO support or multi-project controls when a
  selected target requires them; a `project_id` alone is not full isolation.
