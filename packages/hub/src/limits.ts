import { z } from 'zod';
import { ConfigWatcher, loadConfig } from './config-file.js';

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
  /**
   * Times a job that reports a failure is run again before the human is asked. Optional: runs that
   * started before this limit existed, and files without it, ask at the first failure.
   */
  job_retries: z.number().int().min(0).optional(),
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
  return loadConfig('Limits', path, limitsSchema);
}

/** Holds the limits in force, read again from the file on every access. */
export class LimitsWatcher extends ConfigWatcher<Limits> {
  constructor(path: string, warn?: (message: string) => void) {
    super('limits', () => loadLimits(path), warn);
  }
}
