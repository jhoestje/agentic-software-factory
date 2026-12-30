import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AdoIntake,
  adoIntakeSchema,
  CompositeIntake,
  HubStore,
  type Limits,
  MondayIntake,
  mondayIntakeSchema,
} from '@factory/hub';
import type { StoryView } from '@factory/shared';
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

describe('CompositeIntake', () => {
  it('runs multiple intakes, delegates start/stop, and merges pull results and status', async () => {
    const lifecycle: string[] = [];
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
        start: () => {
          lifecycle.push(`start:${id}`);
          return Promise.resolve();
        },
        stop: () => {
          lifecycle.push(`stop:${id}`);
          return Promise.resolve();
        },
      };
    };

    const composite = new CompositeIntake([makeFake('a', ['s1'], null), makeFake('b', ['s2'], 'oops')]);
    expect(composite.id).toBe('a+b');
    expect(composite.status).toEqual({ configured: true, lastPull: null });

    await composite.start();
    const pulled = await composite.pull();
    await composite.stop();

    expect(lifecycle).toEqual(['start:a', 'start:b', 'stop:a', 'stop:b']);
    expect(pulled).toMatchObject({ imported: ['s1', 's2'], skipped: [], error: 'oops' });
    expect(composite.status.lastPull).toMatchObject({ imported: ['s1', 's2'], error: 'oops' });
  });

  it('delegates markStarted to every provider and skips ones without it', async () => {
    const marked: string[] = [];
    const intake = (id: string, withMark: boolean) => ({
      id,
      status: { configured: true, lastPull: null },
      pull: () => Promise.resolve({ at: 0, imported: [], skipped: [], error: null }),
      ...(withMark && {
        markStarted: (story: StoryView) => {
          marked.push(`${id}:${story.id}`);
          return Promise.resolve();
        },
      }),
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
    });
    const story: StoryView = {
      id: 's1', title: 'T', description: 'D', criteria: [], stage: 'triage', needsHuman: false, source: null, createdAt: 0,
    };
    await new CompositeIntake([intake('a', true), intake('b', false), intake('c', true)]).markStarted(story);
    expect(marked).toEqual(['a:s1', 'c:s1']);
  });

  it('keeps monday.com and Azure DevOps question/comment sync isolated when run together', async () => {
    const mondayPosted: string[] = [];
    const adoPosted: string[] = [];
    const mondayServer: Server = createServer((request, response) => {
      let text = '';
      request.on('data', (chunk: Buffer) => (text += chunk.toString()));
      request.on('end', () => {
        const { query, variables } = JSON.parse(text) as { query: string; variables: Record<string, unknown> };
        const json = { 'content-type': 'application/json' };
        if (query.includes('create_update')) {
          mondayPosted.push(String(variables.body));
          response.writeHead(200, json).end(JSON.stringify({ data: { create_update: { id: '1' } } }));
          return;
        }
        if (query.includes('updates')) {
          response.writeHead(200, json).end(JSON.stringify({ data: { items: [{ updates: [] }] } }));
          return;
        }
        response.writeHead(200, json).end(
          JSON.stringify({
            data: {
              boards: [
                {
                  items_page: {
                    cursor: null,
                    items: [
                      {
                        id: '101',
                        name: 'Monday story',
                        url: 'https://monday.com/boards/1/pulses/101',
                        column_values: [{ id: 'status', text: 'Ready' }],
                      },
                    ],
                  },
                },
              ],
            },
          }),
        );
      });
    });
    const adoServer: Server = createServer((request, response) => {
      let text = '';
      request.on('data', (chunk: Buffer) => (text += chunk.toString()));
      request.on('end', () => {
        const url = request.url ?? '';
        const json = { 'content-type': 'application/json' };
        if (url.includes('/_apis/wit/wiql')) {
          response.writeHead(200, json).end(JSON.stringify({ workItems: [{ id: 42 }] }));
          return;
        }
        if (url.includes('/_apis/wit/workitems?')) {
          response
            .writeHead(200, json)
            .end(JSON.stringify({ value: [{ id: 42, fields: { 'System.Title': 'ADO story' } }] }));
          return;
        }
        if (url.includes('/comments') && request.method === 'POST') {
          adoPosted.push((JSON.parse(text) as { text: string }).text);
          response.writeHead(200, json).end(JSON.stringify({ id: 1 }));
          return;
        }
        response.writeHead(200, json).end(JSON.stringify({ comments: [] }));
      });
    });

    await Promise.all([
      new Promise<void>((done) => mondayServer.listen(0, '127.0.0.1', done)),
      new Promise<void>((done) => adoServer.listen(0, '127.0.0.1', done)),
    ]);
    try {
      const monday = new MondayIntake({
        store,
        limits: { current: limits },
        config: { current: mondayIntakeSchema.parse({ board: 1, ready_column: 'status', ready_value: 'Ready', hub_id: 'hub-m' }) },
        token: 'm-secret',
        apiUrl: `http://127.0.0.1:${String((mondayServer.address() as AddressInfo).port)}`,
        log: () => {},
      });
      const ado = new AdoIntake({
        store,
        limits: { current: limits },
        config: { current: adoIntakeSchema.parse({ organization: 'org', project: 'proj', wiql: 'SELECT 1', hub_id: 'hub-a' }) },
        token: 'a-secret',
        baseUrl: `http://127.0.0.1:${String((adoServer.address() as AddressInfo).port)}`,
        log: () => {},
      });

      const composite = new CompositeIntake([monday, ado]);
      const pulled = await composite.pull();
      expect(pulled.imported).toHaveLength(2);
      expect(pulled.error).toBeNull();

      const mondayStory = pulled.imported.find((id) => store.getStory(id).story.source?.type === 'monday-item') ?? '';
      const adoStory = pulled.imported.find((id) => store.getStory(id).story.source?.type === 'azure-workitem') ?? '';
      askQuestion(mondayStory, 'Monday question');
      askQuestion(adoStory, 'ADO question');

      await composite.pull();
      expect(mondayPosted).toHaveLength(1);
      expect(mondayPosted[0]).toContain('Monday question');
      expect(mondayPosted[0]).not.toContain('ADO question');
      expect(adoPosted).toHaveLength(1);
      expect(adoPosted[0]).toContain('ADO question');
      expect(adoPosted[0]).not.toContain('Monday question');
    } finally {
      await Promise.all([
        new Promise((done) => mondayServer.close(done)),
        new Promise((done) => adoServer.close(done)),
      ]);
    }
  });
});
