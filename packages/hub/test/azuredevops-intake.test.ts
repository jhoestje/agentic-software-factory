import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AdoIntake,
  type AdoIntakeConfig,
  AdoIntakeWatcher,
  adoIntakeSchema,
  buildApp,
  HubStore,
  type Limits,
} from '@factory/hub';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const limits: Limits = {
  plan_reworks: 2,
  verifier_rejections: 2,
  crash_retries: 2,
  developer_attempts: 5,
  plan_reworks_with_two_architects: 1,
};

interface FakeWorkItem {
  id: number;
  fields: {
    'System.Title'?: string;
    'System.Description'?: string;
    'System.State'?: string;
  };
}

interface FakeComment {
  id: number;
  text: string | null;
  createdBy?: { id: string; displayName: string; uniqueName: string } | null;
}

const defaultConfig = adoIntakeSchema.parse({
  organization: 'my org',
  project: 'My Project',
  wiql: "SELECT [System.Id] FROM WorkItems WHERE [System.State] = 'Ready'",
  repository: 'chef/tasks',
  hub_id: 'test-hub',
});

let directory: string;
let store: HubStore;
let server: Server;
let wiqlResponse: { workItems?: { id: number }[]; workItemRelations?: ({ target: { id: number } | null } | null)[] };
let workItemsById: Map<number, FakeWorkItem>;
let commentsByItem: Map<number, FakeComment[]>;
let posted: { url: string; text: string }[];
let requests: { method: string; url: string; auth: string | undefined; body: string }[];
let reply: { status: number; body: object } | undefined;
let hold: Promise<void> | undefined;
let logged: string[];

function workItem(id: number, overrides: Partial<FakeWorkItem['fields']> = {}): FakeWorkItem {
  return {
    id,
    fields: {
      'System.Title': `Work item ${String(id)}`,
      'System.Description': `<div>Description for ${String(id)}<br/>Line two</div>`,
      'System.State': 'Ready',
      ...overrides,
    },
  };
}

function createIntake(config: AdoIntakeConfig = defaultConfig, customStore: HubStore = store): AdoIntake {
  return new AdoIntake({
    store: customStore,
    limits: { current: limits },
    config: { current: config },
    token: 'ado-pat-secret',
    baseUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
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
  directory = mkdtempSync(join(tmpdir(), 'ado-intake-'));
  store = new HubStore(join(directory, 'hub.sqlite'));
  wiqlResponse = { workItems: [] };
  workItemsById = new Map();
  commentsByItem = new Map();
  posted = [];
  requests = [];
  reply = undefined;
  hold = undefined;
  logged = [];

  server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => (text += chunk.toString()));
    request.on('end', () => {
      void (async () => {
        if (hold) await hold;
        const url = request.url ?? '';
        const method = request.method ?? 'GET';
        requests.push({ method, url, auth: request.headers.authorization, body: text });
        const json = { 'content-type': 'application/json' };
        if (reply) {
          response.writeHead(reply.status, json).end(JSON.stringify(reply.body));
          return;
        }
        if (url.includes('/_apis/wit/wiql')) {
          response.writeHead(200, json).end(JSON.stringify(wiqlResponse));
          return;
        }
        if (url.includes('/_apis/wit/workitems?')) {
          const params = new URL(url, 'http://localhost').searchParams;
          const ids = (params.get('ids') ?? '').split(',').filter(Boolean).map(Number);
          const value = ids.map((id) => workItemsById.get(id)).filter((item): item is FakeWorkItem => item !== undefined);
          response.writeHead(200, json).end(JSON.stringify({ value }));
          return;
        }
        const patchMatch = /\/workItems\/(\d+)\?api-version=/.exec(url);
        if (patchMatch && method === 'PATCH') {
          const itemId = Number(patchMatch[1]);
          const patch = JSON.parse(text) as { path: string; value: string }[];
          const found = workItemsById.get(itemId);
          const state = patch.find(({ path }) => path === '/fields/System.State')?.value;
          if (found && state) found.fields['System.State'] = state;
          response.writeHead(200, json).end(JSON.stringify({ id: itemId }));
          return;
        }
        const commentMatch = /\/workItems\/(\d+)\/comments/.exec(url);
        if (commentMatch && method === 'POST') {
          const itemId = Number(commentMatch[1]);
          const body = JSON.parse(text) as { text: string };
          posted.push({ url, text: body.text });
          const list = commentsByItem.get(itemId) ?? [];
          const id = list.length + 1;
          list.push({ id, text: body.text });
          commentsByItem.set(itemId, list);
          response.writeHead(200, json).end(JSON.stringify({ id }));
          return;
        }
        if (commentMatch && method === 'GET') {
          const itemId = Number(commentMatch[1]);
          response.writeHead(200, json).end(JSON.stringify({
            comments: (commentsByItem.get(itemId) ?? []).map((comment) => ({
              createdBy: { id: 'guid-1', displayName: 'Head Chef', uniqueName: 'chef@example.com' }, ...comment,
            })),
          }));
          return;
        }
        response.writeHead(404, json).end(JSON.stringify({ error: 'unexpected' }));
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

describe('pulling stories from Azure DevOps', () => {
  it('pulls work items via WIQL, strips HTML, encodes org/project, and passes repository to chief of staff', async () => {
    wiqlResponse = { workItems: [{ id: 42 }] };
    workItemsById.set(42, workItem(42, { 'System.Title': 'Red banner', 'System.Description': '<div>Add a red banner<br/>to the homepage</div>' }));

    const pulled = await createIntake().pull();
    expect(pulled.error).toBeNull();
    expect(pulled.imported).toHaveLength(1);
    expect(requests[0]?.auth).toBe(`Basic ${Buffer.from(':ado-pat-secret').toString('base64')}`);
    expect(requests[0]?.url).toBe('/my%20org/My%20Project/_apis/wit/wiql?api-version=7.1');

    const storyId = pulled.imported[0] ?? '';
    const { story } = store.getStory(storyId);
    expect(story.title).toBe('Red banner');
    expect(story.description).toBe('Add a red banner\nto the homepage');
    expect(story.source).toEqual({
      type: 'azure-workitem',
      id: 'ado:workitem:my org/My Project/42',
      url: 'https://dev.azure.com/my org/My%20Project/_workitems/edit/42',
      organization: 'my org',
      project: 'My Project',
      workItem: 42,
      repository: 'chef/tasks',
    });

    const sessionId = store.register({ id: 'chief-1', role: 'chief-of-staff', configHash: 'abc' });
    const job = store.claim('chief-1', sessionId);
    expect(job).toMatchObject({ storyId, type: 'triage', payload: { source: { repository: 'chef/tasks' } } });
  });

  it('falls back to title when description is missing and allows omitting repository', async () => {
    wiqlResponse = { workItems: [{ id: 7 }] };
    workItemsById.set(7, { id: 7, fields: { 'System.Title': 'Title only' } });
    const noRepo = adoIntakeSchema.parse({
      organization: 'my-org',
      project: 'MyProject',
      wiql: 'SELECT [System.Id] FROM WorkItems',
      hub_id: 'test-hub',
    });
    const pulled = await createIntake(noRepo).pull();
    const { story } = store.getStory(pulled.imported[0] ?? '');
    expect(story.description).toBe('Title only');
    expect(story.source).toMatchObject({ type: 'azure-workitem', repository: null });
  });

  it('reads workItemRelations and deduplicates ids across flat and tree results', async () => {
    wiqlResponse = {
      workItems: [{ id: 10 }],
      workItemRelations: [{ target: { id: 10 } }, { target: { id: 11 } }, { target: null }, null],
    };
    workItemsById.set(10, workItem(10));
    workItemsById.set(11, workItem(11));

    const pulled = await createIntake().pull();
    expect(pulled.imported).toHaveLength(2);
  });

  it('batches work item fetches in groups of 200', async () => {
    const ids = Array.from({ length: 205 }, (_, index) => index + 1);
    wiqlResponse = { workItems: ids.map((id) => ({ id })) };
    for (const id of ids) workItemsById.set(id, workItem(id));

    const pulled = await createIntake().pull();
    expect(pulled.imported).toHaveLength(205);
    const batchCalls = requests.filter(({ url }) => url.includes('/_apis/wit/workitems?'));
    expect(batchCalls).toHaveLength(2);
    expect(new URL(batchCalls[0]?.url ?? '', 'http://localhost').searchParams.get('ids')?.split(',')).toHaveLength(200);
    expect(new URL(batchCalls[1]?.url ?? '', 'http://localhost').searchParams.get('ids')?.split(',')).toHaveLength(5);
  });

  it('skips the batch fetch when WIQL returns no work items', async () => {
    wiqlResponse = { workItems: [] };
    const pulled = await createIntake().pull();
    expect(pulled.imported).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it('imports a work item once, also after a Hub restart', async () => {
    wiqlResponse = { workItems: [{ id: 42 }] };
    workItemsById.set(42, workItem(42));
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

  it('joins a pull that is already in progress', async () => {
    wiqlResponse = { workItems: [{ id: 42 }] };
    workItemsById.set(42, workItem(42));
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
    expect(requests.filter(({ url }) => url.includes('/_apis/wit/wiql'))).toHaveLength(1);
  });
});

describe('marking a story picked up', () => {
  const progressConfig = { ...defaultConfig, progress_state: 'Active' };

  it('sets the work item state with a JSON Patch', async () => {
    wiqlResponse = { workItems: [{ id: 42 }] };
    workItemsById.set(42, workItem(42));
    const { imported } = await createIntake(progressConfig).pull();
    requests = [];
    const { story } = store.getStory(imported[0] ?? '');
    await createIntake(progressConfig).markStarted(story);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe('PATCH');
    expect(requests[0]?.url).toContain('/_apis/wit/workItems/42?api-version=7.1');
    expect(JSON.parse(requests[0]?.body ?? '[]')).toEqual([
      { op: 'add', path: '/fields/System.State', value: 'Active' },
    ]);
    expect(workItemsById.get(42)?.fields['System.State']).toBe('Active');
  });

  it("does nothing without a progress state or for another provider's story", async () => {
    wiqlResponse = { workItems: [{ id: 42 }] };
    workItemsById.set(42, workItem(42));
    const { imported } = await createIntake().pull();
    requests = [];
    const { story } = store.getStory(imported[0] ?? '');
    await createIntake().markStarted(story);
    await createIntake().markStarted({ ...story, source: null });
    expect(requests).toEqual([]);
  });
});

describe('questions on Azure DevOps work items', () => {
  it('posts an open question once, feeds an HTML multi-line reply back as the answer, and posts an ack', async () => {
    wiqlResponse = { workItems: [{ id: 42 }] };
    workItemsById.set(42, workItem(42));
    const intake = createIntake();
    const storyId = (await intake.pull()).imported[0] ?? '';
    const sequence = askQuestion(storyId, 'Which hex code should we use?');

    wiqlResponse = { workItems: [] };
    await intake.pull();
    await intake.pull();
    expect(posted).toHaveLength(1);
    expect(posted[0]?.url).toBe('/my%20org/My%20Project/_apis/wit/workItems/42/comments?api-version=7.1-preview.4');
    expect(posted[0]?.text).toContain(`#sf-ask-${String(sequence)}-test-hub`);
    expect(posted[0]?.text).toContain(`#sf-reply-${String(sequence)}-test-hub`);
    expect(store.getStory(storyId).events).toContainEqual(
      expect.objectContaining({
        type: 'QuestionPosted',
        payload: { question: sequence, url: 'https://dev.azure.com/my org/My%20Project/_workitems/edit/42#comment-1' },
      }),
    );

    commentsByItem.get(42)?.push({
      id: 9,
      text: `<div>#sf-reply-${String(sequence)}-test-hub Use red<br/>#FF0000</div>`,
    });
    await intake.pull();
    expect(store.getStory(storyId).events).toContainEqual(
      expect.objectContaining({ type: 'HumanAnswered', payload: expect.objectContaining({
        sequence, answer: 'Use red\n#FF0000', by: { via: 'azure-devops', id: 'guid-1', name: 'Head Chef', verified: true },
      }) as object }),
    );
    // The id identifies the person; the email address is not needed.
    expect(JSON.stringify(store.getStory(storyId).events)).not.toContain('chef@example.com');
    expect(posted.at(-1)?.text).toContain(`#sf-got-${String(sequence)}-test-hub`);
  });

  it('ignores untagged, wrong-hub, wrong-sequence, missing-#, wrong-verb and empty comments, while accepting legacy #sf-a', async () => {
    wiqlResponse = { workItems: [{ id: 42 }] };
    workItemsById.set(42, workItem(42));
    const intake = createIntake();
    const storyId = (await intake.pull()).imported[0] ?? '';
    const sequence = askQuestion(storyId, 'Confirm scope?');

    wiqlResponse = { workItems: [] };
    await intake.pull();
    const list = commentsByItem.get(42) ?? [];
    list.push(
      { id: 10, text: '<div>Just normal discussion</div>' },
      { id: 11, text: `<div>#sf-reply-${String(sequence + 1)}-test-hub wrong seq</div>` },
      { id: 12, text: `<div>#sf-reply-${String(sequence)}-other-hub wrong hub</div>` },
      { id: 13, text: `<div>sf-reply-${String(sequence)}-test-hub missing hash</div>` },
      { id: 14, text: `<div>#sf-got-${String(sequence)}-test-hub wrong verb</div>` },
      { id: 15, text: `<div>#sf-reply-${String(sequence)}-test-hub   </div>` },
      { id: 16, text: null },
    );
    commentsByItem.set(42, list);
    await intake.pull();
    expect(store.getStory(storyId).question).not.toBeNull();

    list.push({ id: 18, text: `<p>#sf-reply-${String(sequence)}-test-hub from nobody</p>`, createdBy: null });
    await intake.pull();
    expect(store.getStory(storyId).question).not.toBeNull();

    list.push({ id: 17, text: `<p>#sf-a${String(sequence)}-test-hub Legacy reply</p>` });
    await intake.pull();
    expect(store.getStory(storyId).events).toContainEqual(
      expect.objectContaining({ type: 'HumanAnswered', payload: expect.objectContaining({ sequence, answer: 'Legacy reply' }) as object }),
    );
  });

  it('does not repost a question after a Hub restart', async () => {
    wiqlResponse = { workItems: [{ id: 42 }] };
    workItemsById.set(42, workItem(42));
    const intake = createIntake();
    const storyId = (await intake.pull()).imported[0] ?? '';
    askQuestion(storyId, 'Which hex code?');

    wiqlResponse = { workItems: [] };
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

describe('trouble with Azure DevOps', () => {
  it('reports 203 and 401 auth errors without leaking the PAT (raw or base64)', async () => {
    const intake = createIntake();
    reply = { status: 203, body: {} };
    expect((await intake.pull()).error).toContain('refused the token');
    reply = { status: 401, body: {} };
    expect((await intake.pull()).error).toContain('refused the token');
    const serialized = JSON.stringify([logged, intake.status]);
    expect(serialized).not.toContain('ado-pat-secret');
    expect(serialized).not.toContain(Buffer.from(':ado-pat-secret').toString('base64'));
  });

  it('reports non-OK HTTP status', async () => {
    reply = { status: 500, body: {} };
    expect((await createIntake().pull()).error).toContain('status 500');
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

describe('Azure DevOps intake API and config file', () => {
  it('pulls on request and shows the latest result via HTTP routes', async () => {
    wiqlResponse = { workItems: [{ id: 42 }] };
    workItemsById.set(42, workItem(42));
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
    const example = resolve(import.meta.dirname, '../../../config/intake/azuredevops.example.yaml');
    expect(new AdoIntakeWatcher(example).current).toMatchObject({
      organization: 'your-organization',
      project: 'YourProject',
      poll_seconds: 60,
    });
    const bad = join(directory, 'ado.yaml');
    writeFileSync(bad, 'organization: ""\nproject: P\nwiql: SELECT 1');
    expect(() => new AdoIntakeWatcher(bad)).toThrow('is unusable');
  });
});
