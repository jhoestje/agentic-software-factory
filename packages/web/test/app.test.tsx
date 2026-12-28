// @vitest-environment jsdom
import type { AgentView, Job, StoryView } from '@factory/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/app.js';

let agents: AgentView[];
let jobs: Job[];
let stories: StoryView[];
let hubUp: boolean;
let posted: unknown[];

const makeJob = (id: number, changes: Partial<Job> = {}): Job => ({
  id,
  storyId: null,
  role: 'echo',
  type: `type-${String(id)}`,
  payload: null,
  state: 'pending',
  attempt: 0,
  claimedBy: null,
  leaseExpiresAt: null,
  result: null,
  error: null,
  createdAt: 0,
  updatedAt: 0,
  ...changes,
});

const echoAgent: AgentView = {
  id: 'echo-1',
  role: 'echo',
  model: null,
  configHash: 'abc',
  status: 'online',
  registeredAt: 0,
  lastSeen: 0,
};

const fakeFetch = (path: string, init?: RequestInit): Promise<Response> => {
  if (!hubUp) return Promise.reject(new TypeError('Failed to fetch'));
  if (init?.method === 'POST') {
    const body = JSON.parse(init.body as string) as Pick<Job, 'role' | 'type' | 'payload'>;
    posted.push(body);
    if (body.type === 'refuse') return Promise.resolve(Response.json({ error: 'Kitchen closed' }, { status: 400 }));
    const queued = makeJob(jobs.length + 1, body);
    jobs = [...jobs, queued];
    return Promise.resolve(Response.json(queued, { status: 201 }));
  }
  const roles = ['verifier', 'echo'].map((name) => ({ name, description: `The ${name}` }));
  return Promise.resolve(Response.json({ '/agents': agents, '/jobs': jobs, '/roles': roles, '/stories': stories }[path]));
};

beforeEach(() => {
  agents = [echoAgent];
  jobs = [];
  stories = [];
  hubUp = true;
  posted = [];
  vi.stubGlobal('fetch', fakeFetch);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

it('shows agents and jobs, newest job first', async () => {
  jobs = [makeJob(1), makeJob(2)];
  render(<App />);
  expect(await screen.findByText('echo-1')).toBeTruthy();
  expect(screen.getByText('online')).toBeTruthy();
  expect(screen.getAllByText(/^type-/).map((element) => element.textContent)).toEqual(['type-2', 'type-1']);
});

it('names the story each job works on', async () => {
  stories = [
    {
      id: 'story-1',
      title: 'Red banner',
      description: '',
      criteria: [],
      stage: 'triage',
      needsHuman: false,
      source: null,
      createdAt: 0,
    },
  ];
  jobs = [makeJob(1, { storyId: 'story-1' }), makeJob(2, { storyId: 'gone' }), makeJob(3)];
  render(<App />);
  expect(await screen.findByText('Red banner')).toBeTruthy();
  expect(screen.getByText('gone')).toBeTruthy();
  expect(screen.getByText('—')).toBeTruthy();
});

it('filters jobs by state and opens the details', async () => {
  jobs = [makeJob(1), makeJob(2, { state: 'failed', error: 'burnt' })];
  render(<App />);
  await screen.findByText('type-1');
  expect(screen.getByText('burnt')).toBeTruthy(); // failure message shows without opening the job
  press('failed 1');
  expect(screen.queryByText('type-1')).toBeNull();
  press(/type-2/);
  expect(screen.getAllByText('burnt')).toHaveLength(2);
});

it('queues a job and lists it', async () => {
  render(<App />);
  fireEvent.change(await screen.findByLabelText('Payload (JSON)'), { target: { value: '{"dish":"soup"}' } });
  press('Queue job');
  expect(await screen.findByText('Queued job #1.')).toBeTruthy();
  expect(await screen.findByText('#1')).toBeTruthy();
  expect(posted).toEqual([{ role: 'echo', type: 'ping', payload: { dish: 'soup' } }]);
});

it('does not send a payload that is not JSON', async () => {
  render(<App />);
  fireEvent.change(await screen.findByLabelText('Payload (JSON)'), { target: { value: 'soup' } });
  press('Queue job');
  expect(await screen.findByText(/not valid JSON/)).toBeTruthy();
  expect(posted).toEqual([]);
});

it('shows why the Hub refused a job', async () => {
  render(<App />);
  fireEvent.change(await screen.findByLabelText('Type'), { target: { value: 'refuse' } });
  press('Queue job');
  expect(await screen.findByText('Not queued: Kitchen closed')).toBeTruthy();
});

it('says when no agent is online for the chosen role', async () => {
  render(<App />);
  const role = await screen.findByLabelText('Role');
  expect(screen.queryByText(/the job will wait/)).toBeNull();
  fireEvent.change(role, { target: { value: 'verifier' } });
  expect(screen.getByText(/the job will wait/)).toBeTruthy();
});

it('keeps the last data while the Hub is down and recovers', async () => {
  render(<App />);
  await screen.findByText('echo-1');
  hubUp = false;
  expect(await screen.findByRole('alert', {}, { timeout: 4_000 })).toBeTruthy();
  expect(screen.getByText('echo-1')).toBeTruthy();
  hubUp = true;
  await waitFor(() => {
    expect(screen.queryByRole('alert')).toBeNull();
  }, { timeout: 4_000 });
}, 10_000);
