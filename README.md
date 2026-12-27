# Agentic Software Factory

A locally hosted team of AI agents that is being built to take a written story
to a pull request that a human reviews and merges.

A central **Hub** queues the work. Each **agent** has one role, such as
architect or developer, and takes jobs for that role from the Hub.

> **Status: early development.** The job queue, the agent loop and a basic web UI
> work. No AI model is connected yet: the only working agent is `echo`, which
> returns whatever it is sent.

| Works today | Planned |
|-------------|---------|
| Job queue that survives restarts | Stories that move through each role automatically |
| Agent registration, heartbeats and crash recovery | Chief of staff, architect, developer and verifier agents |
| Web UI for agents and jobs | Local models through Ollama, with cloud models as an option |
| | Isolated worktrees and containers, then pull requests |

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
reports as `failed` is not retried.

| Package | Contents |
|---------|----------|
| [`packages/shared`](packages/shared) | Request and response schemas used by the other packages |
| [`packages/hub`](packages/hub) | HTTP API, SQLite queue and role list |
| [`packages/agent-runtime`](packages/agent-runtime) | The agent process and the code that does each role's work |
| [`packages/web`](packages/web) | React UI, served by the Hub |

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

Each agent has a JSON file, such as
[`config/agents/echo-local.json`](config/agents/echo-local.json):

| Field | Purpose |
|-------|---------|
| `id` | Unique name; starting a second agent with the same `id` replaces the first |
| `role` | A role from the Hub's list |
| `hubUrl` | Address of the Hub |
| `model` | Optional; shown in the UI but not used yet |

### Make a role work

The Hub already lists the planned roles in
[`role-catalog.ts`](packages/hub/src/role-catalog.ts), but only `echo` has code
behind it. To add another, write a handler for it in
[`handlers.ts`](packages/agent-runtime/src/handlers.ts) and an agent file in
`config/agents/`. A handler receives a job and returns a JSON result. It must
stop when its abort signal fires.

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
| POST | `/jobs/:id/report` | Record `done` or `failed` |
| GET | `/stories` | Stories submitted so far |
| POST | `/stories` | Submit a story: title, description and optional criteria |
| GET | `/stories/:id` | One story and its event history |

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
