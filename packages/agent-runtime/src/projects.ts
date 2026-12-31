import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

const appPath = z.string().regex(/^\/(?!\/)[^\s\\#]*$/);
const depApp = z.strictObject({
  start: z.string().min(1),
  path: appPath,
  /** A fixed port to listen on; omit it for a free one, which is safe when several verifications run at once. */
  port: z.number().int().min(1).max(65_535).optional(),
  timeoutMs: z.number().int().min(100).max(10 * 60_000).default(120_000),
});
const app = depApp.extend({
  /**
   * Apps this check needs first (the backend before the frontend). Each one is
   * launched and probed to 2xx in order, then the checked app starts; the
   * checked app sees their origins as `ALSO_1_ORIGIN`, `ALSO_2_ORIGIN`, …
   */
  also: z.array(depApp).max(3).default([]),
});
export type VerificationApp = z.infer<typeof app>;

const target = {
  role: z.enum([
    'alert', 'banner', 'button', 'checkbox', 'combobox', 'dialog', 'heading', 'img', 'link', 'listitem',
    'main', 'menuitem', 'navigation', 'option', 'radio', 'region', 'status', 'switch', 'tab', 'textbox',
  ]),
  name: z.string().min(1),
};
export const uiStep = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('visible'), ...target }),
  z.strictObject({ action: z.literal('click'), ...target }),
  z.strictObject({ action: z.literal('fill'), ...target, value: z.string() }),
  z.strictObject({ action: z.literal('path'), path: appPath }),
  z.strictObject({ action: z.literal('text'), text: z.string().min(1) }),
  z.strictObject({ action: z.literal('style'), text: z.string().min(1), property: z.string().min(1), value: z.string().min(1) }),
]);
export type UIStep = z.infer<typeof uiStep>;

const asserts = new Set(['visible', 'path', 'text', 'style']);
export const uiScenario = z.strictObject({
  name: z.string().min(1),
  path: appPath,
  steps: z.array(uiStep).min(1).max(15).refine(
    (steps) => steps.some(({ action }) => asserts.has(action)),
    'A UI scenario must assert visibility, text, style or a URL path',
  ),
});
export type UIScenario = z.infer<typeof uiScenario>;

/** What the factory knows about a target repository (agent-harness layout: per-project file, agent cannot edit it). */
export const projectConfig = z.strictObject({
  /** Must pass before a development job may finish (Q23). */
  verify: z.string().min(1),
  /** The commands a development job may run. */
  commands: z.array(z.string().min(1)).min(1),
  verification: z.strictObject({
    setup: z.array(z.string().min(1)).default([]),
    smoke: app.optional(),
    ui: app.extend({
      channel: z.enum(['chrome', 'msedge']).optional(),
      scenarios: z.array(uiScenario).max(10).default([]),
      /**
       * Let the verifier model write story-specific browser checks from the
       * acceptance criteria, plan and diff, then run them like `scenarios`.
       * The checks are validated against the step schema and run in the same
       * sandboxed browser; they are never code, only data.
       */
      generate: z.boolean().default(false),
    }).refine(
      (ui) => ui.generate || ui.scenarios.length > 0,
      'UI verification needs scenarios or generated checks',
    ).optional(),
  }).optional(),
  /** Paths the developer may not change. */
  protected: z.array(z.string()).default([]),
  /**
   * Path globs the developer may write (the progressive-disclosure boundary).
   * Empty means anywhere except `protected`. `protected` still wins when a
   * path matches both.
   */
  scope: z.array(z.string()).default([]),
  /**
   * A file the job changed may not grow past this many lines at finish — the
   * god-file guard. Refuses the finish so the model splits the file first.
   * Lockfiles and known binary formats are never counted.
   */
  maxFileLines: z.number().int().min(50).max(50_000).optional(),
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

/** Matches a config glob: `*` within a path segment, `**` across segments. `flags` are the regular expression's, e.g. `i`. */
export function globToRegExp(glob: string, flags?: string): RegExp {
  const source = glob
    .split('**')
    .map((part) => part.replace(escape, '\\$&').replace(/\*/g, '[^/]*'))
    .join('.*');
  return new RegExp(`^${source}$`, flags);
}
