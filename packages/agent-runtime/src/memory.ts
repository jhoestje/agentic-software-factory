import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** One standing answer or preference a human wrote down. */
export interface MemoryNote {
  /** `<folder>/<file>`, so a decision can say which note it followed. */
  readonly file: string;
  readonly text: string;
}

/** About 3,000 tokens: more would push the story or the repository out of a small local model's view. */
const LIMIT = 12_000;

/**
 * Reads the human's notes: `dir/all/*.md` for every story, then
 * `dir/<owner>--<name>/*.md` for the story's repository. Agents only read them.
 * Call it per job, so an edited note counts from the next story on.
 */
export function loadMemory(dir: string, repository: string | null | undefined): MemoryNote[] {
  // The pattern keeps the name a single folder inside `dir`.
  const project = repository && /^[\w.-]+\/[\w.-]+$/.test(repository) ? [repository.replace('/', '--')] : [];
  const notes = ['all', ...project].flatMap((folder) => {
    const path = join(dir, folder);
    if (!existsSync(path)) return [];
    return readdirSync(path)
      .filter((file) => file.endsWith('.md'))
      .sort()
      .map((file) => ({ file: `${folder}/${file}`, text: readFileSync(join(path, file), 'utf8').trim() }))
      .filter(({ text }) => text !== '');
  });
  const size = notes.reduce((total, { text }) => total + text.length, 0);
  // Dropping notes silently would bring back the questions they answer. The error may reach a public issue: no paths.
  if (size > LIMIT)
    throw new Error(`The memory notes for ${repository ?? 'every story'} hold ${String(size)} characters; keep them under ${String(LIMIT)}`);
  return notes;
}

/**
 * Keeps the note an agent names only when it was really given that note, so the
 * source shown on a pull request can be trusted. A bare file name is completed.
 */
export function confirmNotes<T extends { note?: string }>(items: readonly T[], notes: readonly MemoryNote[]): T[] {
  return items.map(({ note, ...item }) => {
    const known = note && notes.find(({ file }) => file === note || file.endsWith(`/${note}`));
    return { ...item, ...(known && { note: known.file }) } as T;
  });
}

/** Sent once when an agent wants to ask the human although there are notes: small models ask before they look. */
export const checkMemory = (howToDecide: string): string =>
  'Before you ask the human, read the project memory again. If a note answers your question, or lets you decide ' +
  `something like it yourself, decide it: ${howToDecide} If no note covers it, send the same question again.`;

/** The notes as a section of a system prompt, or nothing when there are none. */
export function memorySection(notes: readonly MemoryNote[]): string {
  if (notes.length === 0) return '';
  return [
    '\n\n---\n\n# Project memory',
    'The human wrote these notes so they do not have to answer the same thing twice. Follow them.',
    ...notes.map(({ file, text }) => `## Note ${file}\n\n${text}`),
  ].join('\n\n');
}
