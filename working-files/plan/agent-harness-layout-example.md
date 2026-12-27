# Example Agent Harness Layout

Status: illustrative harness structure; skill folders follow the
[Agent Skills open format](https://agentskills.io/specification). The
harness manifest is project-specific and not part of that standard.
The Michelin Kitchen `.docx` is read-only reference material.

```text
agentic-software-factory/
  agents/                         # versioned role harness definitions
    chief-of-staff/
      harness.yaml                 # project-specific role and access config
      instructions.md              # coordination and escalation boundaries
      skills/
        triage-story/
          SKILL.md                 # YAML name/description + full instructions
          references/              # optional, read only when needed
        choose-architect-route/
          SKILL.md
      policies/
        routing.yaml               # when to use two architects or ask the human
      checks/
        triage-complete.yaml       # required structured output checks
    architect/
      harness.yaml
      instructions.md
      skills/
        inspect-repository/
          SKILL.md
        plan-change/
          SKILL.md
      checks/
        plan-reviewable.yaml
    developer/
      harness.yaml
      instructions.md
      skills/
        implement-in-worktree/
          SKILL.md
          scripts/                 # optional, invoked only when needed
        run-fix-verify/
          SKILL.md
      checks/
        change-ready.yaml
    verifier/
      harness.yaml
      instructions.md
      skills/
        review-plan/
          SKILL.md
        verify-integrated-change/
          SKILL.md
          references/
        use-the-app/
          SKILL.md                # run the app in own container, browser pass
      checks/
        verdict-complete.yaml
    merge/                         # optional, later: candidate-code synthesis
      harness.yaml                 # NOT permission to merge a PR
      instructions.md
      skills/
        synthesize-candidates/
          SKILL.md
  config/
    agents/                        # agent instances: role, model override, Hub URL
      architect-local.example.yaml
    projects/                      # per-project settings and overrides
    policies/
      limits.yaml                  # retry limits, enforced by the Hub
  packages/
    hub/                           # queue, role catalog, events, authorization
    agent-runtime/                 # shared claim -> run -> verify -> report loop
    roles/                         # executable role-specific adapters, if needed
    providers/                     # model and SCM integrations
    shared/                        # input/output schemas, event types
  working-files/
    plan/                          # planning docs; not runtime agent data
```

The folders under `agents/` are **definitions**, not one folder per running
agent. Multiple architect instances may use the same harness with different
model configuration. A run pins its harness version and receives only the
story/project data granted for that job.

Each skill is its own directory with a required `SKILL.md` containing YAML
frontmatter (`name` and `description`) followed by instructions. Its optional
`scripts/`, `references/` and `assets/` are loaded or executed only as needed.
At startup, load only the name and description of skills **available to this
role**. When a task matches, load that skill's full `SKILL.md`; only then load
referenced files or execute bundled scripts if necessary. Do not eagerly
inject every skill into every agent's context.

For example, `agents/developer/skills/run-fix-verify/SKILL.md` begins:

```markdown
---
name: run-fix-verify
description: Run project checks, diagnose failures and repair a code change in the assigned worktree.
---

# Run, Fix, Verify

Use the project verification contract. Record commands, outcomes and the
resulting commit SHA for the story event log.
```

Example harness responsibilities (not final access policy):

| Harness | Skills | Data and tools | Required output |
|---------|--------|----------------|-----------------|
| Chief of Staff | Triage, clarify, route, escalate | Assigned story and relevant project context; no code writes | Annotated story and routing decision with reasons |
| Architect | Inspect, plan | Assigned repository snapshot and story; read-only repository access | Plan, risks and verification approach |
| Developer | Implement, test, fix | Assigned story, reviewed plan and isolated branch/worktree; scoped code tools | Resulting commit SHA, checks and evidence |
| Verifier | Review plan, verify integrated change, use the app | Plans, relevant artifacts and pinned integrated commit; independent checks; own disposable environment with a browser | Verdict, evidence and actionable failures; findings go to the developer, it never edits code |
| Merge (later) | Synthesize code candidates | Candidate outputs; constrained integration tools | Integrated candidate for fresh checks/verification |

## Role access (accepted, plan Q31) and draft manifest

The table is agreed. The YAML files below are still illustrative.

| Role | Story data | Repository | Commands | Network | Must pass to finish |
|------|------------|------------|----------|---------|---------------------|
| Chief of Staff | Read; add inferred fields; see story queue | Read | None | None | Triage output is complete |
| Architect | Read | Read | None | None | Plan covers every criterion |
| Verifier (plan review) | Read, plus plans | Read | None | None | Verdict with reasons |
| Developer | Read, plus approved plan | Write own worktree, except protected files | Project's allowed list | Local app only | Verify command; protected files unchanged |
| Verifier (browser pass) | Read; developer's tests only after own checks | Integrated commit in its own container; starts the app and uses it like a real person | Project's allowed list | Local app only | Evidence for every criterion plus regression findings |

No role holds Git push, PR or merge credentials (Q12, Q21). The runtime
installs dependencies and creates commits, so agents need neither.

```yaml
# agents/developer/harness.yaml
role: developer
version: 1
instructions: instructions.md
skills: [implement-in-worktree, run-fix-verify]
access:
  story: read
  plan: read
  repository: write-worktree
  commands: project          # allowed list comes from the target project
  network: local-app
checks:
  before_finish: [protected-files-unchanged, project-verify]
output: schemas/change-result.json
```

Project-specific facts stay in a per-project file held by the factory, so the
same role works on any repository and agents cannot edit the settings:

```yaml
# config/projects/sample-task-api.yaml
verify: pnpm verify
commands: [pnpm verify, pnpm typecheck, pnpm lint, pnpm test, pnpm build, pnpm start]
protected: [package.json, pnpm-lock.yaml, pnpm-workspace.yaml, eslint.config.js,
  tsconfig.json, tsconfig.build.json, AGENTS.md, "vitest.config.*", "vite.config.*"]
existing_tests: ["test/**"]     # changes are flagged, additions are fine
rules:
  - paths: [src/app.ts]
    file: rules/sample-task-api/http-routes.md
```

## Configurable policies (plan Q33)

Routing rules sit in the CoS folder because the CoS applies them. Limits sit in
`config/` because they span roles and the Hub enforces them. The values are
starting points to tune.

```yaml
# agents/chief-of-staff/policies/routing.yaml
two_architects_if_any:
  stored-data: Stored data or its format changes
  security: Touches login, permissions or secrets
  breaking-api: Breaks a public API
  cross-module: Changes several parts of the system
  design-choice: More than one reasonable design exists
ask_human_if_any:
  unclear-criteria: Criteria are missing, contradictory or untestable
  visible-choice: The answer would change what users see
  needs-permission: Needs a protected file, new dependency or irreversible action
  too-big: Too big for one PR; propose a split
```

```yaml
# config/policies/limits.yaml
plan_reworks: 2                     # then add a second architect
plan_reworks_with_two_architects: 1
developer_attempts: 5
verifier_rejections: 2
crash_retries: 2
```

- A project file may override either policy for that project.
- Each story uses the policy in force when it started; edits apply to the next
  story. The policy content used is saved with the run, so replay is accurate.
- Each decision logs the rule name that triggered it.
- The Hub validates edits and keeps the last valid version if a file is broken.
- Only the human changes policy. Agents may suggest changes with evidence.
- Rules enforced elsewhere (protected files, credentials, human merge) cannot be
  switched off here.

Runtime data (worktrees, test logs, artifacts, SQLite state and secrets) belongs
outside these versioned role folders. The Hub/runtime must enforce tool and
data grants; a `harness.yaml` declaration, skill metadata (including the
experimental `allowed-tools` field), or prompt cannot enforce access by
itself. Check permissions again when a skill's bundled script or reference
tries to access data. Store the harness/skill versions, input/output artifacts
and checks as story events so decisions can be inspected or safely re-driven.

Still open: exact manifest schema and whether skills can be shared between
roles. Developer and verifier jobs run in Docker containers (plan Q32).
