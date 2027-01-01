import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildApp,
  HubStore,
  type Limits,
  MondayIntake,
  type MondayIntakeConfig,
  MondayIntakeWatcher,
  mondayIntakeSchema,
} from '@factory/hub';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const limits: Limits = {
  plan_reworks: 2,
  verifier_rejections: 2,
  crash_retries: 2,
  developer_attempts: 5,
  plan_reworks_with_two_architects: 1,
};

interface FakeMondayItem {
  id: string;
  name: string;
  url: string | null;
  column_values: { id: string; text: string | null }[];
}

interface FakeMondayUpdate {
  id: string;
  text_body: string | null;
  body: string | null;
  creator?: { id: string; name: string } | null;
}

const defaultConfig = mondayIntakeSchema.parse({
  board: 12345,
  ready_column: 'status',
  ready_value: 'Ready for Dev',
  repository: 'chef/tasks',
  hub_id: 'test-hub',
});

let directory: string;
let store: HubStore;
let server: Server;
let pages: FakeMondayItem[][];
let updatesByItem: Map<number, FakeMondayUpdate[]>;
let posted: { item: number; body: string }[];
let requests: { query: string; variables: Record<string, unknown>; auth: string | undefined }[];
let reply: { status: number; body: object } | undefined;
let boardsOverride: object[] | undefined;
let hold: Promise<void> | undefined;
let logged: string[];

function item(overrides: Partial<FakeMondayItem> = {}): FakeMondayItem {
  return {
    id: '101',
    name: 'Add dark mode',
    url: 'https://monday.com/boards/12345/pulses/101',
    column_values: [{ id: 'status', text: 'Ready for Dev' }],
    ...overrides,
  };
}

function createIntake(config: MondayIntakeConfig = defaultConfig, customStore: HubStore = store): MondayIntake {
  return new MondayIntake({
    store: customStore,
    limits: { current: limits },
    config: { current: config },
    token: 'monday-secret-token',
    apiUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    log: (message) => logged.push(message),
  });
}

function askQuestion(storyId: string, question: string): number {
  const agentId = `chief-${storyId}`;
  const sessionId = store.register({ id: agentId, role: 'chief-of-staff', configHash: 'abc' });
  const claimed = store.claim(agentId, sessionId);
  store.report(claimed?.id ?? 0, {
    sessionId,
    attempt: 1,
    outcome: { state: 'done', result: { outcome: 'question', question } },
  });
  return store.getStory(storyId).events.find(({ type }) => type === 'HumanAsked')?.sequence ?? 0;
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'monday-intake-'));
  store = new HubStore(join(directory, 'hub.sqlite'));
  pages = [[]];
  updatesByItem = new Map();
  posted = [];
  requests = [];
  reply = undefined;
  boardsOverride = undefined;
  hold = undefined;
  logged = [];

  server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => (text += chunk.toString()));
    request.on('end', () => {
      void (async () => {
        if (hold) await hold;
        const { query, variables } = JSON.parse(text) as { query: string; variables: Record<string, unknown> };
        requests.push({ query, variables, auth: request.headers.authorization });
        const json = { 'content-type': 'application/json' };
        if (reply) {
          response.writeHead(reply.status, json).end(JSON.stringify(reply.body));
          return;
        }
        if (query.includes('change_column_value')) {
          response.writeHead(200, json).end(JSON.stringify({ data: { change_column_value: { id: String(variables.item) } } }));
          return;
        }
        if (query.includes('create_update')) {
          const itemId = Number(variables.item);
          const body = String(variables.body);
          posted.push({ item: itemId, body });
          const list = updatesByItem.get(itemId) ?? [];
          const id = String(list.length + 1);
          list.push({ id, text_body: body, body: `<p>${body}</p>` });
          updatesByItem.set(itemId, list);
          response.writeHead(200, json).end(JSON.stringify({ data: { create_update: { id } } }));
          return;
        }
        if (query.includes('updates')) {
          const itemId = Number(variables.item);
          const updates = updatesByItem.get(itemId) ?? [];
          response.writeHead(200, json).end(JSON.stringify({
            data: { items: [{ updates: updates.map((update) => ({ creator: { id: '55', name: 'Head Chef' }, ...update })) }] },
          }));
          return;
        }
        if (boardsOverride) {
          response.writeHead(200, json).end(JSON.stringify({ data: { boards: boardsOverride } }));
          return;
        }
        const index = Number(variables.cursor ?? 0);
        const cursor = index + 1 < pages.length ? String(index + 1) : null;
        response
          .writeHead(200, json)
          .end(JSON.stringify({ data: { boards: [{ items_page: { cursor, items: pages[index] ?? [] } }] } }));
      })();
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
});

afterEach(async () => {
  await new Promise((done) => server.close(done));
  store.close();
  rmSync(directory, { recursive: true });
});

describe('pulling stories from monday.com', () => {
  it('turns a ready item into a story and gives the chief of staff its repository', async () => {
    pages = [[item()]];
    const pulled = await createIntake().pull();
    expect(pulled.error).toBeNull();
    expect(pulled.imported).toHaveLength(1);
    expect(requests[0]?.auth).toBe('monday-secret-token');

    const storyId = pulled.imported[0] ?? '';
    const { story } = store.getStory(storyId);
    expect(story.title).toBe('Add dark mode');
    expect(story.source).toEqual({
      type: 'monday-item',
      id: 'monday:item:101',
      url: 'https://monday.com/boards/12345/pulses/101',
      board: '12345',
      item: '101',
      repository: 'chef/tasks',
    });

    const sessionId = store.register({ id: 'chief-1', role: 'chief-of-staff', configHash: 'abc' });
    const job = store.claim('chief-1', sessionId);
    expect(job).toMatchObject({ storyId, type: 'triage', payload: { source: { repository: 'chef/tasks' } } });
  });

  it('allows omitting repository and synthesizes a fallback URL when monday returns null', async () => {
    pages = [[item({ id: '202', url: null })]];
    const noRepo = mondayIntakeSchema.parse({
      board: 12345,
      ready_column: 'status',
      ready_value: 'Ready for Dev',
      hub_id: 'test-hub',
    });
    const pulled = await createIntake(noRepo).pull();
    const { story } = store.getStory(pulled.imported[0] ?? '');
    expect(story.source).toEqual({
      type: 'monday-item',
      id: 'monday:item:202',
      url: 'https://monday.com/boards/12345/pulses/202',
      board: '12345',
      item: '202',
      repository: null,
    });
  });

  it('reads every page via cursor', async () => {
    pages = [
      [item({ id: '1', name: 'First' })],
      [item({ id: '2', name: 'Second' })],
      [item({ id: '3', name: 'Third' })],
    ];
    const pulled = await createIntake().pull();
    expect(pulled.imported).toHaveLength(3);
    expect(requests.map(({ variables }) => variables.cursor)).toEqual([null, '1', '2']);
  });

  it('imports an item once, also after a Hub restart', async () => {
    pages = [[item()]];
    const intake = createIntake();
    expect((await intake.pull()).imported).toHaveLength(1);
    expect((await intake.pull()).imported).toEqual([]);

    const reopened = new HubStore(join(directory, 'hub.sqlite'));
    try {
      expect((await createIntake(defaultConfig, reopened).pull()).imported).toEqual([]);
    } finally {
      reopened.close();
    }
  });

  it('ignores case in ready_value and skips items in other columns or without the status column', async () => {
    pages = [
      [
        item({ id: '1', column_values: [{ id: 'status', text: 'READY FOR DEV' }] }),
        item({ id: '2', column_values: [{ id: 'status', text: 'In Progress' }] }),
        item({ id: '3', column_values: [{ id: 'status', text: null }] }),
        item({ id: '4', column_values: [{ id: 'other_col', text: 'Ready for Dev' }] }),
      ],
    ];
    const pulled = await createIntake().pull();
    expect(pulled.imported).toHaveLength(1);
    expect(store.getStory(pulled.imported[0] ?? '').story.source).toMatchObject({ item: '1' });
  });

  it('joins a pull that is already in progress', async () => {
    pages = [[item()]];
    let release = () => {};
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const intake = createIntake();
    const first = intake.pull();
    const second = intake.pull();
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(requests).toHaveLength(1);
  });
});

describe('marking a story picked up', () => {
  const progressConfig = { ...defaultConfig, progress_value: 'In Progress' };

  it('moves the item to the in-progress value on its status column', async () => {
    pages = [[item()]];
    const { imported } = await createIntake(progressConfig).pull();
    requests = [];
    const { story } = store.getStory(imported[0] ?? '');
    await createIntake(progressConfig).markStarted(story);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.query).toContain('change_column_value');
    expect(requests[0]?.variables).toEqual({
      board: 12345,
      item: 101,
      column: 'status',
      value: JSON.stringify({ label: 'In Progress' }),
    });
  });

  it("does nothing without a progress value or for another provider's story", async () => {
    pages = [[item()]];
    const { imported } = await createIntake().pull();
    requests = [];
    const { story } = store.getStory(imported[0] ?? '');
    await createIntake().markStarted(story);
    await createIntake().markStarted({ ...story, source: null });
    expect(requests).toEqual([]);
  });
});

describe('questions on monday.com items', () => {
  it('posts an open question once, feeds a multi-line reply back as the answer, and posts an ack', async () => {
    pages = [[item()]];
    const intake = createIntake();
    const storyId = (await intake.pull()).imported[0] ?? '';
    const sequence = askQuestion(storyId, 'Which palette should dark mode use?');

    pages = [[]];
    await intake.pull();
    await intake.pull();
    expect(posted).toHaveLength(1);
    expect(posted[0]?.item).toBe(101);
    expect(posted[0]?.body).toContain(`#sf-ask-${String(sequence)}-test-hub`);
    expect(posted[0]?.body).toContain(`#sf-reply-${String(sequence)}-test-hub`);
    expect(store.getStory(storyId).events).toContainEqual(
      expect.objectContaining({ type: 'QuestionPosted', payload: { question: sequence, url: item().url } }),
    );

    updatesByItem.get(101)?.push({
      id: '50',
      text_body: `#sf-reply-${String(sequence)}-test-hub Use slate\nwith #0f172a background`,
      body: null,
    });
    await intake.pull();
    expect(store.getStory(storyId).events).toContainEqual(
      expect.objectContaining({
        type: 'HumanAnswered',
        payload: {
          sequence, answer: 'Use slate\nwith #0f172a background', url: `${String(item().url)}#update-50`,
          by: { via: 'monday', id: '55', name: 'Head Chef', verified: true },
        },
      }),
    );
    expect(posted.at(-1)?.body).toContain(`#sf-got-${String(sequence)}-test-hub`);
  });

  it('falls back to stripping HTML from body when text_body is null', async () => {
    pages = [[item()]];
    const intake = createIntake();
    const storyId = (await intake.pull()).imported[0] ?? '';
    const sequence = askQuestion(storyId, 'Which palette?');

    pages = [[]];
    await intake.pull();
    updatesByItem.get(101)?.push({
      id: '51',
      text_body: null,
      body: `<p>#sf-reply-${String(sequence)}-test-hub Use charcoal</p>`,
    });
    await intake.pull();
    expect(store.getStory(storyId).events).toContainEqual(
      expect.objectContaining({ type: 'HumanAnswered', payload: expect.objectContaining({ sequence, answer: 'Use charcoal' }) as object }),
    );
  });

  it('ignores untagged, wrong-hub, wrong-sequence, missing-#, wrong-verb and empty replies, while accepting legacy #sf-a', async () => {
    pages = [[item()]];
    const intake = createIntake();
    const storyId = (await intake.pull()).imported[0] ?? '';
    const sequence = askQuestion(storyId, 'Confirm scope?');

    pages = [[]];
    await intake.pull();
    const list = updatesByItem.get(101) ?? [];
    list.push(
      { id: '10', text_body: 'Just a regular discussion update', body: null },
      { id: '11', text_body: `#sf-reply-${String(sequence + 1)}-test-hub wrong sequence`, body: null },
      { id: '12', text_body: `#sf-reply-${String(sequence)}-other-hub wrong hub`, body: null },
      { id: '13', text_body: `sf-reply-${String(sequence)}-test-hub missing hash`, body: null },
      { id: '14', text_body: `#sf-got-${String(sequence)}-test-hub wrong verb`, body: null },
      { id: '15', text_body: `#sf-reply-${String(sequence)}-test-hub   `, body: null },
    );
    updatesByItem.set(101, list);
    await intake.pull();
    expect(store.getStory(storyId).question).not.toBeNull();

    list.push({ id: '18', text_body: `#sf-reply-${String(sequence)}-test-hub from nobody`, body: null, creator: null });
    await intake.pull();
    expect(store.getStory(storyId).question).not.toBeNull();

    list.push({ id: '16', text_body: `#sf-a${String(sequence)}-test-hub Legacy tag still works`, body: null });
    await intake.pull();
    expect(store.getStory(storyId).events).toContainEqual(
      expect.objectContaining({ type: 'HumanAnswered', payload: expect.objectContaining({ sequence, answer: 'Legacy tag still works' }) as object }),
    );
  });

  it('does not repost a question after a Hub restart', async () => {
    pages = [[item()]];
    const intake = createIntake();
    const storyId = (await intake.pull()).imported[0] ?? '';
    askQuestion(storyId, 'Which palette?');

    pages = [[]];
    await intake.pull();
    expect(posted).toHaveLength(1);

    const reopened = new HubStore(join(directory, 'hub.sqlite'));
    try {
      await createIntake(defaultConfig, reopened).pull();
      expect(posted).toHaveLength(1);
    } finally {
      reopened.close();
    }
  });
});

describe('trouble with monday.com', () => {
  it('reports 401/403 auth errors without leaking the token', async () => {
    reply = { status: 401, body: {} };
    const intake = createIntake();
    expect((await intake.pull()).error).toContain('refused the token');
    reply = { status: 403, body: {} };
    expect((await intake.pull()).error).toContain('refused the token');
    expect(JSON.stringify([logged, intake.status])).not.toContain('monday-secret-token');
  });

  it('reports non-OK HTTP status, GraphQL errors, and inaccessible boards', async () => {
    const intake = createIntake();
    reply = { status: 500, body: {} };
    expect((await intake.pull()).error).toContain('status 500');

    reply = { status: 200, body: { errors: [{ message: 'Complexity budget exhausted' }] } };
    expect((await intake.pull()).error).toContain('Complexity budget exhausted');

    reply = undefined;
    boardsOverride = [];
    expect((await intake.pull()).error).toContain('board 12345 does not exist');
  });

  it('stops cleanly during a pull', async () => {
    let release = () => {};
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const intake = createIntake();
    const pulling = intake.pull();
    const stopping = intake.stop();
    release();
    await stopping;
    expect((await pulling).error).not.toBeNull();
  });
});

describe('monday.com intake API and config file', () => {
  it('pulls on request and shows the latest result via HTTP routes', async () => {
    pages = [[item()]];
    const app = buildApp(store, { limits: { current: limits }, intake: createIntake() });
    try {
      expect((await app.inject({ method: 'GET', url: '/intake' })).json()).toEqual({
        configured: true,
        lastPull: null,
      });
      const pull = await app.inject({ method: 'POST', url: '/intake/pull' });
      expect(pull.statusCode).toBe(200);
      expect(pull.json()).toMatchObject({ imported: [expect.any(String)], skipped: [], error: null });
      expect((await app.inject({ method: 'GET', url: '/intake' })).json()).toMatchObject({
        configured: true,
        lastPull: { imported: [expect.any(String)], error: null },
      });
    } finally {
      await app.close();
    }
  });

  it('reads the shipped example and refuses bad settings', () => {
    const example = resolve(import.meta.dirname, '../../../config/intake/monday.example.yaml');
    expect(new MondayIntakeWatcher(example).current).toMatchObject({
      board: 1234567,
      ready_column: 'status',
      ready_value: 'Ready for Dev',
      poll_seconds: 60,
    });
    const bad = join(directory, 'monday.yaml');
    writeFileSync(bad, 'board: -1\nready_column: status\nready_value: Ready');
    expect(() => new MondayIntakeWatcher(bad)).toThrow('is unusable');
  });
});
