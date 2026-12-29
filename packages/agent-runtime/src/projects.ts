import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

/** What the factory knows about a target repository (agent-harness layout: per-project file, agent cannot edit it). */
export const projectConfig = z.strictObject({
  /** Must pass before a development job may finish (Q23). */
  verify: z.string().min(1),
  /** The commands a development job may run. */
  commands: z.array(z.string().min(1)).min(1),
  verification: z.strictObject({
    setup: z.array(z.string().min(1)).default([]),
    smoke: z.strictObject({
      start: z.string().min(1),
      path: z.string().regex(/^\/(?!\/)[^\s\\#]*$/),
      timeoutMs: z.number().int().min(100).max(10 * 60_000).default(120_000),
    }).optional(),
  }).optional(),
  /** Paths the developer may not change. */
  protected: z.array(z.string()).default([]),
  /** Conventions the model should follow, shown in its prompt. */
  rules: z.array(z.string()).default([]),
  /**
   * How many tool calls one development job may make before the Hub gives up
   * on it. The loop ends early when the job finishes or asks, so this is a
   * thrash guard, not a budget to spend: a model that cannot reach a passing
   * verify in this many moves is stuck, not unlucky. Default 60.
   */
  turns: z.number().int().min(5).max(500).default(60),
});
export type ProjectConfig = z.infer<typeof projectConfig>;

/** Reads `dir/<owner>--<name>.yaml` for the story's repository. */
export function loadProject(dir: string, repository: string): ProjectConfig {
  const path = join(dir, `${repository.replace('/', '--')}.yaml`);
  const parsed = projectConfig.safeParse(parse(readFileSync(path, 'utf8')));
  if (!parsed.success) throw new Error(`Project file ${path} is unusable: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

const escape = /[.+^${}()|[\]\\]/g;

/** Matches a config glob: `*` within a path segment, `**` across segments. */
export function globToRegExp(glob: string): RegExp {
  const source = glob
    .split('**')
    .map((part) => part.replace(escape, '\\$&').replace(/\*/g, '[^/]*'))
    .join('.*');
  return new RegExp(`^${source}$`);
}
