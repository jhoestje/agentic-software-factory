import type { IntakePull, IntakeStatus, StorySource, StoryView } from '@factory/shared';
import { hostname } from 'node:os';
import { z } from 'zod';
import { syncQuestions, type CommentChannel } from './comments.js';
import { ConfigWatcher, loadConfig, messageOf } from './config-file.js';
import type { LimitsSource } from './limits.js';
import type { HubStore } from './store.js';

/** Which Azure DevOps work items become stories. */
export const adoIntakeSchema = z.strictObject({
  /** The organization, from `https://dev.azure.com/<organization>`. */
  organization: z.string().min(1),
  /** The project the work items live in. */
  project: z.string().min(1),
  /**
   * The WIQL query picking ready items — keep it a flat query, e.g.
   * `SELECT [System.Id] FROM WorkItems WHERE [System.Tags] CONTAINS 'factory' AND [System.State] = 'Ready'`
   */
  wiql: z.string().min(1),
  /** The repository whose code items touch, as `owner/name`; gives roles a code snapshot. */
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'use owner/name').optional(),
  /** The state a picked-up story's work item moves to, e.g. `Active`. Unset: work items are read-only. */
  progress_state: z.string().min(1).optional(),
  /** Names this hub in the question/answer comment tags (`#sf-ask-<seq>-<hub>`). Defaults to the hostname. */
  hub_id: z.string().min(1).optional(),
  poll_seconds: z.number().int().min(30).default(60),
});
export type AdoIntakeConfig = z.infer<typeof adoIntakeSchema>;

export class AdoIntakeWatcher extends ConfigWatcher<AdoIntakeConfig> {
  constructor(path: string, warn?: (message: string) => void) {
    super('Azure DevOps intake settings', () => loadConfig('Azure DevOps intake', path, adoIntakeSchema), warn);
  }
}

const wiqlResult = z.object({
  workItems: z.array(z.object({ id: z.number() })).optional(),
  workItemRelations: z.array(z.object({ target: z.object({ id: z.number() }).nullable() }).nullable()).optional(),
});
const workItemsResult = z.object({
  value: z.array(
    z.object({
      id: z.number(),
      fields: z.object({
        'System.Title': z.string().optional(),
        'System.Description': z.string().optional(),
        'System.State': z.string().optional(),
      }),
    }),
  ),
});
const commentCreated = z.object({ id: z.number() });
const commentsResult = z.object({
  comments: z.array(z.object({
    id: z.number(),
    text: z.string().nullable(),
    createdBy: z.object({ id: z.string(), displayName: z.string() }).nullish(),
  })),
});

export interface AdoIntakeOptions {
  readonly store: HubStore;
  readonly limits: LimitsSource;
  readonly config: { readonly current: AdoIntakeConfig };
  /** A personal access token with Work Items read + read & write scopes. */
  readonly token: string;
  readonly baseUrl?: string;
  readonly log?: (message: string) => void;
}

/**
 * Pulls work items a WIQL query returns and submits each once as a story.
 * Its only write is work item comments: the `sf-ask/sf-reply/sf-got` protocol.
 */
export class AdoIntake {
  readonly #options: AdoIntakeOptions;
  readonly #log: (message: string) => void;
  readonly #comments: CommentChannel;
  #lastPull: IntakePull | null = null;
  #pulling: Promise<IntakePull> | undefined;
  #timer: NodeJS.Timeout | undefined;
  readonly #ended = new AbortController();

  constructor(options: AdoIntakeOptions) {
    this.#options = options;
    this.#log = options.log ?? console.log;
    this.#comments = {
      sourceType: 'azure-workitem',
      refused: new Set(),
      post: async (source, body) => {
        const workItem = adoSource(source);
        const { id } = await this.#rest(
          'POST',
          `${encodeURIComponent(workItem.project)}/_apis/wit/workItems/${String(workItem.workItem)}/comments?api-version=7.1-preview.4`,
          { text: body },
          commentCreated,
        );
        return `${source.url}#comment-${String(id)}`;
      },
      list: async (source) => {
        const workItem = adoSource(source);
        const { comments } = await this.#rest(
          'GET',
          `${encodeURIComponent(workItem.project)}/_apis/wit/workItems/${String(workItem.workItem)}/comments?api-version=7.1-preview.4`,
          undefined,
          commentsResult,
        );
        return comments.map(({ id, text, createdBy }) => ({
          body: text ? stripHtml(text) : null,
          url: `${source.url}#comment-${String(id)}`,
          // Only people with access to the project can comment on a work item.
          trusted: true,
          author: createdBy ? { id: createdBy.id, name: createdBy.displayName } : null,
        }));
      },
    };
  }

  /** This hub's name in comment tags: `hub_id` from the intake file, else the hostname. */
  get id(): string {
    const raw = this.#options.config.current.hub_id ?? hostname();
    return raw.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-').replaceAll(/^-+|-+$/g, '') || 'hub';
  }

  get status(): IntakeStatus {
    return { configured: true, lastPull: this.#lastPull };
  }

  async start(): Promise<void> {
    await this.pull();
    if (this.#ended.signal.aborted) return;
    this.#timer = setTimeout(() => void this.start(), this.#options.config.current.poll_seconds * 1_000);
  }

  async stop(): Promise<void> {
    this.#ended.abort();
    clearTimeout(this.#timer);
    await this.#pulling;
  }

  /** Moves the story's work item to the in-progress state, if one is configured. */
  async markStarted(story: StoryView): Promise<void> {
    const source = story.source;
    if (source?.type !== 'azure-workitem') return;
    const settings = this.#options.config.current;
    if (!settings.progress_state) return;
    await this.#rest(
      'PATCH',
      `${encodeURIComponent(source.project)}/_apis/wit/workItems/${String(source.workItem)}?api-version=7.1`,
      [{ op: 'add', path: '/fields/System.State', value: settings.progress_state }],
      undefined,
      'application/json-patch+json',
    );
    this.#log(`Moved ${source.url} to ${settings.progress_state} for story ${story.id}`);
  }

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
      for (const item of await this.#readWorkItems(settings)) {
        const { organization, project } = settings;
        const url = `https://dev.azure.com/${organization}/${encodeURIComponent(project)}/_workitems/edit/${String(item.id)}`;
        const source: StorySource = {
          type: 'azure-workitem',
          id: `ado:workitem:${organization}/${project}/${String(item.id)}`,
          url,
          organization,
          project,
          workItem: item.id,
          repository: settings.repository ?? null,
        };
        const description = (item.fields['System.Description'] ? stripHtml(item.fields['System.Description']).trim() : '') || (item.fields['System.Title'] ?? '');
        const story = store.importStory({ title: item.fields['System.Title'] ?? `Work item ${String(item.id)}`, description }, source, limits.current);
        if (!story) continue;
        result.imported.push(story.id);
        this.#log(`Pulled story ${story.id} from ${url}`);
      }
    } catch (error) {
      result.error = messageOf(error);
      if (result.error !== this.#lastPull?.error) this.#log(`Azure DevOps intake failed: ${result.error}`);
    }
    await syncQuestions(store, this.#comments, this.id, this.#log);
    this.#lastPull = result;
    return result;
  }

  /** Runs the WIQL query, then fetches every id it names in batches of 200. */
  async #readWorkItems({ project, wiql }: AdoIntakeConfig): Promise<z.infer<typeof workItemsResult>['value']> {
    const encoded = encodeURIComponent(project);
    const found = await this.#rest('POST', `${encoded}/_apis/wit/wiql?api-version=7.1`, { query: wiql }, wiqlResult);
    const ids = new Set<number>([
      ...(found.workItems ?? []).map(({ id }) => id),
      ...(found.workItemRelations ?? []).map((relation) => relation?.target?.id ?? 0),
    ]);
    ids.delete(0);
    if (ids.size === 0) return [];
    const all = [...ids];
    const items: z.infer<typeof workItemsResult>['value'] = [];
    for (let at = 0; at < all.length; at += 200) {
      const batch = all.slice(at, at + 200).join(',');
      const page = await this.#rest(
        'GET',
        `${encoded}/_apis/wit/workitems?ids=${batch}&fields=System.Title,System.Description,System.State&api-version=7.1`,
        undefined,
        workItemsResult,
      );
      items.push(...page.value);
    }
    return items;
  }

  async #rest<T>(method: string, path: string, body?: object, schema?: z.ZodType<T>, contentType = 'application/json'): Promise<T> {
    const { baseUrl = 'https://dev.azure.com', token, config } = this.#options;
    const response = await fetch(`${baseUrl}/${encodeURIComponent(config.current.organization)}/${path}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`:${token}`).toString('base64')}`,
        'content-type': contentType,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.any([AbortSignal.timeout(30_000), this.#ended.signal]),
    });
    if (response.status === 401 || response.status === 203) throw new Error('Azure DevOps refused the token; the PAT may be wrong or expired');
    if (!response.ok) throw new Error(`Azure DevOps answered with status ${String(response.status)}`);
    const json: unknown = await response.json();
    return schema ? schema.parse(json) : (json as T);
  }
}

/** Narrows a story source to the Azure DevOps variant this channel serves. */
function adoSource(source: StorySource): Extract<StorySource, { type: 'azure-workitem' }> {
  if (source.type !== 'azure-workitem') throw new Error(`The channel cannot comment on a ${source.type}`);
  return source;
}

function stripHtml(text: string): string {
  return text.replaceAll(/<br\s*\/?>|<\/(?:div|p|li)>/gi, '\n').replaceAll(/<[^>]+>/g, '');
}
