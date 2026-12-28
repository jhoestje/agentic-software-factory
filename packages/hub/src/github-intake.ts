import type { IntakePull, IntakeStatus } from '@factory/shared';
import { hostname } from 'node:os';
import { z } from 'zod';
import { ConfigWatcher, loadConfig, messageOf } from './config-file.js';
import type { LimitsSource } from './limits.js';
import { StoreError, type HubStore } from './store.js';

const projectUrl = /^https:\/\/github\.com\/(users|orgs)\/([\w-]+)\/projects\/(\d+)(?:[/?#].*)?$/;

/** Which items of a GitHub project become stories. */
export const intakeSchema = z.strictObject({
  /** The project's address in the browser. */
  project: z.string().regex(projectUrl, 'use https://github.com/users/<name>/projects/<number> or .../orgs/...'),
  /** The board column that means a story is ready, and the field that holds the columns. */
  ready_column: z.string().min(1),
  column_field: z.string().min(1).default('Status'),
  /** An issue must carry all of these. */
  labels: z.array(z.string().min(1)).min(1),
  /** The repositories the factory may work on. Issues from any other repository are skipped. */
  repositories: z.array(z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'use owner/name')).min(1),
  /**
   * Names this hub in the question/answer comment tags (`#sf-ask-<seq>-<hub>`), so several
   * hubs on the same repository can be told apart. Defaults to the machine's hostname.
   * Changing it strands open questions — earlier comments keep their old tag.
   */
  hub_id: z.string().min(1).optional(),
  poll_seconds: z.number().int().min(30).default(60),
});
export type IntakeConfig = z.infer<typeof intakeSchema>;

export class IntakeWatcher extends ConfigWatcher<IntakeConfig> {
  constructor(path: string, warn?: (message: string) => void) {
    super('GitHub intake settings', () => loadConfig('GitHub intake', path, intakeSchema), warn);
  }
}

/** Reads one page of a project. `OWNER` is `user` or `organization`. */
export const projectQuery = `query ($login: String!, $number: Int!, $field: String!, $after: String) {
  owner: OWNER(login: $login) {
    projectV2(number: $number) {
      items(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          type
          isArchived
          column: fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name } }
          content {
            ... on DraftIssue { title }
            ... on PullRequest { title url }
            ... on Issue {
              id
              number
              title
              body
              url
              state
              repository { nameWithOwner }
              labels(first: 100) { nodes { name } }
            }
          }
        }
      }
    }
  }
}`;

const issue = z.object({
  id: z.string(),
  number: z.number(),
  title: z.string(),
  body: z.string(),
  url: z.url(),
  state: z.string(),
  repository: z.object({ nameWithOwner: z.string() }),
  labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }).nullable(),
});
const otherContent = z.object({ title: z.string().optional(), url: z.string().optional() });
const item = z.object({
  type: z.string(),
  isArchived: z.boolean(),
  column: z.object({ name: z.string().nullish() }).nullable(),
  content: z.union([issue, otherContent]).nullable(),
});
type Issue = z.infer<typeof issue>;
type Item = z.infer<typeof item>;

const page = z.object({
  data: z
    .object({
      owner: z
        .object({
          projectV2: z
            .object({
              items: z.object({
                pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
                nodes: z.array(item.nullable()),
              }),
            })
            .nullable(),
        })
        .nullable(),
    })
    .nullish(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

export interface IntakeOptions {
  readonly store: HubStore;
  readonly limits: LimitsSource;
  readonly config: { readonly current: IntakeConfig };
  /** A token that can read the project and its issues, and post issue comments. */
  readonly token: string;
  readonly apiUrl?: string;
  /** The REST base; defaults to `https://api.github.com`. Comments are the only write. */
  readonly restUrl?: string;
  readonly log?: (message: string) => void;
}

interface Comment {
  body: string | null;
  html_url: string;
}

/** Tags carry the hub id — `#sf-ask-11-john-pc` — so answers never reach the wrong hub. */
const questionTag = (sequence: number, hub: string) => `#sf-ask-${String(sequence)}-${hub}`;
const answerTag = (sequence: number, hub: string) => `#sf-reply-${String(sequence)}-${hub}`;
// Questions posted before the tags got words asked for `#sf-a<seq>-<hub>` replies — keep matching them.
const legacyAnswerTag = (sequence: number, hub: string) => `#sf-a${String(sequence)}-${hub}`;
const pickedTag = (sequence: number, hub: string) => `#sf-got-${String(sequence)}-${hub}`;

/**
 * Pulls ready issues from a GitHub project and submits each one once as a story.
 * The only write to GitHub is issue comments: a story's open question is posted
 * once, and replies tagged `#sf-reply-<sequence>` answer it.
 */
export class GitHubIntake {
  readonly #options: IntakeOptions;
  readonly #log: (message: string) => void;
  #lastPull: IntakePull | null = null;
  #pulling: Promise<IntakePull> | undefined;
  #timer: NodeJS.Timeout | undefined;
  readonly #ended = new AbortController();

  constructor(options: IntakeOptions) {
    this.#options = options;
    this.#log = options.log ?? console.log;
  }

  /** This hub's name in comment tags: `hub_id` from the intake file, else the hostname. */
  get id(): string {
    const raw = this.#options.config.current.hub_id ?? hostname();
    return raw.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-').replaceAll(/^-+|-+$/g, '') || 'hub';
  }

  get status(): IntakeStatus {
    return { configured: true, lastPull: this.#lastPull };
  }

  /** Pulls now and then again after every interval, until stopped. */
  async start(): Promise<void> {
    await this.pull();
    if (this.#ended.signal.aborted) return;
    this.#timer = setTimeout(() => void this.start(), this.#options.config.current.poll_seconds * 1_000);
  }

  /** Stops the schedule and any pull in progress, so the store can be closed. */
  async stop(): Promise<void> {
    this.#ended.abort();
    clearTimeout(this.#timer);
    await this.#pulling;
  }

  /** Looks at the project once. Joins a pull that is already in progress. Reports trouble in the result. */
  pull(): Promise<IntakePull> {
    this.#pulling ??= this.#pull().finally(() => {
      this.#pulling = undefined;
    });
    return this.#pulling;
  }

  async #pull(): Promise<IntakePull> {
    const { store, limits, config } = this.#options;
    const result = { at: Date.now(), imported: [] as string[], skipped: [] as IntakePull['skipped'], error: null as string | null };
    try {
      const settings = config.current;
      for (const candidate of await this.#readProject(settings)) {
        if (candidate.isArchived || !same(candidate.column?.name ?? '', settings.ready_column)) continue;
        const checked = readyIssue(candidate, settings);
        if (typeof checked === 'string') {
          const { title = 'Hidden item', url = null } = candidate.content ?? {};
          result.skipped.push({ title, url, reason: checked });
          continue;
        }
        const { id, number, title, body, url, repository } = checked;
        const source = { type: 'github-issue' as const, id, url, number, repository: repository.nameWithOwner };
        const story = store.importStory({ title, description: body }, source, limits.current);
        if (!story) continue;
        result.imported.push(story.id);
        this.#log(`Pulled story ${story.id} from ${url}`);
      }
    } catch (error) {
      result.error = messageOf(error);
      if (result.error !== this.#lastPull?.error) this.#log(`GitHub intake failed: ${result.error}`);
    }
    await this.#syncQuestions();
    this.#lastPull = result;
    return result;
  }

  /** Posts each GitHub story's open question once, then feeds tagged reply comments back as answers. */
  async #syncQuestions(): Promise<void> {
    const { store } = this.#options;
    for (const { storyId, question, repository, number } of store.askingStories()) {
      try {
        const tags = [answerTag(question.sequence, this.id), legacyAnswerTag(question.sequence, this.id)];
        const path = `/repos/${repository}/issues/${String(number)}/comments`;
        const posted = store
          .getStory(storyId)
          .events.some(
            ({ type, payload }) =>
              type === 'QuestionPosted' && (payload as { question?: number }).question === question.sequence,
          );
        if (!posted) {
          const { html_url: url } = await this.#rest<Comment>('POST', path, {
            body: [
              `**${questionTag(question.sequence, this.id)}** — the software factory hub \`${this.id}\` needs your input at the ${question.stage} stage:`,
              '',
              question.text,
              '',
              `Reply to this issue with a comment starting \`${tags[0]}\` followed by your answer — it may span several lines.`,
            ].join('\n'),
          });
          store.recordQuestionPosted(storyId, question.sequence, url);
          this.#log(`Posted the question of story ${storyId} on ${repository}#${String(number)}: ${url}`);
        }
        for (const reply of await this.#rest<Comment[]>('GET', `${path}?per_page=100`)) {
          const body = reply.body?.trimStart();
          // The comment must start with the tag — the question comment mentions it mid-text.
          const tag = tags.find((candidate) => body?.startsWith(candidate));
          if (!body || !tag) continue;
          const answer = body.slice(tag.length).trim();
          if (!answer) continue;
          try {
            store.answerStory(storyId, { sequence: question.sequence, answer });
            this.#log(`Answered the question of story ${storyId} from ${reply.html_url}: ${answer.slice(0, 60)}`);
            await this.#rest<Comment>('POST', path, {
              body: `**${pickedTag(question.sequence, this.id)}** — the software factory hub \`${this.id}\` picked up your answer for processing.`,
            });
          } catch (error) {
            if (!(error instanceof StoreError && error.statusCode === 409)) throw error;
          }
          break;
        }
      } catch (error) {
        this.#log(`Could not sync the question of story ${storyId}: ${messageOf(error)}`);
      }
    }
  }

  async #rest<T>(method: string, path: string, body?: object): Promise<T> {
    const { restUrl = 'https://api.github.com', token } = this.#options;
    const response = await fetch(restUrl + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': 'software-factory-hub' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.any([AbortSignal.timeout(30_000), this.#ended.signal]),
    });
    if (response.status === 401) throw new Error('GitHub refused the token (401); it may be wrong or expired');
    if (!response.ok) throw new Error(`GitHub answered with status ${String(response.status)}`);
    return (await response.json()) as T;
  }

  async #readProject({ project, column_field }: IntakeConfig): Promise<Item[]> {
    const [, kind, login, number] = projectUrl.exec(project) ?? [];
    const query = projectQuery.replace('OWNER', kind === 'orgs' ? 'organization' : 'user');
    const items: Item[] = [];
    let after: string | null = null;
    do {
      const { data, errors } = await this.#request(query, { login, number: Number(number), field: column_field, after });
      if (errors?.length) throw new Error(`GitHub: ${errors.map(({ message }) => message).join('; ')}`);
      const found = data?.owner?.projectV2?.items;
      if (!found) throw new Error(`${project} does not exist or the token cannot see it`);
      items.push(...found.nodes.filter((node) => node !== null));
      after = found.pageInfo.hasNextPage ? found.pageInfo.endCursor : null;
    } while (after !== null);
    return items;
  }

  async #request(query: string, variables: object): Promise<z.infer<typeof page>> {
    const { apiUrl = 'https://api.github.com/graphql', token } = this.#options;
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': 'software-factory-hub' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.any([AbortSignal.timeout(30_000), this.#ended.signal]),
    });
    if (response.status === 401) throw new Error('GitHub refused the token (401); it may be wrong or expired');
    if (!response.ok) throw new Error(`GitHub answered with status ${String(response.status)}`);
    return page.parse(await response.json());
  }
}

/** Returns the issue when it may become a story, or else the reason it may not. */
function readyIssue({ type, content }: Item, { labels, repositories }: IntakeConfig): Issue | string {
  if (type === 'DRAFT_ISSUE') return 'a draft has no repository; convert it to an issue';
  if (type === 'REDACTED' || content === null) return 'the token cannot read this item';
  if (type !== 'ISSUE' || !('repository' in content)) return 'not an issue';
  const { nameWithOwner } = content.repository;
  if (content.state !== 'OPEN') return 'the issue is closed';
  if (!repositories.some((name) => same(name, nameWithOwner))) return `${nameWithOwner} is not in the list of repositories`;
  const missing = labels.filter((label) => !content.labels?.nodes.some(({ name }) => same(name, label)));
  return missing.length > 0 ? `missing label: ${missing.join(', ')}` : content;
}

/** GitHub ignores case in repository names and labels. */
function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
