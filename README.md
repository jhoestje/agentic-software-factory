# Agentic Software Factory

A locally hosted team of AI agents that is being built to take a written story
to a pull request that a human reviews and merges.

A central **Hub** queues the work. Each **agent** has one role, such as
architect or developer, and takes jobs for that role from the Hub.

> **Status: early development.** The job queue, the story workflow, the agent
> loop and a basic web UI work. Five model-backed roles carry a story from
> triage to a verified commit. `echo` still proves the plumbing.

| Works today | Planned |
|-------------|---------|
| Job queue that survives restarts | Stories in the web UI; for now they are only in the API |
| Stories that move from stage to stage, ask the human and keep a full history | Pull requests for the finished change |
| Stories pulled from a GitHub project | Containers around the commands a developer runs |
| Per-agent models through Ollama, OpenAI-compatible APIs or Anthropic | |
| Development in a Hub-made worktree, with allowed commands and a verify gate | Repositories served to agents beyond the intake list |
| Agent registration, heartbeats and crash recovery, web UI for agents and jobs | |

## Quick start

You need:

- Node.js 22.13 or newer (`.nvmrc` pins 22)
- pnpm 12.21.0, the version set in `package.json`
- Git 2.29 or newer, because this repository uses SHA-256 object IDs

```sh
git clone https://github.com/jhoestje/agentic-software-factory.git
cd agentic-software-factory
pnpm install --frozen-lockfile
pnpm verify
```

`pnpm verify` builds, lints and runs all tests. If it passes, start the Hub:

```sh
pnpm hub
```

In a second terminal, start the echo agent:

```sh
pnpm agent config/agents/echo-local.json
```

Open <http://127.0.0.1:4100>. The agent should show as online. Queue the example
job in the form, and it should become `done` within a few seconds.

### From zero to a first story

The echo agent proves the plumbing. To carry a real story to a pull request:

1. **Run a model.** The roles run on Ollama by default:

   ```sh
   ollama serve                  # if it is not running already
   ollama pull gpt-oss:20b       # once; the tag the agent files name
   ```

   Prefer a cloud provider? Set `provider`, `model` and `apiKeyEnv` in each
   agent file — see [Settings](#settings) — and export the key in the shell
   that starts the Hub.

2. **Give the Hub access to a target repository.** Put
   `HUB_GITHUB_TOKEN=<token>` in `.env` in this folder (git ignores it; only
   `pnpm hub` reads it). The token needs to read and push branches, open pull
   requests and read issues in the target repository.

3. **Describe the target project.** Copy
   [`config/projects/example.yaml`](config/projects/example.yaml) to
   `config/projects/<owner>--<repo>.yaml` and set its `verify` command, the
   commands the developer may run, and the protected paths. Without this file
   no development happens on that repository.

4. **Install the browser once, if the project checks UI.** Projects with
   `verification.ui` need Chromium on the verifier host:

   ```sh
   pnpm --filter @factory/agent-runtime exec playwright install chromium
   ```

   Or set `verification.ui.channel` to `msedge` or `chrome` in the project
   file to use an installed browser instead.

5. **Start the Hub and the agents.** One terminal each:

   ```sh
   pnpm hub                                             # terminal 1
   pnpm agent config/agents/chief-of-staff-local.json   # terminal 2
   ```

   The chief of staff can bring the other roles up by itself: when a story
   needs an architect, critic, developer or verifier that is offline, its
   `start_role` tool spawns the missing agent in its own console window on the
   Hub host. If you prefer to run them yourself, start one
   `pnpm agent config/agents/<role>-local.json` per terminal — all five roles
   must be online for a story to go end to end.

6. **Submit a story.** Either post one to the Hub:

   ```sh
   curl -X POST http://127.0.0.1:4100/stories -H "content-type: application/json" \
     -d '{"title":"...","description":"..."}'
   ```

   or configure intake from a GitHub project, monday.com or Azure DevOps —
   see the intake sections below.

7. **Watch and answer.** The web UI at <http://127.0.0.1:4100> shows the
   story moving through `triage` to `ready-for-review`. When a story needs
   you, answer its question in the UI or as a tagged comment on its issue.
   When the verifier passes, the Hub opens a pull request on the target
   repository. Merging always stays with you.

## How it works

```text
web UI --> Hub (API + SQLite queue) <-- agents ask for jobs and report results
```

1. An agent registers with the Hub under a role.
2. It asks for the oldest waiting job for that role.
3. While it works, it sends heartbeats to keep the job.
4. It reports the job as `done` or `failed`.

An agent that is silent for 30 seconds is offline and loses its job, which goes
back to the queue. A job lost three times becomes `dead`. A job the agent
reports as `failed` is not retried, unless it belongs to a story (see below).

### Stories

A submitted story moves through these stages. When a job ends, the Hub decides
what follows and queues the next one:

`triage` -> `planning` -> `plan-review` -> `development` -> `verification` -> `ready-for-review`

- A plan review can send the story back to planning, and verification can send it
  back to development. After the number of send-backs in
  [`limits.yaml`](config/policies/limits.yaml), the Hub asks the human instead.
- When an agent reports a failure or returns a result that breaks the rules, the
  Hub runs the stage again as a new job, up to `job_retries` times in a row. After
  that it asks the human.
- The Hub also asks the human when an agent has a question or is lost too often.
  The answer runs the same stage again.
- A story uses the limits that were in force when it was submitted.
- Every step is saved as an event that cannot be changed or deleted.

The result each stage must return is defined in
[`stories.ts`](packages/shared/src/stories.ts).

### Stories from a GitHub project

The Hub can pull issues from a GitHub project and queue each one for the chief of
staff. The repository an issue belongs to is the one whose code will be modified;
every job of the story receives it as `source.repository`. Nothing clones the
repository yet.

1. Copy [`github.example.yaml`](config/intake/github.example.yaml) to
   `config/intake/github.yaml` and fill in the project, column, labels and
   repositories.
2. Create a token:
   - **Project owned by an organization:** a fine-grained token with read-only
     access to the organization's Projects and to Issues in the repositories.
     Add Projects **write** if you set `progress_column`.
   - **Project owned by a personal account:** GitHub allows only a classic token
     here. It needs `read:project` (`project` with `progress_column`), and also
     `repo` for issues in private repositories. `repo` includes write access to
     all your repositories, so prefer an organization project if the
     repositories are private.
3. Put `HUB_GITHUB_TOKEN=<token>` in a file named `.env` in this folder. Git
   ignores it and only `pnpm hub` reads it.
4. Restart the Hub. Use real issues on the board, because drafts have no
   repository.

Each issue is imported once. Later edits on GitHub are not picked up. `GET /intake`
shows the latest pull, including ready items that were skipped and why. When the
chief of staff picks a story up, its card moves to the `progress_column` column
(if that is set — without it the board stays read-only).

The only other thing the Hub writes to GitHub is issue comments. When a story needs a
human, the question is posted on its issue tagged `#sf-ask-<sequence>-<hub>`; a reply
comment starting `#sf-reply-<sequence>-<hub>` feeds the answer back into the pipeline
on the next pull. `<hub>` is `hub_id` in the intake file, or the machine's
hostname — it names which hub asked, and keeps answers from reaching the wrong one
when several hubs watch the same repository. Comments without the tag are ignored, so normal discussion is
never read as an answer. Only the repository's owner, organization members and
collaborators can answer; a tagged reply from anyone else is ignored and noted in
the Hub's log. When an answer is picked up, the Hub confirms it on the
issue with a `#sf-got-<sequence>-<hub>` comment. The posted question link is kept in
the story's history (`QuestionPosted`).

Question and pick-up comments, and the pull request's description, also say where
they come from: which agent and model worked on the story, in which job, and a
last line to search for or parse:

```text
sf-trace event=question story=<id> question=12 reason=failure stage=development job=44 job_stage=development attempt=1 role=developer agent=dev-local model=gpt-oss:20b config=1a2b3c4d worktree=job-44-1 hub=my-hub at=2026-12-31T20:15:00.000Z
```

`question` and `answer` are event numbers in `GET /stories/<id>`, and `job` is the
number in `GET /jobs/<id>`. Anyone who can read the issue or pull request can read
this line.

The pull request also has a **Questions and decisions** list: what you were asked
and answered (with a link to the posted question), and what an agent settled
itself. Each entry names the role and job, and the note it came from or the
agent's own reason. Errors you were asked about are left out, because they may
quote command output.

An answer is shown there only when you gave it as a comment on the GitHub issue.
One given through the Hub's API, monday.com or Azure DevOps stays private: the list only
names the event to look up in `GET /stories/<id>`, and hides an agent's decision
that repeats such an answer word for word. Agents do work with your answers, so
one can still show in other words, or in the code and commit message itself.

#### What each role is told

The Hub puts each job together from the story's history, in code. No model writes
a summary for the next role, so none can color it. Every part says who wrote it,
in `from` or `askedBy`:

| Role | Gets, besides the story and your answers |
|---|---|
| Chief of staff | The criteria you entered |
| Architect | The criteria; on a rework also its previous plan and the critic's reasons |
| Critic | The criteria and the plan |
| Developer | The criteria and the plan; after a rejection also the verifier's findings |
| Verifier | The criteria, the plan, the diff, and the results of the checks it ran itself |

- A criterion is `from` `human` only when the chief of staff kept your exact words.
- The critic and the verifier never get an earlier verdict, an error message or the
  developer's summary (also not through the commit message), so they judge for themselves.
- When the Hub itself asked you something, because work was sent back too often or
  failed, only the role it was about gets the full question. The others read that the
  work stopped there, and your answer.
- A question a role asked is passed on as written, with the role's name.
- Comments in the code are part of the diff, so the verifier does see those.

#### Who answered

Every answer is saved with who gave it, so it can be audited. In
`GET /stories/<id>`, look at the `HumanAnswered` events:

```json
{ "sequence": 12, "answer": "...", "url": "<the comment>", "by": { "via": "github", "id": "<account id>", "name": "<login>", "verified": true } }
```

- `createdAt` on the event is when the Hub picked the answer up; the comment shows
  when it was written.
- `verified` is true when the person was signed in to GitHub, monday.com or Azure
  DevOps. The Hub has no sign-in, so an answer sent to `POST /stories/:id/answer`
  must carry a name in `answeredBy`, and is saved with `"verified": false`.
- A comment whose writer is not known, such as a deleted account, is not accepted
  as an answer.
- On GitHub, people with write access can edit someone else's comment. The Hub
  saves the writer, not the editor; the comment's own edit history shows that.
- The database refuses changes to and deletion of events, but someone with access
  to the file can get around that. Answers from before this was added have no `by`.

Names and account ids are personal data, and they stay in the history. Agents, logs
and pull requests do not get them.

### monday.com and Azure DevOps intake

The Hub can also pull stories and sync the same `#sf-ask` / `#sf-reply` / `#sf-got`
comment protocol with monday.com and Azure DevOps — alone or alongside GitHub:

- **monday.com:** copy [`monday.example.yaml`](config/intake/monday.example.yaml) to
  `config/intake/monday.yaml` (or set `HUB_MONDAY_INTAKE`), set `HUB_MONDAY_TOKEN`
  in `.env`. Pulls items whose status column matches `ready_value`; posts questions
  and reads answers as item updates. With `progress_value` set, a picked-up
  story's item moves to that label on the same column.
- **Azure DevOps:** copy [`azuredevops.example.yaml`](config/intake/azuredevops.example.yaml)
  to `config/intake/azuredevops.yaml` (or set `HUB_ADO_INTAKE`), set `HUB_ADO_TOKEN`
  (a PAT with Work Items read & write) in `.env`. Runs the configured WIQL query
  to pull ready work items; posts questions and reads answers as work item
  comments. With `progress_state` set, a picked-up story's work item moves to
  that state.

On both, anyone who can comment on the item can answer, so give access to the
board or project only to people you trust with that.

Both accept an optional `repository: owner/name` so roles still get a code snapshot
and worktree when `HUB_GITHUB_TOKEN` is set.

| Package | Contents |
|---------|----------|
| [`packages/shared`](packages/shared) | Request and response schemas used by the other packages |
| [`packages/hub`](packages/hub) | HTTP API, SQLite queue and role list |
| [`packages/agent-runtime`](packages/agent-runtime) | The agent process and the code that does each role's work |
| [`packages/providers`](packages/providers) | `ModelProvider`: the models that run role harnesses. Ollama today |
| [`packages/web`](packages/web) | React UI, served by the Hub |
| [`agents/`](agents) | Versioned role harnesses: instructions, skills and checks per role |

## Development

| Command | Purpose |
|---------|---------|
| `pnpm verify` | Build, lint and test; must pass before a change is complete |
| `pnpm test` | Compile and test only |
| `pnpm hub` | Build everything and start the Hub |
| `pnpm agent <config file>` | Start one agent |
| `pnpm web:dev` | Web UI that reloads on every change; needs `pnpm hub` running on port 4100 |

Packages use each other's build output. If you run `vitest` directly, run
`pnpm build` first.

Read [AGENTS.md](AGENTS.md) before changing code. It lists where things live and
the rules for database, API and UI changes, for people and coding agents alike.

### Settings

| Environment variable | Default | Purpose |
|----------------------|---------|---------|
| `HUB_PORT` | `4100` | Port the Hub listens on |
| `HUB_DB` | `data/hub.sqlite` | Database file |
| `HUB_LIMITS` | `config/policies/limits.yaml` | Workflow limits: how many times work may be sent back before the Hub asks the human. The Hub refuses to start when the file is unusable |
| `HUB_GITHUB_INTAKE` | `config/intake/github.yaml` | Which GitHub issues become stories. Without this file nothing is pulled |
| `HUB_GITHUB_TOKEN` | none | Token that can read the GitHub project and its issues |
| `HUB_WORKTREES` | `data/repos/worktrees` | Where the per-job worktrees the Hub checks out live. Put them outside this folder if you do not want them in sync tools or backups |

Each agent has a JSON file, such as
[`config/agents/echo-local.json`](config/agents/echo-local.json):

| Field | Purpose |
|-------|---------|
| `id` | Unique name; starting a second agent with the same `id` replaces the first |
| `role` | A role from the Hub's list |
| `hubUrl` | Address of the Hub |
| `model` | Model tag for roles that use a model, such as `gpt-oss:20b`. Shown in the UI |
| `provider` | `ollama` (default), `openai`, or `anthropic` |
| `modelUrl` | Optional API base URL. Defaults: `http://127.0.0.1:11434` for Ollama, `https://api.openai.com/v1` for OpenAI, `https://api.anthropic.com/v1` for Anthropic |
| `apiKeyEnv` | Name of an environment variable (not its value). Defaults to `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` for the matching provider. Ollama does not read a key |
| `harness` | The role's harness folder, default `agents/<role>` |

Existing agent files without `provider` keep using Ollama. Set `"provider": "openai"`
and change `"model"` to use an OpenAI model, or also set `"modelUrl"` (for example,
`https://your-gateway.example/v1`) for an OpenAI-compatible Chat Completions API.
For Claude, use `"provider": "anthropic"` with a Claude model ID. Use a
tool-capable model for the developer when possible.

`pnpm agent` inherits environment variables from the terminal or service that
launches it; it does not load `.env`. If you keep keys in a local, ignored
`.env` file, Node can load it explicitly:

```sh
pnpm exec tsc -b
node --env-file=.env packages/agent-runtime/dist/main.js config/agents/developer-local.json
```

Model keys go in authentication headers, not in prompts or Hub events. Before
using a cloud provider, make sure you are allowed to send it the repository
content and story data the agent uses. Configure an endpoint you trust.

### The chief of staff

The chief of staff triages stories: it turns the description into testable
acceptance criteria, or asks you the one question that unblocks the story. It
runs on a local model through Ollama:

```sh
ollama serve                        # if it is not running already
ollama pull gpt-oss:20b             # once; or set another "model" in the agent file
pnpm hub                            # terminal 1
pnpm agent config/agents/chief-of-staff-local.json   # terminal 2
```

Its behavior lives in [`agents/chief-of-staff/`](agents/chief-of-staff):
`harness.yaml` names the instructions, skills and checks that are joined into
the model's system prompt. Before its final answer it may use four scoped
tools — `list_story_branches` and `create_story_branch` to give the story its
remote `sf/*` branch (or adopt one that holds no work yet; a branch belongs to
one story only), and `role_status` /
`start_role` to bring a missing pipeline role's agent up in its own console
window on the Hub host. The Hub is the gateway: it validates names, pushes
branches, resolves agent configs and owns every credential and process; the
model only ever sends a name or a role. A story whose chief of staff names
no branch gets a `sf/<story>-<slug>` fallback at development time. A malformed
triage result is sent back for correction; a model that still cannot answer
after eight turns fails the job and the Hub asks the human. Everything sent
to the model and its reply is recorded in the story's events as
`ModelJobContext`. Spawned agents inherit the Hub's environment, except
`HUB_GITHUB_TOKEN`, `HUB_MONDAY_TOKEN` and `HUB_ADO_TOKEN` — set
`JAVA_HOME`, `PATH` and any model-provider keys in the Hub's shell, and keep
in mind a spawned agent keeps running after the Hub exits (it polls and
reconnects).

#### Project memory

So that you don't answer the same thing twice, write it down once in
[`config/memory/`](config/memory). Every `.md` file there is a note that joins the
prompt of the chief of staff, architect, critic, developer and verifier:

| Folder | Used for |
| --- | --- |
| `config/memory/all/` | Every story |
| `config/memory/<owner>--<repo>/` | Stories for that repository; wins over `all/` |

[`small-decisions.md`](config/memory/all/small-decisions.md) tells them to settle
things that are easy to change, such as wording, colors and defaults, with best
practices, and lists what they must still ask. Delete the file to be asked again.

Notes are read for every story, so an edit needs no restart. What the story or
your answers say wins over a note. A question is sent back to the model once to
be checked against the notes before it reaches you. The chief of
staff writes its decisions into the acceptance criteria, the architect into the
plan. Every choice is listed on the pull request; a note is named there only when
the agent was really given it. A developer that lists none is shown its own
change and asked once more. A note never counts as proof for the verifier. The
list is what the model reports, so still read the change. Keep the notes for one story under 12,000 characters in
total, and keep secrets out: notes go to the model and into the story's history,
and may be quoted in an issue or pull request. Set `"memory"` in the agent's
file to use another folder.

### The architect

The architect takes a triaged story in the `planning` stage and returns an
implementation plan for the developer: ordered steps, tests and the verify
command, with every acceptance criterion covered. Same model setup as the
chief of staff:

```sh
pnpm agent config/agents/architect-local.json
```

Its harness is [`agents/architect/`](agents/architect). It reads a snapshot
of the repository — file list plus the useful files, capped in size — and
marks whatever is still missing as assumptions; a separate critic still has
to approve the plan before development starts.

### The critic

The critic works only on `plan-review`, before development. It approves the
architect's plan or sends it back with reasons; each criterion needs concrete
steps and tests. Its harness is [`agents/critic/`](agents/critic).

```sh
pnpm agent config/agents/critic-local.json
```

### The verifier

The verifier works only on `verification`, after the developer finishes. It
runs the project's `verify` command independently in a separate detached
worktree at the exact developer commit. For an application, configure a
`verification.smoke` command and HTTP path in the project's YAML file. The
verifier starts that command in the foreground on a temporary loopback port,
checks for a successful HTTP response and stops the process. The command must
honor `HOST` and `PORT` (also exposed as `SERVER_ADDRESS` and `SERVER_PORT` for
Spring Boot). Use `verification.setup` for dependency installation or other
setup in the fresh checkout.

A `smoke` or `ui` app that needs other processes first (a backend before the
frontend) lists them under `also`: each one starts and is probed on its `path`
in order, then the checked app starts with their origins in `ALSO_1_ORIGIN`,
`ALSO_2_ORIGIN`, … and every process stops when the check ends. An app that
must sit on a fixed address — say a dev-server proxy pointing at
`localhost:8080` — pins it with `port`; omit `port` for a free one, which is
safe when several verifications run at the same time.

For generated UI, enable `verification.ui` in the project file. The
[`test-generated-ui` skill](agents/verifier/skills/test-generated-ui/SKILL.md)
uses evidence from headless Playwright scenarios against the running app. The
runtime opens each scenario in a fresh browser context and stops the browser
and app when verification ends. Install Chromium on the verifier host once:

```sh
pnpm --filter @factory/agent-runtime exec playwright install chromium
```

Alternatively set `verification.ui.channel` to `chrome` or `msedge` to use
an installed browser. See [`example.yaml`](config/projects/example.yaml) for
the project config. The app must listen on the supplied `HOST` and `PORT`,
or use `{host}` and `{port}` placeholders in the start command. Use
same-origin assets and APIs for browser scenarios. Steps can click, fill a
test value, assert a visible element by accessible role and name, assert the
URL path, assert visible page text (`text`), and assert a computed CSS
property of the element holding some text (`style`, e.g.
`background-color: rgb(255, 0, 0)`). Each scenario needs at least one
assertion. Never use real credentials in a scenario.

With `verification.ui.generate: true` the verifier model also writes
per-story browser checks from the acceptance criteria, plan and diff before
the app starts. They are validated against the same step schema — data, not
code — and run after the configured scenarios as `Generated UI check`
evidence. A malformed generation retries once, then fails the job.

Failed tests, smoke checks or browser scenarios send findings (with the end of
the output when a command or app failed) back to
development. After the configured checks pass, the verifier judges each
criterion using the diff and the evidence. If a required UI behavior was not
tested, the verifier asks for the missing check rather than treating an HTTP
response or unrelated scenario as proof.

```sh
pnpm agent config/agents/verifier-local.json
```

Its harness is [`agents/verifier/`](agents/verifier). The workflow also
refuses a `pass` that lacks a passed check for every criterion, so a
rubber-stamp cannot get through even if a model tries one. Start both the
critic and verifier to process the full workflow. Existing unfinished
`plan-review` jobs are routed to the critic after upgrading the Hub.

The `verification` section opts a project in to command execution by the
verifier. The model cannot choose commands. As with development, commands
run on the agent host, not in a sandbox; enable them only for trusted projects
in a local test environment.

### The developer

The developer takes an approved plan and works inside a **worktree the Hub
creates** for the job — a detached checkout of the story's repository, new for
every attempt. It
moves one tool call at a time: `read`, `write`, `run`, `question` and
`finish`. The runtime uses the provider's native tool calls, with a JSON
action in the assistant's text as a fallback. What it may do comes from
`config/projects/<owner>--<repo>.yaml`:
an allow-list of commands, a list of protected paths (a change to one is
refused, and undone at `finish` when a command made it), an optional write
`scope` (globs the developer may write; writes outside it are refused),
an optional `maxFileLines` god-file guard (a changed file over the cap
refuses `finish` until it is split), a `verify` command
that must pass before `finish` commits the work, and `turns` — how many tool
calls a job may make before it is given up as stuck (default 60; the loop
ends early on `finish` or `question`, so it is a thrash guard, not a
budget). Three unreadable model replies in a row also end the job. The worktree sits on the story's `sf/*` branch tip, the commit is
pinned under `refs/factory/` so the verifier can check it later, and the
Hub pushes it to the story's branch (fast-forward only). When the verifier
passes and the story reaches ready-for-review, the Hub opens a pull request
from that branch through the GitHub token; a story that finished before
branches existed gets its fallback branch at the verified commit first.
Merging always stays with you.

```sh
pnpm agent config/agents/developer-local.json
```

Its harness is [`agents/developer/`](agents/developer); the tool loop is
[`developer.ts`](packages/agent-runtime/src/developer.ts). Copy
[`config/projects/example.yaml`](config/projects/example.yaml) to set up
another repository. The commands still run in the agent's own process — a
container around them is planned (Q32).

### Make a role work

The Hub lists the roles in
[`role-catalog.ts`](packages/hub/src/role-catalog.ts) and all of them have
code behind them. To add another, give it an entry in
[`roles.ts`](packages/agent-runtime/src/roles.ts) — for a model-backed role,
add its harness under `agents/<role>` and reuse `modelRole` — plus an agent
file in `config/agents/`. A handler receives a job and returns a JSON result;
it must stop when its abort signal fires.

## Hub API

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/` | Web UI |
| GET | `/health` | Hub is up |
| GET | `/roles` | Role catalog |
| GET | `/agents` | Agents and whether they are online |
| POST | `/agents/register` | Start a session; ends the agent's earlier one |
| POST | `/agents/:id/heartbeat` | Stay online and keep the current job |
| POST | `/agents/:id/claim` | Take the oldest pending job for the agent's role |
| POST | `/agents/:id/deregister` | Go offline and hand back an unfinished job |
| GET | `/jobs`, `/jobs?state=pending`, `/jobs/:id` | Inspect the queue |
| POST | `/jobs` | Queue a job |
| POST | `/jobs/:id/context` | Record what a job sent a model and its reply |
| POST | `/jobs/:id/story-branch` | Give the story its `sf/*` remote branch (triage job only); the Hub pushes it |
| POST | `/jobs/:id/start-role` | Bring a role's agent up on the Hub host in its own window (triage job only) |
| POST | `/jobs/:id/workspace` | Create a development worktree on the story's branch (or check out a story verification job's developer commit in a separate worktree) |
| POST | `/jobs/:id/workspace/commit` | Pin the commit a development job produced and push it to the story's branch |
| GET | `/repos/:owner/:name/context` | Read-only snapshot of an allowed repository: file list and contents |
| GET | `/repos/:owner/:name/commits/:sha` | Everything a commit adds to the default branch, as one diff |
| GET | `/repos/:owner/:name/factory-branches` | The repository's `sf/*` story branches |
| POST | `/jobs/:id/report` | Record `done` or `failed` |
| GET | `/stories` | Stories, their stage and whether they need the human |
| POST | `/stories` | Submit a story (title, description, optional criteria) and queue its first job |
| GET | `/stories/:id` | One story, its open question and its event history |
| POST | `/stories/:id/answer` | Answer the open question, named by its `sequence`; `answeredBy` says who you are |
| GET | `/intake` | Whether story intake is on, and its latest pull |
| POST | `/intake/pull` | Pull from the configured story sources now |

For example, in a POSIX shell such as Git Bash:

```sh
curl -X POST http://127.0.0.1:4100/jobs -H "content-type: application/json" -d '{"role":"echo","type":"ping","payload":"hello"}'
curl http://127.0.0.1:4100/jobs
```

## Security

The Hub has no authentication. It listens only on 127.0.0.1, so do not expose it
to a network. Job contents are stored unencrypted in the database file, so keep
secrets and personal data out of them.

## Project plans

- [Plan and decisions](working-files/plan/software-factory-plan.md)
- [Open questions](working-files/plan/software-factory-questions.md)

These describe where the project is going. Where they differ from this README,
the README describes what works today.
