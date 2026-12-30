import { fileURLToPath } from 'node:url';
import { loadHarness, modelRole, roleHandler, type JobTools } from '@factory/agent-runtime';
import type { ChatMessage, ModelProvider } from '@factory/model-provider';
import type { Job, ModelContext, RepoContext } from '@factory/shared';
import type { HubClient } from '@factory/agent-runtime';
import { expect, it } from 'vitest';

const harnessDir = fileURLToPath(new URL('../../../agents/chief-of-staff', import.meta.url));

const job = (type = 'triage', payload: Job['payload'] = { title: 'T', description: 'D' }): Job => ({
  id: 1,
  storyId: 'story-1',
  role: 'chief-of-staff',
  type,
  payload,
  state: 'claimed',
  attempt: 1,
  claimedBy: 'cos-local',
  leaseExpiresAt: null,
  result: null,
  error: null,
  createdAt: 0,
  updatedAt: 0,
});

interface Fake extends ModelProvider {
  calls: { messages: ChatMessage[]; schema: object }[];
}

const fake = (...replies: unknown[]): Fake => {
  const calls: Fake['calls'] = [];
  return {
    calls,
    structured: (_model, messages, schema) => {
      calls.push({ messages: [...messages], schema });
      return Promise.resolve(replies.shift());
    },
    toolTurn: () => Promise.reject(new Error('Unexpected tool turn')),
  };
};

const tools = (): JobTools & { contexts: ModelContext[] } => {
  const contexts: ModelContext[] = [];
  return {
    contexts,
    reportContext: (context) => {
      contexts.push(context);
      return Promise.resolve();
    },
    workspace: () => Promise.reject(new Error('no workspace in this test')),
    pinCommit: () => Promise.resolve(),
    storyBranches: () => Promise.resolve([]),
    createStoryBranch: () => Promise.reject(new Error('no story branch in this test')),
    roleStatus: () => Promise.resolve([]),
    startRole: () => Promise.reject(new Error('no spawn in this test')),
  };
};

const ready = { outcome: 'ready', acceptanceCriteria: ['x works'], reasons: ['kept'], inferred: [] };

it('loads the real chief-of-staff harness into one system prompt', () => {
  const harness = loadHarness(harnessDir);
  expect(harness).toMatchObject({ role: 'chief-of-staff', version: 1 });
  expect(harness.files).toHaveLength(5);
  expect(harness.systemPrompt).toContain('Chief of Staff');
  expect(harness.systemPrompt).toContain('Triage a story');
  expect(harness.systemPrompt).toContain('Manage the story');
  expect(harness.systemPrompt).toContain('Manage the crew');
  expect(harness.systemPrompt).toContain('schema-complete');
});

it('returns a ready result and records the model context', async () => {
  const provider = fake(ready);
  const reporter = tools();
  const result = await modelRole(loadHarness(harnessDir), provider, 'test-model')(job(), new AbortController().signal, reporter);
  expect(result).toEqual(ready);
  expect(provider.calls).toHaveLength(1);
  const call = provider.calls[0];
  if (!call) throw new Error('no call');
  expect(call.messages[0]).toMatchObject({ role: 'system' });
  if (!call.messages[1]) throw new Error('no user message');
  expect(call.messages[1].content).toContain('"title":"T"');
  expect(call.schema).toBeTypeOf('object');
  expect(reporter.contexts).toHaveLength(1);
  expect(reporter.contexts[0]).toMatchObject({ model: 'test-model', reply: ready });
});

it('passes a question result through', async () => {
  const question = { outcome: 'question', question: 'Which menu?' };
  const result = await modelRole(loadHarness(harnessDir), fake(question), 'm')(
    job(),
    new AbortController().signal,
    tools(),
  );
  expect(result).toEqual(question);
});

it('corrects the model once when the reply does not match the result shape', async () => {
  const provider = fake({ outcome: 'oops' }, ready);
  const result = await modelRole(loadHarness(harnessDir), provider, 'm')(
    job(),
    new AbortController().signal,
    tools(),
  );
  expect(result).toEqual(ready);
  expect(provider.calls).toHaveLength(2);
  const second = provider.calls[1];
  if (!second) throw new Error('no second call');
  expect(second.messages).toHaveLength(4);
  expect(second.messages.at(-1)?.content).toContain('does not match');
});

it('fails the job when the model stays wrong', async () => {
  const provider = fake({ outcome: 'oops' }, { outcome: 'oops' });
  await expect(
    modelRole(loadHarness(harnessDir), provider, 'm')(job(), new AbortController().signal, tools()),
  ).rejects.toThrow('could not produce a valid triage result');
});

it('refuses a job that is not a story stage', async () => {
  await expect(
    modelRole(loadHarness(harnessDir), fake(ready), 'm')(job('ping'), new AbortController().signal, tools()),
  ).rejects.toThrow('cannot work on a ping job');
});

it('adds the repository snapshot to the prompt when the story names one', async () => {
  const snapshot: RepoContext = {
    repository: 'chef/tasks',
    sha: '0123456789abcdef',
    branch: 'main',
    tree: ['src/app.ts'],
    files: [{ path: 'src/app.ts', content: 'export const x = 1;' }],
    truncated: false,
  };
  const provider = fake({ outcome: 'ready', plan: 'step 1' });
  const hub = { repoContext: (name: string) => (name === 'chef/tasks' ? Promise.resolve(snapshot) : Promise.reject(new Error('no'))) } as unknown as HubClient;
  const withRepo = job('planning', { title: 'T', description: 'D', source: { repository: 'chef/tasks' } });
  await modelRole(loadHarness(harnessDir), provider, 'm', hub)(withRepo, new AbortController().signal, tools());
  const message = provider.calls[0]?.messages[1]?.content;
  expect(message).toContain('Repository chef/tasks at 0123456789 (main)');
  expect(message).toContain('=== src/app.ts ===');
});

it('adds the commit diff when the job carries the change under review', async () => {
  const snapshot: RepoContext = {
    repository: 'chef/tasks',
    sha: '0123456789abcdef',
    branch: 'main',
    tree: ['src/app.ts'],
    files: [],
    truncated: false,
  };
  const commit = 'f'.repeat(40);
  const hub = {
    repoContext: () => Promise.resolve(snapshot),
    commitChange: (name: string, sha: string) =>
      sha === commit
        ? Promise.resolve({ sha, subject: 'add the thing', diff: '+const thing = 1;', truncated: false })
        : Promise.reject(new Error('no')),
  } as unknown as HubClient;
  const jobWithCommit = job('verification', {
    title: 'T', description: 'D', criteria: ['x'], plan: 'P',
    source: { repository: 'chef/tasks' }, commit,
  });
  const provider = fake({ outcome: 'pass', findings: [], checks: [{ criterion: 1, passed: true, evidence: 'diff' }] });
  await modelRole(loadHarness(harnessDir), provider, 'm', hub)(
    jobWithCommit, new AbortController().signal, tools(),
  );
  const message = provider.calls[0]?.messages[1]?.content;
  expect(message).toContain(`commit ${commit} "add the thing"`);
  expect(message).toContain('+const thing = 1;');
});

it('needs a model for model-backed roles, and knows echo', () => {
  expect(() => roleHandler('chief-of-staff')).toThrow('needs "model"');
  expect(() => roleHandler('architect')).toThrow('needs "model"');
  expect(() => roleHandler('critic')).toThrow('needs "model"');
  expect(() => roleHandler('verifier')).toThrow('needs "model"');
  expect(() => roleHandler('verifier', { model: 'm' })).toThrow('needs "hubUrl"');
  expect(() => roleHandler('chief-of-staff', { model: 'm', harness: harnessDir })).not.toThrow();
  expect(typeof roleHandler('echo')).toBe('function');
  expect(() => roleHandler('developer')).toThrow('needs "model"');
  expect(() => roleHandler('developer', { model: 'm' })).toThrow('needs "hubUrl"');
  expect(() => roleHandler('nobody')).toThrow('No handler is implemented');
});

it('loads the architect harness and accepts a planning result', async () => {
  const dir = fileURLToPath(new URL('../../../agents/architect', import.meta.url));
  const harness = loadHarness(dir);
  expect(harness).toMatchObject({ role: 'architect', version: 1 });
  expect(harness.systemPrompt).toContain('Architect');
  expect(harness.systemPrompt).toContain('Plan a change');
  const plan = { outcome: 'ready', plan: '1. Add the route' };
  const result = await modelRole(harness, fake(plan), 'm')(
    job('planning'),
    new AbortController().signal,
    tools(),
  );
  expect(result).toEqual(plan);
});

it('loads the critic harness and accepts a plan review result', async () => {
  const dir = fileURLToPath(new URL('../../../agents/critic', import.meta.url));
  const harness = loadHarness(dir);
  expect(harness).toMatchObject({ role: 'critic', version: 1 });
  expect(harness.systemPrompt).toContain('Critic');
  expect(harness.systemPrompt).toContain('Review a plan');
  const handler = modelRole(harness, fake({ outcome: 'rework', reasons: ['criterion 2 has no test'] }), 'm');
  expect(await handler(job('plan-review'), new AbortController().signal, tools())).toMatchObject({
    outcome: 'rework',
  });
  await expect(roleHandler('critic', { model: 'm', harness: dir })(
    job('verification'), new AbortController().signal, tools(),
  )).rejects.toThrow('only takes plan-review');
});
