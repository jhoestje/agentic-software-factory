# Blueprint vs Plan - Conflicts and Direction Differences

Status: discussion document, created and last revised 2026-12-26. Compares
the plan against the two Michelin Kitchen documents.

- **Plan** means `software-factory-plan.md`, with its supporting files
  `agent-harness-layout-example.md`, `pilot-story.md`,
  `software-factory-questions.md` and `agent-team-working.md` ("working
  notes").
- **Blueprint** means `Autonomous AI Michelin Software Kitchen Blueprint.md`.
- **Pack** means `Autonomous AI Michelin Kitchen Implementation Document
  Pack.md`.

Purpose: work through each item one by one. For each item, decide:

- **Adopt** - change the plan toward the blueprint direction
- **Defer** - accept the blueprint direction as a later trust-ladder step,
  record it in `software-factory-questions.md`
- **Reject** - consciously differ from the blueprint, record the decision
  and reasoning in `software-factory-plan.md`

"Leaning" records what the working notes already recommend. Those notes are
marked "not yet accepted", so a leaning is not a decision.

Items 1-9 are ordered roughly by impact. Items 10-16 were added in a later
review and are not ranked against them.

---

## 1. Merge authority: agent self-merge vs human merge

| | |
|---|---|
| Blueprint/Pack | Agents merge their own PRs when verification reaches 100% ("autopilot"). In the Pack, `verify.py` returning exit code 0 authorizes the merge. |
| Plan | The human owns publication and merge (Vision, step 6). Merge approval is a replaceable step with human approval as the only implementation for now; automation needs an explicit human decision (Q21). No role holds push, PR or merge credentials (Q31). |

Conflict today, but not a permanent one: the plan already allows for automating
the merge later. The questions file lists "Automated merge" under "Later or
scope-dependent", including what evidence would justify it.

Leaning: defer. The working notes call autopilot merging "possible later
through the replaceable merge step".

Decision (2026-12-26): **defer** until the single-story path works. Tracked in
`software-factory-questions.md`.

---

## 2. Review timing: pre-merge blocking vs post-merge sampling

| | |
|---|---|
| Blueprint/Pack | Human quality control is post-merge: sample landed commits each morning (10-20% in the Pack), then improve lints, types and skills. |
| Plan | Human reviews each PR before merge (ready-for-review bar Q27, PR evidence). No post-merge sampling process exists. |

Related to item 1 but separable: even with human merge, the accepted plan does
not say how the Head Chef improves the system from what reviews turn up. The
closest thing is unaccepted: the working notes recommend a short recurring
report of interventions and systemic failures, and the draft CoS prompt
includes one.

Leaning: defer sampling; adopt the recurring report.

Decision (2026-12-26): **defer** until the single-story path works. Tracked in
`software-factory-questions.md`.

---

## 3. Credentials and isolation: cloud-connected agents vs locked-down local

| | |
|---|---|
| Blueprint/Pack | Cloud-based coordinator agents (such as Cursor Projects), connectors to Slack/Linear/X/email, agents with enough access to merge PRs. |
| Plan | Locally hosted Hub, 127.0.0.1 and no auth by default, LAN-capable (Q11). Only the PR gateway holds write credentials (Q12); no role does (Q31). Developer and verifier jobs run in Docker containers without internet access (Q32). |

Conflict: the blueprint assumes network-connected agents that can write to the
main branch; the plan gives no agent role that access. The threat model and
deployment target differ. The blueprint isolates *context* by directory but
says nothing about security isolation.

The plan does not rule out every cloud part: cloud model providers are
pluggable (Q4), and connectors could be added to the Hub (item 5).

Decision: _open_

---

## 4. Orchestration: stage folders and agent chains vs Hub queue and events

| | |
|---|---|
| Blueprint | Simple directories and plain-text files, preferred over "heavy, opaque agent orchestration frameworks". |
| Pack | Stage directories inside the target repo (`01_ingest/` to `04_verification/`), `context.md` as stage prompts, state saved in those folders. The CoS spawns sub-agents, and the developer triggers the verifier directly. |
| Plan | SQLite queue owned by the Hub (Q2); agents claim jobs (Q2), work in git worktrees and never dispatch each other. The CoS coordinates routing; the Hub schedules jobs. State is an append-only event history. The runtime is our own (Q22). |

Conflicts:

- **State:** the plan keeps pipeline state in SQLite, not in stage folders, and
  puts no `01_ingest`-style directories into target repositories. The Pack uses
  fixed file names (such as `issue_summary.md`) and does not say how two
  stories in progress stay apart.
- **Dispatch:** in the plan an agent can propose the next step but not start it.

Partial alignment: the plan adopts folder-based role harnesses, on-demand
`SKILL.md` loading and path-scoped rules (Q24). That applies the same idea to
role definitions rather than pipeline stages.

Leaning: keep Hub dispatch. The working notes adapt "spawn sub-agents" to the
CoS proposing routing while the Hub owns dispatch, leases and permissions.

Decision: _open_

---

## 5. Intake: outer-loop connectors vs manual single-story entry

| | |
|---|---|
| Blueprint/Pack | The outer loop is central: connectors stream Slack/Linear/email/X payloads; the CoS buffers them, finds macro patterns across many tickets, then delegates. The Pack condenses tickets into a single macro issue summary. |
| Plan | A human adds one story at a time in the web UI. The CoS clarifies it, keeps the original text distinct and records confidence for anything it infers (Q10). No connectors or buffering. |

Connectors are a gap, not a conflict: manual intake can coexist with them.
Condensing tickets into one issue does pull against the plan, which keeps each
story's original text and acceptance criteria traceable.

Leaning: defer until web intake and the single-story path work. The working
notes add conditions: authenticate sources, treat incoming text as untrusted,
keep source links, and do not merge unrelated acceptance criteria into one
story.

Decision (2026-12-26): **defer** until the single-story path works. Tracked in
`software-factory-questions.md`.

---

## 6. Skill mining and compounding intelligence

| | |
|---|---|
| Blueprint/Pack | Audit chat transcripts, extract standard procedures and publish them as markdown skills that future agents pick up automatically (the "recall" pattern). Saved as flat files, such as `.cursor/skills/skill_name.md`. |
| Plan | Agent Skills open format: one folder per skill with a `SKILL.md`, held in a versioned role harness. A run pins its harness version. No transcript mining or skill-extraction workflow. |

Mostly a gap, with two conflicts if it is adopted:

- **Format and location:** flat `.cursor/skills` files do not fit the per-role
  skill folders.
- **Activation:** automatic pickup does not fit pinned harness versions. A mined
  skill would have to arrive as a new harness version.

Starting point: the draft CoS prompt (not accepted) already suggests codebase
rules, verification skills or tooling when patterns recur.

Decision (2026-12-26): **defer** until the single-story path works. Tracked in
`software-factory-questions.md`.

---

## 7. Verification rigor: plan mostly exceeds blueprint

| | |
|---|---|
| Blueprint/Pack | `verify.py` quality gate, TDD, browser fuzzing by verifier ensembles, hill climbing, no tautological tests. |
| Plan | Acceptance examples frozen at plan approval (Q28), failing tests committed first (Q29), new-behavior tests must fail on the base commit and evidence is required per criterion (Q27), check protection (Q26), verification on the integrated commit (Q8), more than one verifier possible (Q38). |

The overall direction matches, and the plan is stricter and more specific. In
both, the verifier exercises the app and sends findings back to the developer.
The plan also states that the verifier never edits code. The differences that
do need a decision are separate items: check ownership (10), loop limits (11)
and test method (13).

**Do not adopt the Pack's `verify.py` as a gate.** Its lint, test and fuzzing
checks only print "passed"; its one real check compiles the script itself.
Combined with item 1 it would merge broken code. The separate
`working-files/verify.py` is also unusable as a gate; the working notes explain
why. The plan uses each project's own verify command instead (Q23).

No decision needed on the overall direction.

---

## 8. Architect stage: one architect vs reviewed plans

| | |
|---|---|
| Blueprint/Pack | One Architect sub-agent defines types and feature directories, writes interface definitions to `02_architecture/schema.json`, then exits. No independent plan review. |
| Plan | One architect by default, or two independent architects when warranted (Q33). An independent reviewer challenges or selects the plan before implementation. The architect has read-only repository access (Q31). |

The number of architects and the extra review are a difference in emphasis. The
architect's output is a conflict: in the Pack it writes contracts into the
repository, while in the plan it produces a plan and the developer writes all
code. Lint rules written by the architect are covered in item 10.

Decision: _open_ (whether the architect may produce interface definitions, and
in what form)

---

## 9. Scale ambition

| | |
|---|---|
| Blueprint | Thousands of PRs per month, 24/7 "dark factory". |
| Plan | One story to one reviewable PR with bounded retries; parallel candidates and consensus come after the linear slice works. |

How the plan lines up with the blueprint's six phases:

| Phase | In the plan |
|-------|-------------|
| 1. Constrained codebase | Partly: checks are protected (Q26) and rules can be path-scoped (Q24), but no required code structure (item 14) |
| 2. Verification | Mostly covered, often more strictly (item 7) |
| 3. Determinism, progressive disclosure | Mostly covered: runtime-run checks (Q23), on-demand skills |
| 4. Inner and outer loops | Partly: CoS coordination, but no connectors (item 5) |
| 5. Autopilot | Not now; the merge step is replaceable (items 1 and 2) |
| 6. Skill mining | Not covered (item 6) |

The plan orders parallelism after the linear slice but sets no throughput
target.

Decision (2026-12-26): **defer** until the single-story path works. Tracked in
`software-factory-questions.md`.

---

## 10. Check ownership: agents write lint rules vs protected checks

| | |
|---|---|
| Blueprint/Pack | Turn observed agent mistakes into lint rules. The Pack tells the Architect agent to write them. |
| Plan | The developer cannot change verify scripts, lint rules or compiler settings; a story that needs to goes to the human (Q26). The architect is read-only (Q31). |

Conflict: no agent role in the plan can do what the Pack asks of the architect.
The goal is compatible, though: an agent could propose a rule for the human to
approve.

Decision: _open_

---

## 11. Fix loop: until 100% vs bounded with escalation

| | |
|---|---|
| Blueprint/Pack | Hill climbing: iterate until verification passes at 100%, without human intervention. No attempt limit is given. |
| Plan | Bounded loop (Q8) with retry limits in versioned files (Q33). Starting values: 5 developer attempts, 2 verifier rejections. Any state can escalate to `needs_human`. |

Conflict: the plan treats a stuck loop as a reason to stop or ask; the
blueprint has no such exit. The same difference shows earlier in the flow,
where the plan sends unclear criteria and visible product choices to the human.

Decision: _open_

---

## 12. Boundaries: prompt instructions vs runtime enforcement

| | |
|---|---|
| Pack | Limits are written into prompts, such as "Edit code ONLY within your assigned feature directory" and "Read ONLY the local `context.md`". |
| Plan | Each role's access is defined in settings the runtime enforces, separate from its instructions (Q25). Instructions alone cannot grant access. |

Conflict in mechanism, not intent. The Blueprint does favor hard enforcement
for code patterns, through lints and types, but not for agent access.

Decision: _open_

---

## 13. Test method: tests alongside code vs failing tests first

| | |
|---|---|
| Blueprint/Pack | The Blueprint calls for TDD, but the Pack's Stage 3 says to write unit tests alongside feature code. Verifiers fuzz the UI and introduce edge-case inputs. |
| Plan | Failing tests are committed first, and the runtime runs the tests at both commits (Q29). The verifier tries each criterion itself before reading the developer's tests (Q27) and looks for regressions (Q38, Q39). |

Two points:

- **Order:** the Pack is looser than both the plan and its own Blueprint.
- **Fuzzing:** the plan has no explicit edge-case or fuzzing step. This is the
  one place in verification where the blueprint asks for more.

Decision: _open_

---

## 14. Codebase shape: required structure vs any repository

| | |
|---|---|
| Blueprint/Pack | Constrain the codebase before deploying agents: one directory per feature, automatic registration, strict type narrowing, no "god files". The Pack limits files to 300 lines. |
| Plan | Works on a configurable target repository (Q5) through its verify command, protected files and path-scoped rules (Q23, Q24, Q26). No required structure. |

A gap that could become a conflict: requiring this structure would limit which
repositories the factory can take on. Path-scoped rules could carry such
conventions for projects that want them.

Decision: _open_

---

## 15. Parallel work: separate tasks vs competing attempts

| | |
|---|---|
| Blueprint/Pack | The CoS picks a topology: parallel workers for independent features or fixes, or a sequential chain. |
| Plan | Later parallelism means several candidates for the *same* story, compared through a consensus step (Q6, Q7). A story too big for one PR goes to the human with a proposed split. |

Different directions under the same word: the blueprint uses parallelism for
throughput, the plan for quality. The plan does not say whether several stories
may run at once.

Leaning: start with the agreed one-or-two-architect route, not arbitrary worker
topology (working notes).

Decision: _open_

---

## 16. Platform: hosted agent products vs own runtime and local models

| | |
|---|---|
| Blueprint/Pack | Modeled on GrokBot, Cursor Projects and the pstack skill library. The Pack's scripts are Python. |
| Plan | Own `agent-runtime`; existing coding agents are reference material, not a dependency (Q22). Ollama first, cloud providers pluggable (Q4). Node/TypeScript (Q1). |

This limits item 9 in practice: the working notes record one 24 GB GPU that
fits one of the larger models at a time, so roles using different models have
to swap.

Decision: _open_

---

## Meta-decision

Before the individual items, one question frames all of them:

**Are the blueprint documents the aspirational north star (and the plan a
trust-ladder step toward them), or reference material to borrow from?**

Decision (2026-12-26): **long-term goal.** The plan is a step toward the
blueprint. Recorded as plan Q40.

What this means for the items above:

- "Defer" is the default where the plan does not go as far as the blueprint
  yet. "Reject" needs a stated reason.
- It does not settle any item by itself. Each stays open until decided.
- Current plan decisions stay in force until changed, including human merge
  (Q21) and no credentials for agent roles (Q31).

---

## Coverage in the questions file

Already tracked in `software-factory-questions.md`:

- Automated merge evidence and reversal (item 1)
- Post-merge sampling (item 2)
- Connectors and intake buffering (item 5)
- Skill mining (item 6)
- Scale (item 9)
- When parallel code candidates add value (item 15, same-story candidates only)
- Intervention metrics, under "Operations" (item 2, partially)

Not tracked, candidates to add depending on decisions:

- Whether the architect may produce interface definitions (item 8)
- How agents propose lint rules or other check changes (item 10)
- Edge-case testing or fuzzing by the verifier (item 13)
- Code structure conventions for target projects (item 14)
- Running several stories at once (item 15)
