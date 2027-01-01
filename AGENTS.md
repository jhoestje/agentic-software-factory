# Working in this repository

- Install with `pnpm install --frozen-lockfile`.
- `pnpm verify` (build, lint, test) must pass before a change is complete.
- `packages/shared` holds the Hub protocol as zod schemas; the Hub and agents
  both use them.
- `packages/hub`: `src/store.ts` holds SQLite data and queue rules, `src/app.ts`
  HTTP routes, `src/role-catalog.ts` the roles, `src/limits.ts` the workflow
  limits from `config/policies/limits.yaml`. Change the database by adding to
  `migrations`, not by editing an entry that has been released.
- Stories: `src/workflow.ts` in the Hub holds the rules (what an event changes and
  what follows from it) and must not read the database, clock or files.
  `src/story-log.ts` holds the SQL. `HubStore` owns every transaction and records
  all story events through `#record`. Never change the meaning of a released event
  or a stored story state field; add an optional field or a new event type.
  Only the first line of a finding or review reason reaches the human's question
  (it may be posted on a public issue); put command output below it.
- Handoffs: `jobPayload` in `workflow.ts` decides what each role is told, and labels
  who wrote each part (`from`, `askedBy`). The critic and the verifier must never get
  an earlier verdict, an error text or a claim by the maker, such as the developer's
  summary or its commit message. The Hub's own questions quote reviews and errors, so
  only the role they are about gets their text.
- Story intake: `src/github-intake.ts`, `src/monday-intake.ts` and
  `src/azuredevops-intake.ts` pull ready items from GitHub Projects, monday.com
  boards and Azure DevOps WIQL queries; `src/intake.ts` (`CompositeIntake`) runs
  whichever ones are configured together. `src/comments.ts` shares the
  `#sf-ask-<sequence>-<hub>` / `#sf-reply-<sequence>-<hub>` / `#sf-got-<sequence>-<hub>`
  question/answer comment protocol across all three; a channel marks each
  comment `trusted` or not, and only trusted ones answer (on GitHub: owner,
  member, collaborator). `src/trace.ts` writes the `sf-trace` line and the lines
  around it in comments and pull requests; they may be public, so only ids,
  names, times and the story's questions and decisions go in, with model and human
  text as inline code. An answer not given on the GitHub issue (`HumanAnswered`
  without a `url`, or a story from elsewhere) is private and must never go in.
  `HumanAnswered.by` says who answered, for audits: `answerStory` requires it, and
  it must never reach a prompt, a log or a pull request. Each provider can also move
  a picked-up story's card to an in-progress column/state (`progress_column` /
  `progress_value` / `progress_state`; `Intake.markStarted`, fired on a triage
  claim) — those are a provider's only writes.
  Tokens (`HUB_GITHUB_TOKEN`, `HUB_MONDAY_TOKEN`, `HUB_ADO_TOKEN`) must never
  reach a log, an event, an API response or an agent.
- `packages/agent-runtime`: `src/agent.ts` is the register/claim/report loop,
  `src/roles.ts` maps a role to the code that does its work. `src/harness.ts`
  loads a role's `agents/<role>` folder and `src/model-role.ts` runs it through
  a `ModelProvider`. `src/developer.ts` is the developer's tool loop
  (read/write/run/question/finish) inside a Hub-made worktree;
  `src/chief-of-staff.ts` is the chief of staff's tool loop
  (`list_story_branches`/`create_story_branch`, `role_status`/`start_role`,
  then the triage result); a valid answer that skipped the crew check — and
  the story-branch check when the story has a repository — earns one
  reminder turn before it is accepted;
  `src/memory.ts` reads the human's notes for every model role (`config/memory/all/*.md`, then
  `config/memory/<owner>--<repo>/*.md`) on every job; agents never write them, and
  the chief of staff's decisions must land in `acceptanceCriteria` and the
  architect's in the plan, because later roles see nothing else. Results carry an
  optional `decisions` list (`inferred` at triage) for the pull request;
  `schemaForModel` shows it to models as required, since small ones skip optional
  fields;
  `src/projects.ts` loads `config/projects/<owner>--<repo>.yaml`, which sets
  the allowed commands, protected paths, optional write `scope` and
  `maxFileLines` god-file guard, and the verify gate. Its `verification` block
  runs setup commands, a `smoke` app and browser `ui` scenarios;
  `verification-process.ts` (`withApp`) starts each app — plus any `also`
  dependency apps, probed in order — on a free or pinned `port`, injects
  `ALSO_<n>_ORIGIN`, and stops everything when the check ends.
- `packages/providers`: the `ModelProvider` interface and its Ollama
  implementation. Providers turn messages into JSON that matches a schema.
- `packages/hub/src/repos.ts` keeps a bare clone per allowed repository and
  serves snapshots over `GET /repos/:owner/:name/context` and commit diffs
  over `GET /repos/:owner/:name/commits/:sha` (everything the commit adds to
  the default branch, so a fix is judged with the work before it). For each
  attempt at a development job it also creates a new detached worktree (`POST /jobs/:id/workspace`,
  recorded as a `WorkspaceReady` event) and pins the job's commit under
  `refs/factory/` (`POST /jobs/:id/workspace/commit`) so the verifier can
  check it later. Worktrees are never deleted; a failed job's error names
  the worktree to inspect.
  The token reaches git only as a per-call `http.extraHeader`; it never lands
  in a config, a remote URL, a log or an agent.
- Story branches live under `sf/*` on the remote. The chief of staff names a
  story's branch through `POST /jobs/:id/story-branch` (triage only); the Hub
  validates the name, refuses one that another story has or that already holds
  work, pushes with the credentials it alone holds and records
  `BranchCreated`. The development worktree checks out the branch tip, the
  pinned commit is pushed fast-forward-only (`BranchUpdated`), and
  `src/pull-requests.ts` opens a pull request once the story reaches
  ready-for-review (`PullRequestOpened`; idempotent, retried at Hub startup).
  A ready-for-review story that predates branches gets the fallback branch at
  its pinned commit there too. Merging always stays with the human.
- `packages/hub/src/spawn-agents.ts` (`AgentSpawner`) brings a role's agent
  process up when the triage job asks through `POST /jobs/:id/start-role`.
  It resolves the agent config by scanning `config/agents/*.json` for the
  role, stays idempotent against online agents plus a per-role cooldown, and
  delegates the actual spawn (its own console window on Windows) to
  `server.ts`. Spawned agents inherit the Hub's environment without its tokens
  (`src/hub-tokens.ts`; add any new Hub token there); the model only
  ever names a role.
- `agents/<role>`: versioned harness folders (`harness.yaml`, `instructions.md`,
  `skills/`, `checks/`). Access declared in a harness is a promise, not an
  enforcement; the runtime and Hub enforce what a job can do.
- `packages/web`: React UI, served by the Hub from `packages/web/dist`. `src/hub.ts`
  holds all calls to the Hub. A new API path must also go in the dev proxy in
  `vite.config.js`.
- Packages import each other's build output, so build before running vitest
  directly.
- Update the API table in `README.md` when the API changes.
- Decisions and open questions are in `working-files/plan/`.
