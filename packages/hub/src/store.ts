import { randomUUID } from 'node:crypto';
import type { AgentView, ClaimRef, EnqueueRequest, Job, JobState, RegisterRequest, ReportRequest } from '@factory/shared';
import Database from 'better-sqlite3';
import { roleCatalog } from './role-catalog.js';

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
}

export class StoreError extends Error {
  constructor(
    readonly statusCode: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

export interface StoreOptions {
  /** How long an agent may stay silent before it is offline and its claim is released. */
  readonly leaseMs?: number;
  /** Claims a job may lose before it is dead; from `crash_retries` in the limits file. */
  readonly crashRetries?: number;
  readonly now?: () => number;
}

export class HubStore {
  readonly leaseMs: number;
  readonly #maxAttempts: number;
  readonly #now: () => number;
  readonly #db: Database.Database;

  constructor(path: string, { leaseMs = 30_000, crashRetries = 2, now = Date.now }: StoreOptions = {}) {
    this.leaseMs = leaseMs;
    // A job may be claimed crash_retries + 1 times before a lost claim makes it dead.
    this.#maxAttempts = crashRetries + 1;
    this.#now = now;
    this.#db = new Database(path);
    this.#db.pragma('journal_mode = WAL');
    this.#db.pragma('foreign_keys = ON');
    this.#migrate();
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

  enqueue({ role, type, payload, storyId }: EnqueueRequest): Job {
    this.#requireRole(role);
    const now = this.#now();
    const { lastInsertRowid } = this.#db
      .prepare(
        `INSERT INTO queue (story_id, role_target, type, payload, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(storyId ?? null, role, type, JSON.stringify(payload), now, now);
    return this.getJob(Number(lastInsertRowid));
  }

  /** Leases the oldest pending job for the agent's role. */
  claim(agentId: string, sessionId: string): Job | null {
    return this.#transaction(() => {
      const { role } = this.#touch(agentId, sessionId);
      this.releaseExpiredClaims();
      const now = this.#now();
      const row = this.#db
        .prepare<[string, string, number, number, string], JobRow>(
          `UPDATE queue SET state = 'claimed', attempt = attempt + 1, claimed_by = ?, claim_session = ?,
             lease_expires_at = ?, updated_at = ?
           WHERE id = (SELECT id FROM queue WHERE state = 'pending' AND role_target = ? ORDER BY id LIMIT 1)
           RETURNING *`,
        )
        .get(agentId, sessionId, now + this.leaseMs, now, role);
      return row ? toJob(row) : null;
    });
  }

  /** Records the outcome of a claimed job. Repeating the same report is safe; a report from a lost claim is refused. */
  report(jobId: number, { sessionId, attempt, outcome }: ReportRequest): Job {
    return this.#transaction(() => {
      const row = this.#jobRow(jobId);
      const owned = row.claim_session === sessionId && row.attempt === attempt;
      if (owned && row.state === outcome.state) return toJob(row);
      if (!owned || row.state !== 'claimed') throw new StoreError(409, 'The agent no longer owns this job');
      this.#db
        .prepare('UPDATE queue SET state = ?, result = ?, error = ?, lease_expires_at = NULL, updated_at = ? WHERE id = ?')
        .run(
          outcome.state,
          outcome.state === 'done' ? JSON.stringify(outcome.result) : null,
          outcome.state === 'failed' ? outcome.error : null,
          this.#now(),
          jobId,
        );
      return this.getJob(jobId);
    });
  }

  releaseExpiredClaims(): void {
    this.#releaseClaims('lease_expires_at <= ?', this.#now());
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

  #releaseClaims(condition: 'claimed_by = ?' | 'lease_expires_at <= ?', parameter: string | number): void {
    this.#db
      .prepare(
        `UPDATE queue SET
           state = CASE WHEN attempt >= ? THEN 'dead' ELSE 'pending' END,
           error = CASE WHEN attempt >= ? THEN 'Claim lost on the last allowed attempt' END,
           claimed_by = NULL, claim_session = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE state = 'claimed' AND ${condition}`,
      )
      .run(this.#maxAttempts, this.#maxAttempts, this.#now(), parameter);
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
