import {
  type ClaimResponse,
  enqueueRequest,
  heartbeatRequest,
  type HeartbeatResponse,
  type IntakeStatus,
  type Job,
  jobContextRequest,
  jobState,
  registerRequest,
  type RegisterResponse,
  reportRequest,
  sessionRequest,
  startRoleRequest,
  storyAnswerRequest,
  storyBranchRequest,
  storySubmitRequest,
  workspaceCommitRequest,
  workspaceRequest,
} from '@factory/shared';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { z, ZodError } from 'zod';
import { type Intake } from './intake.js';
import { type LimitsSource } from './limits.js';
import { ensurePullRequest, type PullRequestOpener } from './pull-requests.js';
import { fallbackBranch, type RepoStore } from './repos.js';
import { type AgentSpawner } from './spawn-agents.js';
import { roleCatalog } from './role-catalog.js';
import { type HubStore, StoreError } from './store.js';

const agentParams = z.object({ id: z.string() });
const jobParams = z.object({ id: z.coerce.number().int().positive() });
const jobQuery = z.strictObject({ state: jobState.optional() });
const storyParams = z.object({ id: z.string().min(1) });

export function buildApp(
  store: HubStore,
  {
    webRoot,
    limits,
    intake,
    repos,
    pullRequests,
    spawner,
  }: {
    webRoot?: string;
    limits: LimitsSource;
    intake?: Intake | undefined;
    repos?: RepoStore | undefined;
    pullRequests?: PullRequestOpener | undefined;
    spawner?: AgentSpawner | undefined;
  },
): FastifyInstance {
  const app = Fastify();
  if (webRoot) app.register(fastifyStatic, { root: webRoot });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ error: z.prettifyError(error) });
    if (error instanceof StoreError) return reply.code(error.statusCode).send({ error: error.message });
    return reply.send(error);
  });

  app.get('/health', () => ({ status: 'ok' }));
  app.get('/roles', () => roleCatalog);

  app.get('/agents', () => store.listAgents());

  app.post('/agents/register', (request, reply) => {
    const response: RegisterResponse = {
      sessionId: store.register(registerRequest.parse(request.body)),
      heartbeatIntervalMs: Math.ceil(store.leaseMs / 6),
    };
    return reply.code(201).send(response);
  });

  app.post('/agents/:id/heartbeat', (request): HeartbeatResponse => {
    const { sessionId, claim } = heartbeatRequest.parse(request.body);
    return { claimActive: store.heartbeat(agentParams.parse(request.params).id, sessionId, claim) };
  });

  app.post('/agents/:id/claim', (request): ClaimResponse => {
    const { sessionId } = sessionRequest.parse(request.body);
    const job = store.claim(agentParams.parse(request.params).id, sessionId);
    // The chief of staff picked a story up: its tracker card moves to in-progress.
    if (job?.type === 'triage' && job.storyId !== null) {
      void intake?.markStarted?.(store.getStory(job.storyId).story).catch((error: unknown) => {
        request.log.warn(`could not move the story's card: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return { job };
  });

  app.post('/agents/:id/deregister', (request, reply) => {
    store.deregister(agentParams.parse(request.params).id, sessionRequest.parse(request.body).sessionId);
    return reply.code(204).send();
  });

  app.get('/jobs', (request) => store.listJobs(jobQuery.parse(request.query).state));
  app.get('/jobs/:id', (request) => store.getJob(jobParams.parse(request.params).id));
  app.post('/jobs', (request, reply) => reply.code(201).send(store.enqueue(enqueueRequest.parse(request.body))));
  app.post('/jobs/:id/report', async (request) => {
    const reported = store.report(jobParams.parse(request.params).id, reportRequest.parse(request.body));
    if (reported.storyId !== null && pullRequests && repos)
      await ensurePullRequest(store, repos, pullRequests, reported.storyId, (message) => {
        request.log.warn(message);
      });
    return reported;
  });
  app.post('/jobs/:id/context', (request, reply) => {
    store.recordContext(jobParams.parse(request.params).id, jobContextRequest.parse(request.body));
    return reply.code(204).send();
  });

  const repoOf = (job: Job): string => {
    const { source } = z.object({ source: z.object({ repository: z.string().nullable() }) }).parse(job.payload);
    if (!source.repository) throw new StoreError(400, 'The story does not name a repository');
    return source.repository;
  };
  // The scoped branch tool behind the chief of staff's skill: the agent names a branch,
  // the Hub validates the name and pushes with the credentials it alone holds.
  app.post('/jobs/:id/story-branch', async (request) => {
    if (!repos) throw new StoreError(404, 'No repositories are set up');
    const { sessionId, attempt, name } = storyBranchRequest.parse(request.body);
    const job = store.ownedJob(jobParams.parse(request.params).id, sessionId, attempt);
    if (job.type !== 'triage' || job.storyId === null)
      throw new StoreError(400, 'Only the triage job may give its story a branch');
    const existing = store.storyState(job.storyId).branch;
    if (existing !== null && existing !== name)
      throw new StoreError(409, `The story already has branch ${existing}`);
    store.requireFreeBranch(job.storyId, name);
    const created = await repos.createBranch(repoOf(job), name, { owned: existing === name });
    store.recordBranchCreated(job.storyId, created, `agent:${String(job.claimedBy)}`);
    return created;
  });
  // The scoped roster tool: the chief of staff names a role, the Hub resolves the
  // agent config and spawns the process. The model never sees a command or env.
  app.post('/jobs/:id/start-role', (request) => {
    const { sessionId, attempt, role } = startRoleRequest.parse(request.body);
    const job = store.ownedJob(jobParams.parse(request.params).id, sessionId, attempt);
    if (job.type !== 'triage') throw new StoreError(400, 'Only the triage job may start roles');
    if (!roleCatalog.some(({ name }) => name === role)) throw new StoreError(404, `Unknown role ${role}`);
    if (!spawner) throw new StoreError(503, 'Role spawning is not set up');
    return spawner.start(role);
  });
  app.post('/jobs/:id/workspace', async (request) => {
    if (!repos) throw new StoreError(404, 'No repositories are set up');
    const { sessionId, attempt } = workspaceRequest.parse(request.body);
    const job = store.ownedJob(jobParams.parse(request.params).id, sessionId, attempt);
    if (job.type === 'verification' && job.role === 'verifier' && job.storyId !== null) {
      const { commit } = z.object({ commit: z.string() }).parse(job.payload);
      const view = await repos.verificationWorkspace(job.id, attempt, repoOf(job), commit);
      store.ownedJob(job.id, sessionId, attempt);
      return view;
    }
    if (job.type !== 'development') throw new StoreError(400, 'This job does not get a workspace');
    const repository = repoOf(job);
    let branch: string | undefined;
    if (job.storyId !== null) {
      const state = store.storyState(job.storyId);
      if (state.branch === null) {
        // The chief of staff left it to the Hub: create the fallback branch now.
        const created = await repos.createBranch(repository, fallbackBranch(job.storyId, state.title));
        store.recordBranchCreated(job.storyId, created, 'hub');
      }
      branch = store.storyState(job.storyId).branch ?? undefined;
    }
    const view = await repos.workspace(job.id, attempt, repository, branch);
    store.recordWorkspace(job.id, { sessionId, attempt }, view.path);
    return view;
  });
  app.post('/jobs/:id/workspace/commit', async (request, reply) => {
    if (!repos) throw new StoreError(404, 'No repositories are set up');
    const { sessionId, attempt, sha } = workspaceCommitRequest.parse(request.body);
    const job = store.ownedJob(jobParams.parse(request.params).id, sessionId, attempt);
    if (job.type !== 'development') throw new StoreError(400, 'Only development jobs can pin commits');
    const repository = repoOf(job);
    await repos.pin(job.id, repository, sha);
    const branch = job.storyId === null ? null : store.storyState(job.storyId).branch;
    if (branch !== null) {
      await repos.pushBranch(repository, branch, sha);
      if (job.storyId !== null) store.recordBranchUpdated(job.storyId, { branch, sha });
    }
    return reply.code(204).send();
  });

  app.get('/stories', () => store.listStories());
  app.post('/stories', (request, reply) =>
    reply.code(201).send(store.submitStory(storySubmitRequest.parse(request.body), limits.current)),
  );
  app.get('/stories/:id', (request) => store.getStory(storyParams.parse(request.params).id));
  app.post('/stories/:id/answer', (request) => {
    const { answeredBy, ...answer } = storyAnswerRequest.parse(request.body);
    return store.answerStory(storyParams.parse(request.params).id, answer, { by: { via: 'hub', name: answeredBy, verified: false } });
  });

  app.get('/intake', (): IntakeStatus => intake?.status ?? { configured: false, lastPull: null });
  app.post('/intake/pull', () => {
    if (!intake) throw new StoreError(409, 'No intake is set up');
    return intake.pull();
  });

  const repoParams = z.object({ owner: z.string(), name: z.string() });
  app.get('/repos/:owner/:name/commits/:sha', (request) => {
    if (!repos) throw new StoreError(404, 'No repositories are set up');
    const { owner, name, sha } = repoParams.extend({ sha: z.string() }).parse(request.params);
    return repos.change(`${owner}/${name}`, sha);
  });
  app.get('/repos/:owner/:name/context', (request) => {
    if (!repos) throw new StoreError(404, 'No repositories are set up');
    const { owner, name } = repoParams.parse(request.params);
    return repos.context(`${owner}/${name}`);
  });
  app.get('/repos/:owner/:name/factory-branches', async (request) => {
    if (!repos) throw new StoreError(404, 'No repositories are set up');
    const { owner, name } = repoParams.parse(request.params);
    return { branches: await repos.factoryBranches(`${owner}/${name}`) };
  });

  return app;
}
