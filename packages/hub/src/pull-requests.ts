import { fallbackBranch, type RepoStore } from './repos.js';
import type { HubStore } from './store.js';
import { pullRequestTrace } from './trace.js';

/** What the Hub needs to open a pull request for a story branch. */
export interface PullRequestOpener {
  open(repository: string, request: { head: string; base: string; title: string; body: string }): Promise<string>;
}

/**
 * Opens pull requests through GitHub's REST API. The token travels in the
 * Authorization header only and never lands in a log, an event or an error.
 */
export class GitHubPullRequests implements PullRequestOpener {
  constructor(
    private readonly token: string,
    private readonly baseUrl = 'https://api.github.com',
  ) {}

  async open(
    repository: string,
    request: { head: string; base: string; title: string; body: string },
  ): Promise<string> {
    const created = await this.#request('POST', `/repos/${repository}/pulls`, request);
    if (created.status === 201) {
      const url = (await created.json()) as { html_url?: string };
      if (url.html_url) return url.html_url;
    }
    if (created.status === 422) {
      // The PR likely exists already (a retry after a crash). Find it and use its URL.
      const [owner] = repository.split('/');
      const found = await this.#request(
        'GET',
        `/repos/${repository}/pulls?head=${encodeURIComponent(`${owner ?? ''}:${request.head}`)}&state=open`,
      );
      if (found.ok) {
        const list = (await found.json()) as { html_url?: string }[];
        const existing = list[0]?.html_url;
        if (existing) return existing;
      }
    }
    throw new Error(`GitHub refused the pull request for ${request.head} (HTTP ${String(created.status)})`);
  }

  #request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
    return fetch(new URL(path, this.baseUrl), {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        authorization: `Bearer ${this.token}`,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }
}

/**
 * Makes sure a story that reached ready-for-review has a pull request for its
 * branch. Idempotent across reports and restarts: once a PullRequestOpened
 * event exists, nothing is re-opened. A story with no repository is ignored. A
 * story whose run predates story branches (branch is null) gets the fallback
 * branch at the commit the verifier approved — never at a main that may have
 * moved on. Merging always stays with the human.
 */
export async function ensurePullRequest(
  store: HubStore,
  repos: RepoStore,
  pullRequests: PullRequestOpener,
  storyId: string,
  log: (message: string) => void,
): Promise<void> {
  const detail = store.getStory(storyId);
  if (detail.events.some(({ type }) => type === 'PullRequestOpened')) return;
  const state = store.storyState(storyId);
  const repository = state.source?.repository;
  if (state.stage !== 'ready-for-review' || !repository) return;
  try {
    let branch = state.branch;
    if (branch === null) {
      if (state.commit === null) return;
      const created = await repos.createBranch(repository, fallbackBranch(storyId, state.title), { atSha: state.commit });
      store.recordBranchCreated(storyId, created, 'hub');
      branch = created.branch;
      log(`Gave story ${storyId} its missing branch ${branch} at the verified commit ${state.commit}`);
    }
    const { branch: base } = await repos.context(repository);
    const url = await pullRequests.open(repository, {
      head: branch,
      base,
      title: state.title,
      body: [
        `Opened by the software factory for story ${storyId}. Review and merge stay with you.`,
        '',
        pullRequestTrace(detail.story, state, branch, detail.events),
      ].join('\n'),
    });
    store.recordPullRequestOpened(storyId, { branch, url });
    log(`Opened a pull request for story ${storyId} on ${branch}: ${url}`);
  } catch (error) {
    // The story still reached ready-for-review; the next report or restart tries again.
    log(`Could not open a pull request for story ${storyId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
