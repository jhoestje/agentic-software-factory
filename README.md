# agentic-software-factory
An agent based software factory that replicates a software development team.

## Run it

The Hub keeps a job queue in SQLite. Agents register with it, send heartbeats
and claim jobs for their role. Only the `echo` role has a handler so far.

```sh
pnpm install
pnpm verify                                # build, lint, test
pnpm hub                                   # terminal 1: http://127.0.0.1:4100
pnpm agent config/agents/echo-local.json   # terminal 2
```

Open http://127.0.0.1:4100 to see agents and jobs and to queue work. The same
from the command line:

```sh
curl -X POST http://127.0.0.1:4100/jobs -H "content-type: application/json" -d '{"role":"echo","type":"ping","payload":"hello"}'
curl http://127.0.0.1:4100/jobs
```

`HUB_PORT` changes the port and `HUB_DB` the database file (default
`data/hub.sqlite`). The Hub has no authentication and listens only on 127.0.0.1.

To work on the web UI, keep `pnpm hub` running and start `pnpm web:dev`, which
reloads on every change and passes API calls to the Hub on port 4100.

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

An agent that is silent for 30 seconds is offline and loses its job, which goes
back to the queue. A job lost three times becomes `dead`. A job the agent
reports as `failed` is not retried.
