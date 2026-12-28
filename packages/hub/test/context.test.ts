import { buildApp, HubStore, type Limits, StoreError } from '@factory/hub';
import type { ModelContext } from '@factory/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const limits: Limits = {
  plan_reworks: 2,
  verifier_rejections: 2,
  crash_retries: 1,
  developer_attempts: 5,
  plan_reworks_with_two_architects: 1,
};

const context: ModelContext = {
  model: 'test-model',
  messages: [
    { role: 'system', content: 'You triage.' },
    { role: 'user', content: '{"type":"triage"}' },
  ],
  reply: { outcome: 'question', question: 'Which menu?' },
};

let store: HubStore;
let storyId: string;

beforeEach(() => {
  store = new HubStore(':memory:', { leaseMs: 1_000 });
  storyId = store.submitStory({ title: 'T', description: 'D' }, limits).id;
});

afterEach(() => {
  store.close();
});

const claimedJob = () => {
  const sessionId = store.register({ id: 'cos-1', role: 'chief-of-staff', configHash: 'h' });
  const job = store.claim('cos-1', sessionId);
  if (!job) throw new Error('Nothing to claim');
  return { sessionId, job };
};

describe('model context', () => {
  it('records what the model saw and returned in the story history', () => {
    const { sessionId, job } = claimedJob();
    store.recordContext(job.id, { sessionId, attempt: job.attempt, context });
    const events = store.getStory(storyId).events;
    expect(events.at(-1)).toMatchObject({
      type: 'ModelJobContext',
      actor: 'agent:cos-1',
      payload: { jobId: job.id, stage: 'triage', attempt: 1, ...context },
    });
  });

  it('refuses a context from another session or a finished job', () => {
    const { sessionId, job } = claimedJob();
    expect(() => {
      store.recordContext(job.id, { sessionId: 'other', attempt: job.attempt, context });
    }).toThrow(StoreError);
    store.report(job.id, { sessionId, attempt: job.attempt, outcome: { state: 'failed', error: 'x' } });
    expect(() => {
      store.recordContext(job.id, { sessionId, attempt: job.attempt, context });
    }).toThrow(StoreError);
  });

  it('refuses a context for a job that has no story', () => {
    const { sessionId, job } = claimedJob();
    const plain = store.enqueue({ role: 'chief-of-staff', type: 'ping', payload: null });
    // The claimed story job is still ours; claim returns only one job, so report then claim the plain one.
    store.report(job.id, { sessionId, attempt: job.attempt, outcome: { state: 'failed', error: 'x' } });
    const owned = store.claim('cos-1', sessionId);
    expect(owned?.id).toBe(plain.id);
    expect(() => {
      store.recordContext(plain.id, { sessionId, attempt: 1, context });
    }).toThrow(/story job/);
  });

  it('accepts a context over HTTP only while the job is claimed', async () => {
    const app = buildApp(store, { limits: { current: limits } });
    const { sessionId, job } = claimedJob();
    const reply = await app.inject({
      method: 'POST',
      url: `/jobs/${String(job.id)}/context`,
      payload: { sessionId, attempt: job.attempt, context },
    });
    expect(reply.statusCode).toBe(204);
    const refused = await app.inject({
      method: 'POST',
      url: `/jobs/${String(job.id)}/context`,
      payload: { sessionId: 'other', attempt: job.attempt, context },
    });
    expect(refused.statusCode).toBe(409);
    await app.close();
  });
});
