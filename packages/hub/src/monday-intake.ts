import type { IntakePull, IntakeStatus, StorySource, StoryView } from '@factory/shared';
import { hostname } from 'node:os';
import { z } from 'zod';
import { syncQuestions, type CommentChannel } from './comments.js';
import { ConfigWatcher, loadConfig, messageOf } from './config-file.js';
import type { LimitsSource } from './limits.js';
import type { HubStore } from './store.js';

/** Which monday.com items become stories. */
export const mondayIntakeSchema = z.strictObject({
  /** The board's numeric id — it is in the board's address, `…/boards/1234567`. */
  board: z.number().int().positive(),
  /** The status column id that says an item is ready — hover a column header, e.g. `status` or `status_1`. */
  ready_column: z.string().min(1),
  /** The column's label text that means ready, e.g. `Ready for Dev`. Case does not matter. */
  ready_value: z.string().min(1),
  /** The label a picked-up story's item moves to on the same column, e.g. `In Progress`. Unset: the board is read-only. */
  progress_value: z.string().min(1).optional(),
  /** The repository whose code items touch, as `owner/name`; gives roles a code snapshot. */
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'use owner/name').optional(),
  /** Names this hub in the question/answer comment tags (`#sf-ask-<seq>-<hub>`). Defaults to the hostname. */
  hub_id: z.string().min(1).optional(),
  poll_seconds: z.number().int().min(30).default(60),
});
export type MondayIntakeConfig = z.infer<typeof mondayIntakeSchema>;

export class MondayIntakeWatcher extends ConfigWatcher<MondayIntakeConfig> {
  constructor(path: string, warn?: (message: string) => void) {
    super('monday.com intake settings', () => loadConfig('monday.com intake', path, mondayIntakeSchema), warn);
  }
}

const boardsResponse = z.object({
  data: z
    .object({
      boards: z
        .array(
          z.object({
            items_page: z.object({
              cursor: z.string().nullable(),
              items: z.array(
                z.object({
                  id: z.string(),
                  name: z.string(),
                  url: z.string().nullable(),
                  column_values: z.array(z.object({ id: z.string(), text: z.string().nullable() })),
                }),
              ),
            }),
          }),
        )
        .nullish(),
    })
    .nullish(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

const updatesResponse = z.object({
  data: z.object({ items: z.array(z.object({ updates: z.array(z.object({
    id: z.string(), text_body: z.string().nullable(), body: z.string().nullable(),
    creator: z.object({ id: z.string(), name: z.string() }).nullish(),
  })) })).nullish() }).nullish(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

const createUpdateResponse = z.object({
  data: z.object({ create_update: z.object({ id: z.string() }).nullish() }).nullish(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

const changeColumnResponse = z.object({
  data: z.object({ change_column_value: z.object({ id: z.string() }).nullish() }).nullish(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

interface MondayItem {
  id: string;
  name: string;
  url: string | null;
  column_values: { id: string; text: string | null }[];
}

export interface MondayIntakeOptions {
  readonly store: HubStore;
  readonly limits: LimitsSource;
  readonly config: { readonly current: MondayIntakeConfig };
  /** A monday.com API token that can read the board and write item updates. */
  readonly token: string;
  readonly apiUrl?: string;
  readonly log?: (message: string) => void;
}

/**
 * Pulls ready items from a monday.com board and submits each once as a story.
 * Its only write is item updates: the `sf-ask/sf-reply/sf-got` protocol.
 */
export class MondayIntake {
  readonly #options: MondayIntakeOptions;
  readonly #log: (message: string) => void;
  readonly #comments: CommentChannel;
  #lastPull: IntakePull | null = null;
  #pulling: Promise<IntakePull> | undefined;
  #timer: NodeJS.Timeout | undefined;
  readonly #ended = new AbortController();

  constructor(options: MondayIntakeOptions) {
    this.#options = options;
    this.#log = options.log ?? console.log;
    this.#comments = {
      sourceType: 'monday-item',
      refused: new Set(),
      post: async (source, body) => {
        const item = mondaySource(source);
        const { errors } = await this.#request(
          'mutation ($item: ID!, $body: String!) { create_update(item_id: $item, body: $body) { id } }',
          { item: Number(item.item), body },
          createUpdateResponse,
        );
        if (errors?.length) throw new Error(`monday.com: ${errors.map(({ message }) => message).join('; ')}`);
        return item.url;
      },
      list: async (source) => {
        const item = mondaySource(source);
          const { data, errors } = await this.#request(
          'query ($item: ID!) { items(ids: [$item]) { updates { id text_body body creator { id name } } } }',
          { item: Number(item.item) },
          updatesResponse,
        );
        if (errors?.length) throw new Error(`monday.com: ${errors.map(({ message }) => message).join('; ')}`);
        return (data?.items?.[0]?.updates ?? []).map(({ id, text_body, body, creator }) => ({
          // body is HTML — text_body is preferred, tags are stripped otherwise
          body: text_body ?? body?.replaceAll(/<[^>]+>/g, '') ?? null,
          url: `${item.url}#update-${id}`,
          // Only people the board's owners let in can write an update.
          trusted: true,
          author: creator ?? null,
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

  pull(): Promise<IntakePull> {
    this.#pulling ??= this.#pull().finally(() => {
      this.#pulling = undefined;
    });
    return this.#pulling;
  }

  /** Moves the story's item to the in-progress value on its status column, if one is configured. */
  async markStarted(story: StoryView): Promise<void> {
    const source = story.source;
    if (source?.type !== 'monday-item') return;
    const settings = this.#options.config.current;
    if (!settings.progress_value) return;
    const { errors } = await this.#request(
      'mutation ($board: ID!, $item: ID!, $column: String!, $value: JSON!) { change_column_value(board_id: $board, item_id: $item, column_id: $column, value: $value) { id } }',
      {
        board: Number(source.board),
        item: Number(source.item),
        column: settings.ready_column,
        value: JSON.stringify({ label: settings.progress_value }),
      },
      changeColumnResponse,
    );
    if (errors?.length) throw new Error(`monday.com: ${errors.map(({ message }) => message).join('; ')}`);
    this.#log(`Moved ${source.url} to ${settings.progress_value} for story ${story.id}`);
  }

  async #pull(): Promise<IntakePull> {
    const { store, limits, config } = this.#options;
    const result = { at: Date.now(), imported: [] as string[], skipped: [] as IntakePull['skipped'], error: null as string | null };
    try {
      const settings = config.current;
      for (const item of await this.#readBoard(settings)) {
        const ready = item.column_values.some(
          ({ id, text }) => id === settings.ready_column && same(text ?? '', settings.ready_value),
        );
        if (!ready) continue;
        const url = item.url ?? `https://monday.com/boards/${String(settings.board)}/pulses/${item.id}`;
        const source: StorySource = {
          type: 'monday-item',
          id: `monday:item:${item.id}`,
          url,
          board: String(settings.board),
          item: item.id,
          repository: settings.repository ?? null,
        };
        const story = store.importStory({ title: item.name, description: item.name }, source, limits.current);
        if (!story) continue;
        result.imported.push(story.id);
        this.#log(`Pulled story ${story.id} from ${url}`);
      }
    } catch (error) {
      result.error = messageOf(error);
      if (result.error !== this.#lastPull?.error) this.#log(`monday.com intake failed: ${result.error}`);
    }
    await syncQuestions(store, this.#comments, this.id, this.#log);
    this.#lastPull = result;
    return result;
  }

  async #readBoard({ board }: MondayIntakeConfig): Promise<MondayItem[]> {
    const items: MondayItem[] = [];
    let cursor: string | null = null;
    do {
      const page: z.infer<typeof boardsResponse> = await this.#request(
        `query ($board: ID!, $cursor: String) {
          boards(ids: [$board]) {
            items_page(limit: 100, cursor: $cursor) {
              cursor
              items { id name url column_values { id text } }
            }
          }
        }`,
        { board, cursor },
        boardsResponse,
      );
      if (page.errors?.length) throw new Error(`monday.com: ${page.errors.map(({ message }) => message).join('; ')}`);
      const found = page.data?.boards?.[0]?.items_page;
      if (!found) throw new Error(`board ${String(board)} does not exist or the token cannot see it`);
      items.push(...found.items);
      cursor = found.cursor;
    } while (cursor !== null);
    return items;
  }

  async #request<S extends z.ZodType>(query: string, variables: object, schema: S): Promise<z.output<S>> {
    const { apiUrl = 'https://api.monday.com/v2', token } = this.#options;
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: { authorization: token, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.any([AbortSignal.timeout(30_000), this.#ended.signal]),
    });
    if (response.status === 401 || response.status === 403) throw new Error('monday.com refused the token; it may be wrong or expired');
    if (!response.ok) throw new Error(`monday.com answered with status ${String(response.status)}`);
    return schema.parse(await response.json());
  }
}

/** Narrows a story source to the monday.com variant this channel serves. */
function mondaySource(source: StorySource): Extract<StorySource, { type: 'monday-item' }> {
  if (source.type !== 'monday-item') throw new Error(`The channel cannot comment on a ${source.type}`);
  return source;
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
