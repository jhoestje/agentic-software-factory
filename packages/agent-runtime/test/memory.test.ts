import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { chiefOfStaffRole, confirmNotes, developerRole, loadHarness, loadMemory, modelRole, type JobTools } from '@factory/agent-runtime';
import type { ModelProvider, ToolMessage, ToolReply } from '@factory/model-provider';
import type { Decision, Job } from '@factory/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const fromRoot = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memory-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true });
});

const note = (folder: string, file: string, text: string) => {
  mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, folder, file), text);
};

describe('loadMemory', () => {
  it('reads the shared notes, then the notes of the story’s repository only', () => {
    note('all', 'b.md', 'Second shared note\n');
    note('all', 'a.md', 'First shared note');
    note('all', 'ignored.txt', 'Not a note');
    note('all', 'empty.md', ' \n');
    note('chef--tasks', 'wording.md', 'Say "Welcome"');
    note('chef--other', 'secret.md', 'Another project');
    expect(loadMemory(dir, 'chef/tasks')).toEqual([
      { file: 'all/a.md', text: 'First shared note' },
      { file: 'all/b.md', text: 'Second shared note' },
      { file: 'chef--tasks/wording.md', text: 'Say "Welcome"' },
    ]);
    expect(loadMemory(dir, null).map(({ file }) => file)).toEqual(['all/a.md', 'all/b.md']);
  });

  it('is empty without a folder and never leaves the memory folder', () => {
    expect(loadMemory(join(dir, 'missing'), 'chef/tasks')).toEqual([]);
    note('all', 'a.md', 'Shared');
    expect(loadMemory(join(dir, 'all'), '../all')).toEqual([]);
    expect(loadMemory(join(dir, 'all'), 'x/../../all')).toEqual([]);
  });

  it('refuses more notes than a small model can keep in view, without naming a local path', () => {
    note('chef--tasks', 'long.md', 'x'.repeat(12_001));
    expect(() => loadMemory(dir, 'chef/tasks')).toThrow(/memory notes for chef\/tasks.*12000/);
    try {
      loadMemory(dir, 'chef/tasks');
    } catch (error) {
      expect(String(error)).not.toContain(dir);
    }
  });

  it('can read the notes in this repository', () => {
    expect(loadMemory(fromRoot('config/memory'), null)[0]?.text).toContain('best practices');
  });
});

describe('the chief of staff with memory', () => {
  const job: Job = {
    id: 9, storyId: 'story-1', role: 'chief-of-staff', type: 'triage',
    payload: { title: 'Register', description: 'Let people sign up', source: { repository: 'chef/tasks' } },
    state: 'claimed', attempt: 1, claimedBy: 'cos-1', leaseExpiresAt: null, result: null, error: null, createdAt: 0, updatedAt: 0,
  };
  const question = { outcome: 'question', question: 'What should the message say?' };
  const ready = { outcome: 'ready', acceptanceCriteria: ['shows "Welcome"'], reasons: [], inferred: [] };
  const say = (value: unknown): ToolReply => ({ content: JSON.stringify(value), toolCalls: [] });
  const crew: ToolReply = { content: '', toolCalls: [{ id: 'r', name: 'role_status', arguments: {} }] };
  const branches: ToolReply = { content: '', toolCalls: [{ id: 'b', name: 'list_story_branches', arguments: {} }] };
  const tools: JobTools = {
    reportContext: () => Promise.resolve(),
    workspace: () => Promise.reject(new Error('unused')),
    pinCommit: () => Promise.reject(new Error('unused')),
    storyBranches: () => Promise.resolve([]),
    createStoryBranch: () => Promise.reject(new Error('unused')),
    roleStatus: () => Promise.resolve([]),
    startRole: () => Promise.reject(new Error('unused')),
  };
  const start = (...replies: ToolReply[]) => {
    const calls: ToolMessage[][] = [];
    const provider: ModelProvider = {
      structured: () => Promise.reject(new Error('unused')),
      toolTurn: (_model, messages) => {
        calls.push([...messages]);
        return Promise.resolve(replies.shift() ?? { content: '', toolCalls: [] });
      },
    };
    const handle = chiefOfStaffRole(loadHarness(fromRoot('agents/chief-of-staff')), provider, 'm', undefined, dir);
    return { calls, run: () => handle(job, new AbortController().signal, tools) };
  };
  const reminders = (calls: ToolMessage[][]) =>
    (calls.at(-1) ?? []).filter(({ role, content }) => role === 'user' && content.includes('Before you ask the human'));

  it('puts the notes in the system prompt and reads them again for every story', async () => {
    note('chef--tasks', 'wording.md', 'Say "Welcome"');
    const { calls, run } = start(crew, branches, say(ready), crew, branches, say(ready));
    await run();
    expect(calls[0]?.[0]?.role).toBe('system');
    expect(calls[0]?.[0]?.content).toContain('chef--tasks/wording.md');
    expect(calls[0]?.[0]?.content).toContain('Say "Welcome"');
    note('chef--tasks', 'wording.md', 'Say "Hello"');
    await run();
    expect(calls.at(-1)?.[0]?.content).toContain('Say "Hello"');
    expect(calls.at(-1)?.[0]?.content).not.toContain('Say "Welcome"');
  });

  it('sends a question back once to be checked against the notes', async () => {
    note('chef--tasks', 'wording.md', 'Say "Welcome"');
    const { calls, run } = start(crew, branches, say(question), say(ready));
    expect(await run()).toEqual(ready);
    expect(reminders(calls)).toHaveLength(1);
  });

  it('still lets a question through when the model asks it again', async () => {
    note('chef--tasks', 'wording.md', 'Say "Welcome"');
    const { calls, run } = start(crew, branches, say(question), say(question));
    expect(await run()).toEqual(question);
    expect(reminders(calls)).toHaveLength(1);
  });

  it('asks the human rather than failing when the question comes on the last turn', async () => {
    note('chef--tasks', 'wording.md', 'Say "Welcome"');
    const { run } = start(crew, branches, crew, crew, crew, crew, crew, say(question));
    expect(await run()).toEqual(question);
  });

  it('asks straight away when there are no notes', async () => {
    const { calls, run } = start(crew, branches, say(question));
    expect(await run()).toEqual(question);
    expect(reminders(calls)).toHaveLength(0);
  });
});

describe('the rest of the crew with memory', () => {
  const pinned: string[] = [];
  const tools = (path = ''): JobTools => ({
    reportContext: () => Promise.resolve(),
    workspace: () => Promise.resolve({ path, repository: 'chef/tasks', sha: execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() }),
    pinCommit: (sha) => { pinned.push(sha); return Promise.resolve(); },
    storyBranches: () => Promise.reject(new Error('unused')),
    createStoryBranch: () => Promise.reject(new Error('unused')),
    roleStatus: () => Promise.reject(new Error('unused')),
    startRole: () => Promise.reject(new Error('unused')),
  });
  const job = (type: string, payload: object = {}): Job => ({
    id: 3, storyId: 'story-1', role: 'any', type, payload: { title: 'T', source: { repository: 'chef/tasks' }, ...payload },
    state: 'claimed', attempt: 1, claimedBy: 'a-1', leaseExpiresAt: null, result: null, error: null, createdAt: 0, updatedAt: 0,
  });
  const signal = new AbortController().signal;
  const question = { outcome: 'question', question: 'Which color?' };
  const decision: Decision = { question: 'Which color?', answer: 'Red', reason: 'Easy to change' };

  it('keeps a note’s name only when the agent was given that note', () => {
    const notes = [{ file: 'all/small.md', text: 't' }, { file: 'chef--tasks/wording.md', text: 't' }];
    expect(confirmNotes([
      { ...decision, note: 'all/small.md' }, { ...decision, note: 'wording.md' }, { ...decision, note: 'all/invented.md' }, { ...decision, note: '' }, decision,
    ], notes)).toEqual([
      { ...decision, note: 'all/small.md' }, { ...decision, note: 'chef--tasks/wording.md' }, decision, decision, decision,
    ]);
  });

  const ask = (...replies: unknown[]) => {
    const calls: { role: string; content: string }[][] = [];
    const schemas: string[] = [];
    const provider: ModelProvider = {
      structured: (_model, messages, schema) => {
        calls.push([...messages]);
        schemas.push(JSON.stringify(schema));
        return Promise.resolve(replies.shift());
      },
      toolTurn: () => Promise.reject(new Error('unused')),
    };
    return { calls, provider, schemas };
  };
  const roles = [
    ['architect', 'planning', { outcome: 'ready', plan: 'P', decisions: [{ ...decision, note: 'all/a.md' }] }],
    ['critic', 'plan-review', { outcome: 'approve', reasons: [], decisions: [{ ...decision, note: 'all/a.md' }] }],
    ['verifier', 'verification', { outcome: 'pass', findings: [], checks: [], decisions: [{ ...decision, note: 'all/a.md' }] }],
  ] as const;

  it.each(roles)('lets the %s settle a small question from the notes', async (role, type, answer) => {
    note('all', 'a.md', 'Use red');
    const { calls, provider, schemas } = ask(question, answer);
    const handle = modelRole(loadHarness(fromRoot(`agents/${role}`)), provider, 'm', undefined, { memoryDir: dir });
    expect(await handle(job(type), signal, tools())).toEqual(answer);
    expect(calls[0]?.[0]?.content).toContain('Use red');
    expect(calls[1]?.at(-1)?.content).toContain('Before you ask the human');
    // Asked for in every result but a question; an agent from before this field may still leave it out.
    const results = type === 'planning' ? 1 : 2;
    expect(schemas[0]?.match(/"required":\[[^\]]*"decisions"\]/g)).toHaveLength(results);
  });

  it('passes the question on when the role asks it again, and at once without notes', async () => {
    const harness = loadHarness(fromRoot('agents/architect'));
    const without = ask(question);
    expect(await modelRole(harness, without.provider, 'm', undefined, { memoryDir: dir })(job('planning'), signal, tools())).toEqual(question);
    expect(without.calls).toHaveLength(1);
    note('all', 'a.md', 'Use red');
    const again = ask(question, question);
    expect(await modelRole(harness, again.provider, 'm', undefined, { memoryDir: dir })(job('planning'), signal, tools())).toEqual(question);
    expect(again.calls).toHaveLength(2);
  });

  it('lets the developer record a decision and hand it back with the change', async () => {
    note('all', 'a.md', 'Use red');
    const worktree = join(dir, 'worktree');
    mkdirSync(worktree);
    const git = (...args: string[]) => execFileSync('git', ['-C', worktree, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args]);
    git('init', '-b', 'main');
    git('commit', '--allow-empty', '-m', 'init');
    const replies = [
      { action: 'question', question: 'Which color?' },
      { action: 'write', path: 'a.txt', content: 'red' },
      {
        action: 'finish', summary: 'made it red', decisions: [
          { ...decision, note: 'all/a.md' },
          { question: 'Which icon?', answer: 'Bell', reason: 'Common practice', note: 'all/invented.md' },
        ],
      },
    ];
    const calls: ToolMessage[][] = [];
    const provider: ModelProvider = {
      structured: () => Promise.reject(new Error('unused')),
      toolTurn: (_model, messages, offered) => {
        calls.push([...messages]);
        // Small models leave out what they may leave out, so the list is asked for every time.
        expect(offered.find(({ name }) => name === 'finish')?.parameters).toMatchObject({ required: ['summary', 'decisions'] });
        return Promise.resolve({ content: JSON.stringify(replies.shift()), toolCalls: [] });
      },
    };
    const project = { verify: 'git status', commands: ['git status'] };
    const handle = developerRole(loadHarness(fromRoot('agents/developer')), provider, 'm', 'no-projects', undefined, dir);
    expect(await handle(job('development', { project }), signal, tools(worktree))).toEqual({
      outcome: 'ready', summary: 'made it red', commit: pinned.at(-1),
      decisions: [{ ...decision, note: 'all/a.md' }, { question: 'Which icon?', answer: 'Bell', reason: 'Common practice' }],
    });
    expect(calls[0]?.[0]?.content).toContain('Use red');
    expect(calls[1]?.at(-1)?.content).toContain('Before you ask the human');
  });
});
