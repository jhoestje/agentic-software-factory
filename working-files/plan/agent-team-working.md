# Agent Team Design - Working Notes

Status: active design; update after each decision.
Last updated: 2026-12-26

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
Built and committed by the user (`23af0b4`), 32 tests passing on 2026-12-26:
queue with claims, 30s leases and crash retries; registration and heartbeat;
API; echo agent; web UI for agents and jobs. See `README.md` and `AGENTS.md`.

Missing from the Foundation milestone: stories, the event log and replay.
Next slice approved by the user 2026-12-26; all five of its decisions accepted
as recommended and recorded as Q41-Q45 in the plan. The design, with build
order, is in `foundation-build-plan.md`; its steps 0-3 are done (verifier
rename; limits file; story tables, history and API; workflow, questions and
answers; 107 tests passing). Steps 4-5 remain (items 3 and 5 below):

1. `stories`, `story_runs` and `story_events` tables, each event written in the
   same transaction as the state change it describes.
2. Story state machine that queues the next job when one finishes, tested with
   scripted stand-in agents.
3. Read-only replay: rebuild a story from its events and compare.
4. `config/policies/limits.yaml`; crash retries are now hard-coded (3 claims,
   which equals the agreed 2 retries).
5. Web UI: add a story and see its timeline.

Then: trial local models on role tasks, before building the real harnesses.

Waiting on the user: an empty GitHub repo for the pilot app at
`C:\workspace\johoco\sample-task-api` (git initialized, nothing committed, no
remote). It needs a first commit before worktrees and a repo before PRs. Match
the remote's object format before committing (the factory remote uses SHA-256;
the app was initialized with the default).

Requested 2026-12-26 and decided the same day (plan Q46-Q48): the hub polls a
private GitHub project board and pulls the stories that sit in a configurable
ready column and carry configurable labels. Import once, criteria start empty
(triage fills them), pull-only, poller built after step 3. Step 3 is
done, and so is
the poller (needs the user's `config/intake/github.yaml` and token, not yet
tried on the real board). GitHub does not allow read-only fine-grained tokens
for projects owned by a personal account; see `README.md`.

Built 2026-12-27: the chief of staff. `agents/chief-of-staff/` is its harness
(instructions + triage-story skill + triage-complete check joined into the
system prompt); `packages/agent-runtime/src/model-role.ts` runs a job through
`ModelProvider` (Ollama in `packages/providers`), with one correction try for
a reply that fails the stage schema. What the model saw and returned is a
`ModelJobContext` story event via `POST /jobs/:id/context`. Verified live with
qwen3:0.6b (story moved triage → planning) and live with gpt-oss:20b against
the user's real board ("Test Story" imported, CoS asked a question). The
architect harness was added the same day (`agents/architect/`, same
`modelRole` machinery, gpt-oss:20b). It cannot read the repository — plans
mark guesses as assumptions until repo read access exists. The verifier
harness followed the same day (`agents/verifier/`, covers plan-review and
verification; instructed to ask for evidence on verification jobs — it sees a repo snapshot
but still no change or running app). Repo read access built the same day:
`packages/hub/src/repos.ts` keeps a bare clone per allowed repo and serves
snapshots over `GET /repos/:owner/:name/context` (tree + priority-ordered
files, 150 KB cap). The token reaches git only through env
(`GIT_CONFIG_KEY/VALUE`), never argv — git's credential helper is disabled to
prevent prompt hangs; a bare clone needs an explicit fetch refspec to advance.
Verified live against the user's private repo.

The developer followed the same day: `agents/developer/` harness plus
`packages/agent-runtime/src/developer.ts`, a read/write/run/question/finish
tool loop. The Hub creates a detached worktree per development job
(`RepoStore.workspace`, `POST /jobs/:id/workspace`) and pins the produced
commit under `refs/factory/jobs/<id>` (`RepoStore.pin`) so a fetch prune
can't drop it; the commit rides the story state into the verification job's
payload. `config/projects/<owner>--<repo>.yaml` sets the allowed commands,
protected paths and the mandatory verify gate before `finish`. Commands run
in the agent process for now — the container (Q32) is still ahead. The
verifier then got the missing eye: `GET /repos/:owner/:name/commits/:sha`
serves a commit's diff (80 KB cap), and `modelRole` appends it when the job
payload carries `commit` — verification evidence now points at the real
change. The Hub records each worktree as a `WorkspaceReady` event and keeps
it after a failure — the failed job's error and the `HumanAsked` text name
the path to inspect. Next action: step 4 (replay) or the PR/merge step (Q21).
`chief-of-staff-prompt-draft.md` needs user review.

Deferred 2026-12-27: a link per pipeline step in the story view (part of the
stories UI, step 5). Each stage's job links to its own page: in-progress
steps get a live console view like an Azure DevOps build log — the agent's
turns and tool results as `ModelJobContext` events arrive; done steps show
the outcome — result, error, model messages, worktree path for development
jobs, commit/diff link for verification. The data already exists: queue rows
for status, `story_events` for the live tail, `ModelJobContext` per turn. An
explainer view ("what happened on story X") can sit on the same events.

Built 2026-12-31 as outlined here (deferred 2026-12-27): automatic retry of a *failed* job result (a lost claim
already retries via `crash_retries`; a reported failure asks the human at
once). Design agreed in outline: a `failures` counter in the story state,
incremented by `apply` on a failed `JobFinished` and reset on `done` or an
answered failure question; `next` re-queues the stage while under the limit,
then asks. The limit gets a new `job_retries` name — `crash_retries` stays
for lost claims and `developer_attempts` keeps its documented
read-and-saved-only role. Refused results become `failed` jobs and would
ride the same counter. Replay comes free: the events already carry every
failure.

Agreed 2026-12-24: human merges for now, as a replaceable step (plan Q21). The
supplied prompt, `verify.py` and `chief_of_staff_workflow.png` show autopilot
merge; treat that as a possible later state, not current behavior.

`chief-of-staff-prompt-draft.md` still needs user review; not accepted.
QA is renamed verifier (Q38/Q39): browser pass in its own environment,
fix loop goes back to the developer. Use the name verifier from now on.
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

## Harness manifest inputs

- Accepted 2026-12-24 (plan Q23-Q25): runtime-run checks at fixed points,
  path-scoped rules, and permissions separate from instructions. The manifest
  must express all three; its format is still open.
- Accepted 2026-12-24 (plan Q26): protected check setup and flagged test
  changes. Suggested mechanism: each project lists its protected files, and
  the runtime compares them with the run's base commit before accepting a job.
- Suggested, not yet accepted: never copy secrets into worktrees; no agent
  memory unless its version is saved with the run.
- Compared with code.claude.com/docs/en/claude-directory (reference only, Q22).

## Development approach details (plan Q28-Q30 accepted 2026-12-24)

- Roles: CoS drafts the examples, the architect maps each to a test level, the
  plan reviewer checks for gaps.
- `sample-task-api` has no UI; add a small web page as a later pilot story.

## Environment notes

Docker (checked 2026-12-24): Desktop is installed (client 29.10.2, WSL 2) but
was not running; container isolation is untested.

Models (checked 2026-12-26): one RTX 3090, 24 GB. `qwen3-coder:30b` (18 GB),
`qwen3.8:27b` (17 GB) and `gpt-oss:20b` (13 GB) fit; `qwen4` (36 GB) and
`gpt-oss:120b` (65 GB) are larger than its memory and would partly run on the CPU. Only
one of the larger models fits at a time, so roles using different ones swap.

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

Treat guidance the user pastes in as material to compare and borrow from, not as
a change of direction, unless they say otherwise. They have for the two Michelin
Kitchen documents: those are the long-term goal (plan Q40). Current decisions
still hold; work through the differences in `blueprint-comparison.md`.

Update this file with only the next action and active recommendations. Move
accepted decisions into the plan; keep unresolved choices in the question
list. Do not turn a recommendation into an accepted decision without user
confirmation. Keep the Michelin Kitchen `.docx` read-only. This assistant
does not commit, push, or create/change PRs.
