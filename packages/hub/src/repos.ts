import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { type CommitChange, gitCommitSha, type RepoContext, type WorkspaceView } from '@factory/shared';
import { withoutHubTokens } from './hub-tokens.js';
import { StoreError } from './store.js';

const exec = promisify(execFile);
const repoName = /^[\w.-]+\/[\w.-]+$/;

// Story branches live under sf/ on the remote; the Hub enforces the shape, agents only ever ask for a name.
const branchName = /^sf\/[a-z0-9][a-z0-9._-]{0,62}$/;

/** The branch name the Hub gives a story whose chief of staff did not name one. */
export const fallbackBranch = (storyId: string, title: string): string => {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return `sf/${storyId.slice(0, 8)}${slug ? `-${slug}` : ''}`;
};

// Files that never help a role: locks, binaries and generated artifacts.
const skipFile = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$|\.(png|jpe?g|gif|ico|pdf|zip|gz|woff2?|ttf|exe|dll|so|dylib|map)$/i;
// What a role should see first; everything else follows in path order.
const priority = [/^agents\.md$/i, /^readme/i, /^package\.json$/, /^(pnpm-workspace\.yaml|tsconfig.*\.json|.*\.config\.(js|cjs|mjs|ts))$/, /^(src|lib|app|test|tests|__tests__|spec)\//];

const maxFileBytes = 24_000;
const maxTotalBytes = 150_000;
const maxDiffBytes = 80_000;

export interface RepoOptions {
  /** Folder that holds the bare clones. */
  readonly dir: string;
  /** Where the per-job worktrees live. Default `<dir>/worktrees`. */
  readonly worktrees?: string | undefined;
  /** The repositories the factory may read; read again on every call. */
  readonly allowed: () => readonly string[];
  /** Token for private repositories. Passed to git per call, never written into a config or remote. */
  readonly token?: string | undefined;
  /** The remote to clone from; tests substitute a local path. */
  readonly remoteFor?: (name: string) => string;
}

/**
 * Keeps a bare clone per allowed repository and serves read-only snapshots of
 * the default branch. The Hub owns the credentials; agents only ever see file
 * contents, never the token or the clone itself.
 */
export class RepoStore {
  readonly #options: RepoOptions;
  /** One sync per repository at a time; later callers join it. */
  readonly #syncing = new Map<string, Promise<void>>();

  constructor(options: RepoOptions) {
    this.#options = options;
  }

  /** Fetches the repository's default branch and returns its tree plus the contents of the useful files. */
  async context(name: string): Promise<RepoContext> {
    const dir = await this.#cloneOf(name);
    const branch = (await this.#git(dir, 'symbolic-ref', '--short', 'HEAD')).trim();
    const sha = (await this.#git(dir, 'rev-parse', 'HEAD')).trim();
    const tree = (await this.#git(dir, 'ls-tree', '-r', '--name-only', sha))
      .split('\n')
      .filter((line) => line !== '');
    const wanted = tree.filter((path) => !skipFile.test(path)).sort(byPriority);
    const files: RepoContext['files'] = [];
    let truncated = false;
    let total = 0;
    for (const path of wanted) {
      if (total >= maxTotalBytes) {
        truncated = true;
        break;
      }
      const content = await this.#git(dir, 'show', `${sha}:${path}`).catch(() => null);
      if (content === null || content.includes(String.fromCharCode(0))) {
        truncated = true;
        continue;
      }
      const cut = content.slice(0, maxFileBytes);
      if (cut !== content || total + cut.length > maxTotalBytes) truncated = true;
      files.push({ path, content: cut + (cut === content ? '' : '\n…file truncated') });
      total += cut.length;
    }
    return { repository: name, sha, branch, tree, files, truncated };
  }

  /**
   * Everything a commit adds to the default branch, so the verifier judges the
   * whole story and not only its latest fix. A commit the default branch already
   * holds shows its own diff.
   */
  async change(name: string, sha: string): Promise<CommitChange> {
    const dir = await this.#commitDirectory(name, sha);
    const subject = (await this.#git(dir, 'show', '-s', '--format=%s', sha)).trim();
    const base = (await this.#git(dir, 'merge-base', 'HEAD', sha).catch(() => '')).trim();
    const diff = base && base !== sha
      ? await this.#git(dir, 'diff', '--patch', '--stat', base, sha)
      : await this.#git(dir, 'show', '--format=', '--patch', '--stat', sha);
    const cut = diff.length > maxDiffBytes;
    return { sha, subject, diff: cut ? `${diff.slice(0, maxDiffBytes)}\n…diff truncated` : diff, truncated: cut };
  }

  /** Checks out the current head of the repository (or the story branch's tip) into a fresh worktree for one attempt at a job. Detached: work happens on commits, not branches. */
  async workspace(jobId: number, attempt: number, name: string, branch?: string): Promise<WorkspaceView> {
    const dir = await this.#cloneOf(name);
    const ref = branch ? `refs/heads/${branch}` : 'HEAD';
    const sha = (await this.#git(dir, 'rev-parse', '--verify', `${ref}^{commit}`).catch(() => '')).trim();
    if (!sha) throw new StoreError(404, `${name} has no branch ${branch ?? 'HEAD'}`);
    // Never reuse a folder: it may hold what an earlier attempt, or a Hub with another database, left behind.
    const folder = `job-${String(jobId)}-${String(attempt)}`;
    let free = folder;
    for (let copy = 2; existsSync(this.#worktreePath(free)); copy++) free = `${folder}-${String(copy)}`;
    return this.#workspaceAt(dir, name, free, sha);
  }

  /** The factory's remote branches on the repository (everything under refs/heads/sf/). */
  async factoryBranches(name: string): Promise<string[]> {
    const dir = await this.#cloneOf(name);
    return (await this.#git(dir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/sf'))
      .split('\n')
      .filter((line) => line !== '');
  }

  /**
   * Gives a story its own remote branch and pushes it. The name must be a
   * `sf/…` name; `atSha` pins the branch to a specific commit (the default is the
   * default branch's head). A branch that already exists is adopted when it is
   * the story's own (`owned`) or holds nothing new; one with other work on it is
   * refused, so two pieces of work never mix.
   */
  async createBranch(
    name: string, branch: string, { atSha, owned = false }: { atSha?: string; owned?: boolean } = {},
  ): Promise<{ branch: string; base: string; adopted: boolean }> {
    if (!branchName.test(branch)) throw new StoreError(400, `Branch names must look like sf/<words-with-dashes>`);
    const dir = await this.#cloneOf(name);
    const existing = (await this.#git(dir, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`).catch(() => '')).trim();
    if (existing) {
      const unused = atSha === undefined
        ? await this.#git(dir, 'merge-base', '--is-ancestor', existing, 'HEAD').then(() => true, () => false)
        : existing === atSha;
      if (!owned && !unused) throw new StoreError(409, `Branch ${branch} already holds work; choose another name`);
      return { branch, base: existing, adopted: true };
    }
    const base = atSha ?? (await this.#git(dir, 'rev-parse', 'HEAD')).trim();
    await this.#git(dir, 'push', 'origin', `${base}:refs/heads/${branch}`);
    await this.#git(dir, 'update-ref', `refs/heads/${branch}`, base);
    return { branch, base, adopted: false };
  }

  /** Pushes a job's commit onto the story's branch. Fast-forward only; the branch must exist. */
  async pushBranch(name: string, branch: string, sha: string): Promise<void> {
    if (!branchName.test(branch)) throw new StoreError(400, `Branch names must look like sf/<words-with-dashes>`);
    const dir = await this.#commitDirectory(name, sha);
    const tip = (await this.#git(dir, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`).catch(() => '')).trim();
    if (!tip) throw new StoreError(404, `${name} has no branch ${branch}`);
    if (tip === sha) return;
    const ff = await this.#git(dir, 'merge-base', '--is-ancestor', `refs/heads/${branch}`, sha).then(() => true, () => false);
    if (!ff) throw new StoreError(409, `${sha} does not build on ${branch}; fetch and rebase the worktree first`);
    await this.#git(dir, 'push', 'origin', `${sha}:refs/heads/${branch}`);
    await this.#git(dir, 'update-ref', `refs/heads/${branch}`, sha);
  }

  async verificationWorkspace(jobId: number, attempt: number, name: string, sha: string): Promise<WorkspaceView> {
    const dir = await this.#commitDirectory(name, sha);
    const view = await this.#workspaceAt(dir, name, `verify-${String(jobId)}-${String(attempt)}`, sha);
    if ((await this.#git(view.path, 'rev-parse', 'HEAD')).trim() !== sha)
      throw new StoreError(409, 'The verification worktree is not at the requested commit');
    return view;
  }

  async #commitDirectory(name: string, sha: string): Promise<string> {
    if (!gitCommitSha.safeParse(sha).success) throw new StoreError(400, 'Use the full commit sha');
    const dir = await this.#cloneOf(name);
    const commit = (await this.#git(dir, 'rev-parse', '--verify', `${sha}^{commit}`).catch(() => '')).trim();
    if (commit !== sha) throw new StoreError(404, `${sha} is not a commit of ${name}`);
    return dir;
  }

  #worktreePath(folder: string): string {
    return join(this.#options.worktrees ?? join(this.#options.dir, 'worktrees'), folder);
  }

  async #workspaceAt(dir: string, name: string, folder: string, sha: string): Promise<WorkspaceView> {
    const path = this.#worktreePath(folder);
    if (!existsSync(path)) await this.#git(dir, 'worktree', 'add', '--detach', path, sha);
    return { path, repository: name, sha };
  }

  /** Keeps a commit a job produced reachable. Under refs/factory so a fetch prune can never remove it. */
  async pin(jobId: number, name: string, sha: string): Promise<void> {
    const dir = await this.#cloneOf(name);
    const kind = await this.#git(dir, 'cat-file', '-t', sha).catch(() => '');
    if (kind.trim() !== 'commit') throw new StoreError(400, `${sha} is not a commit of ${name}`);
    await this.#git(dir, 'update-ref', `refs/factory/jobs/${String(jobId)}`, sha);
  }

  async #cloneOf(name: string): Promise<string> {
    if (!repoName.test(name)) throw new StoreError(400, 'Use owner/name');
    if (!this.#options.allowed().some((known) => known.toLowerCase() === name.toLowerCase()))
      throw new StoreError(404, `Repository ${name} is not in the list`);
    const dir = join(this.#options.dir, ...name.split('/').map((part, i) => (i === 1 ? `${part}.git` : part)));
    await this.#sync(name, dir);
    return dir;
  }

  /** Clones once, then fetches on every call so the snapshot is current. */
  async #sync(name: string, dir: string): Promise<void> {
    const running = this.#syncing.get(name);
    if (running) return running;
    const work = (async () => {
      if (existsSync(dir)) {
        // A bare clone carries no fetch refspec; give it every time so branches actually advance.
        await this.#git(dir, 'fetch', '--prune', 'origin', '+refs/heads/*:refs/heads/*');
      } else {
        mkdirSync(dirname(dir), { recursive: true });
        const remote = (this.#options.remoteFor ?? ((n) => `https://github.com/${n}.git`))(name);
        await this.#git(null, 'clone', '--bare', remote, dir);
      }
    })().finally(() => {
      this.#syncing.delete(name);
    });
    this.#syncing.set(name, work);
    return work;
  }

  async #git(dir: string | null, ...args: string[]): Promise<string> {
    // The token travels in the environment, never in argv: it must not appear in a process list or an error message.
    // GIT_TERMINAL_PROMPT and an empty credential.helper keep git from stalling on a prompt when auth fails.
    const env: NodeJS.ProcessEnv = { ...withoutHubTokens(process.env), GIT_TERMINAL_PROMPT: '0' };
    if (this.#options.token && (args[0] === 'fetch' || args[0] === 'clone' || args[0] === 'push')) {
      env.GIT_CONFIG_COUNT = '2';
      env.GIT_CONFIG_KEY_0 = 'http.extraHeader';
      env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${this.#options.token}`).toString('base64')}`;
      env.GIT_CONFIG_KEY_1 = 'credential.helper';
      env.GIT_CONFIG_VALUE_1 = '';
    }
    try {
      const { stdout } = await exec('git', [...(dir === null ? [] : ['-C', dir]), ...args], {
        env,
        maxBuffer: 64 * 1024 * 1024,
        timeout: 120_000,
      });
      return stdout;
    } catch (error) {
      const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
      throw new Error(`git ${args[0] ?? ''} failed for ${dir ?? 'clone'}: ${stderr.trim() || String(error)}`, {
        cause: error,
      });
    }
  }
}

function rankOf(path: string): number {
  const index = priority.findIndex((rule) => rule.test(path));
  return index === -1 ? priority.length : index;
}

function byPriority(a: string, b: string): number {
  return rankOf(a) - rankOf(b) || a.localeCompare(b);
}
