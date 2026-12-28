import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';

/** Reads and checks a YAML settings file. Throws, saying why, when it is missing or unusable. */
export function loadConfig<T>(label: string, path: string, schema: z.ZodType<T>): T {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`${label} file ${path} cannot be read: ${messageOf(error)}`, { cause: error });
  }
  let document: unknown;
  try {
    document = parse(text);
  } catch (error) {
    throw new Error(`${label} file ${path} is not valid YAML: ${messageOf(error)}`, { cause: error });
  }
  const result = schema.safeParse(document);
  if (!result.success) throw new Error(`${label} file ${path} is unusable: ${z.prettifyError(result.error)}`);
  return result.data;
}

/** Holds the settings in force. The file is read again on every access; when it becomes unusable, the last valid copy stays and a warning is logged. */
export class ConfigWatcher<T> {
  readonly #load: () => T;
  readonly #label: string;
  readonly #warn: (message: string) => void;
  #current: T;

  constructor(label: string, load: () => T, warn: (message: string) => void = console.warn) {
    this.#label = label;
    this.#load = load;
    this.#warn = warn;
    this.#current = load();
  }

  get current(): T {
    try {
      this.#current = this.#load();
    } catch (error) {
      this.#warn(`Keeping the previous ${this.#label}: ${messageOf(error)}`);
    }
    return this.#current;
  }
}

export function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)) || 'Unknown error';
}
