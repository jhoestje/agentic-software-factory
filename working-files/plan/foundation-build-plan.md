# Foundation Build Plan: Stories, History and Workflow

Status: approved by the user, 2026-12-26; all five decisions in "Decisions for
the human" accepted as recommended and recorded as Q41-Q45 in
`software-factory-plan.md`. Covers the "Next slice" in `agent-team-working.md`.
Decisions cited as Q-numbers are in `software-factory-plan.md`. Build steps
0-3 are done; `pnpm verify` passes with 107 tests.

## Goal

A human adds a story in the web UI. The Hub moves it through every stage by
itself, stops to ask the human when needed, and keeps a complete history that
can rebuild the story's state.

Stand-in agents with scripted answers play the roles. This proves the workflow
before any model, repository or container is involved.

### Not in this slice

| Left out | Comes with |
|----------|------------|
| Real agents, skills and `routing.yaml` | Role harnesses |
| Worktrees, commits, integration, running tests | Execution slice |
| Repository, base commit and branch on a run | Execution slice; today they would be invented values |
| Opening a PR, merge decision | PR slice |
| Two architects | Chief of Staff harness (see decision 1) |
| Restarting from an earlier step (Q37), cancelling a story | After replay works |

## How it fits the current code

What exists: a queue with claims, leases and retries (`packages/hub/src/store.ts`),
an agent loop (`packages/agent-runtime/src/agent.ts`) and a polling web UI.
`pnpm verify` passes with 32 tests.

What is missing: the Hub does nothing when a job ends. This slice adds that.

```text
web UI --> POST /stories ------+
                               v
agent --> claim / report --> HubStore --> workflow.ts   what happens next?
                               |          (pure rules, no database)
                               v
               one transaction: event + state + next job
```

### Design rules

1. **One writer.** Only the Hub changes a story. Agents return a result and
   never choose or start the next job.
2. **One transaction.** An event, the state it produces and the next job are
   saved together or not at all. A crash cannot leave a story half-moved.
3. **Rules are pure functions.** `apply(state, event)` produces the new state.
   `next(state, event)` decides what follows, from the state after the event;
   the state holds the run's limits. Neither reads the
   database, clock or files, so live work and replay run the same `apply`.
4. **History only grows.** The database itself refuses to change or delete an
   event.
5. **One open job per run.** Also enforced by the database.

## Stages

| Stage (also the job type) | Role | Result | Next |
|---|---|---|---|
| `triage` | chief-of-staff | `ready` | `planning` |
| `planning` | architect | `ready` | `plan-review` |
| `plan-review` | verifier | `approve` | `development` |
| | | `rework` | `planning`, or ask the human at the limit |
| `development` | developer | `ready` | `verification` |
| `verification` | verifier | `pass` | `ready-for-review` |
| | | `reject` | `development`, or ask the human at the limit |
| `ready-for-review` | none | | End of this slice |

At any stage:

| What happens | Then |
|---|---|
| Result is `question` | Ask the human; the answer reruns the same stage |
| Agent reports a failure | Ask the human; the answer reruns the same stage |
| Job is lost too many times (`dead`) | Ask the human; the answer reruns the same stage |
| Result has the wrong format | Treated as a failure |

These names describe the work in progress, so each stage maps to one job. They
replace the outline in the plan (`new`, `triaged`, `plan_reviewed`...). An
`integration` stage goes between development and verification later (Q34).

"Needs the human" is not a stage. It is a question attached to the current
stage, so the story always knows where to continue.

### Limits (Q33)

A limit is how many times work may be sent back. With `plan_reworks: 2`, the
third `rework` goes to the human. Answering a limit question resets that
counter.

| Limit | Used in this slice |
|---|---|
| `plan_reworks: 2` | Yes |
| `verifier_rejections: 2` | Yes |
| `crash_retries: 2` | Yes; equals today's 3 claims |
| `developer_attempts: 5` | Read and saved only. The loop is inside the developer's job, so the runtime enforces it later |
| `plan_reworks_with_two_architects: 1` | Read and saved only |

The limits in force are copied into the run when it starts, so later edits
affect only new stories.

## Results the Hub accepts

Defined once as zod schemas in `packages/shared`.

| Stage | Fields besides `outcome` |
|---|---|
| `triage` | `acceptanceCriteria`, `reasons`, `inferred`: list of field, value, confidence 0-1 and reason (Q10) |
| `planning` | `plan` |
| `plan-review` | `reasons` |
| `development` | `summary` |
| `verification` | `findings`, `checks`: criterion number, passed, evidence |
| any, for `question` | `question` |

The Hub refuses a `pass` unless every acceptance criterion has a passed check
with evidence (Q27). A refused result counts as a failure. It must not be
answered with HTTP 400, because `agent.ts` handles only 404 and 409 and would
stop the agent.

Each job carries only what its role needs:

| Stage | Receives |
|---|---|
| all | Title, description, the human's answers |
| `triage` | Original criteria |
| `planning` | Criteria from triage; the last review if reworking |
| `plan-review` | Criteria, plan |
| `development` | Criteria, plan; the last findings if rejected |
| `verification` | Criteria, plan. Not the developer's summary, so it judges independently |

## Events

| Event | Actor | Records |
|---|---|---|
| `StorySubmitted` | human | Title, description, criteria exactly as entered |
| `RunStarted` | hub | Run number, limits |
| `JobQueued` | hub | Job, stage |
| `JobClaimed` | agent | Job, attempt, agent's role, model and config hash |
| `JobReleased` | hub | Job, attempt, whether it is now dead |
| `JobFinished` | agent | Job, attempt, result or error |
| `HumanAsked` | hub | Reason (question, failure, dead, limit), text, stage to continue at |
| `HumanAnswered` | human | Which question, answer |
| `RunFinished` | hub | Final stage |

- The model and config hash are copied into `JobClaimed` because the `agents`
  row is overwritten when an agent registers again.
- Heartbeats are not recorded.
- Once released, an event's meaning never changes. New needs mean an optional
  field or a new event type, so old stories still replay.
- Event payloads stay small. Logs and screenshots will later be files that
  events point to.

## Database

A second entry in `migrations`. I tried this on the current schema in memory:
it applies, and the database refuses changed events, deleted events and a
second open job.

```sql
UPDATE agents SET role = 'verifier' WHERE role = 'critic';
UPDATE queue SET role_target = 'verifier' WHERE role_target = 'critic';

CREATE TABLE stories (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  acceptance_criteria TEXT NOT NULL,        -- JSON list, as entered
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE story_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  story_id TEXT NOT NULL REFERENCES stories (id),
  number INTEGER NOT NULL,
  state TEXT NOT NULL,                      -- JSON, always equal to replaying the events
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (story_id, number)
) STRICT;

CREATE TABLE story_events (
  story_id TEXT NOT NULL REFERENCES stories (id),
  sequence INTEGER NOT NULL,                -- 1, 2, 3... per story
  run_id INTEGER NOT NULL REFERENCES story_runs (id),
  type TEXT NOT NULL,
  actor TEXT NOT NULL,                      -- human, hub or agent:<id>
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (story_id, sequence)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER story_events_no_update BEFORE UPDATE ON story_events
  BEGIN SELECT RAISE(ABORT, 'story events are append-only'); END;
CREATE TRIGGER story_events_no_delete BEFORE DELETE ON story_events
  BEGIN SELECT RAISE(ABORT, 'story events are append-only'); END;

ALTER TABLE queue ADD COLUMN run_id INTEGER REFERENCES story_runs (id);
ALTER TABLE queue ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3;
CREATE UNIQUE INDEX one_open_job_per_run ON queue (run_id)
  WHERE run_id IS NOT NULL AND state IN ('pending', 'claimed');
```

Differences from the plan's data sketch: provenance lives in the triage event,
so there is no `story_field_provenance` table. `candidates` waits for parallel
candidates.

`story_runs` is included now although each story has one run. Events cannot be
edited later, so they need their run from the start.

## API

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/stories` | Stories with stage and whether they need the human |
| POST | `/stories` | Submit title, description and optional criteria |
| GET | `/stories/:id` | Story, current state and events |
| POST | `/stories/:id/answer` | Answer the open question |
| GET | `/stories/:id/replay` | Rebuild from events and compare |

- An answer names the question by its event number. A stale or repeated answer
  gets 409, so a double click cannot run a stage twice.
- `POST /jobs` loses its optional `storyId`. Otherwise a job could join a story
  without being in its history. No caller sends it today.

## Code layout

| File | Change |
|------|--------|
| `packages/shared/src/stories.ts` | New: stages, results, events, story views |
| `packages/hub/src/workflow.ts` | New: `apply` and `next` |
| `packages/hub/src/limits.ts` | New: reads and checks `limits.yaml` |
| `packages/hub/src/story-log.ts` | New: SQL for stories, runs and events |
| `packages/hub/src/store.ts` | Migration; records events when jobs are claimed, released or finished |
| `packages/hub/src/app.ts`, `server.ts` | Routes; load limits |
| `packages/agent-runtime/src/stand-in.ts` | New: scripted agents, started separately |
| `packages/web/src/` | Story form, list, timeline and answer form |
| `packages/web/vite.config.js` | Proxy `/stories` |
| `README.md`, `AGENTS.md` | API table, file map |

`HubStore` stays the only entry point and owns every transaction.

## Build steps

Each step is a separate change that passes `pnpm verify`, with failing tests
written first (Q29). Limits come before the workflow, unlike in the working
notes, because every run records its limits in an event that cannot be edited.

### 0. Rename `critic` to `verifier` (Q38) — done, 2026-12-26

Role catalog, tests and the two `UPDATE` lines above.

- Given a database with a `critic` agent and job, when the Hub starts, then both
  belong to `verifier`.

### 1. Limits file — done, 2026-12-26

`config/policies/limits.yaml`, read whenever a run starts. Needs one new
dependency, `yaml`, in `packages/hub`. The limits replace the `maxAttempts`
option of `HubStore`, which only tests set today.

- Given no usable file at startup, then the Hub refuses to start and says why.
- Given a running Hub, when the file becomes invalid, then the last valid limits
  stay in use and the Hub logs a warning.
- Given `crash_retries: 1`, when a job is lost twice, then it is `dead`.

### 2. Stories and history — done, 2026-12-26

Tables, `POST /stories`, `GET /stories`, `GET /stories/:id`. A new story gets
`StorySubmitted` and `RunStarted`; no job yet.

- Given a valid story, when it is submitted, then its text is stored exactly as
  entered and events 1 and 2 exist.
- Given an empty title, then the answer is 400 and nothing is stored.
- Given an existing event, when anything tries to change or delete it, then the
  database refuses.

### 3. Workflow — done, 2026-12-27

Stricter than first written: triage must return at least one criterion, and a
`pass` with any failed check is refused.

`workflow.ts`, story jobs, questions and answers.

- Given agents that always succeed, then the story reaches `ready-for-review`
  with each stage run once.
- Given a reviewer that always answers `rework`, then the third one asks the
  human, and the answer starts planning again.
- Given a verifier that rejects once, then the developer gets its findings and
  verification runs again.
- Given a `pass` with a criterion lacking evidence, then the job counts as
  failed and the human is asked.
- Given the same report sent twice, then the history has one `JobFinished`.
- Given an agent that goes silent, then `JobReleased` is recorded and another
  agent continues.
- Given a Hub restart at any stage, then the story continues.

Test `workflow.ts` on its own for every row in the stage tables. Test the full
path with `runAgent` and scripted handlers against a real Hub, as
`packages/agent-runtime/test/agent.test.ts` does.

### 4. Replay

`GET /stories/:id/replay` applies the events in order and compares the result
with the stored state, story text and open job. It changes nothing.

- Given any story from step 3's tests, then replay matches.
- Given stored state altered directly in the database, then replay reports the
  difference.

Replay proves the history is complete. It does not prove an agent's decision
was right.

### 5. Web UI and stand-ins

Add a story, see its stage and timeline, answer questions. `pnpm stand-in`
starts one scripted agent per role. The chief of staff stand-in asks a question
when a story has no criteria, so both paths can be tried by hand.

- Given a story with criteria and running stand-ins, then the page shows it
  reach `ready-for-review` without a reload.
- Given a story without criteria, then the page shows the question; after an
  answer the story continues.
- Given a story handled by stand-ins, then the page marks it as simulated.

## Risks

| Risk | Handling |
|------|----------|
| Stand-ins look like real approval, as the supplied `verify.py` does | Separate command, never in `handlers.ts`, model recorded as `stand-in`, marked in the UI |
| Lost claims are released in bulk from four places, so one could skip the history | All four go through `#releaseClaims`, which returns the affected rows and records events in the same transaction. The timed sweep in `server.ts` runs outside a transaction today and needs one |
| The released rows no longer say who held the job | Look it up through the matching `JobClaimed` event |
| History cannot be deleted, which conflicts with erasure requests (GDPR) | Keep personal data and secrets out of stories. Settle retention before real use; check with Legal if personal data is ever needed |
| Real results may exceed the request size limit | Not a problem for stand-ins; solve with artifact files in the execution slice |

## Decisions for the human

Approving this plan accepts the recommendation in each row.

| # | Decision | Recommendation |
|---|----------|----------------|
| 1 | Q33 says to add a second architect after two plan reworks | Ask the human instead for now; add the second architect with the Chief of Staff harness |
| 2 | Where a story ends in this slice | `ready-for-review`, with no code or PR behind it |
| 3 | Stage names | Use the ones above and update the outline in the plan |
| 4 | What a limit counts | Times work is sent back; the next one goes to the human |
| 5 | Several stories at once | Allowed. Each has one open job, and agents take the oldest first |

The design keeps the plan's current side of two open items in
`blueprint-comparison.md`: the Hub dispatches work (4) and loops are bounded
(11). It does not settle the others.

## Done when

- The examples in steps 0-5 pass as tests, and `pnpm verify` passes.
- A story can be added in the browser, answered once and followed to
  `ready-for-review` with stand-ins.
- Replay matches for every story in the test suite.
- `README.md` and `AGENTS.md` describe the new API and files.

Next slice: try the local models on single role tasks, then the execution
slice. That one needs `sample-task-api` to have a first commit.
