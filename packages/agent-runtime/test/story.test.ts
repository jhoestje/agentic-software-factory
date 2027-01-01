import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type RoleHandler, runAgent } from '@factory/agent-runtime';
import { buildApp, HubStore, type Limits } from '@factory/hub';
import type { Job, StoryDetail, WorkStage } from '@factory/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Answer = (job: Job) => Job['result'];

const limits: Limits = {
  plan_reworks: 2,
  verifier_rejections: 2,
  crash_retries: 2,
  developer_attempts: 5,
  plan_reworks_with_two_architects: 1,
};
const stages: WorkStage[] = ['triage', 'planning', 'plan-review', 'development', 'verification'];
const pass = { outcome: 'pass', findings: [], checks: [{ criterion: 1, passed: true, evidence: 'saw it' }] };
const reject = { outcome: 'reject', findings: ['crashes'], checks: [] };

let directory: string;
let store: HubStore;
let app: ReturnType<typeof buildApp>;
let port = 0;
let stop: AbortController;
let running: Promise<void>[];
let script: Record<WorkStage, Answer>;
let worked: Job[];

const openHub = async () => {
  store = new HubStore(join(directory, 'hub.sqlite'), { leaseMs: 5_000 });
  app = buildApp(store, { limits: { current: limits } });
  port = Number(new URL(await app.listen({ host: '127.0.0.1', port })).port);
};
const closeHub = async () => {
  await app.close();
  store.close();
};

const handler: RoleHandler = (job) => {
  worked.push(job);
  return Promise.resolve(script[job.type as WorkStage](job));
};
const startAgents = () => {
  for (const role of ['chief-of-staff', 'architect', 'critic', 'developer', 'verifier'])
    running.push(
      runAgent({
        hubUrl: `http://127.0.0.1:${String(port)}`,
        registration: { id: `${role}-1`, role, model: 'scripted', configHash: 'abc' },
        handler,
        signal: stop.signal,
        pollIntervalMs: 10,
      }),
    );
};

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'story-'));
  port = 0;
  await openHub();
  stop = new AbortController();
  running = [];
  worked = [];
  script = {
    triage: () => ({ outcome: 'ready', acceptanceCriteria: ['works'], reasons: [], inferred: [] }),
    planning: () => ({ outcome: 'ready', plan: 'the plan' }),
    'plan-review': () => ({ outcome: 'approve', reasons: [] }),
    development: () => ({ outcome: 'ready', summary: 'all criteria are met', commit: 'a'.repeat(40) }),
    verification: () => pass,
  };
});

afterEach(async () => {
  stop.abort();
  const ended = await Promise.allSettled(running);
  await closeHub();
  rmSync(directory, { recursive: true });
  expect(ended.filter(({ status }) => status === 'rejected')).toEqual([]);
});

const submit = () => store.submitStory({ title: 'T', description: 'D' }, limits).id;
const until = (id: string, expected: Partial<StoryDetail['story']>) =>
  vi.waitFor(() => {
    expect(store.getStory(id).story).toMatchObject(expected);
  }, 8_000);
const workedStages = () => worked.map(({ type }) => type);
const answer = (id: string) =>
  store.answerStory(id, { sequence: store.getStory(id).question?.sequence ?? 0, answer: 'Go on' }, { by: { via: 'hub', name: 'Chef', verified: false } });

it('takes a story to ready-for-review with each stage run once', async () => {
  const id = submit();
  startAgents();
  await until(id, { stage: 'ready-for-review', needsHuman: false });
  expect(workedStages()).toEqual(stages);
  expect(worked.map(({ claimedBy }) => claimedBy)).toEqual([
    'chief-of-staff-1', 'architect-1', 'critic-1', 'developer-1', 'verifier-1',
  ]);
  expect(store.getStory(id).events.at(-1)).toMatchObject({ type: 'RunFinished', payload: { stage: 'ready-for-review' } });
  expect(store.listJobs('pending')).toEqual([]);
});

it('asks the human at the third rework, and an answer starts planning again', async () => {
  script['plan-review'] = () => ({ outcome: 'rework', reasons: ['too vague'] });
  const id = submit();
  startAgents();
  await until(id, { stage: 'planning', needsHuman: true });
  expect(store.getStory(id).question).toMatchObject({ reason: 'limit', stage: 'planning' });
  expect(workedStages().filter((stage) => stage === 'planning')).toHaveLength(3);
  script['plan-review'] = () => ({ outcome: 'approve', reasons: [] });
  answer(id);
  await until(id, { stage: 'ready-for-review' });
  const plannings = worked.filter(({ type }) => type === 'planning');
  expect(plannings).toHaveLength(4);
  expect(plannings[0]?.payload).not.toHaveProperty('previousPlan');
  for (const { payload } of plannings.slice(1))
    expect(payload).toMatchObject({
      previousPlan: { from: 'architect', text: 'the plan' }, lastReview: { from: 'critic', reasons: ['too vague'] },
    });
  const judged = worked.filter(({ type }) => type === 'plan-review' || type === 'verification');
  expect(JSON.stringify(judged.map(({ payload }) => payload))).not.toMatch(/too vague|sent back/);
  expect(judged.at(-1)?.payload).toMatchObject({ answers: [{ askedBy: 'hub', answer: 'Go on' }] });
});

it('gives the developer the findings and verifies again after a rejection', async () => {
  let verifications = 0;
  script.verification = () => (verifications++ === 0 ? reject : pass);
  const id = submit();
  startAgents();
  await until(id, { stage: 'ready-for-review' });
  expect(workedStages().slice(3)).toEqual(['development', 'verification', 'development', 'verification']);
  expect(worked[5]?.payload).toMatchObject({ findings: { from: 'verifier', findings: ['crashes'] } });
  for (const index of [4, 6]) expect(JSON.stringify(worked[index]?.payload)).not.toMatch(/all criteria are met|crashes/);
});

it('asks the human about a pass without evidence, and the agent keeps working', async () => {
  script.verification = () => ({ outcome: 'pass', findings: [], checks: [] });
  const id = submit();
  startAgents();
  await until(id, { stage: 'verification', needsHuman: true });
  expect(store.getStory(id).question?.reason).toBe('failure');
  script.verification = () => pass;
  answer(id);
  await until(id, { stage: 'ready-for-review' });
});

it('continues after the Hub restarts before and during every stage', async () => {
  const id = submit();
  for (const stage of stages) {
    const role = store.listJobs('pending')[0]?.role ?? '';
    await closeHub();
    await openHub();
    const sessionId = store.register({ id: 'solo', role, configHash: 'abc' });
    const job = store.claim('solo', sessionId);
    if (!job) throw new Error(`No job at ${stage}`);
    expect(job.type).toBe(stage);
    await closeHub();
    await openHub();
    store.report(job.id, { sessionId, attempt: job.attempt, outcome: { state: 'done', result: script[stage](job) } });
  }
  await until(id, { stage: 'ready-for-review' });
});

it('moves several stories along at once', async () => {
  const ids = [submit(), submit(), submit()];
  startAgents();
  for (const id of ids) await until(id, { stage: 'ready-for-review' });
  expect(worked).toHaveLength(15);
});
