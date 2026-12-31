import { randomUUID } from 'node:crypto';
import type { StoryDetail, StoryEvent, StorySource, StorySubmitRequest, StoryView } from '@factory/shared';
import type Database from 'better-sqlite3';
import { apply, type EventPayload, eventPayloads, type EventType, initialState, type StoryState, storyState } from './workflow.js';

interface StoryRow {
  id: string;
  title: string;
  description: string;
  acceptance_criteria: string;
  created_at: number;
  state: string;
}

interface RunRow {
  id: number;
  story_id: string;
  state: string;
}

interface StoryEventRow {
  sequence: number;
  type: string;
  actor: string;
  payload: string;
  created_at: number;
}

export interface StoryRun {
  readonly id: number;
  readonly storyId: string;
  readonly state: StoryState;
}

const selectStories = `SELECT stories.*, story_runs.state FROM stories JOIN story_runs ON story_runs.story_id = stories.id
  AND story_runs.number = (SELECT max(number) FROM story_runs WHERE story_id = stories.id)`;

/** Stories, runs and events in the database. The caller owns the transaction. */
export class StoryLog {
  readonly #db: Database.Database;

  constructor(db: Database.Database) {
    this.#db = db;
  }

  /** Saves a story with its first run, and returns the run. */
  create({ title, description, criteria = [] }: StorySubmitRequest, now: number, source?: StorySource): StoryRun {
    const storyId = randomUUID();
    this.#db
      .prepare('INSERT INTO stories (id, title, description, acceptance_criteria, created_at, source_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(storyId, title, description, JSON.stringify(criteria), now, source?.id ?? null);
    const { lastInsertRowid } = this.#db
      .prepare('INSERT INTO story_runs (story_id, number, state, started_at, updated_at) VALUES (?, 1, ?, ?, ?)')
      .run(storyId, JSON.stringify(initialState), now, now);
    return this.run(Number(lastInsertRowid));
  }

  hasSource(id: string): boolean {
    return this.#db.prepare('SELECT 1 FROM stories WHERE source_id = ?').get(id) !== undefined;
  }

  /** Whether any other story in the repository has this branch. GitHub ignores case in repository names. */
  branchTaken(storyId: string, repository: string | null, branch: string): boolean {
    return this.#db
      .prepare(
        `SELECT 1 FROM story_runs WHERE story_id <> ? AND json_extract(state, '$.branch') = ?
         AND lower(json_extract(state, '$.source.repository')) IS lower(?)`,
      )
      .get(storyId, branch, repository) !== undefined;
  }

  run(id: number): StoryRun {
    return this.#toRun(this.#db.prepare<[number], RunRow>('SELECT * FROM story_runs WHERE id = ?').get(id));
  }

  latestRun(storyId: string): StoryRun | undefined {
    const row = this.#db
      .prepare<[string], RunRow>('SELECT * FROM story_runs WHERE story_id = ? ORDER BY number DESC LIMIT 1')
      .get(storyId);
    return row && this.#toRun(row);
  }

  /** Adds an event and saves the state it produces. */
  append<T extends EventType>(
    { id, storyId, state }: StoryRun,
    type: T,
    actor: string,
    payload: EventPayload<T>,
    now: number,
  ): { event: StoryEvent; state: StoryState } {
    const row = this.#db
      .prepare<[string, string, number, string, string, string, number], StoryEventRow>(
        `INSERT INTO story_events (story_id, sequence, run_id, type, actor, payload, created_at)
         VALUES (?, (SELECT coalesce(max(sequence), 0) + 1 FROM story_events WHERE story_id = ?), ?, ?, ?, ?, ?)
         RETURNING *`,
      )
      .get(storyId, storyId, id, type, actor, JSON.stringify(eventPayloads[type].parse(payload)), now);
    if (!row) throw new Error('The event was not saved');
    const event = toStoryEvent(row);
    const after = apply(state, event);
    this.#db.prepare('UPDATE story_runs SET state = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(after), now, id);
    return { event, state: after };
  }

  list(): StoryView[] {
    return this.#db.prepare<[], StoryRow>(`${selectStories} ORDER BY created_at, stories.id`).all().map(toStoryView);
  }

  get(id: string): StoryDetail | undefined {
    const row = this.#db.prepare<[string], StoryRow>(`${selectStories} WHERE stories.id = ?`).get(id);
    if (!row) return undefined;
    const events = this.#db
      .prepare<[string], StoryEventRow>('SELECT * FROM story_events WHERE story_id = ? ORDER BY sequence')
      .all(id)
      .map(toStoryEvent);
    return { story: toStoryView(row), question: parseState(row.state).question, events };
  }

  #toRun(row: RunRow | undefined): StoryRun {
    if (!row) throw new Error('The story run does not exist');
    return { id: row.id, storyId: row.story_id, state: parseState(row.state) };
  }
}

function parseState(text: string): StoryState {
  return storyState.parse(JSON.parse(text));
}

function toStoryView(row: StoryRow): StoryView {
  const { stage, question, source } = parseState(row.state);
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    criteria: JSON.parse(row.acceptance_criteria) as StoryView['criteria'],
    stage,
    needsHuman: question !== null,
    source,
    createdAt: row.created_at,
  };
}

function toStoryEvent(row: StoryEventRow): StoryEvent {
  return {
    sequence: row.sequence,
    type: row.type,
    actor: row.actor,
    payload: JSON.parse(row.payload) as StoryEvent['payload'],
    createdAt: row.created_at,
  };
}
