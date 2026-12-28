# Agentic Software Factory - Plan

Status: living plan. Established decisions below are retained; proposed
implementation sequencing and unresolved details are tracked separately in
`software-factory-questions.md`. Last updated: 2026-12-26.

## Vision

A locally hosted Hub coordinates a team of AI agents that takes a human story
to a reviewable pull request with minimal developer intervention. In the
Michelin Kitchen model, the human is the Head Chef: sets intent and standards,
handles product ambiguities and high-impact approvals, and reviews the PR.
A human merges for now; the merge step is replaceable so it can be automated
later.

1. A human adds a new story as a message to the Hub (web UI).
2. A **Chief of Staff (CoS)** agent triages, records provenance/confidence
   for inferred fields, asks clarifying questions, and coordinates work.
   It does not write code or overrule independent review.
3. The CoS chooses one architect by default or two independent architects
   when warranted. An independent reviewer challenges or selects the plan
   before implementation; routing rules are configurable (Q33).
4. A **Developer** implements the reviewed plan in a separate branch/worktree
   and loops through checks and fixes within bounds. Future candidate
   parallelism remains an option, not a prerequisite.
5. The result is integrated into a story branch. Checks and independent
   **verifier** checks the integrated commit; a browser pass runs once the workflow supports it.
6. A PR is prepared for human review; the human owns publication and merge.
   Merge approval is a separate, replaceable workflow step (Q21).

## Established decisions

| # | Question | Decision |
|---|----------|----------|
| Q1 | Tech stack | Node/TypeScript monorepo (pnpm workspaces), Node 22 LTS |
| Q2 | Transport | Hub-owned persistent queue in SQLite; agents claim jobs |
| Q3 | State store | SQLite (better-sqlite3) |
| Q4 | Models | `ModelProvider` interface; Ollama first (qwen4, qwen3.8, gpt-oss, qwen3-coder); per-role model config; cloud providers pluggable |
| Q5 | PR target | `ScmProvider` interface; GitHub first implementation; configurable target repo per project |
| Q6 | Candidate consensus (later) | `ConsensusStrategy` interface; judge/critic + merge-agent first if parallel code candidates are added |
| Q7 | Concurrency | Configurable N per story for later parallel candidates; separate branch/worktree per code-changing agent |
| Q8 | Done bar | Bounded developer test/fix loop, then independent verification on the integrated story-branch commit |
| Q9 | Human interface | Web UI from the start (React + Vite, Fastify API) |
| Q10 | Intake | Template + CoS clarification; CoS-added fields annotated with confidence; original preserved distinctly |
| Q11 | Local scope | LAN-capable design; defaults: 127.0.0.1, no auth |
| Q12 | Secrets | Outside repo (env / gitignored file); only PR gateway holds write credentials |
| Q17 | Factory project home | `https://github.com/jhoestje/agentic-software-factory` |
| Q18 | UI/API | React + Vite frontend; Fastify backend |
| Q19 | Tooling | pnpm workspaces; Node 22 LTS pinned (.nvmrc + engines) |
| Q20 | Registration | Hub owns role catalog; agents start from small config (role, model override, hub URL), register + heartbeat; hub tracks liveness |
| Q21 | Merge approval | Replaceable step; human approval is the only implementation for now. Automation may replace it later by explicit human decision |
| Q22 | Agent engine | Our own `agent-runtime` runs the harnesses through `ModelProvider`; existing coding agents are reference material, not a dependency |
| Q23 | Automatic checks | The runtime runs required checks at fixed points; a developer job cannot finish until the target project's verify command passes (`pnpm verify` for the pilot) |
| Q24 | Scoped rules | Rules can be tied to file paths and load only when an agent works on matching files |
| Q25 | Permissions | Each role's access is defined in settings the runtime enforces, separate from its instructions |
| Q26 | Check protection | The developer role cannot change a project's check setup (verify scripts, lint rules, compiler settings); a story that needs to goes to the human. Changed or deleted existing tests are flagged to the verifier and in the PR; adding tests is fine |
| Q27 | Ready-for-review bar | verifier and PR evidence below; a criterion without evidence means rework or a question to the human, never a ready PR |
| Q28 | Definition of done | BDD: each acceptance criterion becomes a Given/When/Then example, written as plain test code. Examples freeze at plan approval; changing one goes to the human |
| Q29 | Developer method | TDD: commit failing tests, then the code. The runtime runs the tests at both commits and logs the results. the verifier still checks independently (Q27) |
| Q30 | UI testing | Unit tests for logic, components in a real browser (Vitest browser mode), one Playwright flow per UI criterion, automated accessibility checks, screenshots in the PR. Find elements by role/label. Screenshot comparison later |
| Q31 | Role access | Access table in `agent-harness-layout-example.md`; no role holds push, PR or merge credentials |
| Q32 | Isolation | Developer and verifier jobs run in Docker containers without access to other host files or the internet |
| Q33 | Configurable policy | CoS routing/ask-the-human rules and retry limits live in versioned files, not code or prompts. The human can edit them at any time; examples in `agent-harness-layout-example.md` |
| Q34 | Integration | The runtime merges the developer's branch into the story branch, keeping every commit; the human may squash when merging the PR |
| Q35 | Conflicts | Go back to the developer to fix in its worktree; checks and verifier then restart on the new integrated commit |
| Q36 | Crash recovery | Restart the job from its last commit in a fresh worktree; uncommitted work is discarded |
| Q37 | Manual restart | The human picks a completed step; a new linked attempt starts there and the original history is untouched |
| Q38 | Verifier role | verifier is now verifier: it starts the app in its own environment and uses it like a real person. More than one verifier may check a PR in a loop, agreed as the workflow supports it. It reports findings back to the developer; the verifier never edits code |
| Q39 | Verifier prompt | Core prompt below |
| Q40 | Long-term goal | The two Michelin Kitchen documents (Blueprint and Implementation Document Pack) are the long-term goal; this plan is a step toward them. Decisions here stay in force until the human changes them one by one, tracked in `blueprint-comparison.md` |
| Q41 | Second architect | Ask the human when plan reworks reach the limit; the second architect comes with the Chief of Staff harness, not the foundation slice |
| Q42 | Story end state | Stories end at `ready-for-review` in the foundation slice; no code or PR sits behind it yet |
| Q43 | Stage names | Stages name the work in progress: triage, planning, plan-review, development, verification, ready-for-review; they replace the outline names in the state-machine sketch |
| Q44 | Limit semantics | A limit counts how many times work is sent back; the next send-back asks the human. Answering a limit question resets that counter |
| Q45 | Several stories | Allowed at once; each story has one open job and agents take the oldest first |
| Q46 | GitHub intake | The Hub polls a private GitHub Projects board through the GraphQL API and pulls the issues that sit in a configurable ready column and carry configurable labels. Read-only token from an environment variable (Q12); config file in the Q33 pattern; pull-only, the Hub never writes back; one issue becomes one story through `submitStory` with an optional `source` field on the `StorySubmitted` event; imports dedupe by issue identity |
| Q47 | Intake criteria and re-sync | Imported stories start with empty criteria; the triage stage fills them. Import once for now; recording GitHub edits as new events (e.g. `StoryUpdated`) is deferred work |
| Q48 | Intake build order | The poller is built after step 3 (the workflow), so pulled stories flow end to end as soon as the intake exists. Built 2026-12-27 |
| Q49 | Story repository | The repository an issue belongs to holds the code to modify. It is saved as the story's source and given to every job. Only repositories listed in the intake file are accepted |

Core verifier prompt (adapted from the user's version; the fix loop goes back
to the developer instead of the verifier editing code):

> Before you call this change verified, run the app in your own environment
> and use it like a real person. Exercise every acceptance criterion, click
> around, and look for regressions and bugs. Report everything you find; you
> do not fix code. When fixes come back, start fresh and check again until
> the build is clean or the retry limit is reached.

Role setup is folder-based: each role is an agent harness with its own
instructions, skills, declared data access, tool access and verification
contract. A shared runtime can supply the execution loop, while each harness
defines its role-specific behavior. The Hub/runtime selects a harness and
enforces its effective permissions; instructions alone cannot grant access.
Instance model settings and per-run worktrees are separate from harnesses.
Skills follow the [Agent Skills open format](https://agentskills.io/specification):
each skill has a `SKILL.md` with `name` and `description` metadata plus full
instructions, with optional scripts, references and assets. The runtime
discovers only metadata for skills available to a role, activates a matching
skill by loading its `SKILL.md`, and loads resources/runs code only as needed.
Skill instructions do not confer tool or data permissions. The project-specific
harness manifest's exact fields and loop/tool contracts remain open; role access
is agreed (Q31).
An illustrative folder tree is in `agent-harness-layout-example.md`.

The factory's GitHub home is distinct from repositories it will work on.
The first story is approved (`pilot-story.md`). The pilot target is `sample-task-api`, a small TypeScript/Fastify app in
a separate sibling folder, created for this purpose. A target on Azure
DevOps would require an ADO `ScmProvider`; GitHub-first remains the existing
provider decision.

## Workflow and replay

- `StoryRunStarted` records the repository, base commit SHA, story branch and
  run ID. Every code-changing agent uses its own branch/worktree; events
  record its input and resulting commit SHAs.
- Integration into the story branch has its own event and commit SHA. Checks
  and verifier run again on this integrated commit, not only in agent worktrees.
- Each story has an ordered, append-only event history. It must support both
  read-only reconstruction of decisions/state and controlled recovery from
  a chosen checkpoint as a new, linked attempt. A commit anchors code state;
  events and retained artifacts explain decisions and non-code effects.
  Re-running an AI step need not reproduce its original output.
- The CoS coordinates intent and routing; the Hub persists events and
  schedules jobs. Integration and recovery follow Q34-Q37; the exact event
  schema is still open (see questions).

## Ready-for-review bar (Q27)

verifier, on the integrated commit:

1. Tries each acceptance criterion against the running app with its own
   requests, before reading the developer's tests.
2. Runs the project's verify command itself.
3. Runs the new tests against the base commit; tests for new behavior must
   fail there.

The PR shows: each criterion with pass/fail and evidence; the verify result and
its commit SHA; flagged test changes; assumptions and uncertainties; and the
number of attempts.

## Repository layout

```
agentic-software-factory/         # pnpm workspace root
  package.json                   # workspace root, engines: node >=22
  pnpm-workspace.yaml
  .nvmrc                       # 22
  .gitignore                   # node_modules, dist, *.sqlite, secrets
  agents/
    chief-of-staff/            # role harness with skills/*/SKILL.md, policies/routing.yaml
    architect/
    developer/
    verifier/
    merge/
  config/
    agents/                    # per-instance role, model override, hub URL
    projects/                  # per-project verify command, protected files, overrides
    policies/limits.yaml       # retry limits enforced by the Hub
    secrets.example.json         # shape only; real secrets gitignored
  packages/
    shared/                    # types, zod schemas, queue protocol, state machine defs
    hub/                       # Fastify API + SQLite store + queue + registry + audit
    web/                       # React + Vite UI
    agent-runtime/             # agent process: register, heartbeat, claim, run role
    roles/                     # role execution code, separate from definitions
    providers/
      model/                   # ModelProvider iface + ollama impl (+ cloud later)
      scm/                     # ScmProvider iface + github impl (+ ado later)
    consensus/                 # ConsensusStrategy iface + judge-first impl
  docs/                        # per-package READMEs (kept true as things change)
```

Module boundaries enforce swappability: providers and consensus strategies are
selected by config; nothing outside their package imports a concrete impl.

## Data model sketch (SQLite)

- `stories` - id, title, description_original, acceptance_criteria, priority,
  status, project_id, created_at
- `story_runs` - story_id, run_id, repository, base_commit_sha, story_branch,
  started_at
- `story_field_provenance` - story_id, field, value, source (human|cos-agent),
  confidence 0-1, agent_id, created_at  (the Q10 audit trail)
- `agents` - id, role, model, status, last_seen, config_hash
- `queue` - id, story_id, role_target, type, payload JSON, state
  (pending/claimed/done/failed/dead), claimed_by, timestamps
- `candidates` - story_id, run_id, agent_id, worktree_path, branch,
  input_commit_sha, result_commit_sha, test_results, consensus_score
- `story_events` - story_id, sequence, run/attempt, type, actor, payload or
  artifact reference, timestamp; ordered event history and recovery anchors

## Story state machine (outline)

`new -> triaged -> plan_reviewed -> in_development -> integrated -> qa_verified
-> pr_ready -> pr_open -> merge_decision -> merged | rejected`

`merge_decision` is made by the human today (Q21). Replacing the decider must
not require changes to the stages before it.

Any state can escalate to `needs_human` (questions answered in the web UI).
A verifier rejection, integration conflicts, CI failures, retries and recovery need
explicit transitions before this outline becomes a complete state machine;
candidate consensus applies only if multiple code candidates are enabled.

## Implementation milestones (sequence to refine)

- **Foundation:** pnpm monorepo, SQLite Hub, registration, durable queue,
  event capture, inspect replay, API and basic web UI. Prove with an echo agent.
- **Linear slice:** CoS triage/routing -> architect(s) -> plan review -> one
  developer/worktree -> integration -> independent verifier -> reviewable PR.
  Define execution/verification and recovery contracts alongside this slice.
- **Expansion:** evaluate parallel code candidates and consensus after the
  linear slice works; extend providers, controlled re-drive, observability
  and multi-project support as needed.

These milestones are a proposed ordering, not a claim that the pilot,
security gates, verification bar, failure policy or PR-publishing mechanics
have been agreed. See `software-factory-questions.md`.
