import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { developerRole, loadHarness, roleHandler, type JobTools } from '@factory/agent-runtime';
import { OllamaModelProvider } from '@factory/model-provider';
import type { Job } from '@factory/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const harnessDir = fileURLToPath(new URL('../../../agents/developer', import.meta.url));
const job: Job = {
  id: 44,
  storyId: 'story-1',
  role: 'developer',
  type: 'development',
  payload: {
    title: 'Landing page Red Banner',
    plan: 'Update the landing page and test it.',
    source: { repository: 'chef/tasks' },
    project: {
      verify: 'node check.cjs',
      commands: ['node check.cjs'],
      protected: ['package.json'],
      turns: 5,
    },
  },
  state: 'claimed',
  attempt: 1,
  claimedBy: 'dev-local',
  leaseExpiresAt: null,
  result: null,
  error: null,
  createdAt: 0,
  updatedAt: 0,
};
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'developer-tools-'));
  writeFileSync(join(directory, 'index.html'), 'plain landing page');
  writeFileSync(join(directory, 'check.cjs'), 'process.exit(7);');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

const fixture = () => ({
  workspace: () => Promise.resolve({ path: directory, repository: 'chef/tasks', sha: 'base' }),
  reportContext: vi.fn<JobTools['reportContext']>(() => Promise.resolve()),
  pinCommit: vi.fn<JobTools['pinCommit']>(() => Promise.reject(new Error('Unexpected pin'))),
  storyBranches: () => Promise.resolve([]),
  createStoryBranch: () => Promise.reject(new Error('Unexpected branch')),
  roleStatus: () => Promise.resolve([]),
  startRole: () => Promise.reject(new Error('Unexpected spawn')),
});
const tool = (name: string, args: object) => ({ function: { name, arguments: args } });
const run = (tools: JobTools) => developerRole(loadHarness(harnessDir), new OllamaModelProvider('http://ollama.test'), 'gpt-oss:20b', 'no-projects')(
  job, new AbortController().signal, tools,
);
const native = (...calls: ReturnType<typeof tool>[]) =>
  Response.json({ message: { content: '', thinking: 'model trace', tool_calls: calls } });
const request = (fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>, index: number) => {
  const body = fetch.mock.calls[index]?.[1]?.body;
  if (typeof body !== 'string') throw new Error('Expected a JSON request body');
  return JSON.parse(body) as { messages: { role: string; content: string; tool_name?: string }[] };
};

it('handles empty-content gpt-oss tool calls, passes results back natively, and falls back to a JSON action', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(native(tool('read', { path: 'index.html' })))
    .mockResolvedValueOnce(native(tool('write', { path: 'index.html', content: 'red banner landing page' })))
    .mockResolvedValueOnce(native(tool('finish', { summary: 'Add the banner' })))
    .mockResolvedValueOnce(Response.json({
      message: { content: '{"action":"question","question":"How should I fix the test?"}' },
    }));
  vi.stubGlobal('fetch', fetch);
  const tools = fixture();
  await expect(run(tools)).resolves.toEqual({ outcome: 'question', question: 'How should I fix the test?' });
  expect(readFileSync(join(directory, 'index.html'), 'utf8')).toBe('red banner landing page');
  expect(request(fetch, 0)).toMatchObject({
    model: 'gpt-oss:20b',
    tools: ['read', 'write', 'run', 'question', 'finish'].map((name) => ({ type: 'function', function: { name } })),
  });
  expect(request(fetch, 0)).not.toHaveProperty('format');
  expect(request(fetch, 1)).toMatchObject({
    messages: [
      { role: 'system' }, { role: 'user' },
      { role: 'assistant', content: '', thinking: 'model trace', tool_calls: [tool('read', { path: 'index.html' })] },
      { role: 'tool', tool_name: 'read', content: 'plain landing page' },
    ],
  });
  const feedback = request(fetch, 3).messages.at(-1);
  expect(feedback).toMatchObject({ role: 'tool', tool_name: 'finish' });
  expect(feedback?.content).toContain('Verify failed');
  expect(JSON.stringify(tools.reportContext.mock.calls)).not.toContain('model trace');
  expect(tools.pinCommit).not.toHaveBeenCalled();
});

it('sends feedback for every batched call without executing any, and still enforces protected paths', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(native(tool('write', { path: 'unsafe.txt', content: 'no' }), tool('read', { path: 'index.html' })))
    .mockResolvedValueOnce(native(tool('write', { path: 'package.json', content: '{}' })))
    .mockResolvedValueOnce(native(tool('question', { question: 'Use a different path?' })));
  vi.stubGlobal('fetch', fetch);
  await expect(run(fixture())).resolves.toEqual({ outcome: 'question', question: 'Use a different path?' });
  expect(existsSync(join(directory, 'unsafe.txt'))).toBe(false);
  expect(existsSync(join(directory, 'package.json'))).toBe(false);
  const results = request(fetch, 1).messages.slice(-2);
  expect(results.map(({ role, tool_name }) => [role, tool_name])).toEqual([['tool', 'write'], ['tool', 'read']]);
  for (const feedback of results) expect(feedback.content).toContain('No actions were taken');
  expect(request(fetch, 2).messages.at(-1)).toMatchObject({ role: 'tool', tool_name: 'write' });
  expect(request(fetch, 2).messages.at(-1)?.content).toContain('protected');
});

it('selects the configured API for a developer and does not pass provider keys to its commands or event context', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'default-fixture-key');
  vi.stubEnv('FACTORY_TEST_KEY', 'custom-fixture-key');
  vi.stubEnv('ANTHROPIC_API_KEY', 'another-fixture-key');
  writeFileSync(join(directory, 'check.cjs'), `
    const keys = ['OPENAI_API_KEY', 'FACTORY_TEST_KEY', 'ANTHROPIC_API_KEY'];
    console.log(keys.some((key) => process.env[key]) ? 'credentials inherited' : 'credentials absent');
  `);
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({
      choices: [{ message: {
        content: null, tool_calls: [{ id: 'oa-1', function: { name: 'run', arguments: '{"command":"node check.cjs"}' } }],
      } }],
    }))
    .mockResolvedValueOnce(Response.json({
      choices: [{ message: { content: '{"action":"question","question":"Can I proceed?"}' } }],
    }));
  vi.stubGlobal('fetch', fetch);
  const tools = fixture();
  const handler = roleHandler('developer', {
    provider: 'openai', apiKeyEnv: 'FACTORY_TEST_KEY', model: 'm', modelUrl: 'https://compatible.test/v1',
    harness: harnessDir, hubUrl: 'http://127.0.0.1:1', memory: 'no-memory',
  });
  await expect(handler(job, new AbortController().signal, tools)).resolves.toEqual({ outcome: 'question', question: 'Can I proceed?' });
  expect(fetch.mock.calls[0]?.[0]).toEqual(new URL('https://compatible.test/v1/chat/completions'));
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('authorization')).toBe('Bearer custom-fixture-key');
  expect(request(fetch, 1).messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'oa-1', content: 'credentials absent' });
  expect(JSON.stringify(tools.reportContext.mock.calls)).not.toContain('fixture-key');
});
