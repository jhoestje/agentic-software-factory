# Agent Team Design - Working Notes

Status: active design; update after each decision.
Last updated: 2026-12-24

## Resume here

Read `software-factory-plan.md` for the current vision and established
decisions, then `software-factory-questions.md` for unresolved choices.
`Michelin-starred-kitchen-factory.docx` is read-only reference material:
never edit it. Its self-merge example is not current behavior (plan Q21).

Local repository is connected to
`https://github.com/jhoestje/agentic-software-factory.git`:
`main` tracks `origin/main`. Git uses SHA-256 here (as on the remote).
The user committed the initial working files (`1f1e6ce`); later edits and new
files are uncommitted. Check `git status` for the current state.

Accepted: each role is a folder-based harness with its own skills and data
access, distinct from instance/model configuration and per-run worktrees.
Skills follow the Agent Skills open format: discover metadata, activate
matching `SKILL.md`, then load/execute optional resources only as needed.
Next discussion, in this order (recommended, not yet agreed):

1. Approve the proposed story in `pilot-story.md`. The pilot app exists at
   `C:\workspace\johoco\sample-task-api`: git initialized, nothing committed,
   no remote. It needs a first commit before worktrees can be used, and a
   GitHub repo before PRs. Match the remote's object format before committing
   (the factory remote uses SHA-256; the app was initialized with the default).
2. Verification contract for that pilot.
3. Agent engine: build our own loop or run an existing coding agent. Decide
   before the harness manifest, because it shapes the manifest.
4. Harness manifest and per-role grants, then CoS routing signals.
5. Integration method, failure paths and recovery.

Agreed 2026-12-24: human merges for now, as a replaceable step (plan Q21). The
supplied prompt, `verify.py` and `chief_of_staff_workflow.png` show autopilot
merge; treat that as a possible later state, not current behavior.

`chief-of-staff-prompt-draft.md` still needs user review; not accepted.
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
- For role setup, consider a project-specific manifest per `agents/<role>/`
  with instructions, eligible skills, allowed tools/data and verification
  checks. A shared execution engine can run distinct harnesses without
  duplicating orchestration code. Hub/runtime should enforce grants rather
  than trusting skill metadata or prose and record harness/skill versions
  with each story run. Details remain proposals.

- Merge step (Q21 details): define a `MergePolicy` interface like the other
  providers, with `human` first. Input: PR, integrated commit SHA, QA verdict
  and evidence. Output: approve/reject with reason and decider, logged as a
  story event. Approval applies only to that SHA. Record QA verdict alongside
  the human decision from the first story, to build evidence for automation.

## Agent engine and `.claude/` guidance (not yet accepted)

- Recommendation: put an `AgentEngine` interface in the runtime and trial
  Claude Code first for the pilot. The Hub keeps the queue, workflow, events,
  worktrees and merge step. Ollama documents running Claude Code on local
  models (64k+ context advised; some tool features unsupported), so Q4 could
  still hold. Not tested here.
- Harness folders stay the source of truth; an adapter generates engine config
  (role prompt, skills, permissions, hooks) for each run.
- Do not use engine subagents/workflows for the story flow (Hub could not
  log or recover the steps), or agent memory unless versioned with the run.
- Target repos may carry their own `.claude/` config and hooks; decide what a
  run may load. Keep secrets out of worktrees and `.worktreeinclude`.
- Sources: code.claude.com/docs/en/claude-directory,
  docs.ollama.com/integrations/claude-code

## Chief of Staff playbook review (not yet accepted)

- Adopt coordination-only, context packaging, duplicate/conflict detection,
  and a short recurring report of interventions and systemic failures.
- Adapt "spawn sub-agents": CoS proposes bounded routing and dependencies;
  Hub owns durable job dispatch, leases and permissions. Start with the
  agreed one-or-two-architect route, not arbitrary worker topology.
- Defer external connectors and multi-report root-cause grouping until the
  web intake and single-story path work. If added, authenticate sources,
  treat incoming text as untrusted, retain source links, and avoid merging
  unrelated acceptance criteria into one story.
- Autopilot merging and post-merge sampling are not used now; they are possible
  later through the replaceable merge step (Q21). Independent QA checks the
  integrated commit. The pasted
  numbered citations are not verified requirements.
- The supplied system prompt was adapted into
  `chief-of-staff-prompt-draft.md` for review. It preserves triage/routing
  and feedback while leaving Hub dispatch, permissions and PR merge outside
  CoS authority.

## Supplied `working-files/verify.py` review (file unchanged)

- Useful idea: one deterministic command with a pass/fail exit code.
- Not usable as a gate: `--fuzz` only sleeps and prints success; missing tests
  count as a pass; `--strict` is unused; lint/type stages only parse Python,
  while the factory is TypeScript. It ends with "ready for AUTOPILOT MERGE".
- Proposal: per-project verify command where missing or skipped checks fail,
  with structured results tied to the commit SHA.

## Restart practice

Update this file with only the next action and active recommendations. Move
accepted decisions into the plan; keep unresolved choices in the question
list. Do not turn a recommendation into an accepted decision without user
confirmation. Keep the Michelin Kitchen `.docx` read-only. This assistant
does not commit, push, or create/change PRs.
