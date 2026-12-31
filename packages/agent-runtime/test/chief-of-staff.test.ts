import { fileURLToPath } from 'node:url';
import { chiefOfStaffRole, loadHarness, type JobTools } from '@factory/agent-runtime';
import type { ModelProvider, ToolCall, ToolMessage, ToolReply } from '@factory/model-provider';
import type { Job, ModelContext } from '@factory/shared';
import { expect, it } from 'vitest';

const harnessDir = fileURLToPath(new URL('../../../agents/chief-of-staff', import.meta.url));

const job: Job = {
  id: 9,
  storyId: 'story-1',
  role: 'chief-of-staff',
  type: 'triage',
  payload: {
    title: 'Landing page Red Banner',
    description: 'Show a red banner on the landing page',
    source: { type: 'github-issue', id: 'i-1', number: 9, url: 'https://x/9', repository: 'chef/tasks' },
  },
  state: 'claimed',
  attempt: 1,
  claimedBy: 'cos-1',
  leaseExpiresAt: null,
  result: null,
  error: null,
  createdAt: 0,
  updatedAt: 0,
};

const call = (name: string, args: unknown): ToolCall => ({ id: `t-${name}`, name, arguments: args });
const ready = { outcome: 'ready', acceptanceCriteria: ['a red banner shows'], reasons: [], inferred: [] };

interface Fake extends ModelProvider {
  calls: ToolMessage[][];
}
const fake = (...replies: (ToolReply | Error)[]): Fake => {
  const calls: ToolMessage[][] = [];
  return {
    calls,
    structured: () => Promise.reject(new Error('Unexpected structured request')),
    toolTurn: (_model, messages) => {
      calls.push(messages.map((message) => ({ ...message })));
      const next = replies.shift();
      return next instanceof Error
        ? Promise.reject(next)
        : Promise.resolve(next ?? { content: '', toolCalls: [] });
    },
  };
};

const tools = (overrides: Partial<JobTools> = {}): JobTools & { contexts: ModelContext[]; created: string[] } => {
  const contexts: ModelContext[] = [];
  const created: string[] = [];
  return {
    contexts,
    created,
    reportContext: (context) => {
      contexts.push(context);
      return Promise.resolve();
    },
    workspace: () => Promise.reject(new Error('no workspace for the chief of staff')),
    pinCommit: () => Promise.reject(new Error('no pin for the chief of staff')),
    storyBranches: () => Promise.resolve(['sf/existing']),
    createStoryBranch: (name) => {
      created.push(name);
      return Promise.resolve({ branch: name, base: 'a'.repeat(40), adopted: false });
    },
    roleStatus: () => Promise.resolve([]),
    startRole: () => Promise.resolve({ role: 'developer', state: 'started', agent: 'developer-local' }),
    ...overrides,
  };
};

const run = (provider: Fake, reporter: JobTools) =>
  chiefOfStaffRole(loadHarness(harnessDir), provider, 'test-model')(
    job, new AbortController().signal, reporter,
  );

it('names the story branch through the scoped tool, then answers with the triage result', async () => {
  const provider = fake(
    { content: '', toolCalls: [call('create_story_branch', { name: 'sf/red-banner' })] },
    { content: '', toolCalls: [call('role_status', {})] },
    { content: JSON.stringify(ready), toolCalls: [] },
  );
  const reporter = tools();
  const result = await run(provider, reporter);
  expect(result).toEqual(ready);
  expect(reporter.created).toEqual(['sf/red-banner']);
  // The tool's reply reached the model as a tool message before the final answer.
  const finalTurn = provider.calls.at(-1) ?? [];
  expect(finalTurn.some((message) => message.role === 'tool' && message.content.includes('sf/red-banner'))).toBe(true);
});

it('lets the model look at the existing branches first', async () => {
  const provider = fake(
    { content: '', toolCalls: [call('list_story_branches', {})] },
    { content: '', toolCalls: [call('create_story_branch', { name: 'sf/new-one' })] },
    { content: '', toolCalls: [call('role_status', {})] },
    { content: JSON.stringify(ready), toolCalls: [] },
  );
  const reporter = tools();
  await run(provider, reporter);
  expect(reporter.created).toEqual(['sf/new-one']);
  const toolReplies = provider.calls.flat().filter((message) => message.role === 'tool');
  expect(toolReplies[0]?.content).toBe('["sf/existing"]');
});

it('checks the roster and starts missing roles through the Hub', async () => {
  const started: string[] = [];
  const provider = fake(
    { content: '', toolCalls: [call('role_status', {})] },
    { content: '', toolCalls: [call('start_role', { role: 'developer' })] },
    { content: '', toolCalls: [call('create_story_branch', { name: 'sf/red-banner' })] },
    { content: JSON.stringify(ready), toolCalls: [] },
  );
  const reporter = tools({
    roleStatus: () =>
      Promise.resolve([
        { id: 'cos-1', role: 'chief-of-staff', model: 'm', configHash: 'h', status: 'online', registeredAt: 0, lastSeen: 0 },
      ]),
    startRole: (role) => {
      started.push(role);
      return Promise.resolve({ role, state: 'started', agent: 'dev-1' });
    },
  });
  await run(provider, reporter);
  expect(started).toEqual(['developer']);
  const replies = (provider.calls.at(-1) ?? []).filter((message) => message.role === 'tool');
  expect(replies[0]?.content).toContain('cos-1');
  expect(replies[1]?.content).toContain('started');
});

it('hands a start_role refusal back to the model', async () => {
  const provider = fake(
    { content: '', toolCalls: [call('start_role', { role: 'verifier' })] },
    { content: '', toolCalls: [call('list_story_branches', {})] },
    { content: JSON.stringify(ready), toolCalls: [] },
  );
  const reporter = tools({ startRole: () => Promise.reject(new Error('No agent config names role verifier')) });
  const result = await run(provider, reporter);
  expect(result).toEqual(ready);
  const refusal = provider.calls.flat().find((message) => message.role === 'tool');
  expect(refusal?.content).toContain('The Hub refused the role');
});

it('hands the Hub refusal back to the model without throwing', async () => {
  const provider = fake(
    { content: '', toolCalls: [call('create_story_branch', { name: 'sf/taken' })] },
    { content: '', toolCalls: [call('role_status', {})] },
    { content: JSON.stringify(ready), toolCalls: [] },
  );
  const reporter = tools({
    createStoryBranch: () => Promise.reject(new Error('Branch names must look like sf/<words-with-dashes>')),
  });
  const result = await run(provider, reporter);
  expect(result).toEqual(ready);
  const refusal = provider.calls.flat().find((message) => message.role === 'tool');
  expect(refusal?.content).toContain('The Hub refused the branch');
});

it('corrects bad tool arguments, unknown tools and a malformed final answer', async () => {
  const provider = fake(
    { content: '', toolCalls: [call('create_story_branch', { nope: 1 })] },
    { content: '', toolCalls: [call('launch_rocket', {})] },
    { content: 'not json', toolCalls: [] },
    { content: '', toolCalls: [call('role_status', {})] },
    { content: '', toolCalls: [call('create_story_branch', { name: 'sf/red-banner' })] },
    { content: JSON.stringify(ready), toolCalls: [] },
  );
  const reporter = tools();
  const result = await run(provider, reporter);
  expect(result).toEqual(ready);
  expect(reporter.created).toEqual(['sf/red-banner']);
  const all = provider.calls.flat();
  expect(all.some((m) => m.role === 'tool' && m.content.includes('Invalid arguments'))).toBe(true);
  expect(all.some((m) => m.role === 'tool' && m.content.includes('Unknown tool'))).toBe(true);
  expect(all.some((m) => m.role === 'user' && m.content.includes('not a valid triage result'))).toBe(true);
});

it('reminds once when a valid answer skips the crew and branch duties', async () => {
  const provider = fake(
    { content: JSON.stringify(ready), toolCalls: [] },
    { content: '', toolCalls: [call('role_status', {})] },
    { content: '', toolCalls: [call('create_story_branch', { name: 'sf/red-banner' })] },
    { content: JSON.stringify(ready), toolCalls: [] },
  );
  const reporter = tools();
  const result = await run(provider, reporter);
  expect(result).toEqual(ready);
  expect(reporter.created).toEqual(['sf/red-banner']);
  const reminder = provider.calls.flat().find(
    (m) => m.role === 'user' && m.content.includes('Before your final answer you must'),
  );
  expect(reminder?.content).toContain('role_status');
  expect(reminder?.content).toContain('list_story_branches');
});

it('accepts the answer when the model still skips duties after the reminder', async () => {
  const provider = fake(
    { content: JSON.stringify(ready), toolCalls: [] },
    { content: JSON.stringify(ready), toolCalls: [] },
  );
  const result = await run(provider, tools());
  expect(result).toEqual(ready);
  const reminders = provider.calls.flat().filter(
    (m) => m.role === 'user' && m.content.includes('Before your final answer you must'),
  );
  expect(reminders).toHaveLength(1);
});

it('only owes the crew check when the story has no repository', async () => {
  const noRepo: Job = {
    ...job,
    payload: {
      title: 'Landing page Red Banner',
      description: 'Show a red banner on the landing page',
      source: { type: 'azure-workitem', repository: null },
    },
  };
  const provider = fake(
    { content: '', toolCalls: [call('role_status', {})] },
    { content: JSON.stringify(ready), toolCalls: [] },
  );
  const result = await chiefOfStaffRole(loadHarness(harnessDir), provider, 'm')(
    noRepo, new AbortController().signal, tools(),
  );
  expect(result).toEqual(ready);
});

it('stops after eight moves and refuses jobs that are not triage', async () => {
  const provider = fake(); // every reply is an empty content stub
  await expect(run(provider, tools())).rejects.toThrow('8 moves');
  const wrong: Job = { ...job, type: 'planning', role: 'chief-of-staff' };
  await expect(
    chiefOfStaffRole(loadHarness(harnessDir), fake(), 'm')(wrong, new AbortController().signal, tools()),
  ).rejects.toThrow('only takes triage');
});

it('reports the model context after every turn', async () => {
  const provider = fake(
    { content: '', toolCalls: [call('list_story_branches', {})] },
    { content: '', toolCalls: [call('role_status', {})] },
    { content: JSON.stringify(ready), toolCalls: [] },
  );
  const reporter = tools();
  await run(provider, reporter);
  expect(reporter.contexts).toHaveLength(3);
  expect(reporter.contexts[0]?.model).toBe('test-model');
});
