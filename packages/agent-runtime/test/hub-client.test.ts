import { HubClient } from '@factory/agent-runtime';
import { afterEach, expect, it, vi } from 'vitest';

const claim = { jobId: 1, attempt: 1 };
const sha = 'a'.repeat(40);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** How long the client would wait for this request. The empty answer fits no result, which does not matter here. */
const waitOf = async (request: (hub: HubClient) => Promise<unknown>) => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  await request(new HubClient('http://hub.test')).catch(() => undefined);
  expect(timeout).toHaveBeenCalledTimes(1);
  return timeout.mock.calls[0]?.[0] ?? 0;
};

it.each<[string, (hub: HubClient) => Promise<unknown>]>([
  ['a repository snapshot', (hub) => hub.repoContext('o/r')],
  ['the change under review', (hub) => hub.commitChange('o/r', sha)],
  ['a worktree', (hub) => hub.createWorkspace('s', claim)],
  ['pinning and pushing a commit', (hub) => hub.pinCommit('s', claim, sha)],
  ['the list of story branches', (hub) => hub.factoryBranches('o/r')],
  ['a new story branch', (hub) => hub.createStoryBranch('s', claim, 'sf/x')],
  ['a report, which may open the pull request', (hub) => hub.report('s', claim, { state: 'done', result: null })],
])('gives the Hub minutes for %s', async (_, request) => {
  expect(await waitOf(request)).toBeGreaterThan(2 * 60_000);
});

it.each<[string, (hub: HubClient) => Promise<unknown>]>([
  ['a heartbeat', (hub) => hub.heartbeat('a', 's', claim)],
  ['a claim', (hub) => hub.claim('a', 's')],
  ['the list of agents', (hub) => hub.agents()],
])('gives up on %s within seconds, so an agent notices a lost Hub', async (_, request) => {
  expect(await waitOf(request)).toBe(5_000);
});
