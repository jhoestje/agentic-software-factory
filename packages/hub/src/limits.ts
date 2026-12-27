import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { parse } from 'yaml';

/**
 * How often work may be sent back before the Hub asks the human. A limit
 * counts send-backs; the next one is put to the human. Answering a limit
 * question resets that counter. The limits in force are copied into a run when
 * it starts, so later edits affect only new stories.
 */
export const limitsSchema = z.strictObject({
  /** Plan reviews that may answer `rework` before the human is asked. */
  plan_reworks: z.number().int().min(0),
  /** Verifications that may answer `reject` before the human is asked. */
  verifier_rejections: z.number().int().min(0),
  /** Claims a job may lose before it is dead: crash_retries + 1 claims in all. */
  crash_retries: z.number().int().min(0),
  /** Developer attempts inside one development job; the runtime enforces it later. */
  developer_attempts: z.number().int().min(1),
  /** Plan reworks allowed when two architects review; unused until then. */
  plan_reworks_with_two_architects: z.number().int().min(0),
});
export type Limits = z.infer<typeof limitsSchema>;

/** Supplies the limits in force. `LimitsWatcher` reads them from a file; a plain object can stand in for tests. */
export interface LimitsSource {
  readonly current: Limits;
}

/** Reads and checks a limits file. Throws, saying why, when it is missing or unusable. */
export function loadLimits(path: string): Limits {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`Limits file ${path} cannot be read: ${messageOf(error)}`, { cause: error });
  }
  let document: unknown;
  try {
    document = parse(text);
  } catch (error) {
    throw new Error(`Limits file ${path} is not valid YAML: ${messageOf(error)}`, { cause: error });
  }
  const result = limitsSchema.safeParse(document);
  if (!result.success) throw new Error(`Limits file ${path} is unusable: ${z.prettifyError(result.error)}`);
  return result.data;
}

/** Holds the limits in force. The file is read again on every access; when it becomes unusable, the last valid copy stays and a warning is logged. */
export class LimitsWatcher {
  #path: string;
  #current: Limits;
  #warn: (message: string) => void;

  constructor(path: string, warn: (message: string) => void = console.warn) {
    this.#path = path;
    this.#warn = warn;
    this.#current = loadLimits(path);
  }

  get current(): Limits {
    try {
      this.#current = loadLimits(this.#path);
    } catch (error) {
      this.#warn(`Keeping the previous limits: ${messageOf(error)}`);
    }
    return this.#current;
  }
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)) || 'Unknown error';
}