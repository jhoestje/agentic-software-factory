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
  storyAnswerRequest,
  storySubmitRequest,
  workspaceCommitRequest,
  workspaceRequest,
} from '@factory/shared';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { z, ZodError } from 'zod';
import { type Intake } from './intake.js';
import { type LimitsSource } from './limits.js';
import { type RepoStore } from './repos.js';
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
  }: { webRoot?: string; limits: LimitsSource; intake?: Intake | undefined; repos?: RepoStore | undefined },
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
    return { job: store.claim(agentParams.parse(request.params).id, sessionId) };
  });

  app.post('/agents/:id/deregister', (request, reply) => {
    store.deregister(agentParams.parse(request.params).id, sessionRequest.parse(request.body).sessionId);
    return reply.code(204).send();
  });

  app.get('/jobs', (request) => store.listJobs(jobQuery.parse(request.query).state));
  app.get('/jobs/:id', (request) => store.getJob(jobParams.parse(request.params).id));
  app.post('/jobs', (request, reply) => reply.code(201).send(store.enqueue(enqueueRequest.parse(request.body))));
  app.post('/jobs/:id/report', (request) =>
    store.report(jobParams.parse(request.params).id, reportRequest.parse(request.body)),
  );
  app.post('/jobs/:id/context', (request, reply) => {
    store.recordContext(jobParams.parse(request.params).id, jobContextRequest.parse(request.body));
    return reply.code(204).send();
  });

  const repoOf = (job: Job): string => {
    const { source } = z.object({ source: z.object({ repository: z.string().nullable() }) }).parse(job.payload);
    if (!source.repository) throw new StoreError(400, 'The story does not name a repository');
    return source.repository;
  };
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
    const view = await repos.workspace(job.id, repoOf(job));
    store.recordWorkspace(job.id, { sessionId, attempt }, view.path);
    return view;
  });
  app.post('/jobs/:id/workspace/commit', async (request, reply) => {
    if (!repos) throw new StoreError(404, 'No repositories are set up');
    const { sessionId, attempt, sha } = workspaceCommitRequest.parse(request.body);
    const job = store.ownedJob(jobParams.parse(request.params).id, sessionId, attempt);
    if (job.type !== 'development') throw new StoreError(400, 'Only development jobs can pin commits');
    await repos.pin(job.id, repoOf(job), sha);
    return reply.code(204).send();
  });

  app.get('/stories', () => store.listStories());
  app.post('/stories', (request, reply) =>
    reply.code(201).send(store.submitStory(storySubmitRequest.parse(request.body), limits.current)),
  );
  app.get('/stories/:id', (request) => store.getStory(storyParams.parse(request.params).id));
  app.post('/stories/:id/answer', (request) =>
    store.answerStory(storyParams.parse(request.params).id, storyAnswerRequest.parse(request.body)),
  );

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

  return app;
}
