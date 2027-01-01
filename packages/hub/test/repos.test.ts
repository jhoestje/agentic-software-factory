import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RepoStore, StoreError } from '@factory/hub';
import { buildApp } from '@factory/hub';
import { HubStore, type Limits } from '@factory/hub';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'repos-'));
  source = join(directory, 'source');
  mkdirSync(join(source, 'src'), { recursive: true });
  writeFileSync(join(source, 'AGENTS.md'), '# rules');
  writeFileSync(join(source, 'README.md'), '# readme');
  writeFileSync(join(source, 'src', 'app.ts'), 'export const x = 1;');
  writeFileSync(join(source, 'pnpm-lock.yaml'), 'lockfileVersion: 9');
  writeFileSync(join(source, 'big.ts'), `// ${'x'.repeat(30_000)}`);
  writeFileSync(join(source, 'logo.png'), Buffer.from([0x89, 0x50, 0x00, 0x0a]));
  git(source, 'init', '-b', 'main');
  git(source, 'add', '-A');
  git(source, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');
  repos = new RepoStore({
    dir: join(directory, 'clones'),
    allowed: () => ['chef/tasks'],
    remoteFor: () => source,
  });
});

afterEach(() => {
  rmSync(directory, { recursive: true });
});

describe('RepoStore', () => {
  it('serves the tree and the useful files at the default branch', async () => {
    const context = await repos.context('chef/tasks');
    expect(context.branch).toBe('main');
    expect(context.sha).toBe(git(source, 'rev-parse', 'HEAD'));
    expect(context.tree).toContain('src/app.ts');
    const paths = context.files.map(({ path }) => path);
    expect(paths).toEqual(['AGENTS.md', 'README.md', 'src/app.ts', 'big.ts']);
    expect(context.files[0]).toMatchObject({ path: 'AGENTS.md', content: '# rules' });
    expect(context.truncated).toBe(true); // the oversized file and the binary
  });

  it('fetches changes on the next call', async () => {
    await repos.context('chef/tasks');
    writeFileSync(join(source, 'src', 'new.ts'), 'export const y = 2;');
    git(source, 'add', '-A');
    git(source, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'more');
    const context = await repos.context('chef/tasks');
    expect(context.sha).toBe(git(source, 'rev-parse', 'HEAD'));
    expect(context.files.map(({ path }) => path)).toContain('src/new.ts');
  });

  it('refuses repositories outside the list and bad names', async () => {
    await expect(repos.context('chef/other')).rejects.toThrow(StoreError);
    await expect(repos.context('oops')).rejects.toThrow(StoreError);
  });

  it('checks out a worktree at the current head and pins the commit a job makes there', async () => {
    const view = await repos.workspace(7, 1, 'chef/tasks');
    expect(view.sha).toBe(git(source, 'rev-parse', 'HEAD'));
    expect(git(view.path, 'rev-parse', 'HEAD')).toBe(view.sha);
    expect(git(view.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD'); // detached
    writeFileSync(join(view.path, 'src', 'new.ts'), 'export const y = 2;');
    git(view.path, 'add', '-A');
    git(view.path, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'work');
    const sha = git(view.path, 'rev-parse', 'HEAD');
    await repos.pin(7, 'chef/tasks', sha);
    const clone = join(directory, 'clones', 'chef', 'tasks.git');
    expect(git(clone, 'rev-parse', 'refs/factory/jobs/7')).toBe(sha);
    await expect(repos.pin(7, 'chef/tasks', '0'.repeat(40))).rejects.toThrow('not a commit');
  });

  it('serves the diff of a commit, and only of a commit', async () => {
    writeFileSync(join(source, 'src', 'app.ts'), 'export const x = 2;');
    git(source, 'add', '-A');
    git(source, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'bump x');
    const sha = git(source, 'rev-parse', 'HEAD');
    const change = await repos.change('chef/tasks', sha);
    expect(JSON.stringify(change)).not.toContain('bump x'); // the message is the developer's own claim
    expect(change.diff).toContain('export const x = 2;');
    expect(change.truncated).toBe(false);
    await expect(repos.change('chef/tasks', '0'.repeat(40))).rejects.toThrow('not a commit');
    await expect(repos.change('chef/tasks', 'abc')).rejects.toThrow('full commit sha');
    await expect(repos.change('chef/other', sha)).rejects.toThrow('not in the list');
  });
});

describe('the change under review', () => {
  const commit = (path: string) => {
    writeFileSync(join(source, path), path);
    git(source, 'add', '-A');
    git(source, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', path);
    return git(source, 'rev-parse', 'HEAD');
  };

  it('covers every commit of the story, and nothing main gained since', async () => {
    git(source, 'checkout', '-b', 'sf/story');
    commit('feature.txt');
    const fix = commit('fix.txt');
    git(source, 'checkout', 'main');
    commit('unrelated.txt');
    const { sha, diff } = await repos.change('chef/tasks', fix);
    expect(sha).toBe(fix);
    expect(diff).toContain('feature.txt');
    expect(diff).toContain('fix.txt');
    expect(diff).not.toContain('unrelated.txt');
  });
});

describe('the route', () => {
  it('serves a snapshot and refuses unknown repositories', async () => {
    const store = new HubStore(':memory:', { leaseMs: 1_000 });
    const app = buildApp(store, { limits: { current: limits }, repos });
    const ok = await app.inject({ method: 'GET', url: '/repos/chef/tasks/context' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ repository: 'chef/tasks', branch: 'main' });
    expect((await app.inject({ method: 'GET', url: '/repos/chef/other/context' })).statusCode).toBe(404);
    await app.close();
    store.close();
  });
});
