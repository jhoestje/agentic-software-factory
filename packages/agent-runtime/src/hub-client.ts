import {
  type AgentView,
  agentView,
  type ClaimRef,
  claimResponse,
  type FactoryBranchesView,
  factoryBranchesView,
  type HeartbeatResponse,
  heartbeatResponse,
  type Job,
  type JobOutcome,
  type ModelContext,
  type RegisterRequest,
  type RegisterResponse,
  type CommitChange,
  commitChange,
  type RepoContext,
  repoContext,
  registerResponse,
  type StartRoleView,
  startRoleView,
  type StoryBranchView,
  storyBranchView,
  type WorkspaceView,
  workspaceView,
} from '@factory/shared';

/** For requests the Hub answers from its database. Short, so an agent notices soon when the Hub is gone. */
const quickMs = 5_000;
/**
 * For requests that make the Hub run git or call GitHub. The Hub allows two minutes for one git
 * command and may need several. Giving up earlier fails a job whose work the Hub may still save.
 */
const gitMs = 5 * 60_000;

/** The Hub answered and refused the request. */
export class HubRefusedError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The Hub could not be reached or failed internally; the request can be tried again. */
export class HubUnavailableError extends Error {}

export class HubClient {
  constructor(readonly hubUrl: string) {}

  async register(request: RegisterRequest): Promise<RegisterResponse> {
    return registerResponse.parse(await this.#post('/agents/register', request));
  }

  async heartbeat(agentId: string, sessionId: string, claim: ClaimRef | null): Promise<HeartbeatResponse> {
    return heartbeatResponse.parse(await this.#post(`/agents/${agentId}/heartbeat`, { sessionId, claim }));
  }

  async claim(agentId: string, sessionId: string): Promise<Job | null> {
    return claimResponse.parse(await this.#post(`/agents/${agentId}/claim`, { sessionId })).job;
  }

  async report(sessionId: string, { jobId, attempt }: ClaimRef, outcome: JobOutcome): Promise<void> {
    await this.#post(`/jobs/${String(jobId)}/report`, { sessionId, attempt, outcome }, gitMs);
  }

  async repoContext(ownerName: string): Promise<RepoContext> {
    return repoContext.parse(await this.#get(`/repos/${ownerName}/context`, gitMs));
  }

  async commitChange(ownerName: string, sha: string): Promise<CommitChange> {
    return commitChange.parse(await this.#get(`/repos/${ownerName}/commits/${sha}`, gitMs));
  }

  async createWorkspace(sessionId: string, { jobId, attempt }: ClaimRef): Promise<WorkspaceView> {
    return workspaceView.parse(await this.#post(`/jobs/${String(jobId)}/workspace`, { sessionId, attempt }, gitMs));
  }

  async pinCommit(sessionId: string, { jobId, attempt }: ClaimRef, sha: string): Promise<void> {
    await this.#post(`/jobs/${String(jobId)}/workspace/commit`, { sessionId, attempt, sha }, gitMs);
  }

  /** The factory's remote branches on a repository; read-only. */
  async factoryBranches(ownerName: string): Promise<FactoryBranchesView> {
    return factoryBranchesView.parse(await this.#get(`/repos/${ownerName}/factory-branches`, gitMs));
  }

  /** The scoped branch tool: the chief of staff names a branch, the Hub validates and pushes it. */
  async createStoryBranch(sessionId: string, { jobId, attempt }: ClaimRef, name: string): Promise<StoryBranchView> {
    return storyBranchView.parse(await this.#post(`/jobs/${String(jobId)}/story-branch`, { sessionId, attempt, name }, gitMs));
  }

  /** The factory's agents and whether each is online; read-only. */
  async agents(): Promise<AgentView[]> {
    return agentView.array().parse(await this.#get('/agents'));
  }

  /** The scoped roster tool: the chief of staff names a role, the Hub spawns its agent. */
  async startRole(sessionId: string, { jobId, attempt }: ClaimRef, role: string): Promise<StartRoleView> {
    return startRoleView.parse(await this.#post(`/jobs/${String(jobId)}/start-role`, { sessionId, attempt, role }));
  }

  async postContext(sessionId: string, { jobId, attempt }: ClaimRef, context: ModelContext): Promise<void> {
    await this.#post(`/jobs/${String(jobId)}/context`, { sessionId, attempt, context });
  }

  async deregister(agentId: string, sessionId: string): Promise<void> {
    await this.#post(`/agents/${agentId}/deregister`, { sessionId });
  }

  async #post(path: string, body: unknown, timeoutMs = quickMs): Promise<unknown> {
    return this.#fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, timeoutMs);
  }

  async #get(path: string, timeoutMs = quickMs): Promise<unknown> {
    return this.#fetch(path, {}, timeoutMs);
  }

  async #fetch(path: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
    let status: number;
    let text: string;
    try {
      const response = await fetch(new URL(path, this.hubUrl), {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      throw new HubUnavailableError(`Cannot reach the Hub at ${this.hubUrl}`, { cause: error });
    }
    if (status >= 500) throw new HubUnavailableError(`Hub error ${String(status)}: ${text}`);
    if (status >= 400) throw new HubRefusedError(status, `Hub refused ${path} (${String(status)}): ${text}`);
    return text === '' ? undefined : JSON.parse(text);
  }
}
