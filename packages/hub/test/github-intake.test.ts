import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp, GitHubIntake, HubStore, type IntakeConfig, IntakeWatcher, intakeSchema, type Limits } from '@factory/hub';
import type { IntakePull, IntakeStatus } from '@factory/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const limits: Limits = {
  plan_reworks: 2,
  verifier_rejections: 2,
  crash_retries: 2,
  developer_attempts: 5,
  plan_reworks_with_two_architects: 1,
};
const config = intakeSchema.parse({
  project: 'https://github.com/users/chef/projects/3',
  ready_column: 'Ready',
  labels: ['factory'],
  repositories: ['chef/tasks'],
  hub_id: 'test-hub',
});

interface GraphRequest {
  query: string;
  variables: Record<string, unknown>;
}

const issue = (number: number, changes: object = {}) => ({
  id: `I_${String(number)}`,
  number,
  title: `Issue ${String(number)}`,
  body: 'Please  add\r\na filter',
  url: `https://github.com/chef/tasks/issues/${String(number)}`,
  state: 'OPEN',
  repository: { nameWithOwner: 'chef/tasks' },
  labels: { nodes: [{ name: 'factory' }, { name: 'extra' }] },
  ...changes,
});
let nextItemId = 0;
const item = (content: object | null, changes: object = {}) => ({
  id: `PVTI_${String(++nextItemId)}`,
  type: 'ISSUE',
  isArchived: false,
  column: { name: 'Ready' },
  content,
  ...changes,
});
let board: { id: string; field: { id: string; options: { id: string; name: string }[] } };

let pages: object[][];
let reply: { status: number; body: object } | undefined;
let requests: (GraphRequest & { authorization: string | undefined })[];
let comments: { body: string; html_url: string; author_association?: string; user?: { id: number; login: string } | null }[];
let posted: { body: string }[];
let github: Server;
let directory: string;
let store: HubStore;
let settings: { current: IntakeConfig };
let logged: string[];

const open = () => {
  store = new HubStore(join(directory, 'hub.sqlite'));
};
const createIntake = () =>
  new GitHubIntake({
    store,
    limits: { current: limits },
    config: settings,
    token: 'secret-token',
    apiUrl: `http://127.0.0.1:${String((github.address() as AddressInfo).port)}`,
    restUrl: `http://127.0.0.1:${String((github.address() as AddressInfo).port)}`,
    log: (message) => logged.push(message),
  });

beforeEach(async () => {
  pages = [[]];
  reply = undefined;
  requests = [];
  comments = [];
  posted = [];
  logged = [];
  board = {
    id: 'P_3',
    field: { id: 'F_status', options: [{ id: 'opt-ready', name: 'Ready' }, { id: 'opt-progress', name: 'In Progress' }] },
  };
  settings = { current: config };
  directory = mkdtempSync(join(tmpdir(), 'intake-'));
  open();
  github = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => (text += chunk.toString()));
    request.on('end', () => {
      if (request.url?.startsWith('/repos/')) {
        const json = { 'content-type': 'application/json' };
        if (request.method === 'POST') {
          const { body } = JSON.parse(text) as { body: string };
          posted.push({ body });
          comments.push({ body, html_url: `https://github.com/chef/tasks/issues/7#issuecomment-${String(comments.length)}` });
          response.writeHead(201, json).end(JSON.stringify(comments.at(-1)));
        } else {
          response.writeHead(200, json).end(JSON.stringify(comments.map((comment) => ({ user: { id: 7, login: 'head-chef' }, ...comment }))));
        }
        return;
      }
      const body = JSON.parse(text) as GraphRequest;
      requests.push({ ...body, authorization: request.headers.authorization });
      if (body.query.includes('updateProjectV2ItemFieldValue')) {
        response.writeHead(reply?.status ?? 200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(reply?.body ?? { data: { updateProjectV2ItemFieldValue: { clientMutationId: 'x' } } }));
        return;
      }
      const index = Number(body.variables.after ?? 0);
      const pageInfo = { hasNextPage: index + 1 < pages.length, endCursor: String(index + 1) };
      const found = { data: { owner: { projectV2: { ...board, items: { pageInfo, nodes: pages[index] } } } } };
      response.writeHead(reply?.status ?? 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply?.body ?? found));
    });
  });
  await new Promise<void>((done) => github.listen(0, '127.0.0.1', done));
});

afterEach(async () => {
  store.close();
  await new Promise((done) => github.close(done));
  rmSync(directory, { recursive: true });
});

describe('pulling stories', () => {
  it('turns a ready issue into a story and gives the chief of staff its repository', async () => {
    pages = [[item(issue(7))]];
    const { imported, skipped, error } = await createIntake().pull();
    expect({ skipped, error }).toEqual({ skipped: [], error: null });
    const source = {
      type: 'github-issue',
      id: 'I_7',
      url: 'https://github.com/chef/tasks/issues/7',
      repository: 'chef/tasks',
      number: 7,
    };
    const { story, events } = store.getStory(imported[0] ?? '');
    expect(story).toMatchObject({ title: 'Issue 7', description: 'Please  add\r\na filter', criteria: [], source });
    expect(events[0]).toMatchObject({ type: 'StorySubmitted', actor: 'hub', payload: { source } });
    expect(store.listJobs()).toMatchObject([{ role: 'chief-of-staff', type: 'triage', payload: { criteria: [], source } }]);
  });

  it('keeps the repository for the later stages', async () => {
    pages = [[item(issue(7))]];
    await createIntake().pull();
    const sessionId = store.register({ id: 'chief', role: 'chief-of-staff', configHash: 'abc' });
    const job = store.claim('chief', sessionId);
    const result = { outcome: 'ready', acceptanceCriteria: ['works'], reasons: [], inferred: [] };
    store.report(job?.id ?? 0, { sessionId, attempt: 1, outcome: { state: 'done', result } });
    expect(store.listJobs('pending')).toMatchObject([{ type: 'planning', payload: { source: { repository: 'chef/tasks' } } }]);
  });

  it('asks for the configured project and reads every page', async () => {
    pages = [[item(issue(1))], [item(issue(2))]];
    expect((await createIntake().pull()).imported).toHaveLength(2);
    expect(requests).toMatchObject([
      { authorization: 'Bearer secret-token', variables: { login: 'chef', number: 3, field: 'Status', after: null } },
      { variables: { after: '1' } },
    ]);
    expect(requests[0]?.query).toContain('user(login:');
    settings.current = { ...config, project: 'https://github.com/orgs/kitchen/projects/9/views/2' };
    await createIntake().pull();
    expect(requests[2]).toMatchObject({ variables: { login: 'kitchen', number: 9 } });
    expect(requests[2]?.query).toContain('organization(login:');
  });

  it('imports an issue once, also after an edit and a Hub restart', async () => {
    pages = [[item(issue(1))]];
    await createIntake().pull();
    store.close();
    open();
    pages = [[item(issue(1, { title: 'Edited' }))]];
    expect(await createIntake().pull()).toMatchObject({ imported: [], skipped: [], error: null });
    expect(store.listStories()).toMatchObject([{ title: 'Issue 1' }]);
  });

  it('accepts an issue without a description', async () => {
    pages = [[item(issue(1, { body: '' }))]];
    expect((await createIntake().pull()).imported).toHaveLength(1);
  });

  it('ignores case in the column, labels and repository', async () => {
    const content = issue(1, { labels: { nodes: [{ name: 'Factory' }] }, repository: { nameWithOwner: 'Chef/Tasks' } });
    pages = [[item(content, { column: { name: 'ready' } })]];
    expect((await createIntake().pull()).imported).toHaveLength(1);
  });

  it('passes over other columns and archived items without comment', async () => {
    pages = [
      [
        item(issue(1), { column: { name: 'Done' } }),
        item(issue(2), { column: null }),
        item(issue(3), { isArchived: true }),
      ],
    ];
    expect(await createIntake().pull()).toMatchObject({ imported: [], skipped: [] });
  });

  it.each([
    ['a missing label', item(issue(1, { labels: { nodes: [] } })), 'missing label: factory'],
    ['another repository', item(issue(1, { repository: { nameWithOwner: 'evil/repo' } })), 'evil/repo is not in the list'],
    ['a closed issue', item(issue(1, { state: 'CLOSED' })), 'closed'],
    ['a draft', item({ title: 'Idea' }, { type: 'DRAFT_ISSUE' }), 'convert it to an issue'],
    ['a pull request', item({ title: 'PR', url: 'https://github.com/x' }, { type: 'PULL_REQUEST' }), 'not an issue'],
    ['a hidden item', item(null, { type: 'REDACTED' }), 'cannot read this item'],
  ])('skips %s and says why', async (_, candidate, reason) => {
    pages = [[candidate]];
    const { imported, skipped } = await createIntake().pull();
    expect(imported).toEqual([]);
    expect(skipped).toMatchObject([{ reason: expect.stringContaining(reason) as string }]);
    expect(store.listStories()).toEqual([]);
  });

  it('joins a pull that is already in progress', async () => {
    pages = [[item(issue(1))]];
    const intake = createIntake();
    const [first, second] = await Promise.all([intake.pull(), intake.pull()]);
    expect(second).toBe(first);
    expect(requests).toHaveLength(1);
  });
});

describe('marking a story picked up', () => {
  const pullStory = async () => {
    pages = [[item(issue(7))]];
    const { imported } = await createIntake().pull();
    requests = [];
    return store.getStory(imported[0] ?? '').story;
  };

  it('moves the card to the in-progress column', async () => {
    settings.current = { ...config, progress_column: 'In Progress' };
    const story = await pullStory();
    await createIntake().markStarted(story);
    const [read, move] = requests;
    expect(read?.query).toContain('fieldValueByName');
    expect(move?.query).toContain('updateProjectV2ItemFieldValue');
    expect(move?.variables).toMatchObject({ project: 'P_3', field: 'F_status', option: 'opt-progress' });
    expect(String(move?.variables.item)).toMatch(/^PVTI_/);
  });

  it('does nothing while the intake has no progress column or the story is not its own', async () => {
    const story = await pullStory();
    await createIntake().markStarted(story); // no progress_column: read-only
    await createIntake().markStarted({ ...story, source: null });
    expect(requests).toEqual([]);
  });

  it('says when the card or the column choice is missing', async () => {
    settings.current = { ...config, progress_column: 'In Progress' };
    const story = await pullStory();
    pages = [[]];
    await expect(createIntake().markStarted(story)).rejects.toThrow('card is not on');
    pages = [[item(issue(7))]];
    board.field.options = board.field.options.filter(({ name }) => name !== 'In Progress');
    await expect(createIntake().markStarted(story)).rejects.toThrow('no Status choice called In Progress');
  });
});

describe('questions on the issue', () => {
  it('posts an open question once and feeds a tagged reply back as the answer', async () => {
    pages = [[item(issue(7))]];
    const intake = createIntake();
    const { imported } = await intake.pull();
    const storyId = imported[0] ?? '';
    const sessionId = store.register({ id: 'chief', role: 'chief-of-staff', configHash: 'abc' });
    store.report(store.claim('chief', sessionId)?.id ?? 0, {
      sessionId,
      attempt: 1,
      outcome: { state: 'done', result: { outcome: 'question', question: 'Which file is the homepage?' } },
    });
    const sequence = store.getStory(storyId).events.find(({ type }) => type === 'HumanAsked')?.sequence ?? 0;

    pages = [[]];
    await intake.pull();
    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toContain(`#sf-ask-${String(sequence)}-test-hub`);
    expect(posted[0]?.body).toContain('hub `test-hub`');
    expect(posted[0]?.body).toContain('Which file is the homepage?');
    expect(store.getStory(storyId).events).toContainEqual(
      expect.objectContaining({ type: 'QuestionPosted', payload: { question: sequence, url: expect.any(String) as string } }),
    );

    await intake.pull();
    expect(posted).toHaveLength(1);

    comments.push({
      body: `#sf-reply-${String(sequence)}-test-hub it is\nsrc/pages/index.tsx`,
      html_url: 'https://github.com/chef/tasks/issues/7#issuecomment-9',
      author_association: 'OWNER',
    });
    await intake.pull();
    expect(store.getStory(storyId).events).toContainEqual(
      expect.objectContaining({ type: 'HumanAnswered', payload: expect.objectContaining({ sequence, answer: 'it is\nsrc/pages/index.tsx' }) as object }),
    );
    expect(posted.at(-1)?.body).toContain(`#sf-got-${String(sequence)}-test-hub`);
    expect(store.listJobs('pending')).toMatchObject([{ type: 'triage' }]);
  });

  it('says in every comment which story, job, agent and model it is about', async () => {
    pages = [[item(issue(7))]];
    const intake = createIntake();
    const { imported } = await intake.pull();
    const storyId = imported[0] ?? '';
    const sessionId = store.register({ id: 'chief', role: 'chief-of-staff', model: 'gpt-oss:20b', configHash: 'abcdef1234567890' });
    const job = store.claim('chief', sessionId);
    if (!job) throw new Error('Nothing to claim');
    const claim = { sessionId, attempt: job.attempt };
    store.recordWorkspace(job.id, claim, 'C:\\Users\\someone\\worktrees\\job-1-1');
    store.report(job.id, { ...claim, outcome: { state: 'failed', error: 'model hiccup' } });
    const asked = store.getStory(storyId).events.find(({ type }) => type === 'HumanAsked');
    const sequence = asked?.sequence ?? 0;
    pages = [[]];
    await intake.pull();

    const question = posted[0]?.body ?? '';
    expect(question).toContain('Why: the job failed.');
    expect(question).toContain('the chief-of-staff (agent `chief`, model `gpt-oss:20b`) in job 1, attempt 1');
    expect(question).toContain(`\`GET /stories/${storyId}\``);
    expect(question.split('\n').at(-1)).toBe(
      `\`sf-trace event=question story=${storyId} question=${String(sequence)} reason=failure stage=triage job=1 job_stage=triage ` +
        `attempt=1 role=chief-of-staff agent=chief model=gpt-oss:20b config=abcdef12 worktree=job-1-1 hub=test-hub ` +
        `at=${new Date(asked?.createdAt ?? 0).toISOString()}\``,
    );
    // The comment may be public: the folder's name is enough to find it on the Hub's computer.
    expect(question).toContain('worktree kept at job-1-1');
    expect(question).not.toContain('someone');

    comments.push({ body: `#sf-reply-${String(sequence)}-test-hub try again`, html_url: 'https://github.com/a', author_association: 'OWNER' });
    await intake.pull();
    const picked = posted.at(-1)?.body ?? '';
    const answered = store.getStory(storyId).events.find(({ type }) => type === 'HumanAnswered');
    expect(answered?.payload).toMatchObject({
      url: 'https://github.com/a', by: { via: 'github', id: '7', name: 'head-chef', verified: true },
    });
    expect(picked).toContain('Next: job 2 (triage) is queued.');
    expect(picked.split('\n').at(-1)).toBe(
      `\`sf-trace event=answer-picked-up story=${storyId} question=${String(sequence)} answer=${String(answered?.sequence)} ` +
        `answer_url=https://github.com/a job=2 job_stage=triage hub=test-hub at=${new Date(answered?.createdAt ?? 0).toISOString()}\``,
    );
  });

  it('takes an answer only from people the repository trusts', async () => {
    pages = [[item(issue(7))]];
    const intake = createIntake();
    const { imported } = await intake.pull();
    const storyId = imported[0] ?? '';
    const sessionId = store.register({ id: 'chief', role: 'chief-of-staff', configHash: 'abc' });
    store.report(store.claim('chief', sessionId)?.id ?? 0, {
      sessionId,
      attempt: 1,
      outcome: { state: 'done', result: { outcome: 'question', question: 'q?' } },
    });
    const sequence = store.getStory(storyId).events.find(({ type }) => type === 'HumanAsked')?.sequence ?? 0;
    const tagged = (answer: string) => `#sf-reply-${String(sequence)}-test-hub ${answer}`;
    pages = [[]];
    comments = [
      { body: tagged('from a stranger'), html_url: 'stranger', author_association: 'NONE' },
      { body: tagged('from a past contributor'), html_url: 'contributor', author_association: 'CONTRIBUTOR' },
      { body: tagged('from nobody known'), html_url: 'unknown' },
    ];
    await intake.pull();
    await intake.pull();
    expect(store.getStory(storyId).story.needsHuman).toBe(true);
    for (const url of ['stranger', 'contributor', 'unknown'])
      expect(logged.filter((line) => line.includes(url))).toHaveLength(1); // said once, not on every pull
    expect(logged.join()).not.toContain('from a stranger');

    // Without a name nobody could audit the answer, so it does not count.
    comments.push({ body: tagged('from a deleted account'), html_url: 'ghost', author_association: 'MEMBER', user: null });
    await intake.pull();
    await intake.pull();
    expect(store.getStory(storyId).story.needsHuman).toBe(true);
    expect(logged.filter((line) => line.includes('ghost'))).toEqual([expect.stringContaining('does not say who wrote it')]);

    comments.push({ body: tagged('from a collaborator'), html_url: 'trusted', author_association: 'COLLABORATOR' });
    await intake.pull();
    expect(store.getStory(storyId).events).toContainEqual(
      expect.objectContaining({ type: 'HumanAnswered', payload: expect.objectContaining({ sequence, answer: 'from a collaborator' }) as object }),
    );
  });

  it('ignores comments without the tag or with an empty answer', async () => {
    pages = [[item(issue(7))]];
    const intake = createIntake();
    const { imported } = await intake.pull();
    const storyId = imported[0] ?? '';
    const sessionId = store.register({ id: 'chief', role: 'chief-of-staff', configHash: 'abc' });
    store.report(store.claim('chief', sessionId)?.id ?? 0, {
      sessionId,
      attempt: 1,
      outcome: { state: 'done', result: { outcome: 'question', question: 'q?' } },
    });
    const sequence = store.getStory(storyId).events.find(({ type }) => type === 'HumanAsked')?.sequence ?? 0;

    comments = [
      { body: 'no tag here', html_url: 'u1' },
      { body: `#sf-reply-${String(sequence)}-test-hub`, html_url: 'u2' },
      { body: `#sf-reply-${String(sequence + 100)}-test-hub wrong sequence`, html_url: 'u3' },
      { body: `#sf-reply-${String(sequence)}-other-hub another hub's answer`, html_url: 'u4' },
    ];
    pages = [[]];
    await intake.pull();
    expect(store.getStory(storyId).story.needsHuman).toBe(true);

    // Questions posted before the tag rename ask for `#sf-a<seq>-<hub>` — still honored.
    comments.push({ body: `#sf-a${String(sequence)}-test-hub legacy tag`, html_url: 'u5', author_association: 'MEMBER' });
    await intake.pull();
    expect(store.getStory(storyId).events).toContainEqual(
      expect.objectContaining({ type: 'HumanAnswered', payload: expect.objectContaining({ sequence, answer: 'legacy tag' }) as object }),
    );
  });
});

describe('trouble with GitHub', () => {
  it.each([
    ['a refused token', { status: 401, body: {} }, 'refused the token'],
    ['a server error', { status: 502, body: {} }, 'status 502'],
    ['a GraphQL error', { status: 200, body: { data: null, errors: [{ message: 'Bad scopes' }] } }, 'Bad scopes'],
    ['an unknown project', { status: 200, body: { data: { owner: { projectV2: null } } } }, 'token cannot see it'],
  ])('reports %s once, hides the token and recovers', async (_, trouble, message) => {
    const intake = createIntake();
    reply = trouble;
    for (let i = 0; i < 2; i++) expect((await intake.pull()).error).toContain(message);
    expect(logged).toHaveLength(1);
    expect(JSON.stringify([logged, intake.status])).not.toContain('secret-token');
    reply = undefined;
    pages = [[item(issue(1))]];
    expect(await intake.pull()).toMatchObject({ error: null, imported: [expect.any(String)] });
  });

  it('stops during a pull', async () => {
    const intake = createIntake();
    const started = intake.start();
    await intake.stop();
    await started;
    expect(intake.status.lastPull?.imported).toEqual([]);
  });
});

describe('the intake API', () => {
  it('pulls on request and shows the latest result', async () => {
    pages = [[item(issue(1))]];
    const app = buildApp(store, { limits: { current: limits }, intake: createIntake() });
    const status = async () => (await app.inject({ method: 'GET', url: '/intake' })).json<IntakeStatus>();
    expect(await status()).toEqual({ configured: true, lastPull: null });
    const pulled = (await app.inject({ method: 'POST', url: '/intake/pull' })).json<IntakePull>();
    expect(pulled.imported).toHaveLength(1);
    expect((await status()).lastPull).toEqual(pulled);
    await app.close();
  });

  it('says when intake is not set up', async () => {
    const app = buildApp(store, { limits: { current: limits } });
    expect((await app.inject({ method: 'GET', url: '/intake' })).json()).toEqual({ configured: false, lastPull: null });
    expect((await app.inject({ method: 'POST', url: '/intake/pull' })).statusCode).toBe(409);
    await app.close();
  });

  it('moves a story to in-progress when the chief of staff picks up its triage job', async () => {
    settings.current = { ...config, progress_column: 'In Progress' };
    pages = [[item(issue(7))]];
    const app = buildApp(store, { limits: { current: limits }, intake: createIntake() });
    await app.inject({ method: 'POST', url: '/intake/pull' });
    requests = [];
    const { sessionId } = (
      await app.inject({ method: 'POST', url: '/agents/register', payload: { id: 'cos', role: 'chief-of-staff', configHash: 'h' } })
    ).json<{ sessionId: string }>();
    const claimed = (
      await app.inject({ method: 'POST', url: '/agents/cos/claim', payload: { sessionId } })
    ).json<{ job: { type: string } | null }>();
    expect(claimed.job?.type).toBe('triage');
    // markStarted is fire-and-forget: the claim response does not wait on GitHub.
    await vi.waitFor(() => {
      expect(requests.some(({ query }) => query.includes('updateProjectV2ItemFieldValue'))).toBe(true);
    });
    // A claim that yields no triage job does not touch the board.
    const dev = (
      await app.inject({ method: 'POST', url: '/agents/register', payload: { id: 'dev', role: 'developer', configHash: 'h' } })
    ).json<{ sessionId: string }>();
    await app.inject({ method: 'POST', url: '/agents/dev/claim', payload: { sessionId: dev.sessionId } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(requests.filter(({ query }) => query.includes('updateProjectV2ItemFieldValue'))).toHaveLength(1);
    await app.close();
  });
});

describe('the intake file', () => {
  it('reads the example the factory ships', () => {
    const example = resolve(import.meta.dirname, '../../../config/intake/github.example.yaml');
    expect(new IntakeWatcher(example).current).toMatchObject({ ready_column: 'Ready', column_field: 'Status', poll_seconds: 60 });
  });

  it.each([
    'project: https://github.com/chef/tasks\nready_column: Ready\nlabels: [a]\nrepositories: [chef/tasks]',
    'project: https://github.com/users/chef/projects/3\nready_column: Ready\nlabels: []\nrepositories: [chef/tasks]',
    'project: https://github.com/users/chef/projects/3\nready_column: Ready\nlabels: [a]\nrepositories: []',
  ])('refuses unusable settings', (text) => {
    const path = join(directory, 'github.yaml');
    writeFileSync(path, text);
    expect(() => new IntakeWatcher(path)).toThrow('is unusable');
  });
});
