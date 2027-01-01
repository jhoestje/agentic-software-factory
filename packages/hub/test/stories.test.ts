import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Limits } from '@factory/hub';
import type { StoryDetail, StoryView } from '@factory/shared';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, HubStore } from '@factory/hub';

const fixtureLimits: Limits = {
  plan_reworks: 2,
  verifier_rejections: 2,
  crash_retries: 2,
  developer_attempts: 5,
  plan_reworks_with_two_architects: 1,
};

let directory: string;
let store: HubStore;
let app: FastifyInstance;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'stories-'));
  store = new HubStore(join(directory, 'hub.sqlite'), { now: () => 10_000 });
  app = buildApp(store, { limits: { current: fixtureLimits } });
});

afterEach(async () => {
  await app.close();
  store.close();
  rmSync(directory, { recursive: true });
});

const submit = (body: object) => app.inject({ method: 'POST', url: '/stories', payload: body });
const get = async (url: string) => (await app.inject({ method: 'GET', url })).json<unknown>();
const detailOf = async (id: string) => (await app.inject({ method: 'GET', url: `/stories/${id}` })).json<StoryDetail>();

describe('submitting a story', () => {
  it('stores the text exactly as entered and starts its history', async () => {
    const response = await submit({
      title: 'Export CSV',
      description: 'Add a CSV export button',
      criteria: ['rows are escaped', 'an empty story exports a header'],
    });
    expect(response.statusCode).toBe(201);
    const story = response.json<StoryView>();
    expect(story).toEqual({
      id: story.id,
      title: 'Export CSV',
      description: 'Add a CSV export button',
      criteria: ['rows are escaped', 'an empty story exports a header'],
      stage: 'triage',
      needsHuman: false,
      source: null,
      createdAt: 10_000,
    });
    expect(story.id).toBeTruthy();

    expect(await get('/stories')).toEqual([story]);

    const detail = await detailOf(story.id);
    expect(detail.story).toEqual(story);
    expect(detail.events).toHaveLength(3);
    const [submitted, started, queued] = detail.events;
    expect(submitted).toEqual({
      sequence: 1,
      type: 'StorySubmitted',
      actor: 'human',
      payload: {
        title: 'Export CSV',
        description: 'Add a CSV export button',
        criteria: ['rows are escaped', 'an empty story exports a header'],
      },
      createdAt: 10_000,
    });
    expect(started).toEqual({
      sequence: 2,
      type: 'RunStarted',
      actor: 'hub',
      payload: { runNumber: 1, limits: fixtureLimits },
      createdAt: 10_000,
    });
    expect(queued).toMatchObject({ sequence: 3, type: 'JobQueued', actor: 'hub', payload: { jobId: 1, stage: 'triage' } });
    expect(store.getJob(1)).toMatchObject({
      storyId: story.id,
      role: 'chief-of-staff',
      type: 'triage',
      state: 'pending',
      payload: {
        title: 'Export CSV',
        criteria: [
          { number: 1, from: 'human', text: 'rows are escaped' },
          { number: 2, from: 'human', text: 'an empty story exports a header' },
        ],
      },
    });
  });

  it('defaults missing criteria to an empty list', async () => {
    const story = (await submit({ title: 'T', description: 'D' })).json<StoryView>();
    expect(story.criteria).toEqual([]);
    expect((await detailOf(story.id)).events[0]).toMatchObject({ payload: { criteria: [] } });
  });

  it('refuses an empty title and stores nothing', async () => {
    expect((await submit({ title: '', description: 'D' })).statusCode).toBe(400);
    expect(await get('/stories')).toEqual([]);
  });

  it('refuses a story without a description', async () => {
    expect((await submit({ title: 'T' })).statusCode).toBe(400);
    expect(await get('/stories')).toEqual([]);
  });

  it('answers 404 for an unknown story', async () => {
    expect((await app.inject({ method: 'GET', url: '/stories/nope' })).statusCode).toBe(404);
  });

  it('records the limits in force when the run starts', async () => {
    const strict = buildApp(store, { limits: { current: { ...fixtureLimits, crash_retries: 7 } } });
    try {
      const story = (await strict.inject({
        method: 'POST',
        url: '/stories',
        payload: { title: 'T', description: 'D' },
      })).json<StoryView>();
      const detail = (await strict.inject({ method: 'GET', url: `/stories/${story.id}` })).json<StoryDetail>();
      expect(detail.events[1]).toMatchObject({
        sequence: 2,
        type: 'RunStarted',
        actor: 'hub',
        payload: { runNumber: 1, limits: { ...fixtureLimits, crash_retries: 7 } },
      });
    } finally {
      await strict.close();
    }
  });
});

describe('the history is append-only', () => {
  const submitStory = async () => (await submit({ title: 'T', description: 'D' })).json<StoryView>();

  it('the database refuses to change an event', async () => {
    const story = await submitStory();
    const raw = new Database(join(directory, 'hub.sqlite'));
    try {
      expect(() =>
        raw.prepare('UPDATE story_events SET payload = ? WHERE story_id = ? AND sequence = 1').run('{}', story.id),
      ).toThrow(/append-only/);
    } finally {
      raw.close();
    }
  });

  it('the database refuses to delete an event', async () => {
    const story = await submitStory();
    const raw = new Database(join(directory, 'hub.sqlite'));
    try {
      expect(() => raw.prepare('DELETE FROM story_events WHERE story_id = ?').run(story.id)).toThrow(/append-only/);
    } finally {
      raw.close();
    }
  });

  it('the database refuses a second open job for one run', async () => {
    const story = await submitStory();
    const raw = new Database(join(directory, 'hub.sqlite'));
    try {
      const insert = raw.prepare(
        `INSERT INTO queue (story_id, role_target, type, payload, state, run_id, created_at, updated_at)
         VALUES (?, 'chief-of-staff', 'triage', '{}', 'pending', 1, 0, 0)`,
      );
      expect(() => insert.run(story.id)).toThrow(/UNIQUE/);
    } finally {
      raw.close();
    }
  });
});