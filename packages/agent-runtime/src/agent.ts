import { setTimeout as delay } from 'node:timers/promises';
import type {
  AgentView,
  ClaimRef,
  Job,
  JobOutcome,
  ModelContext,
  RegisterRequest,
  RegisterResponse,
  StartRoleView,
  StoryBranchView,
  WorkspaceView,
} from '@factory/shared';
import { z } from 'zod';
import { HubClient, HubRefusedError, HubUnavailableError } from './hub-client.js';

/** What a role may do besides producing a job's result. */
export interface JobTools {
  /** Records what the job sent to a model and its reply, in the story's events. Best effort: a recording failure is logged, not fatal. */
  readonly reportContext: (context: ModelContext) => Promise<void>;
  /** Creates this development or verification job's worktree on the Hub. */
  readonly workspace: () => Promise<WorkspaceView>;
  /** Keeps the commit this job produced reachable, under refs/factory/jobs/<id>. */
  readonly pinCommit: (sha: string) => Promise<void>;
  /** Lists the factory's remote branches on the job's repository. */
  readonly storyBranches: () => Promise<string[]>;
  /** Gives the job's story a remote branch; the Hub validates the name and pushes it. */
  readonly createStoryBranch: (name: string) => Promise<StoryBranchView>;
  /** Lists the factory's agents and whether each is online. */
  readonly roleStatus: () => Promise<AgentView[]>;
  /** Brings a role's agent up on the Hub host; the Hub resolves the config and owns the process. */
  readonly startRole: (role: string) => Promise<StartRoleView>;
}

/** Runs one job and returns its JSON result. It must stop when the signal aborts. */
export type RoleHandler = (job: Job, signal: AbortSignal, tools: JobTools) => Promise<Job['result']>;

export interface AgentOptions {
  readonly hubUrl: string;
  readonly registration: RegisterRequest;
  readonly handler: RoleHandler;
  /** Aborting stops the agent and hands an unfinished job back to the Hub. */
  readonly signal: AbortSignal;
  readonly pollIntervalMs?: number;
  readonly log?: (message: string) => void;
}

/** Registers with the Hub and works on jobs one at a time until stopped or replaced by another session. */
export async function runAgent(options: AgentOptions): Promise<void> {
  const { hubUrl, registration, handler, signal, pollIntervalMs = 1_000, log = () => undefined } = options;
  const hub = new HubClient(hubUrl);

  while (!signal.aborted) {
    const session = await untilAvailable(() => hub.register(registration), signal);
    if (!session) return;
    log(`Registered ${registration.id} as ${registration.role}`);
    try {
      await serve(session);
    } catch (error) {
      if (!(error instanceof HubRefusedError && error.status === 404)) throw error;
      log('The Hub does not know this agent any more; registering again');
    }
  }

  async function serve({ sessionId, heartbeatIntervalMs }: RegisterResponse): Promise<void> {
    const ended = new AbortController();
    const stop = AbortSignal.any([signal, ended.signal]);
    let current: { claim: ClaimRef; lost: AbortController } | undefined;

    const beat = async () => {
      while (await pause(heartbeatIntervalMs, stop)) {
        const beating = current;
        try {
          const { claimActive } = await hub.heartbeat(registration.id, sessionId, beating?.claim ?? null);
          if (!claimActive) beating?.lost.abort();
        } catch (error) {
          if (!(error instanceof HubUnavailableError)) {
            ended.abort(error);
            return;
          }
          log(error.message);
        }
      }
    };

    const work = async () => {
      while (!stop.aborted) {
        const job = await untilAvailable(() => hub.claim(registration.id, sessionId), stop);
        if (!job) {
          await pause(pollIntervalMs, stop);
          continue;
        }
        const claim = { jobId: job.id, attempt: job.attempt };
        const lost = new AbortController();
        const cancelled = AbortSignal.any([stop, lost.signal]);
        current = { claim, lost };
        log(`Job ${String(job.id)} (${job.type}) started, attempt ${String(job.attempt)}`);
        try {
          const outcome = await execute(job, cancelled, sessionId);
          const reported = await untilAvailable(async () => {
            await hub.report(sessionId, claim, outcome);
            return true;
          }, cancelled);
          log(`Job ${String(job.id)} ${reported ? outcome.state : 'cancelled'}`);
        } catch (error) {
          if (!(error instanceof HubRefusedError && error.status === 409)) throw error;
          log(`Job ${String(job.id)} is no longer ours; result dropped`);
        } finally {
          current = undefined;
        }
      }
    };

    const heartbeat = beat();
    try {
      await work();
      ended.signal.throwIfAborted();
    } finally {
      ended.abort();
      await heartbeat;
      if (signal.aborted) {
        await hub.deregister(registration.id, sessionId).catch((error: unknown) => {
          log(`Could not deregister: ${messageOf(error)}`);
        });
      }
    }
  }

  async function execute(job: Job, cancelled: AbortSignal, sessionId: string): Promise<JobOutcome> {
    const repository = (): string => {
      const parsed = z.object({ source: z.object({ repository: z.string().nullable() }) }).safeParse(job.payload);
      if (!parsed.success || !parsed.data.source.repository)
        throw new Error('This job does not name a repository');
      return parsed.data.source.repository;
    };
    const tools: JobTools = {
      reportContext: async (context) => {
        try {
          await hub.postContext(sessionId, { jobId: job.id, attempt: job.attempt }, context);
        } catch (error) {
          log(`The model context of job ${String(job.id)} was not recorded: ${messageOf(error)}`);
        }
      },
      workspace: () => hub.createWorkspace(sessionId, { jobId: job.id, attempt: job.attempt }),
      pinCommit: (sha) => hub.pinCommit(sessionId, { jobId: job.id, attempt: job.attempt }, sha),
      storyBranches: async () => (await hub.factoryBranches(repository())).branches,
      createStoryBranch: (name) =>
        hub.createStoryBranch(sessionId, { jobId: job.id, attempt: job.attempt }, name),
      roleStatus: () => hub.agents(),
      startRole: (role) => hub.startRole(sessionId, { jobId: job.id, attempt: job.attempt }, role),
    };
    try {
      return { state: 'done', result: await handler(job, cancelled, tools) };
    } catch (error) {
      return { state: 'failed', error: messageOf(error) };
    }
  }

  async function untilAvailable<T>(request: () => Promise<T>, stop: AbortSignal): Promise<T | undefined> {
    while (!stop.aborted) {
      try {
        return await request();
      } catch (error) {
        if (!(error instanceof HubUnavailableError)) throw error;
        log(`${error.message}; trying again`);
        await pause(pollIntervalMs, stop);
      }
    }
    return undefined;
  }
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)) || 'Unknown error';
}

/** Resolves to false when stopped before the time is up. */
async function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  try {
    await delay(ms, undefined, { signal });
    return true;
  } catch {
    return false;
  }
}
