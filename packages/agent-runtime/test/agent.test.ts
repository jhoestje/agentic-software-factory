import { type RoleHandler, handlers, runAgent } from '@factory/agent-runtime';
import { buildApp, HubStore } from '@factory/hub';
import type { Limits } from '@factory/hub';
import type { Job, JobState } from '@factory/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixtureLimits: Limits = {
  plan_reworks: 2,
  verifier_rejections: 2,
  crash_retries: 2,
  developer_attempts: 5,
  plan_reworks_with_two_architects: 1,
};

let store: HubStore;
let app: ReturnType<typeof buildApp>;
let port: number;
let stop: AbortController;
let running: Promise<void>[];

const openHub = async (onPort: number) => {
  store = new HubStore(':memory:', { leaseMs: 300 });
  app = buildApp(store, { limits: { current: fixtureLimits } });
  port = Number(new URL(await app.listen({ host: '127.0.0.1', port: onPort })).port);
};

const closeHub = async () => {
  await app.close();
  store.close();
};

beforeEach(async () => {
  await openHub(0);
  stop = new AbortController();
  running = [];
});

afterEach(async () => {
  stop.abort();
  await Promise.allSettled(running);
  await closeHub();
});

const echo: RoleHandler = (job, signal) => {
  if (!handlers.echo) throw new Error('Missing echo handler');
  return handlers.echo(job, signal);
};

const start = (handler: RoleHandler, role = 'echo') => {
  const agent = runAgent({
    hubUrl: `http://127.0.0.1:${String(port)}`,
    registration: { id: 'agent-1', role, configHash: 'abc' },
    handler,
    signal: stop.signal,
    pollIntervalMs: 10,
  });
  running.push(agent);
  return agent;
};

const enqueue = (payload: Job['payload'] = null) => store.enqueue({ role: 'echo', type: 'test', payload }).id;
const reaches = (id: number, state: JobState) =>
  vi.waitFor(() => {
    expect(store.getJob(id).state).toBe(state);
  }, 3_000);
const isOnline = () =>
  vi.waitFor(() => {
    expect(store.listAgents()).toMatchObject([{ status: 'online' }]);
  }, 3_000);

const untilAborted: RoleHandler = (_job, signal) =>
  new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(new Error('aborted'));
    });
  });

it('echoes jobs queued before and after it starts', async () => {
  const before = enqueue({ text: 'before' });
  void start(echo);
  await reaches(before, 'done');
  const after = enqueue({ text: 'after' });
  await reaches(after, 'done');
  expect(store.getJob(after).result).toEqual({ text: 'after' });
});

it('reports a handler error and carries on', async () => {
  void start((job) => (job.payload === 'bad' ? Promise.reject(new Error('burnt')) : Promise.resolve('ok')));
  const bad = enqueue('bad');
  const good = enqueue('good');
  await reaches(good, 'done');
  expect(store.getJob(bad)).toMatchObject({ state: 'failed', error: 'burnt' });
});

it('keeps its claim during a job longer than the lease', async () => {
  void start(async () => {
    await new Promise((resolve) => setTimeout(resolve, 900));
    store.releaseExpiredClaims();
    return 'slow';
  });
  const id = enqueue();
  await reaches(id, 'done');
  expect(store.getJob(id)).toMatchObject({ attempt: 1, result: 'slow' });
});

it('hands its job back when stopped', async () => {
  const agent = start(untilAborted);
  const id = enqueue();
  await reaches(id, 'claimed');
  stop.abort();
  await agent;
  expect(store.getJob(id).state).toBe('pending');
  expect(store.listAgents()).toMatchObject([{ status: 'offline' }]);
});

it('stops its job and exits when another session takes over', async () => {
  const agent = start(untilAborted);
  const id = enqueue();
  await reaches(id, 'claimed');
  store.register({ id: 'agent-1', role: 'echo', configHash: 'abc' });
  await expect(agent).rejects.toThrow('different active session');
  expect(store.getJob(id).state).toBe('pending');
});

it('waits for a Hub that is not up yet', async () => {
  await closeHub();
  void start(echo);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await openHub(port);
  await isOnline();
});

it('registers again when the Hub has lost its data', async () => {
  void start(echo);
  await isOnline();
  await closeHub();
  await openHub(port);
  await reaches(enqueue(), 'done');
});

it('exits when the Hub refuses its registration', async () => {
  await expect(start(echo, 'waiter')).rejects.toThrow('Unknown role');
});
