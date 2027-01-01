import { randomUUID } from 'node:crypto';
import {
  type AgentView,
  type ClaimRef,
  type EnqueueRequest,
  type Job,
  type JobContextRequest,
  type JobState,
  type RegisterRequest,
  type ReportRequest,
  type Answerer,
  type StoryAnswerRequest,
  type StoryDetail,
  type StoryQuestion,
  type StorySource,
  type StorySubmitRequest,
  type StoryView,
  type WorkStage,
  type WorkspaceRequest,
  workStage,
} from '@factory/shared';
import Database from 'better-sqlite3';
import { type Limits } from './limits.js';
import { roleCatalog } from './role-catalog.js';
import { StoryLog } from './story-log.js';
import {
  type EventPayload,
  type EventType,
  jobPayload,
  limitsOf,
  next,
  resultProblem,
  stageRole,
  type StoryState,
} from './workflow.js';

/**
 * The database schema history. Append new entries; an entry that has been
 * released is never edited, so older databases migrate forward through it.
 */
export const migrations = [
  `CREATE TABLE agents (
     id TEXT PRIMARY KEY,
     role TEXT NOT NULL,
     model TEXT,
     config_hash TEXT NOT NULL,
     session_id TEXT,
     registered_at INTEGER NOT NULL,
     last_seen INTEGER NOT NULL
   ) STRICT;
   CREATE TABLE queue (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     story_id TEXT,
     role_target TEXT NOT NULL,
     type TEXT NOT NULL,
     payload TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT 'pending'
       CHECK (state IN ('pending', 'claimed', 'done', 'failed', 'dead')),
     attempt INTEGER NOT NULL DEFAULT 0,
     claimed_by TEXT REFERENCES agents (id),
     claim_session TEXT,
     lease_expires_at INTEGER,
     result TEXT,
     error TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX queue_by_state_role ON queue (state, role_target, id);`,
  `UPDATE agents SET role = 'verifier' WHERE role = 'critic';
   UPDATE queue SET role_target = 'verifier' WHERE role_target = 'critic';`,
  `CREATE TABLE stories (
     id TEXT PRIMARY KEY,
     title TEXT NOT NULL,
     description TEXT NOT NULL,
     acceptance_criteria TEXT NOT NULL,
     created_at INTEGER NOT NULL
   ) STRICT;
   CREATE TABLE story_runs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     story_id TEXT NOT NULL REFERENCES stories (id),
     number INTEGER NOT NULL,
     state TEXT NOT NULL,
     started_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     UNIQUE (story_id, number)
   ) STRICT;
   CREATE TABLE story_events (
     story_id TEXT NOT NULL REFERENCES stories (id),
     sequence INTEGER NOT NULL,
     run_id INTEGER NOT NULL REFERENCES story_runs (id),
     type TEXT NOT NULL,
     actor TEXT NOT NULL,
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
     WHERE run_id IS NOT NULL AND state IN ('pending', 'claimed');`,
  `ALTER TABLE stories ADD COLUMN source_id TEXT;
   CREATE UNIQUE INDEX one_story_per_source ON stories (source_id) WHERE source_id IS NOT NULL;`,
  `UPDATE queue SET role_target = 'critic'
   WHERE role_target = 'verifier' AND type = 'plan-review' AND state IN ('pending', 'claimed');`,
  // Answers now also say which stage asked, and why. The events always held it, so older answers get it from there.
  `UPDATE story_runs SET state = json_set(state, '$.answers', json((
     SELECT json_group_array(json_object(
       'question', json_extract(asked.payload, '$.text'), 'answer', json_extract(answered.payload, '$.answer'),
       'reason', json_extract(asked.payload, '$.reason'), 'stage', json_extract(asked.payload, '$.stage')
     ) ORDER BY answered.sequence)
     FROM story_events AS answered JOIN story_events AS asked
       ON asked.story_id = answered.story_id AND asked.sequence = json_extract(answered.payload, '$.sequence')
     WHERE answered.run_id = story_runs.id AND answered.type = 'HumanAnswered')))
   WHERE json_array_length(state, '$.answers') > 0;`,
];

interface AgentRow {
  id: string;
  role: string;
  model: string | null;
  config_hash: string;
  session_id: string | null;
  registered_at: number;
  last_seen: number;
}

interface JobRow {
  id: number;
  story_id: string | null;
  role_target: string;
  type: string;
  payload: string;
  state: JobState;
  attempt: number;
  claimed_by: string | null;
  claim_session: string | null;
  lease_expires_at: number | null;
  result: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  run_id: number | null;
}

export class StoreError extends Error {
  constructor(
    readonly statusCode: 400 | 404 | 409 | 503,
    message: string,
  ) {
    super(message);
  }
}

export interface StoreOptions {
  /** How long an agent may stay silent before it is offline and its claim is released. */
  readonly leaseMs?: number;
  /** Claims a job outside a story may lose before it is dead. A story's jobs use the limits its run started with. */
  readonly crashRetries?: number;
  readonly now?: () => number;
}

export class HubStore {
  readonly leaseMs: number;
  readonly #maxAttempts: number;
  readonly #now: () => number;
  readonly #db: Database.Database;
  readonly #stories: StoryLog;

  constructor(path: string, { leaseMs = 30_000, crashRetries = 2, now = Date.now }: StoreOptions = {}) {
    this.leaseMs = leaseMs;
    // A job may be claimed crash_retries + 1 times before a lost claim makes it dead.
    this.#maxAttempts = crashRetries + 1;
    this.#now = now;
    this.#db = new Database(path);
    this.#db.pragma('journal_mode = WAL');
    this.#db.pragma('foreign_keys = ON');
    this.#migrate();
    this.#stories = new StoryLog(this.#db);
  }

  close(): void {
    this.#db.close();
  }

  /** Starts a new session for the agent. An earlier session of the same agent ends and its claim is released. */
  register({ id, role, model, configHash }: RegisterRequest): string {
    this.#requireRole(role);
    const sessionId = randomUUID();
    const now = this.#now();
    this.#transaction(() => {
      this.#releaseClaims('claimed_by = ?', id);
      this.#db
        .prepare(
          `INSERT INTO agents (id, role, model, config_hash, session_id, registered_at, last_seen)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET role = excluded.role, model = excluded.model,
             config_hash = excluded.config_hash, session_id = excluded.session_id,
             registered_at = excluded.registered_at, last_seen = excluded.last_seen`,
        )
        .run(id, role, model ?? null, configHash, sessionId, now, now);
    });
    return sessionId;
  }

  deregister(agentId: string, sessionId: string): void {
    this.#transaction(() => {
      this.#touch(agentId, sessionId);
      this.#releaseClaims('claimed_by = ?', agentId);
      this.#db.prepare('UPDATE agents SET session_id = NULL WHERE id = ?').run(agentId);
    });
  }

  /** Marks the agent alive and renews the lease on its current job. Returns whether it still owns that job. */
  heartbeat(agentId: string, sessionId: string, claim: ClaimRef | null): boolean {
    return this.#transaction(() => {
      this.#touch(agentId, sessionId);
      if (!claim) return true;
      const now = this.#now();
      const { changes } = this.#db
        .prepare(
          `UPDATE queue SET lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND attempt = ? AND claim_session = ? AND state = 'claimed'`,
        )
        .run(now + this.leaseMs, now, claim.jobId, claim.attempt, sessionId);
      return changes === 1;
    });
  }

  listAgents(): AgentView[] {
    const cutoff = this.#now() - this.leaseMs;
    return this.#db
      .prepare<[], AgentRow>('SELECT * FROM agents ORDER BY id')
      .all()
      .map((row) => ({
        id: row.id,
        role: row.role,
        model: row.model,
        configHash: row.config_hash,
        status: row.session_id !== null && row.last_seen > cutoff ? 'online' : 'offline',
        registeredAt: row.registered_at,
        lastSeen: row.last_seen,
      }));
  }

  enqueue({ role, type, payload }: EnqueueRequest): Job {
    this.#requireRole(role);
    return this.getJob(this.#insertJob(role, type, payload, this.#maxAttempts));
  }

  /** Leases the oldest pending job for the agent's role. */
  claim(agentId: string, sessionId: string): Job | null {
    return this.#transaction(() => {
      const agent = this.#touch(agentId, sessionId);
      const now = this.#now();
      this.#releaseClaims('lease_expires_at <= ?', now);
      const row = this.#db
        .prepare<[string, string, number, number, string], JobRow>(
          `UPDATE queue SET state = 'claimed', attempt = attempt + 1, claimed_by = ?, claim_session = ?,
             lease_expires_at = ?, updated_at = ?
           WHERE id = (SELECT id FROM queue WHERE state = 'pending' AND role_target = ? ORDER BY id LIMIT 1)
           RETURNING *`,
        )
        .get(agentId, sessionId, now + this.leaseMs, now, agent.role);
      if (!row) return null;
      if (row.run_id !== null)
        this.#record(row.run_id, 'JobClaimed', `agent:${agentId}`, {
          ...jobRef(row),
          role: agent.role,
          model: agent.model,
          configHash: agent.config_hash,
        });
      return toJob(row);
    });
  }

  /**
   * Records the outcome of a claimed job and moves its story on. Repeating the same report is safe; a report from
   * a lost claim is refused. A story result that breaks the rules is accepted but recorded as a failure.
   */
  report(jobId: number, { sessionId, attempt, outcome }: ReportRequest): Job {
    return this.#transaction(() => {
      const row = this.#jobRow(jobId);
      const owned = row.claim_session === sessionId && row.attempt === attempt;
      // A failed job that kept a result was reported as done and turned down by the Hub.
      const reported = row.result === null ? row.state : 'done';
      if (owned && reported === outcome.state) return toJob(row);
      if (!owned || row.state !== 'claimed') throw new StoreError(409, 'The agent no longer owns this job');
      const run = row.run_id === null ? null : this.#stories.run(row.run_id);
      const problem =
        outcome.state === 'done' && run ? resultProblem(run.state, workStage.parse(row.type), outcome.result) : undefined;
      const recorded = problem === undefined ? outcome : { state: 'failed' as const, error: problem };
      // A failed job keeps its worktree; point at it in the error so the change can be inspected.
      const worktree = run?.state.worktree;
      if (recorded.state === 'failed' && worktree) recorded.error += ` (worktree kept at ${worktree})`;
      this.#db
        .prepare('UPDATE queue SET state = ?, result = ?, error = ?, lease_expires_at = NULL, updated_at = ? WHERE id = ?')
        .run(
          recorded.state,
          outcome.state === 'done' ? JSON.stringify(outcome.result) : null,
          recorded.state === 'failed' ? recorded.error : null,
          this.#now(),
          jobId,
        );
      if (row.run_id !== null)
        this.#record(row.run_id, 'JobFinished', `agent:${String(row.claimed_by)}`, { ...jobRef(row), outcome: recorded });
      return this.getJob(jobId);
    });
  }

  /** Records what an agent sent a model for a claimed job. Only the owning session may add it, and only for story jobs. */
  recordContext(jobId: number, { sessionId, attempt, context }: JobContextRequest): void {
    this.#transaction(() => {
      const row = this.#jobRow(jobId);
      const owned = row.claim_session === sessionId && row.attempt === attempt;
      if (!owned || row.state !== 'claimed') throw new StoreError(409, 'The agent no longer owns this job');
      if (row.run_id === null) throw new StoreError(400, 'Only a story job records model context');
      this.#record(row.run_id, 'ModelJobContext', `agent:${String(row.claimed_by)}`, {
        jobId: row.id,
        stage: workStage.parse(row.type),
        attempt: row.attempt,
        ...context,
      });
    });
  }

  releaseExpiredClaims(): void {
    this.#transaction(() => {
      this.#releaseClaims('lease_expires_at <= ?', this.#now());
    });
  }

  /** Records the worktree the Hub made for a job, in the story's events. Only the owning session may add it. */
  recordWorkspace(jobId: number, { sessionId, attempt }: WorkspaceRequest, path: string): void {
    this.#transaction(() => {
      const row = this.#jobRow(jobId);
      const owned = row.claim_session === sessionId && row.attempt === attempt;
      if (!owned || row.state !== 'claimed') throw new StoreError(409, 'The agent no longer owns this job');
      if (row.run_id === null) return;
      this.#record(row.run_id, 'WorkspaceReady', `agent:${String(row.claimed_by)}`, {
        jobId: row.id,
        stage: workStage.parse(row.type),
        path,
      });
    });
  }

  /** The job a session currently owns, or throws when the claim is not valid any more. */
  ownedJob(jobId: number, sessionId: string, attempt: number): Job {
    const row = this.#jobRow(jobId);
    if (row.claim_session !== sessionId || row.attempt !== attempt || row.state !== 'claimed')
      throw new StoreError(409, 'The agent no longer owns this job');
    return toJob(row);
  }

  getJob(id: number): Job {
    return toJob(this.#jobRow(id));
  }

  listJobs(state?: JobState): Job[] {
    return this.#db
      .prepare<[string | null], JobRow>('SELECT * FROM queue WHERE state = coalesce(?, state) ORDER BY id')
      .all(state ?? null)
      .map(toJob);
  }

  /** Saves a story and queues its first job. */
  submitStory(input: StorySubmitRequest, limits: Limits): StoryView {
    return this.#transaction(() => this.#startStory(input, limits));
  }

  /** Saves a story from an outside source, once. Returns undefined when that source already has a story. */
  importStory(input: StorySubmitRequest, source: StorySource, limits: Limits): StoryView | undefined {
    return this.#transaction(() =>
      this.#stories.hasSource(source.id) ? undefined : this.#startStory(input, limits, source),
    );
  }

  #startStory(input: StorySubmitRequest, limits: Limits, source?: StorySource): StoryView {
    const { id, storyId } = this.#stories.create(input, this.#now(), source);
    const { title, description, criteria = [] } = input;
    this.#record(id, 'StorySubmitted', source ? 'hub' : 'human', { title, description, criteria, ...(source && { source }) });
    this.#record(id, 'RunStarted', 'hub', { runNumber: 1, limits });
    return this.getStory(storyId).story;
  }

  /** Answers a story's open question, which reruns the stage that asked. */
  /** Saves who answered with the answer, so it can be audited. `url` names the comment it was given in, if any. */
  answerStory(
    storyId: string, { sequence, answer }: Pick<StoryAnswerRequest, 'sequence' | 'answer'>, { by, url }: { by: Answerer; url?: string },
  ): StoryDetail {
    return this.#transaction(() => {
      const run = this.#stories.latestRun(storyId);
      if (!run) throw new StoreError(404, `Story ${storyId} does not exist`);
      if (run.state.question?.sequence !== sequence) throw new StoreError(409, 'This question is not open');
      this.#record(run.id, 'HumanAnswered', 'human', { sequence, answer, ...(url !== undefined && { url }), by });
      return this.getStory(storyId);
    });
  }

  listStories(): StoryView[] {
    return this.#stories.list();
  }

  /** Stories with an open question that came from an outside source, for posting and collecting comments. */
  askingStories(): { storyId: string; question: StoryQuestion; source: StorySource }[] {
    const asking: { storyId: string; question: StoryQuestion; source: StorySource }[] = [];
    for (const story of this.#stories.list()) {
      if (!story.needsHuman || !story.source) continue;
      const question = this.#stories.latestRun(story.id)?.state.question;
      if (question) asking.push({ storyId: story.id, question, source: story.source });
    }
    return asking;
  }

  /** Records that a story's open question was posted to GitHub. Nothing happens when the question moved on. */
  recordQuestionPosted(storyId: string, question: number, url: string): void {
    this.#transaction(() => {
      const run = this.#stories.latestRun(storyId);
      if (!run) throw new StoreError(404, `Story ${storyId} does not exist`);
      if (run.state.question?.sequence !== question) return;
      const already = this.#stories
        .get(storyId)
        ?.events.some(({ type, payload }) => type === 'QuestionPosted' && (payload as EventPayload<'QuestionPosted'>).question === question);
      if (!already) this.#record(run.id, 'QuestionPosted', 'hub', { question, url });
    });
  }

  getStory(id: string): StoryDetail {
    const detail = this.#stories.get(id);
    if (!detail) throw new StoreError(404, `Story ${id} does not exist`);
    return detail;
  }

  /** The latest run's workflow state (stage, branch, question, …) as replayed from events. */
  storyState(id: string): StoryState {
    const run = this.#stories.latestRun(id);
    if (!run) throw new StoreError(404, `Story ${id} does not exist`);
    return run.state;
  }

  /** Throws when another story in the same repository already uses the branch. */
  requireFreeBranch(storyId: string, branch: string): void {
    if (this.#stories.branchTaken(storyId, this.storyState(storyId).source?.repository ?? null, branch))
      throw new StoreError(409, `Branch ${branch} belongs to another story; choose another name`);
  }

  /** Records the remote branch a story got. Repeating it is safe; a different branch, or another story's, is refused. */
  recordBranchCreated(storyId: string, payload: EventPayload<'BranchCreated'>, actor: string): void {
    this.#transaction(() => {
      const run = this.#stories.latestRun(storyId);
      if (!run) throw new StoreError(404, `Story ${storyId} does not exist`);
      if (run.state.branch === payload.branch) return;
      if (run.state.branch !== null)
        throw new StoreError(409, `Story ${storyId} already has branch ${run.state.branch}`);
      // Checked again here, inside the transaction: two stories may have asked for the name at the same moment.
      this.requireFreeBranch(storyId, payload.branch);
      this.#record(run.id, 'BranchCreated', actor, payload);
    });
  }

  /** Records the branch's push to `sha`. Repeating the same sha changes nothing. */
  recordBranchUpdated(storyId: string, payload: EventPayload<'BranchUpdated'>): void {
    this.#transaction(() => {
      const run = this.#stories.latestRun(storyId);
      if (!run) throw new StoreError(404, `Story ${storyId} does not exist`);
      const already = this.#stories
        .get(storyId)
        ?.events.some(({ type, payload: data }) =>
          type === 'BranchUpdated' && (data as EventPayload<'BranchUpdated'>).sha === payload.sha,
        );
      if (!already) this.#record(run.id, 'BranchUpdated', 'hub', payload);
    });
  }

  /** Records the pull request opened for the story's branch. Only the first one lands. */
  recordPullRequestOpened(storyId: string, payload: EventPayload<'PullRequestOpened'>): void {
    this.#transaction(() => {
      const run = this.#stories.latestRun(storyId);
      if (!run) throw new StoreError(404, `Story ${storyId} does not exist`);
      const already = this.#stories.get(storyId)?.events.some(({ type }) => type === 'PullRequestOpened');
      if (!already) this.#record(run.id, 'PullRequestOpened', 'hub', payload);
    });
  }

  /** Adds an event to a run and carries out what follows from it. Must run inside a transaction. */
  #record<T extends EventType>(runId: number, type: T, actor: string, payload: EventPayload<T>): void {
    const run = this.#stories.run(runId);
    const { event, state } = this.#stories.append(run, type, actor, payload, this.#now());
    const action = next(state, event);
    switch (action.kind) {
      case 'none':
        return;
      case 'queue': {
        const { stage } = action;
        const claims = limitsOf(state).crash_retries + 1;
        const jobId = this.#insertJob(stageRole[stage], stage, jobPayload(state, stage), claims, run);
        this.#record(runId, 'JobQueued', 'hub', { jobId, stage });
        return;
      }
      case 'ask': {
        const { reason, text, stage } = action;
        this.#record(runId, 'HumanAsked', 'hub', { reason, text, stage });
        return;
      }
      case 'finish':
        this.#record(runId, 'RunFinished', 'hub', { stage: state.stage });
    }
  }

  #insertJob(
    role: string,
    type: string,
    payload: Job['payload'],
    maxAttempts: number,
    run?: { readonly id: number; readonly storyId: string },
  ): number {
    const now = this.#now();
    const { lastInsertRowid } = this.#db
      .prepare(
        `INSERT INTO queue (story_id, run_id, role_target, type, payload, max_attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(run?.storyId ?? null, run?.id ?? null, role, type, JSON.stringify(payload), maxAttempts, now, now);
    return Number(lastInsertRowid);
  }

  /** Takes jobs away from agents and records it in their stories. Must run inside a transaction. */
  #releaseClaims(condition: 'claimed_by = ?' | 'lease_expires_at <= ?', parameter: string | number): void {
    const released = this.#db
      .prepare<[number, string | number], JobRow>(
        `UPDATE queue SET
           state = CASE WHEN attempt >= max_attempts THEN 'dead' ELSE 'pending' END,
           error = CASE WHEN attempt >= max_attempts THEN 'Claim lost on the last allowed attempt' END,
           claimed_by = NULL, claim_session = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE state = 'claimed' AND ${condition}
         RETURNING *`,
      )
      .all(this.#now(), parameter);
    for (const row of released)
      if (row.run_id !== null)
        this.#record(row.run_id, 'JobReleased', 'hub', { ...jobRef(row), dead: row.state === 'dead' });
  }

  #touch(agentId: string, sessionId: string): AgentRow {
    const agent = this.#db
      .prepare<[number, string], AgentRow>('UPDATE agents SET last_seen = ? WHERE id = ? RETURNING *')
      .get(this.#now(), agentId);
    if (!agent) throw new StoreError(404, `Agent ${agentId} is not registered`);
    if (agent.session_id !== sessionId) throw new StoreError(409, `Agent ${agentId} has a different active session`);
    return agent;
  }

  #jobRow(id: number): JobRow {
    const row = this.#db.prepare<[number], JobRow>('SELECT * FROM queue WHERE id = ?').get(id);
    if (!row) throw new StoreError(404, `Job ${String(id)} does not exist`);
    return row;
  }

  #requireRole(role: string): void {
    if (!roleCatalog.some(({ name }) => name === role)) throw new StoreError(400, `Unknown role: ${role}`);
  }

  #transaction<T>(work: () => T): T {
    return this.#db.transaction(work).immediate();
  }

  #migrate(): void {
    const version = this.#db.pragma('user_version', { simple: true }) as number;
    if (version > migrations.length) throw new Error(`Database version ${String(version)} is newer than this Hub`);
    this.#transaction(() => {
      for (const sql of migrations.slice(version)) this.#db.exec(sql);
      this.#db.pragma(`user_version = ${String(migrations.length)}`);
    });
  }
}

function toJob(row: JobRow): Job {
  return {
    id: row.id,
    storyId: row.story_id,
    role: row.role_target,
    type: row.type,
    payload: JSON.parse(row.payload) as Job['payload'],
    state: row.state,
    attempt: row.attempt,
    claimedBy: row.claimed_by,
    leaseExpiresAt: row.lease_expires_at,
    result: row.result === null ? null : (JSON.parse(row.result) as Job['result']),
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function jobRef(row: JobRow): { jobId: number; stage: WorkStage; attempt: number } {
  return { jobId: row.id, stage: workStage.parse(row.type), attempt: row.attempt };
}
