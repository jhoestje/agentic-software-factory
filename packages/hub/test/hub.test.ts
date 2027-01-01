import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentView, ClaimResponse, HeartbeatResponse, Job, RegisterResponse } from '@factory/shared';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, HubStore, initialState, migrations } from '@factory/hub';
import type { Limits } from '@factory/hub';

const fixtureLimits: Limits = {
  plan_reworks: 2,
  verifier_rejections: 2,
  crash_retries: 2,
  developer_attempts: 5,
  plan_reworks_with_two_architects: 1,
};

const leaseMs = 1_000;
let now: number;
let directory: string;
let store: HubStore;
let app: FastifyInstance;

const open = () => {
  store = new HubStore(join(directory, 'hub.sqlite'), { leaseMs, crashRetries: 1, now: () => now });
  app = buildApp(store, { limits: { current: fixtureLimits } });
};

const close = async () => {
  await app.close();
  store.close();
};

beforeEach(() => {
  now = 10_000;
  directory = mkdtempSync(join(tmpdir(), 'hub-'));
  open();
});

afterEach(async () => {
  await close();
  rmSync(directory, { recursive: true });
});

const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
const get = async (url: string) => (await app.inject({ method: 'GET', url })).json<unknown>();

const register = async (id = 'echo-1', role = 'echo') =>
  (await post('/agents/register', { id, role, configHash: 'abc' })).json<RegisterResponse>().sessionId;
const enqueue = async (payload: unknown = { text: 'hi' }, role = 'echo') =>
  (await post('/jobs', { role, type: 'test', payload })).json<Job>();
const claim = async (sessionId: string, id = 'echo-1') =>
  (await post(`/agents/${id}/claim`, { sessionId })).json<ClaimResponse>().job;
const report = (jobId: number, sessionId: string, attempt: number, outcome: object = { state: 'done', result: 1 }) =>
  post(`/jobs/${String(jobId)}/report`, { sessionId, attempt, outcome });
const status = async () => ((await get('/agents')) as AgentView[]).map((agent) => agent.status);

describe('registration', () => {
  it('lists a registered agent as online, then offline once it goes silent', async () => {
    const sessionId = await register();
    expect(await get('/agents')).toMatchObject([{ id: 'echo-1', role: 'echo', status: 'online' }]);
    now += leaseMs;
    expect(await status()).toEqual(['offline']);
    await post('/agents/echo-1/heartbeat', { sessionId, claim: null });
    expect(await status()).toEqual(['online']);
  });

  it.each([{ id: 'x', role: 'waiter', configHash: 'abc' }, { id: 'Bad Name', role: 'echo', configHash: 'abc' }, {}])(
    'rejects %j',
    async (payload) => {
      expect((await post('/agents/register', payload)).statusCode).toBe(400);
      expect(await get('/agents')).toEqual([]);
    },
  );

  it('replaces the earlier session and releases its job', async () => {
    const first = await register();
    const { id } = await enqueue();
    await claim(first);
    const second = await register();
    expect((await post('/agents/echo-1/claim', { sessionId: first })).statusCode).toBe(409);
    expect(await claim(second)).toMatchObject({ id, attempt: 2 });
  });

  it('refuses an unknown agent', async () => {
    expect((await post('/agents/ghost/claim', { sessionId: 'x' })).statusCode).toBe(404);
  });

  it('goes offline and releases its job on deregistration', async () => {
    const sessionId = await register();
    const { id } = await enqueue();
    await claim(sessionId);
    expect((await post('/agents/echo-1/deregister', { sessionId })).statusCode).toBe(204);
    expect(await status()).toEqual(['offline']);
    expect(await get(`/jobs/${String(id)}`)).toMatchObject({ state: 'pending', claimedBy: null });
  });
});

it('serves the web UI next to the API', async () => {
  writeFileSync(join(directory, 'index.html'), '<title>Hub</title>');
  const web = buildApp(store, { webRoot: directory, limits: { current: fixtureLimits } });
  const page = await web.inject({ method: 'GET', url: '/' });
  expect(page.headers['content-type']).toContain('text/html');
  expect(page.body).toBe('<title>Hub</title>');
  expect((await web.inject({ method: 'GET', url: '/agents' })).json()).toEqual([]);
  await web.close();
});

describe('queue', () => {
  it('gives each job to one agent of the right role, oldest first', async () => {
    const one = await register('echo-1');
    const two = await register('echo-2');
    const verifier = await register('verifier-1', 'verifier');
    const first = await enqueue('first');
    const second = await enqueue('second');
    expect(await claim(verifier, 'verifier-1')).toBeNull();
    expect(await claim(one, 'echo-1')).toMatchObject({ id: first.id, payload: 'first', claimedBy: 'echo-1' });
    expect(await claim(two, 'echo-2')).toMatchObject({ id: second.id });
    expect(await claim(one, 'echo-1')).toBeNull();
  });

  it('rejects a job for an unknown role', async () => {
    expect((await post('/jobs', { role: 'waiter', type: 'test', payload: null })).statusCode).toBe(400);
  });

  it('refuses a job that names a story, which only the story history may do', async () => {
    expect((await post('/jobs', { role: 'echo', type: 'test', payload: null, storyId: 'x' })).statusCode).toBe(400);
  });

  it('stores a result and accepts the same report twice', async () => {
    const sessionId = await register();
    const { id } = await enqueue();
    await claim(sessionId);
    for (let i = 0; i < 2; i++) expect((await report(id, sessionId, 1)).statusCode).toBe(200);
    expect(await get(`/jobs/${String(id)}`)).toMatchObject({ state: 'done', result: 1 });
    expect((await report(id, sessionId, 1, { state: 'failed', error: 'no' })).statusCode).toBe(409);
  });

  it('keeps a reported failure and does not retry it', async () => {
    const sessionId = await register();
    const { id } = await enqueue();
    await claim(sessionId);
    await report(id, sessionId, 1, { state: 'failed', error: 'burnt' });
    expect(await get(`/jobs/${String(id)}`)).toMatchObject({ state: 'failed', error: 'burnt' });
    expect(await claim(sessionId)).toBeNull();
  });

  it('keeps a job leased while heartbeats name it', async () => {
    const sessionId = await register();
    const { id } = await enqueue();
    await claim(sessionId);
    for (let i = 0; i < 3; i++) {
      now += leaseMs - 1;
      const response = await post('/agents/echo-1/heartbeat', { sessionId, claim: { jobId: id, attempt: 1 } });
      expect(response.json<HeartbeatResponse>()).toEqual({ claimActive: true });
      store.releaseExpiredClaims();
    }
    expect((await report(id, sessionId, 1)).statusCode).toBe(200);
  });

  it('gives an expired job to another agent and refuses the late report', async () => {
    const one = await register('echo-1');
    const two = await register('echo-2');
    const { id } = await enqueue();
    await claim(one, 'echo-1');
    now += leaseMs;
    expect(await claim(two, 'echo-2')).toMatchObject({ id, attempt: 2, claimedBy: 'echo-2' });
    const heartbeat = await post('/agents/echo-1/heartbeat', { sessionId: one, claim: { jobId: id, attempt: 1 } });
    expect(heartbeat.json<HeartbeatResponse>()).toEqual({ claimActive: false });
    expect((await report(id, one, 1)).statusCode).toBe(409);
    expect((await report(id, two, 2)).statusCode).toBe(200);
  });

  it('refuses a report for an earlier attempt by the same session', async () => {
    const sessionId = await register();
    const { id } = await enqueue();
    await claim(sessionId);
    now += leaseMs;
    await claim(sessionId);
    expect((await report(id, sessionId, 1)).statusCode).toBe(409);
  });

  it('marks a job dead after the last allowed attempt is lost', async () => {
    const sessionId = await register();
    const { id } = await enqueue();
    for (let i = 0; i < 2; i++) {
      await claim(sessionId);
      now += leaseMs;
    }
    expect(await claim(sessionId)).toBeNull();
    expect(await get('/jobs?state=dead')).toMatchObject([{ id, state: 'dead' }]);
  });

  it('keeps sessions, claims and jobs across a Hub restart', async () => {
    const sessionId = await register();
    const claimed = await enqueue('claimed');
    const waiting = await enqueue('waiting');
    await claim(sessionId);
    await close();
    open();
    expect((await report(claimed.id, sessionId, 1)).statusCode).toBe(200);
    expect(await claim(sessionId)).toMatchObject({ id: waiting.id });
  });
});

describe('migrations', () => {
  /** Builds a database left behind by an earlier Hub version: the first N migrations applied. */
  const legacyDatabase = (versions: number, ...seed: string[]) => {
    const path = join(directory, `legacy-${String(versions)}.sqlite`);
    const legacy = new Database(path);
    if (versions > 0) legacy.exec(migrations.slice(0, versions).join('\n'));
    legacy.pragma(`user_version = ${String(versions)}`);
    for (const statement of seed) legacy.exec(statement);
    legacy.close();
    return path;
  };

  it('routes old pending plan reviews to the critic without moving verifier jobs or rewriting completed reviews', () => {
    const path = legacyDatabase(
      1,
      `INSERT INTO agents (id, role, model, config_hash, session_id, registered_at, last_seen)
       VALUES ('critic-1', 'critic', NULL, 'abc', NULL, 0, 0)`,
      `INSERT INTO queue (story_id, role_target, type, payload, state, created_at, updated_at)
       VALUES (NULL, 'critic', 'plan-review', '{}', 'pending', 0, 0),
              (NULL, 'critic', 'plan-review', '{}', 'done', 0, 0),
              (NULL, 'critic', 'verification', '{}', 'pending', 0, 0)`,
    );
    const migrated = new HubStore(path);
    expect(migrated.listAgents()).toMatchObject([{ id: 'critic-1', role: 'verifier' }]);
    expect(migrated.listJobs()).toMatchObject([
      { type: 'plan-review', state: 'pending', role: 'critic' },
      { type: 'plan-review', state: 'done', role: 'verifier' },
      { type: 'verification', state: 'pending', role: 'verifier' },
    ]);
    migrated.close();
  });

  it('adds the story tables to a database from the previous version', () => {
    const upgraded = new HubStore(legacyDatabase(2));
    try {
      const story = upgraded.submitStory({ title: 'T', description: 'D' }, fixtureLimits);
      expect(upgraded.listStories()).toMatchObject([{ id: story.id, title: 'T' }]);
      expect(upgraded.getStory(story.id).events).toHaveLength(3);
    } finally {
      upgraded.close();
    }
  });

  it('adds who asked, and why, to the answers of older stories', () => {
    const text = (value: unknown) => `'${JSON.stringify(value).replaceAll("'", "''")}'`;
    const oldAnswers = [{ question: 'Who\'s "it"?', answer: 'You' }, { question: 'Sent back 3 times', answer: 'Go on' }];
    const state = (answers: unknown) => text({ ...initialState, stage: 'development', answers });
    const event = (sequence: number, type: string, payload: unknown) =>
      `('s1', ${String(sequence)}, 1, '${type}', 'hub', ${text(payload)}, 0)`;
    const upgraded = new HubStore(legacyDatabase(
      5,
      `INSERT INTO stories (id, title, description, acceptance_criteria, created_at) VALUES ('s1', 'T', 'D', '[]', 0), ('s2', 'T', 'D', '[]', 0)`,
      `INSERT INTO story_runs (story_id, number, state, started_at, updated_at)
       VALUES ('s1', 1, ${state(oldAnswers)}, 0, 0), ('s2', 1, ${state([])}, 0, 0)`,
      `INSERT INTO story_events (story_id, sequence, run_id, type, actor, payload, created_at) VALUES
       ${event(3, 'HumanAsked', { reason: 'question', text: 'Who\'s "it"?', stage: 'triage' })},
       ${event(4, 'HumanAnswered', { sequence: 3, answer: 'You' })},
       ${event(9, 'HumanAsked', { reason: 'limit', text: 'Sent back 3 times', stage: 'planning' })},
       ${event(12, 'HumanAnswered', { sequence: 9, answer: 'Go on' })}`,
    ));
    try {
      expect(upgraded.storyState('s1').answers).toEqual([
        { ...oldAnswers[0], reason: 'question', stage: 'triage' },
        { ...oldAnswers[1], reason: 'limit', stage: 'planning' },
      ]);
      expect(upgraded.storyState('s2').answers).toEqual([]);
    } finally {
      upgraded.close();
    }
  });
});
