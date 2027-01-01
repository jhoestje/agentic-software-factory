import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildApp, ensurePullRequest, GitHubPullRequests, HubStore, type Limits, type PullRequestOpener, RepoStore,
} from '@factory/hub';
import type { Job, JobOutcome } from '@factory/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const limits: Limits = {
  plan_reworks: 2,
  verifier_rejections: 2,
  crash_retries: 1,
  developer_attempts: 5,
  plan_reworks_with_two_architects: 1,
};

let directory: string;
let source: string;
let repos: RepoStore;
let store: HubStore;
let storyId: string;

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'branches-'));
  source = join(directory, 'source');
  mkdirSync(join(source, 'src'), { recursive: true });
  writeFileSync(join(source, 'src', 'app.ts'), 'export const x = 1;');
  git(source, 'init', '-b', 'main');
  git(source, 'add', '-A');
  git(source, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');
  repos = new RepoStore({ dir: join(directory, 'clones'), allowed: () => ['chef/tasks'], remoteFor: () => source });
  store = new HubStore(':memory:', { leaseMs: 1_000 });
  storyId = store.importStory({ title: 'Landing page Red Banner', description: 'D' }, {
    type: 'github-issue', id: 's-1', number: 1, url: 'https://example.com/issue/1', repository: 'chef/tasks',
  }, limits)?.id ?? '';
});

afterEach(() => {
  store.close();
  rmSync(directory, { recursive: true });
});

const claim = (role: string): { job: Job; sessionId: string } => {
  const sessionId = store.register({ id: `agent-${role}`, role, model: 'm', configHash: 'h' });
  const job = store.claim(`agent-${role}`, sessionId);
  if (!job) throw new Error(`Nothing to claim for ${role}`);
  return { job, sessionId };
};
const done = (result: Job['result']): JobOutcome => ({ state: 'done', result });
const report = ({ job, sessionId }: { job: Job; sessionId: string }, result: Job['result']) =>
  store.report(job.id, { sessionId, attempt: job.attempt, outcome: done(result) });
const events = () => store.getStory(storyId).events;

describe('RepoStore branches', () => {
  it('creates an sf/* branch on the remote, adopts it on a repeat, and lists it', async () => {
    const created = await repos.createBranch('chef/tasks', 'sf/red-banner');
    expect(created).toMatchObject({ branch: 'sf/red-banner', adopted: false });
    expect(created.base).toBe(git(source, 'rev-parse', 'HEAD'));
    expect(git(source, 'rev-parse', 'sf/red-banner')).toBe(created.base);
    expect(await repos.factoryBranches('chef/tasks')).toEqual(['sf/red-banner']);
    expect(await repos.createBranch('chef/tasks', 'sf/red-banner'))
      .toMatchObject({ branch: 'sf/red-banner', base: created.base, adopted: true });
  });

  it('refuses names outside sf/* and unknown repositories', async () => {
    for (const bad of ['feature/x', 'main', 'SF/x', 'sf/', 'sf/bad name', 'sf/-dash'])
      await expect(repos.createBranch('chef/tasks', bad)).rejects.toThrow('sf/<words-with-dashes>');
    await expect(repos.createBranch('chef/other', 'sf/x')).rejects.toThrow('not in the list');
  });

  it('checks out a worktree at the branch tip and pushes job commits to the branch', async () => {
    await repos.createBranch('chef/tasks', 'sf/red-banner');
    const view = await repos.workspace(3, 1, 'chef/tasks', 'sf/red-banner');
    expect(git(view.path, 'rev-parse', 'HEAD')).toBe(git(source, 'rev-parse', 'main'));
    writeFileSync(join(view.path, 'src', 'new.ts'), 'export const y = 2;');
    git(view.path, 'add', '-A');
    git(view.path, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'work');
    const sha = git(view.path, 'rev-parse', 'HEAD');
    await repos.pushBranch('chef/tasks', 'sf/red-banner', sha);
    expect(git(source, 'rev-parse', 'sf/red-banner')).toBe(sha);
    await repos.pushBranch('chef/tasks', 'sf/red-banner', sha); // same tip: no push needed
    await expect(repos.pushBranch('chef/tasks', 'sf/red-banner', git(source, 'rev-parse', 'main')))
      .rejects.toThrow('does not build on');
    await expect(repos.pushBranch('chef/tasks', 'sf/missing', sha)).rejects.toThrow('has no branch');
    await expect(repos.pushBranch('chef/tasks', 'main', sha)).rejects.toThrow('sf/<words-with-dashes>');
  }, 20_000); // many git commands in a row
});

describe('the branch routes', () => {
  const app = (pullRequests?: PullRequestOpener) =>
    buildApp(store, { limits: { current: limits }, repos, ...(pullRequests && { pullRequests }) });
  const branch = (job: Job, sessionId: string, name: string) =>
    app().inject({
      method: 'POST', url: `/jobs/${String(job.id)}/story-branch`,
      payload: { sessionId, attempt: job.attempt, name },
    });

  it('lets only the owning triage job name the branch and records it once', async () => {
    const { job, sessionId } = claim('chief-of-staff');
    const created = await branch(job, sessionId, 'sf/red-banner');
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ branch: 'sf/red-banner', adopted: false });
    expect(store.storyState(storyId).branch).toBe('sf/red-banner');
    expect(events().at(-1)).toMatchObject({ type: 'BranchCreated', actor: `agent:${job.claimedBy ?? ''}` });
    // The same name again adopts; another name is refused without touching the remote.
    const again = await branch(job, sessionId, 'sf/red-banner');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ adopted: true });
    expect(events().filter(({ type }) => type === 'BranchCreated')).toHaveLength(1);
    expect((await branch(job, sessionId, 'sf/other-name')).statusCode).toBe(409);
    expect(await repos.factoryBranches('chef/tasks')).toEqual(['sf/red-banner']);
  });

  it('refuses bad names, other stages and other sessions', async () => {
    const { job, sessionId } = claim('chief-of-staff');
    expect((await branch(job, sessionId, 'feature/x')).statusCode).toBe(400);
    expect((await branch(job, 'not-the-session', 'sf/x')).statusCode).toBe(409);
    report({ job, sessionId }, { outcome: 'ready', acceptanceCriteria: ['x'], reasons: [], inferred: [] });
    const architect = claim('architect');
    const refused = await branch(architect.job, architect.sessionId, 'sf/late');
    expect(refused.statusCode).toBe(400);
    expect(refused.json<{ error: string }>().error).toContain('triage');
  });

  const importAnother = () =>
    store.importStory({ title: 'Another story', description: 'D' }, {
      type: 'github-issue', id: 's-2', number: 2, url: 'https://example.com/issue/2', repository: 'Chef/Tasks',
    }, limits)?.id ?? '';

  it('never gives two stories the same branch', async () => {
    const first = claim('chief-of-staff');
    expect((await branch(first.job, first.sessionId, 'sf/red-banner')).statusCode).toBe(200);
    report(first, { outcome: 'ready', acceptanceCriteria: ['x'], reasons: [], inferred: [] });
    const other = importAnother();
    const second = claim('chief-of-staff');
    const refused = await branch(second.job, second.sessionId, 'sf/red-banner');
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ error: string }>().error).toContain('another story');
    expect(store.storyState(other).branch).toBeNull();
    expect((await branch(second.job, second.sessionId, 'sf/other-banner')).statusCode).toBe(200);
  });

  it('refuses the second story also when both asked at the same moment', () => {
    const other = importAnother();
    const created = { branch: 'sf/same', base: git(source, 'rev-parse', 'main'), adopted: false };
    store.recordBranchCreated(storyId, created, 'hub');
    expect(() => { store.recordBranchCreated(other, created, 'hub'); }).toThrow('another story');
    store.recordBranchCreated(storyId, created, 'hub'); // its own story may repeat it
  });

  it('adopts an unclaimed branch only while it holds no work of its own', async () => {
    git(source, 'branch', 'sf/empty');
    git(source, 'checkout', '-b', 'sf/has-work');
    writeFileSync(join(source, 'src', 'other.ts'), 'export const other = 1;');
    git(source, 'add', '-A');
    git(source, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'other work');
    git(source, 'checkout', 'main');
    const { job, sessionId } = claim('chief-of-staff');
    const refused = await branch(job, sessionId, 'sf/has-work');
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ error: string }>().error).toContain('already holds work');
    expect((await branch(job, sessionId, 'sf/empty')).json()).toMatchObject({ branch: 'sf/empty', adopted: true });
  });

  it('gives a job that is tried again a clean worktree, and keeps the old one', async () => {
    report(claim('chief-of-staff'), { outcome: 'ready', acceptanceCriteria: ['x'], reasons: [], inferred: [] });
    report(claim('architect'), { outcome: 'ready', plan: 'P' });
    report(claim('critic'), { outcome: 'approve', reasons: [] });
    const fastify = app();
    const checkout = async () => {
      const { job, sessionId } = claim('developer'); // registering again gives up the earlier claim
      const response = await fastify.inject({
        method: 'POST', url: `/jobs/${String(job.id)}/workspace`, payload: { sessionId, attempt: job.attempt },
      });
      expect(response.statusCode).toBe(200);
      return { id: job.id, attempt: job.attempt, path: response.json<{ path: string }>().path };
    };
    const first = await checkout();
    writeFileSync(join(first.path, 'leftover.txt'), 'half-finished');
    const second = await checkout();
    expect(second).toMatchObject({ id: first.id, attempt: first.attempt + 1 });
    expect(existsSync(join(second.path, 'leftover.txt'))).toBe(false);
    expect(git(second.path, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(first.path, 'leftover.txt'))).toBe(true);
    await fastify.close();
  });

  it('lists the factory branches over GET', async () => {
    await repos.createBranch('chef/tasks', 'sf/one');
    await repos.createBranch('chef/tasks', 'sf/two');
    const fastify = app();
    const response = await fastify.inject({ method: 'GET', url: '/repos/chef/tasks/factory-branches' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ branches: ['sf/one', 'sf/two'] });
    await fastify.close();
  });

  it('gives the development job a worktree on the story branch and pushes its pinned commit', async () => {
    const { job, sessionId } = claim('chief-of-staff');
    await branch(job, sessionId, 'sf/red-banner');
    report({ job, sessionId }, { outcome: 'ready', acceptanceCriteria: ['x'], reasons: [], inferred: [] });
    report(claim('architect'), { outcome: 'ready', plan: 'P' });
    report(claim('critic'), { outcome: 'approve', reasons: [] });

    const fastify = app();
    const development = claim('developer');
    const workspace = await fastify.inject({
      method: 'POST', url: `/jobs/${String(development.job.id)}/workspace`,
      payload: { sessionId: development.sessionId, attempt: development.job.attempt },
    });
    expect(workspace.statusCode).toBe(200);
    const view = workspace.json<{ path: string; sha: string }>();
    expect(view.sha).toBe(git(source, 'rev-parse', 'sf/red-banner'));
    writeFileSync(join(view.path, 'src', 'new.ts'), 'export const y = 2;');
    git(view.path, 'add', '-A');
    git(view.path, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'banner');
    const sha = git(view.path, 'rev-parse', 'HEAD');
    const pinned = await fastify.inject({
      method: 'POST', url: `/jobs/${String(development.job.id)}/workspace/commit`,
      payload: { sessionId: development.sessionId, attempt: development.job.attempt, sha },
    });
    expect(pinned.statusCode).toBe(204);
    expect(git(source, 'rev-parse', 'sf/red-banner')).toBe(sha);
    expect(events().at(-1)).toMatchObject({ type: 'BranchUpdated', payload: { branch: 'sf/red-banner', sha } });
    await fastify.close();
  });

  it('invents an sf/<story>-<slug> branch when the chief of staff never named one', async () => {
    report(claim('chief-of-staff'), { outcome: 'ready', acceptanceCriteria: ['x'], reasons: [], inferred: [] });
    report(claim('architect'), { outcome: 'ready', plan: 'P' });
    report(claim('critic'), { outcome: 'approve', reasons: [] });
    const fastify = app();
    const development = claim('developer');
    const workspace = await fastify.inject({
      method: 'POST', url: `/jobs/${String(development.job.id)}/workspace`,
      payload: { sessionId: development.sessionId, attempt: development.job.attempt },
    });
    expect(workspace.statusCode).toBe(200);
    const branchName = store.storyState(storyId).branch;
    expect(branchName).toBe(`sf/${storyId.slice(0, 8)}-landing-page-red-banner`);
    expect(git(source, 'rev-parse', String(branchName))).toBe(git(source, 'rev-parse', 'main'));
    await fastify.close();
  });

  it('opens the pull request when verification reports the story ready', async () => {
    const open = vi.fn<PullRequestOpener['open']>(() =>
      Promise.resolve('https://github.com/chef/tasks/pull/7'));
    const fastify = app({ open });
    const { job, sessionId } = claim('chief-of-staff');
    await branch(job, sessionId, 'sf/red-banner');
    const send = (jobId: number, attempt: number, session: string, result: Job['result']) =>
      fastify.inject({
        method: 'POST', url: `/jobs/${String(jobId)}/report`,
        payload: { sessionId: session, attempt, outcome: done(result) },
      });
    await send(job.id, job.attempt, sessionId,
      { outcome: 'ready', acceptanceCriteria: ['x'], reasons: [], inferred: [] });
    const architect = claim('architect');
    await send(architect.job.id, architect.job.attempt, architect.sessionId, { outcome: 'ready', plan: 'P' });
    const critic = claim('critic');
    await send(critic.job.id, critic.job.attempt, critic.sessionId, { outcome: 'approve', reasons: [] });
    const development = claim('developer');
    const workspace = await fastify.inject({
      method: 'POST', url: `/jobs/${String(development.job.id)}/workspace`,
      payload: { sessionId: development.sessionId, attempt: development.job.attempt },
    });
    const view = workspace.json<{ path: string }>();
    writeFileSync(join(view.path, 'src', 'new.ts'), 'export const y = 2;');
    git(view.path, 'add', '-A');
    git(view.path, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'banner');
    const sha = git(view.path, 'rev-parse', 'HEAD');
    await fastify.inject({
      method: 'POST', url: `/jobs/${String(development.job.id)}/workspace/commit`,
      payload: { sessionId: development.sessionId, attempt: development.job.attempt, sha },
    });
    await send(development.job.id, development.job.attempt, development.sessionId,
      { outcome: 'ready', summary: 'done', commit: sha });
    expect(open).not.toHaveBeenCalled();
    const verifier = claim('verifier');
    const passing = { outcome: 'pass', findings: [], checks: [{ criterion: 1, passed: true, evidence: 'banner seen' }] };
    const reported = await send(verifier.job.id, verifier.job.attempt, verifier.sessionId, passing);
    expect(reported.statusCode).toBe(200);
    expect(open).toHaveBeenCalledExactlyOnceWith('chef/tasks', {
      head: 'sf/red-banner', base: 'main', title: 'Landing page Red Banner',
      body: expect.stringContaining(storyId) as string,
    });
    expect(events().at(-1)).toMatchObject({
      type: 'PullRequestOpened',
      payload: { branch: 'sf/red-banner', url: 'https://github.com/chef/tasks/pull/7' },
    });
    // A second report (retry) does not open a second PR.
    await send(verifier.job.id, verifier.job.attempt, verifier.sessionId, passing);
    expect(open).toHaveBeenCalledTimes(1);
    await fastify.close();
  });
});

describe('ensurePullRequest', () => {
  const driveToReview = async (plan: Record<string, Job['result']> = {}) => {
    const { job, sessionId } = claim('chief-of-staff');
    await repos.createBranch('chef/tasks', 'sf/red-banner');
    store.recordBranchCreated(storyId, { branch: 'sf/red-banner', base: git(source, 'rev-parse', 'main'), adopted: false }, 'hub');
    report({ job, sessionId }, { outcome: 'ready', acceptanceCriteria: ['x'], reasons: [], inferred: [] });
    report(claim('architect'), { outcome: 'ready', plan: 'P', ...plan });
    report(claim('critic'), { outcome: 'approve', reasons: [] });
    report(claim('developer'), { outcome: 'ready', summary: 'done', commit: git(source, 'rev-parse', 'main') });
    report(claim('verifier'), { outcome: 'pass', findings: [], checks: [{ criterion: 1, passed: true, evidence: 'seen' }] });
  };
  const opener = () => ({ open: vi.fn<PullRequestOpener['open']>(() => Promise.resolve('https://x/pr/1')) });
  const log = vi.fn();

  it('opens once for a ready story and retries after an opener failure', async () => {
    await driveToReview();
    const failing = { open: vi.fn<PullRequestOpener['open']>(() => Promise.reject(new Error('offline'))) };
    await ensurePullRequest(store, repos, failing, storyId, log);
    expect(events().some(({ type }) => type === 'PullRequestOpened')).toBe(false);
    const pull = opener();
    await ensurePullRequest(store, repos, pull, storyId, log);
    expect(pull.open).toHaveBeenCalledExactlyOnceWith('chef/tasks',
      expect.objectContaining({ head: 'sf/red-banner', base: 'main' }));
    await ensurePullRequest(store, repos, pull, storyId, log);
    expect(pull.open).toHaveBeenCalledTimes(1);
  });

  it('says in the pull request where the change came from and who made and checked it', async () => {
    await driveToReview();
    const pull = opener();
    await ensurePullRequest(store, repos, pull, storyId, log);
    const body = pull.open.mock.calls[0]?.[1].body ?? '';
    const sha = git(source, 'rev-parse', 'main');
    expect(body).toContain('Story: https://example.com/issue/1');
    expect(body).toContain('Built by the developer (agent `agent-developer`, model `m`) in job 4, attempt 1.');
    expect(body).toContain('Checked by the verifier (agent `agent-verifier`, model `m`) in job 5, attempt 1.');
    expect(body.split('\n').at(-1)).toBe(
      `\`sf-trace event=pull-request story=${storyId} branch=sf/red-banner commit=${sha} development_job=4 verification_job=5 rejections=0\``,
    );
  });

  it('lists the decisions of the crew in the pull request', async () => {
    await driveToReview({ decisions: [{ question: 'Which red?', answer: '#FF0000', reason: 'Plain red', note: 'all/small.md' }] });
    const pull = opener();
    await ensurePullRequest(store, repos, pull, storyId, log);
    const body = pull.open.mock.calls[0]?.[1].body ?? '';
    expect(body).toContain('## Questions and decisions');
    expect(body).toContain('`Which red?`');
    expect(body).toContain('the architect in job 2, note `all/small.md`');
    expect(body.split('\n').at(-1)).toContain('sf-trace event=pull-request');
  });

  it('leaves unfinished and branchless stories alone', async () => {
    const pull = opener();
    await ensurePullRequest(store, repos, pull, storyId, log); // still at triage
    expect(pull.open).not.toHaveBeenCalled();
  });

  it('branches a ready story that predates story branches at its pinned commit', async () => {
    // The run went through before branches existed: ready-for-review, a pinned
    // commit, no branch. The fallback branch must sit at that commit.
    const sha = git(source, 'rev-parse', 'main');
    report(claim('chief-of-staff'), { outcome: 'ready', acceptanceCriteria: ['x'], reasons: [], inferred: [] });
    report(claim('architect'), { outcome: 'ready', plan: 'P' });
    report(claim('critic'), { outcome: 'approve', reasons: [] });
    report(claim('developer'), { outcome: 'ready', summary: 'done', commit: sha });
    report(claim('verifier'), { outcome: 'pass', findings: [], checks: [{ criterion: 1, passed: true, evidence: 'seen' }] });
    expect(store.storyState(storyId).branch).toBeNull();

    const pull = opener();
    await ensurePullRequest(store, repos, pull, storyId, log);

    const branch = `sf/${storyId.slice(0, 8)}-landing-page-red-banner`;
    expect(git(source, 'rev-parse', branch)).toBe(sha);
    expect(events().map(({ type }) => type)).toEqual(
      expect.arrayContaining(['BranchCreated', 'PullRequestOpened']));
    expect(pull.open).toHaveBeenCalledExactlyOnceWith('chef/tasks',
      expect.objectContaining({ head: branch, base: 'main' }));
  });
});

describe('GitHubPullRequests', () => {
  afterEach(() => vi.unstubAllGlobals());
  let requests: { url: string; init?: RequestInit }[] = [];
  let replies: Response[] = [];
  const stub = () => {
    requests = [];
    replies = [];
    vi.stubGlobal('fetch', vi.fn((input: URL, init?: RequestInit) => {
      requests.push({ url: input.toString(), ...(init && { init }) });
      const next = replies.shift();
      return Promise.resolve(next ?? new Response('{}', { status: 500 }));
    }));
  };
  const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status });

  it('posts the pull request and returns its page, token in the header only', async () => {
    stub();
    replies.push(json({ html_url: 'https://github.com/chef/tasks/pull/9' }, 201));
    const api = new GitHubPullRequests('secret-token', 'https://g.test');
    const url = await api.open('chef/tasks', { head: 'sf/x', base: 'main', title: 'T', body: 'B' });
    expect(url).toBe('https://github.com/chef/tasks/pull/9');
    expect(requests).toHaveLength(1);
    const { url: hit, init } = requests[0] ?? {};
    expect(hit).toBe('https://g.test/repos/chef/tasks/pulls');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({ authorization: 'Bearer secret-token' });
    expect(JSON.parse(init?.body as string)).toMatchObject({ head: 'sf/x', base: 'main' });
  });

  it('finds the existing pull request when GitHub refuses a duplicate', async () => {
    stub();
    replies.push(json({ message: 'A pull request already exists' }, 422));
    replies.push(json([{ html_url: 'https://github.com/chef/tasks/pull/9' }], 200));
    const api = new GitHubPullRequests('t', 'https://g.test');
    const url = await api.open('chef/tasks', { head: 'sf/x', base: 'main', title: 'T', body: 'B' });
    expect(url).toBe('https://github.com/chef/tasks/pull/9');
    expect(requests[1]?.url).toBe('https://g.test/repos/chef/tasks/pulls?head=chef%3Asf%2Fx&state=open');
  });

  it('fails when the pull request can neither be opened nor found', async () => {
    stub();
    replies.push(json({ message: 'nope' }, 422), json([], 200));
    const api = new GitHubPullRequests('t', 'https://g.test');
    await expect(api.open('chef/tasks', { head: 'sf/x', base: 'main', title: 'T', body: 'B' }))
      .rejects.toThrow('HTTP 422');
  });
});
