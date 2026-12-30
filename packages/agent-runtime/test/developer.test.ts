import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { developerRole, loadHarness, type JobTools } from '@factory/agent-runtime';
import { type ToolMessage, ModelError, type ModelProvider } from '@factory/model-provider';
import type { Job, ModelContext } from '@factory/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';

const harnessDir = fileURLToPath(new URL('../../../agents/developer', import.meta.url));

let worktree: string;
const git = (...args: string[]) => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8' }).trim();

beforeEach(() => {
  worktree = mkdtempSync(join(tmpdir(), 'worktree-'));
  git('init', '-b', 'main');
  writeFileSync(join(worktree, 'check.js'), "process.exit(require('fs').existsSync('src/feature.ts') ? 0 : 1)\n");
  git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');
});

afterEach(() => {
  rmSync(worktree, { recursive: true, force: true });
});

const job = (turns = 60, projectExtra: Record<string, unknown> = {}): Job => ({
  id: 5,
  storyId: 'story-1',
  role: 'developer',
  type: 'development',
  payload: {
    title: 'Add a feature',
    acceptanceCriteria: ['src/feature.ts exists'],
    plan: '1. Write src/feature.ts',
    source: { repository: 'chef/tasks' },
    project: {
      verify: 'node check.js',
      commands: ['node check.js', 'git status'],
      protected: ['protected/**', 'package.json'],
      rules: [],
      turns,
      ...projectExtra,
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
});

interface Fake extends ModelProvider {
  calls: ToolMessage[][];
}

const fake = (...replies: unknown[]): Fake => {
  const calls: ToolMessage[][] = [];
  return {
    calls,
    structured: () => Promise.reject(new Error('Unexpected structured request')),
    toolTurn: (_model, messages) => {
      calls.push(messages.map((message) => ({ ...message })));
      const next = replies.shift();
      return next instanceof Error
        ? Promise.reject(next)
        : Promise.resolve({ content: next === undefined ? '' : JSON.stringify(next), toolCalls: [] });
    },
  };
};

const tools = (): JobTools & { contexts: ModelContext[]; pinned: string[] } => {
  const contexts: ModelContext[] = [];
  const pinned: string[] = [];
  return {
    contexts,
    pinned,
    reportContext: (context) => {
      contexts.push(context);
      return Promise.resolve();
    },
    workspace: () => Promise.resolve({ path: worktree, repository: 'chef/tasks', sha: 'base' }),
    pinCommit: (sha) => {
      pinned.push(sha);
      return Promise.resolve();
    },
    storyBranches: () => Promise.resolve([]),
    createStoryBranch: () => Promise.reject(new Error('no story branch in this test')),
    roleStatus: () => Promise.resolve([]),
    startRole: () => Promise.reject(new Error('no spawn in this test')),
  };
};

const run = (provider: Fake, reporter: JobTools, turns?: number, projectExtra?: Record<string, unknown>) =>
  developerRole(loadHarness(harnessDir), provider, 'test-model', 'no-projects')(
    job(turns, projectExtra),
    new AbortController().signal,
    reporter,
  );

it('loops read/write/run, gates finish on verify, and pins the commit', async () => {
  const provider = fake(
    { action: 'finish', summary: 'too early' },
    { action: 'read', path: 'check.js' },
    { action: 'write', path: 'src/feature.ts', content: 'export const f = 1;\n' },
    { action: 'finish', summary: 'added the feature' },
  );
  const reporter = tools();
  const result = await run(provider, reporter);
  expect(result).toMatchObject({ outcome: 'ready', summary: 'added the feature' });
  const commit = (result as { commit: string }).commit;
  expect(commit).toBe(git('rev-parse', 'HEAD'));
  expect(reporter.pinned).toEqual([commit]);
  expect(git('log', '-1', '--format=%s')).toContain('added the feature');
  // The first finish was refused by the failing verify, and the refusal went back to the model.
  const secondCall = provider.calls[1];
  if (!secondCall) throw new Error('no second call');
  expect(secondCall.at(-1)?.content).toContain('Verify failed');
  expect(reporter.contexts.length).toBeGreaterThanOrEqual(4);
});

it('refuses writes outside the configured scope while protected paths still win', async () => {
  const provider = fake(
    { action: 'write', path: 'docs/notes.md', content: 'x' },
    { action: 'write', path: 'package.json', content: '{}' },
    { action: 'write', path: 'src/feature.ts', content: 'export const f = 1;\n' },
    { action: 'finish', summary: 'in scope' },
  );
  const reporter = tools();
  const result = await run(provider, reporter, 60, { scope: ['src/**'] });
  expect(result).toMatchObject({ outcome: 'ready' });
  const feedback = provider.calls.map((call) => call.at(-1)?.content ?? '').join('\n');
  expect(feedback).toContain("outside this job's write scope");
  expect(feedback).toContain('protected');
  expect(feedback).toContain('Wrote src/feature.ts');
});

it('refuses a finish that would commit a file over the line cap', async () => {
  const big = `${'// filler\n'.repeat(55)}export const f = 1;\n`;
  const provider = fake(
    { action: 'write', path: 'src/feature.ts', content: big },
    { action: 'finish', summary: 'too big' },
    { action: 'write', path: 'src/feature.ts', content: 'export const f = 1;\n' },
    { action: 'finish', summary: 'small enough' },
  );
  const reporter = tools();
  const result = await run(provider, reporter, 60, { maxFileLines: 50 });
  expect(result).toMatchObject({ outcome: 'ready', summary: 'small enough' });
  expect(reporter.pinned).toHaveLength(1); // the over-limit finish never reached a commit
  const feedback = provider.calls[2]?.at(-1)?.content ?? '';
  expect(feedback).toContain('50-line limit');
  expect(feedback).toContain('src/feature.ts');
});

it('refuses protected paths, escapes and unlisted commands', async () => {
  const provider = fake(
    { action: 'write', path: 'package.json', content: '{}' },
    { action: 'write', path: '../outside.ts', content: 'x' },
    { action: 'run', command: 'rm -rf /' },
    { action: 'question', question: 'Is the command list right?' },
  );
  const result = await run(provider, tools());
  expect(result).toEqual({ outcome: 'question', question: 'Is the command list right?' });
  const feedback = provider.calls.map((call) => call.at(-1)?.content ?? '').join('\n');
  expect(feedback).toContain('protected');
  expect(feedback).toContain('leaves the worktree');
  expect(feedback).toContain('Not allowed');
});

it('sends a correction when the reply is not a tool call', async () => {
  const provider = fake({ nonsense: true }, { action: 'question', question: 'q' });
  await run(provider, tools());
  expect(provider.calls[1]?.at(-1)?.content).toContain('Not a tool call');
});

it('feeds a model error back instead of failing the job', async () => {
  const provider = fake(new ModelError('The model did not return JSON: '), { action: 'question', question: 'q' });
  const result = await run(provider, tools());
  expect(result).toEqual({ outcome: 'question', question: 'q' });
  expect(provider.calls[1]?.at(-1)?.content).toContain('could not be read');
});

it('stops a job that never finishes after the configured turns', async () => {
  const provider = fake(
    { action: 'read', path: 'check.js' },
    { action: 'read', path: 'check.js' },
    { action: 'read', path: 'check.js' },
  );
  await expect(run(provider, tools(), 5)).rejects.toThrow('made 5 moves without finishing');
});
