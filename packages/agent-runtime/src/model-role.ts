import { type ModelContext, stageResults, workStage } from '@factory/shared';
import { type ChatMessage, ModelError, type ModelProvider } from '@factory/model-provider';
import { z } from 'zod';
import type { RoleHandler } from './agent.js';
import type { Harness } from './harness.js';

/**
 * Answers each job by asking a model inside the role's harness. The model gets
 * one correction try when its reply does not match the stage's result shape;
 * the Hub still checks the reported result. What was sent and returned is
 * recorded in the story's events.
 */
export function modelRole(harness: Harness, provider: ModelProvider, model: string): RoleHandler {
  return async (job, signal, tools) => {
    const stage = workStage.safeParse(job.type);
    if (!stage.success) throw new Error(`A ${harness.role} agent cannot work on a ${job.type} job`);
    const expected = stageResults[stage.data];
    const messages: ChatMessage[] = [
      { role: 'system', content: harness.systemPrompt },
      {
        role: 'user',
        content: `Do this job and reply with only the result JSON.\n\n${JSON.stringify({ type: job.type, payload: job.payload })}`,
      },
    ];
    const ask = () => provider.structured(model, messages, z.toJSONSchema(expected), signal);
    let reply = await ask();
    for (let tries = 1; ; tries -= 1) {
      const check = expected.safeParse(reply);
      if (check.success) {
        await tools.reportContext({ model, messages, reply: reply as ModelContext['reply'] });
        return check.data;
      }
      if (tries === 0)
        throw new ModelError(`The model could not produce a valid ${job.type} result: ${z.prettifyError(check.error)}`);
      messages.push({ role: 'assistant', content: JSON.stringify(reply) });
      messages.push({
        role: 'user',
        content: `That reply does not match the required result shape: ${z.prettifyError(check.error)}. Reply again with only the JSON.`,
      });
      reply = await ask();
    }
  };
}
