import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, HubStore, type Limits, RepoStore } from '@factory/hub';
import type { Job, JobOutcome, StoryDetail } from '@factory/shared';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const limits: Limits = {
  plan_reworks: 2,
  verifier_rejections: 2,
  crash_retries: 1,
  developer_attempts: 5,
  plan_reworks_with_two_architects: 1,
};
const leaseMs = 1_000;
const ready: JobOutcome = {
  state: 'done',
  result: { outcome: 'ready', acceptanceCriteria: ['works'], reasons: [], inferred: [] },
};

let now: number;
let directory: string;
let store: HubStore;
let storyId: string;

const databasePath = () => join(directory, 'hub.sqlite');
const open = () => {
  // A deliberately different default: story jobs must follow the limits of their run.
  store = new HubStore(databasePath(), { leaseMs, crashRetries: 9, now: () => now });
};

beforeEach(() => {
  now = 10_000;
  directory = mkdtempSync(join(tmpdir(), 'flow-'));
  open();
  storyId = store.submitStory({ title: 'T', description: 'D' }, limits).id;
});

afterEach(() => {
  store.close();
  rmSync(directory, { recursive: true });
});

const register = (id = 'chief-1', role = 'chief-of-staff') =>
  store.register({ id, role, model: 'qwen', configHash: `hash-${id}` });
const claim = (sessionId: string, id = 'chief-1'): Job => {
  const job = store.claim(id, sessionId);
  if (!job) throw new Error('Nothing to claim');
  return job;
};
const history = () => store.getStory(storyId).events.map(({ type }) => type);
const lastEvent = () => store.getStory(storyId).events.at(-1);

it('lets only the verifier owning a story job check out its recorded commit, without allowing a pin', async () => {
  store.importStory({ title: 'Repo story', description: 'D' }, {
    type: 'github-issue', id: 'source-1', number: 1, url: 'https://example.com/issue/1', repository: 'chef/tasks',
  }, limits);
  const sha = 'a'.repeat(40);
  for (const [role, result] of [
    ['chief-of-staff', ready.result],
    ['architect', { outcome: 'ready', plan: 'P' }],
    ['critic', { outcome: 'approve', reasons: [] }],
    ['developer', { outcome: 'ready', summary: 'done', commit: sha }],
  ] satisfies [string, Job['result']][]) {
    const sessionId = register(`agent-${role}`, role);
    if (role === 'chief-of-staff') claim(sessionId, `agent-${role}`); // The source-less fixture story is first.
    const { id, attempt } = claim(sessionId, `agent-${role}`);
    store.report(id, { sessionId, attempt, outcome: { state: 'done', result } });
  }
  const sessionId = register('verifier-1', 'verifier');
  const { id, attempt } = claim(sessionId, 'verifier-1');
  const repos = new RepoStore({ dir: directory, allowed: () => ['chef/tasks'] });
  const checkout = vi.spyOn(repos, 'verificationWorkspace').mockResolvedValue({ path: '/fresh', sha, repository: 'chef/tasks' });
  const app = buildApp(store, { limits: { current: limits }, repos });
  try {
    const workspace = (jobId: number, session: string, claimAttempt: number) =>
      app.inject({
        method: 'POST', url: `/jobs/${String(jobId)}/workspace`, payload: { sessionId: session, attempt: claimAttempt },
      });
    expect((await workspace(id, register('other', 'verifier'), attempt)).statusCode).toBe(409);
    expect(checkout).not.toHaveBeenCalled();
    const response = await workspace(id, sessionId, attempt);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ path: '/fresh', sha });
    expect(checkout).toHaveBeenCalledExactlyOnceWith(id, attempt, 'chef/tasks', sha);
    expect((await app.inject({
      method: 'POST', url: `/jobs/${String(id)}/workspace/commit`, payload: { sessionId, attempt, sha },
    })).statusCode).toBe(400);
    store.enqueue({ type: 'verification', role: 'verifier', payload: { commit: sha } });
    const standalone = claim(sessionId, 'verifier-1');
    expect((await workspace(standalone.id, sessionId, standalone.attempt)).statusCode).toBe(400);
  } finally {
    await app.close();
  }
});

describe('history of a job', () => {
  it('records who claimed it, even after the agent registers again with another model', () => {
    claim(register());
    store.register({ id: 'chief-1', role: 'chief-of-staff', model: 'other', configHash: 'new' });
    expect(store.getStory(storyId).events.at(3)).toMatchObject({
      type: 'JobClaimed',
      actor: 'agent:chief-1',
      payload: { jobId: 1, stage: 'triage', attempt: 1, role: 'chief-of-staff', model: 'qwen', configHash: 'hash-chief-1' },
    });
    expect(lastEvent()).toMatchObject({ type: 'JobReleased', payload: { attempt: 1, dead: false } });
  });

  it('records one JobFinished when the same report arrives twice', () => {
    const sessionId = register();
    const { id, attempt } = claim(sessionId);
    store.report(id, { sessionId, attempt, outcome: ready });
    const before = history();
    store.report(id, { sessionId, attempt, outcome: ready });
    expect(before.filter((type) => type === 'JobFinished')).toHaveLength(1);
    expect(history()).toEqual(before);
  });

  it('treats a result that breaks the rules as a failure, also when it is sent twice', () => {
    const sessionId = register();
    const { id, attempt } = claim(sessionId);
    const outcome: JobOutcome = { state: 'done', result: { outcome: 'superb' } };
    for (let i = 0; i < 2; i++) expect(store.report(id, { sessionId, attempt, outcome }).state).toBe('failed');
    expect(history().slice(-2)).toEqual(['JobFinished', 'HumanAsked']);
    expect(store.getStory(storyId)).toMatchObject({ story: { stage: 'triage', needsHuman: true }, question: { reason: 'failure' } });
  });

  it('records a lost job and lets another agent continue', () => {
    claim(register());
    now += leaseMs;
    const job = claim(register('chief-2'), 'chief-2');
    expect(job).toMatchObject({ id: 1, attempt: 2 });
    expect(history().slice(-3)).toEqual(['JobClaimed', 'JobReleased', 'JobClaimed']);
  });

  it('records a job handed back by an agent that stops', () => {
    const sessionId = register();
    claim(sessionId);
    store.deregister('chief-1', sessionId);
    expect(lastEvent()).toMatchObject({ type: 'JobReleased', payload: { dead: false } });
  });

  it('asks the human when the job is lost more often than the limits of its run allow', () => {
    const sessionId = register();
    for (let i = 0; i < 2; i++) {
      claim(sessionId);
      now += leaseMs;
      store.releaseExpiredClaims();
    }
    expect(store.getJob(1).state).toBe('dead');
    const { question } = store.getStory(storyId);
    expect(question).toMatchObject({ reason: 'dead', stage: 'triage' });
    store.answerStory(storyId, { sequence: question?.sequence ?? 0, answer: 'Try again' }, { by: { via: 'hub', name: 'Chef', verified: false } });
    expect(claim(sessionId)).toMatchObject({ id: 2, payload: { answers: [{ answer: 'Try again' }] } });
  });

  it('links the worktree to a failed job so the change can be inspected', () => {
    const sessionId = register();
    const { id, attempt } = claim(sessionId);
    store.recordWorkspace(id, { sessionId, attempt }, '/w/job-1');
    expect(lastEvent()).toMatchObject({ type: 'WorkspaceReady', payload: { jobId: id, path: '/w/job-1' } });
    const failed = store.report(id, { sessionId, attempt, outcome: { state: 'failed', error: 'boom' } });
    expect(failed.error).toContain('worktree kept at /w/job-1');
    expect(store.getStory(storyId).question?.text).toContain('/w/job-1');
  });

  it('runs a failed job again as a new job, as often as the limits of its run allow', () => {
    const { id: retried } = store.submitStory({ title: 'Retry me', description: 'D' }, { ...limits, job_retries: 1 });
    const sessionId = register();
    const fail = (job: Job) =>
      store.report(job.id, { sessionId, attempt: job.attempt, outcome: { state: 'failed', error: 'model hiccup' } });
    fail(claim(sessionId)); // the fixture story started without job_retries: it asks at once
    expect(store.getStory(storyId).story.needsHuman).toBe(true);

    const first = claim(sessionId);
    fail(first);
    expect(store.getStory(retried).story).toMatchObject({ stage: 'triage', needsHuman: false });
    const second = claim(sessionId);
    expect(second).toMatchObject({ storyId: retried, type: 'triage', attempt: 1, payload: first.payload });
    expect(second.id).not.toBe(first.id);
    fail(second);
    expect(store.getStory(retried).question).toMatchObject({
      reason: 'failure', text: 'The triage job failed 2 times. Last error: model hiccup',
    });
    expect(store.claim('chief-1', sessionId)).toBeNull();
  });

  it('leaves jobs outside a story alone', () => {
    const { id } = store.enqueue({ role: 'echo', type: 'ping', payload: 1 });
    const before = history();
    const sessionId = register('echo-1', 'echo');
    const { attempt } = claim(sessionId, 'echo-1');
    expect(store.report(id, { sessionId, attempt, outcome: { state: 'done', result: 1 } }).state).toBe('done');
    expect(history()).toEqual(before);
  });
});

it('saves the report, its event and the next job together or not at all', () => {
  const sessionId = register();
  const { id, attempt } = claim(sessionId);
  const before = store.getStory(storyId);
  const raw = new Database(databasePath());
  raw.exec(`CREATE TRIGGER no_planning BEFORE INSERT ON queue WHEN NEW.type = 'planning'
    BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`);
  expect(() => store.report(id, { sessionId, attempt, outcome: ready })).toThrow('disk trouble');
  expect(store.getStory(storyId)).toEqual(before);
  expect(store.getJob(id).state).toBe('claimed');
  raw.exec('DROP TRIGGER no_planning');
  raw.close();
  store.report(id, { sessionId, attempt, outcome: ready });
  expect(store.getStory(storyId).story.stage).toBe('planning');
});

describe('answering', () => {
  const ask = () => {
    const sessionId = register();
    const { id, attempt } = claim(sessionId);
    const outcome: JobOutcome = { state: 'done', result: { outcome: 'question', question: 'Which format?' } };
    store.report(id, { sessionId, attempt, outcome });
    return store.getStory(storyId).question?.sequence ?? 0;
  };

  it('takes an answer over the API only with a name, and says nobody checked that name', async () => {
    const app = buildApp(store, { limits: { current: limits } });
    const answer = (payload: object) => app.inject({ method: 'POST', url: `/stories/${storyId}/answer`, payload });
    const sequence = ask();
    const before = history();
    for (const bad of [{}, { answeredBy: ' ' }, { answeredBy: 'Chef', verified: true }, { answeredBy: 'Chef', url: 'https://x' }]) {
      const refused = await answer({ sequence, answer: 'CSV', ...bad });
      expect(refused.statusCode).toBe(400);
    }
    expect((await answer({ sequence, answer: 'CSV' })).json<{ error: string }>().error).toContain('answeredBy');
    expect(history()).toEqual(before);
    await answer({ sequence, answer: 'CSV', answeredBy: 'Chef' });
    const { events } = (await app.inject({ method: 'GET', url: `/stories/${storyId}` })).json<StoryDetail>();
    expect(events.find(({ type }) => type === 'HumanAnswered')).toMatchObject({
      actor: 'human', payload: { sequence, answer: 'CSV', by: { via: 'hub', name: 'Chef', verified: false } }, createdAt: expect.any(Number) as number,
    });
    // Agents get the answer, not the person.
    expect(JSON.stringify(store.getJob(2).payload)).not.toContain('Chef');
    await app.close();
  });

  it('reruns the stage once; a repeated, stale or blank answer changes nothing', async () => {
    const app = buildApp(store, { limits: { current: limits } });
    const answer = (payload: object, id = storyId) =>
      app.inject({ method: 'POST', url: `/stories/${id}/answer`, payload: { answeredBy: 'Chef', ...payload } });
    const sequence = ask();
    expect(store.listStories()).toMatchObject([{ needsHuman: true }]);
    expect((await answer({ sequence, answer: ' ' })).statusCode).toBe(400);
    expect((await answer({ sequence: sequence - 1, answer: 'CSV' })).statusCode).toBe(409);
    expect((await answer({ sequence, answer: 'CSV' }, 'nope')).statusCode).toBe(404);

    const accepted = await answer({ sequence, answer: 'CSV' });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json<StoryDetail>()).toMatchObject({ story: { needsHuman: false }, question: null });
    const after = history();
    expect(after.slice(-2)).toEqual(['HumanAnswered', 'JobQueued']);
    expect((await answer({ sequence, answer: 'CSV' })).statusCode).toBe(409);
    expect(history()).toEqual(after);
    expect(store.getJob(2).payload).toMatchObject({ answers: [{ question: 'Which format?', answer: 'CSV' }] });
    await app.close();
  });

  it('keeps an open question across a Hub restart', () => {
    const sequence = ask();
    store.close();
    open();
    store.answerStory(storyId, { sequence, answer: 'CSV' }, { by: { via: 'hub', name: 'Chef', verified: false } });
    expect(store.getJob(2)).toMatchObject({ type: 'triage', state: 'pending' });
  });
});
