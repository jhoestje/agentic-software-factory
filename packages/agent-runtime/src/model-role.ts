import { type ModelContext, stageResults, workStage } from '@factory/shared';
import { type ChatMessage, ModelError, type ModelProvider } from '@factory/model-provider';
import { z } from 'zod';
import type { RoleHandler } from './agent.js';
import type { Harness } from './harness.js';
import type { HubClient } from './hub-client.js';
import { checkMemory, confirmNotes, loadMemory, memorySection } from './memory.js';

export const withSource = z.object({
  source: z.object({ repository: z.string().nullish() }).optional(),
  commit: z.string().optional(),
});

interface ObjectSchema {
  properties?: Record<string, unknown>;
  required?: string[];
  oneOf?: ObjectSchema[];
  anyOf?: ObjectSchema[];
}

/** The schema a model is shown. `decisions` is required there: small models leave out whatever they may leave out. */
export function schemaForModel(type: z.ZodType): object {
  const schema = z.toJSONSchema(type, { target: 'draft-7' }) as ObjectSchema;
  for (const shape of [schema, ...(schema.oneOf ?? []), ...(schema.anyOf ?? [])])
    if (shape.properties?.decisions) shape.required = [...(shape.required ?? []), 'decisions'];
  return schema;
}

/**
 * Answers each job by asking a model inside the role's harness. When the job's
 * story names a repository, a read-only snapshot of it from the Hub joins the
 * prompt. The model gets one correction try when its reply does not match the
 * stage's result shape, and one look at the human's notes in `memoryDir` before
 * a question goes out; the Hub still checks the reported result. What was
 * sent and returned is recorded in the story's events.
 */
export function modelRole(
  harness: Harness, provider: ModelProvider, model: string, hub?: HubClient,
  { evidence = '', memoryDir }: { evidence?: string; memoryDir?: string | undefined } = {},
): RoleHandler {
  return async (job, signal, tools) => {
    const stage = workStage.safeParse(job.type);
    if (!stage.success) throw new Error(`A ${harness.role} agent cannot work on a ${job.type} job`);
    const expected = stageResults[stage.data];
    const schema = schemaForModel(expected);
    const memory = memoryDir === undefined
      ? []
      : loadMemory(memoryDir, withSource.safeParse(job.payload).data?.source?.repository);
    const messages: ChatMessage[] = [
      { role: 'system', content: harness.systemPrompt + memorySection(memory) },
      {
        role: 'user',
        content: `Do this job and reply with only the result JSON.\n\n${JSON.stringify({ type: job.type, payload: job.payload })}${await repoSection(job, hub)}${evidence}`,
      },
    ];
    const ask = () => provider.structured(model, messages, schema, signal);
    let reply = await ask();
    let corrected = false;
    let checkedMemory = memory.length === 0;
    for (;;) {
      const check = expected.safeParse(reply);
      if (check.success) {
        const result = check.data;
        if (result.outcome === 'question' && !checkedMemory) {
          checkedMemory = true;
          messages.push({ role: 'assistant', content: JSON.stringify(reply) });
          messages.push({
            role: 'user',
            content: `${checkMemory('list it in decisions and give your normal result.')} Reply with only the JSON.`,
          });
          reply = await ask();
          continue;
        }
        await tools.reportContext({ model, messages, reply: reply as ModelContext['reply'] });
        return 'decisions' in result
          ? { ...result, decisions: confirmNotes(result.decisions, memory) }
          : result;
      }
      if (corrected)
        throw new ModelError(`The model could not produce a valid ${job.type} result: ${z.prettifyError(check.error)}`);
      corrected = true;
      messages.push({ role: 'assistant', content: JSON.stringify(reply) });
      messages.push({
        role: 'user',
        content: `That reply does not match the required result shape: ${z.prettifyError(check.error)}. Reply again with only the JSON.`,
      });
      reply = await ask();
    }
  };
}

export async function repoSection(job: Parameters<RoleHandler>[0], hub: HubClient | undefined): Promise<string> {
  const payload = withSource.safeParse(job.payload).data;
  const repository = payload?.source?.repository;
  if (!hub || !repository) return '';
  const { sha, branch, tree, files, truncated } = await hub.repoContext(repository);
  const note = truncated ? ' The snapshot is incomplete; mark what it does not show as assumptions.' : '';
  const contents = files.map(({ path, content }) => `=== ${path} ===\n${content}`).join('\n\n');
  let section = `\n\nRepository ${repository} at ${sha.slice(0, 10)} (${branch}).${note}\n${tree.join('\n')}\n\n${contents}`;
  if (payload.commit) {
    const change = await hub.commitChange(repository, payload.commit);
    const cut = change.truncated ? ' The diff is cut short.' : '';
    section += `\n\nChange under review: commit ${change.sha} "${change.subject}".${cut}\n${change.diff}`;
  }
  return section;
}
