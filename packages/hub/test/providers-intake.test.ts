import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AdoIntake,
  AdoIntakeWatcher,
  adoIntakeSchema,
  CompositeIntake,
  HubStore,
  type Limits,
  MondayIntake,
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

let directory: string;
let store: HubStore;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'providers-intake-'));
  store = new HubStore(join(directory, 'hub.sqlite'));
});

afterEach(() => {
  store.close();
  rmSync(directory, { recursive: true });
});

function askQuestion(storyId: string, question: string): number {
  const sessionId = store.register({ id: `chief-${storyId}`, role: 'chief-of-staff', configHash: 'abc' });
  const claimed = store.claim(`chief-${storyId}`, sessionId);
  store.report(claimed?.id ?? 0, {
    sessionId,
    attempt: 1,
    outcome: { state: 'done', result: { outcome: 'question', question } },
  });
  return store.getStory(storyId).events.find(({ type }) => type === 'HumanAsked')?.sequence ?? 0;
}

describe('monday.com intake', () => {
  const config = mondayIntakeSchema.parse({
    board: 12345,
    ready_column: 'status',
    ready_value: 'Ready for Dev',
    repository: 'chef/tasks',
    hub_id: 'test-hub',
  });

  let pages: { id: string; name: string; url: string | null; column_values: { id: string; text: string | null }[] }[][];
  let updates: { id: string; body_text: string | null; body: string | null }[];
  let posted: { item: number; body: string }[];
  let reply: { status: number; body: object } | undefined;
  let server: Server;
  let logged: string[];

  const createIntake = () =>
    new MondayIntake({
      store,
      limits: { current: limits },
      config: { current: config },
      token: 'monday-secret',
      apiUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
      log: (message) => logged.push(message),
    });

  beforeEach(async () => {
    pages = [[]];
    updates = [];
    posted = [];
    reply = undefined;
    logged = [];
    server = createServer((request, response) => {
      let text = '';
      request.on('data', (chunk: Buffer) => (text += chunk.toString()));
      request.on('end', () => {
        const { query, variables } = JSON.parse(text) as { query: string; variables: Record<string, unknown> };
        const json = { 'content-type': 'application/json' };
        if (reply) {
          response.writeHead(reply.status, json).end(JSON.stringify(reply.body));
          return;
        }
        if (query.includes('create_update')) {
          const item = Number(variables.item);
          const body = String(variables.body);
          posted.push({ item, body });
          const id = String(updates.length + 1);
          updates.push({ id, body_text: body, body: `<p>${body}</p>` });
          response.writeHead(200, json).end(JSON.stringify({ data: { create_update: { id } } }));
          return;
        }
        if (query.includes('updates')) {
          response.writeHead(200, json).end(JSON.stringify({ data: { items: [{ updates }] } }));
          return;
        }
        const index = Number(variables.cursor ?? 0);
        const cursor = index + 1 < pages.length ? String(index + 1) : null;
        response
          .writeHead(200, json)
          .end(JSON.stringify({ data: { boards: [{ items_page: { cursor, items: pages[index] ?? [] } }] } }));
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  });

  afterEach(async () => {
    await new Promise((done) => server.close(done));
  });

  it('pulls ready items across pages, imports each once, and syncs questions/answers via updates', async () => {
    pages = [
      [
        {
          id: '101',
          name: 'Add dark mode',
          url: 'https://monday.com/boards/12345/pulses/101',
          column_values: [{ id: 'status', text: 'ready for dev' }],
        },
        {
          id: '102',
          name: 'Not ready yet',
          url: 'https://monday.com/boards/12345/pulses/102',
          column_values: [{ id: 'status', text: 'Backlog' }],
        },
      ],
      [
        {
          id: '103',
          name: 'Fix header',
          url: null,
          column_values: [{ id: 'status', text: 'Ready for Dev' }],
        },
      ],
    ];
    const intake = createIntake();
    const first = await intake.pull();
    expect(first.error).toBeNull();
    expect(first.imported).toHaveLength(2);
    expect(store.getStory(first.imported[0] ?? '').story.source).toEqual({
      type: 'monday-item',
      id: 'monday:item:101',
      url: 'https://monday.com/boards/12345/pulses/101',
      board: '12345',
      item: '101',
      repository: 'chef/tasks',
    });

    // Second pull does not duplicate
    expect((await intake.pull()).imported).toEqual([]);

    // Ask a question on the first story and sync
    const storyId = first.imported[0] ?? '';
    const sequence = askQuestion(storyId, 'Which palette?');
    pages = [[]];
    await intake.pull();
    expect(posted).toHaveLength(1);
    expect(posted[0]?.item).toBe(101);
    expect(posted[0]?.body).toContain(`#sf-ask-${String(sequence)}-test-hub`);
    expect(posted[0]?.body).toContain('Which palette?');

    // Reply via HTML-only body fallback (body_text null)
    updates.push({ id: '99', body_text: null, body: `<p>#sf-reply-${String(sequence)}-test-hub Use slate</p>` });
    await intake.pull();
    expect(store.getStory(storyId).events).toContainEqual(
      expect.objectContaining({ type: 'HumanAnswered', payload: { sequence, answer: 'Use slate' } }),
    );
    expect(posted.at(-1)?.body).toContain(`#sf-got-${String(sequence)}-test-hub`);
  });

  it('reports errors without leaking the token', async () => {
    reply = { status: 401, body: {} };
    const intake = createIntake();
    expect((await intake.pull()).error).toContain('refused the token');
    expect(JSON.stringify([logged, intake.status])).not.toContain('monday-secret');
  });

  it('reads the shipped example and refuses bad settings', () => {
    const example = resolve(import.meta.dirname, '../../../config/intake/monday.example.yaml');
    expect(new MondayIntakeWatcher(example).current).toMatchObject({ board: 1234567, ready_column: 'status', poll_seconds: 60 });
    const bad = join(directory, 'monday.yaml');
    writeFileSync(bad, 'board: -1\nready_column: status\nready_value: Ready');
    expect(() => new MondayIntakeWatcher(bad)).toThrow('is unusable');
  });
});

describe('Azure DevOps intake', () => {
  const config = adoIntakeSchema.parse({
    organization: 'my-org',
    project: 'My Project',
    wiql: "SELECT [System.Id] FROM WorkItems WHERE [System.State] = 'Ready'",
    repository: 'chef/tasks',
    hub_id: 'test-hub',
  });

  let wiqlIds: number[];
  let workItems: { id: number; fields: { 'System.Title'?: string; 'System.Description'?: string; 'System.State'?: string } }[];
  let comments: { id: number; text: string | null }[];
  let posted: { url: string; text: string }[];
  let authHeader: string | undefined;
  let reply: { status: number; body: object } | undefined;
  let server: Server;
  let logged: string[];

  const createIntake = () =>
    new AdoIntake({
      store,
      limits: { current: limits },
      config: { current: config },
      token: 'ado-pat-secret',
      baseUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
      log: (message) => logged.push(message),
    });

  beforeEach(async () => {
    wiqlIds = [];
    workItems = [];
    comments = [];
    posted = [];
    authHeader = undefined;
    reply = undefined;
    logged = [];
    server = createServer((request, response) => {
      let text = '';
      request.on('data', (chunk: Buffer) => (text += chunk.toString()));
      request.on('end', () => {
        authHeader = request.headers.authorization;
        const json = { 'content-type': 'application/json' };
        if (reply) {
          response.writeHead(reply.status, json).end(JSON.stringify(reply.body));
          return;
        }
        const url = request.url ?? '';
        if (url.includes('/_apis/wit/wiql')) {
          response.writeHead(200, json).end(JSON.stringify({ workItems: wiqlIds.map((id) => ({ id })) }));
          return;
        }
        if (url.includes('/_apis/wit/workitems?')) {
          response.writeHead(200, json).end(JSON.stringify({ value: workItems }));
          return;
        }
        if (url.includes('/comments') && request.method === 'POST') {
          const body = JSON.parse(text) as { text: string };
          posted.push({ url, text: body.text });
          const id = comments.length + 1;
          comments.push({ id, text: body.text });
          response.writeHead(200, json).end(JSON.stringify({ id }));
          return;
        }
        if (url.includes('/comments') && request.method === 'GET') {
          response.writeHead(200, json).end(JSON.stringify({ comments }));
          return;
        }
        response.writeHead(404, json).end(JSON.stringify({ error: 'unexpected' }));
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  });

  afterEach(async () => {
    await new Promise((done) => server.close(done));
  });

  it('pulls work items via WIQL, strips HTML, and syncs questions/answers via comments', async () => {
    wiqlIds = [42];
    workItems = [
      {
        id: 42,
        fields: {
          'System.Title': 'Red banner',
          'System.Description': '<div>Add a red banner<br/>to the homepage</div>',
          'System.State': 'Ready',
        },
      },
    ];
    const intake = createIntake();
    const pulled = await intake.pull();
    expect(pulled.error).toBeNull();
    expect(pulled.imported).toHaveLength(1);
    expect(authHeader).toBe(`Basic ${Buffer.from(':ado-pat-secret').toString('base64')}`);

    const storyId = pulled.imported[0] ?? '';
    const { story } = store.getStory(storyId);
    expect(story.description).toBe('Add a red banner\nto the homepage');
    expect(story.source).toEqual({
      type: 'azure-workitem',
      id: 'ado:workitem:my-org/My Project/42',
      url: 'https://dev.azure.com/my-org/My%20Project/_workitems/edit/42',
      organization: 'my-org',
      project: 'My Project',
      workItem: 42,
      repository: 'chef/tasks',
    });

    const sequence = askQuestion(storyId, 'Which hex code?');
    wiqlIds = [];
    await intake.pull();
    expect(posted).toHaveLength(1);
    expect(posted[0]?.text).toContain(`#sf-ask-${String(sequence)}-test-hub`);

    // HTML-wrapped multi-line reply in ADO
    comments.push({ id: 9, text: `<div>#sf-reply-${String(sequence)}-test-hub Use red<br/>#FF0000</div>` });
    await intake.pull();
    expect(store.getStory(storyId).events).toContainEqual(
      expect.objectContaining({ type: 'HumanAnswered', payload: { sequence, answer: 'Use red\n#FF0000' } }),
    );
    expect(posted.at(-1)?.text).toContain(`#sf-got-${String(sequence)}-test-hub`);
  });

  it('reports 203/401 auth errors without leaking the PAT', async () => {
    reply = { status: 203, body: {} };
    const intake = createIntake();
    expect((await intake.pull()).error).toContain('refused the token');
    expect(JSON.stringify([logged, intake.status])).not.toContain('ado-pat-secret');
  });

  it('reads the shipped example and refuses bad settings', () => {
    const example = resolve(import.meta.dirname, '../../../config/intake/azuredevops.example.yaml');
    expect(new AdoIntakeWatcher(example).current).toMatchObject({ organization: 'your-organization', poll_seconds: 60 });
    const bad = join(directory, 'ado.yaml');
    writeFileSync(bad, 'organization: ""\nproject: P\nwiql: SELECT 1');
    expect(() => new AdoIntakeWatcher(bad)).toThrow('is unusable');
  });
});

describe('CompositeIntake', () => {
  it('runs multiple intakes and merges their pull results and status', async () => {
    const makeFake = (id: string, imported: string[], error: string | null) => {
      let lastPull: { at: number; imported: string[]; skipped: []; error: string | null } | null = null;
      return {
        id,
        get status() {
          return { configured: true, lastPull };
        },
        pull() {
          lastPull = { at: 100, imported, skipped: [], error };
          return Promise.resolve(lastPull);
        },
        start: () => Promise.resolve(),
        stop: () => Promise.resolve(),
      };
    };
    const composite = new CompositeIntake([makeFake('a', ['s1'], null), makeFake('b', ['s2'], 'oops')]);
    expect(composite.id).toBe('a+b');
    expect(composite.status).toEqual({ configured: true, lastPull: null });
    const pulled = await composite.pull();
    expect(pulled).toMatchObject({ imported: ['s1', 's2'], skipped: [], error: 'oops' });
    expect(composite.status.lastPull).toMatchObject({ imported: ['s1', 's2'], error: 'oops' });
  });
});
