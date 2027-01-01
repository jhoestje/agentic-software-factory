import { type ModelProvider, type ToolCall, type ToolDefinition, type ToolMessage, type ToolReply } from '@factory/model-provider';
import { type Job, type ModelContext, stageResults } from '@factory/shared';
import { z } from 'zod';
import type { JobTools } from './agent.js';
import type { Harness } from './harness.js';
import type { HubClient } from './hub-client.js';
import { checkMemory, confirmNotes, loadMemory, memorySection } from './memory.js';
import { repoSection, withSource } from './model-role.js';

const operations = {
  list_story_branches: {
    description: "Lists the factory's remote branches (sf/*) on the story's repository.",
    args: z.strictObject({}),
  },
  create_story_branch: {
    description:
      'Gives the story its remote branch for the developer to push commits to. ' +
      'Names must look like sf/<words-with-dashes>. The Hub validates the name and owns the credentials.',
    args: z.strictObject({ name: z.string().min(1).max(80) }),
  },
  role_status: {
    description: "Lists the factory's agents and whether each is online.",
    args: z.strictObject({}),
  },
  start_role: {
    description:
      'Brings a role\'s agent up on the Hub host in its own window. ' +
      'The Hub resolves the agent config and owns the process; call once per missing role.',
    args: z.strictObject({
      role: z.enum(['chief-of-staff', 'architect', 'critic', 'developer', 'verifier', 'echo']),
    }),
  },
};
const toolDefinitions: ToolDefinition[] = Object.entries(operations).map(([name, { description, args }]) => ({
  name,
  description,
  parameters: z.toJSONSchema(args, { target: 'draft-7' }),
}));

const TURNS = 8;

/**
 * The Chief of Staff: triage with a scoped branch skill. The Hub is the
 * gateway — the model only ever names a branch; the Hub validates the name,
 * pushes it with the credentials it alone holds, and records the event. The
 * model may also leave the branch to the Hub's fallback naming. The human's
 * standing answers in `memoryDir` join the prompt of every story.
 */
export function chiefOfStaffRole(harness: Harness, provider: ModelProvider, model: string, hub?: HubClient, memoryDir?: string) {
  const system =
    `${harness.systemPrompt}\n\nYou may call tools before your final answer:\n` +
    `- list_story_branches — the factory's remote branches on this repository.\n` +
    `- create_story_branch — gives the story its remote branch (sf/<words-with-dashes>); the developer's commit will be pushed there.\n` +
    `- role_status — the factory's agents and whether each is online.\n` +
    `- start_role — brings a missing role's agent up in its own window; call once per role.\n` +
    `When the story has a repository, give it a branch unless one of the listed branches already fits, ` +
    `and start any pipeline role the story will need that is offline. ` +
    'Then reply with only the result JSON ({outcome, ...}).';

  return async (job: Job, signal: AbortSignal, tools: JobTools): Promise<Job['result']> => {
    if (job.type !== 'triage') throw new Error(`A chief of staff only takes triage jobs; this is ${job.type}`);
    const repository = withSource.safeParse(job.payload).data?.source?.repository;
    const memory = memoryDir === undefined ? [] : loadMemory(memoryDir, repository);
    const messages: ToolMessage[] = [
      { role: 'system', content: system + memorySection(memory) },
      {
        role: 'user',
        content: `Do this job and reply with only the result JSON.\n\n${JSON.stringify({ type: job.type, payload: job.payload })}${await repoSection(job, hub)}`,
      },
    ];
    const say = (content: string, call?: ToolCall) => {
      messages.push(call
        ? { role: 'tool', content, toolCall: call }
        : { role: 'user', content });
    };
    const context = (): ModelContext['messages'] => messages.map((message) => ({
      role: message.role,
      content: 'toolCalls' in message ? JSON.stringify({ content: message.content, tool_calls: message.toolCalls })
        : message.content,
    }));
    const report = async (reply: unknown) => {
      const json = z.json().safeParse(reply);
      await tools.reportContext({ model, messages: context(), reply: json.success ? json.data : 'Invalid model reply' });
    };

    // Duties are instructions a small model can skip; a valid final answer
    // earns one reminder when they went untouched, then is accepted anyway.
    let sawCrew = false;
    let sawBranch = !repository;
    let reminded = false;
    let checkedMemory = memory.length === 0;

    for (let turn = 0; turn < TURNS; turn++) {
      signal.throwIfAborted();
      const reply: ToolReply = await provider.toolTurn(model, messages, toolDefinitions, signal);
      signal.throwIfAborted();
      const native = reply.toolCalls[0];
      if (native) {
        const { thinking, ...turnReply } = reply;
        messages.push({ role: 'assistant', ...turnReply, ...(thinking ? { thinking } : {}) });
        await report({ content: reply.content, tool_calls: reply.toolCalls });
        if (reply.toolCalls.length !== 1) {
          for (const tool of reply.toolCalls) say('Call exactly one tool per turn. Nothing was done.', tool);
          continue;
        }
        if (native.name === 'list_story_branches') {
          const branches = await tools.storyBranches().catch((error: unknown) =>
            [`Could not list branches: ${error instanceof Error ? error.message : String(error)}`]);
          sawBranch = true;
          say(JSON.stringify(branches), native);
          continue;
        }
        if (native.name === 'role_status') {
          const agents = await tools.roleStatus().catch((error: unknown) =>
            [{ error: `Could not list agents: ${error instanceof Error ? error.message : String(error)}` }]);
          sawCrew = true;
          say(JSON.stringify(agents), native);
          continue;
        }
        if (native.name === 'create_story_branch' || native.name === 'start_role') {
          const parsed = operations[native.name].args.safeParse(native.arguments);
          if (!parsed.success) {
            say(`Invalid arguments: ${z.prettifyError(parsed.error)}`, native);
            continue;
          }
          if (native.name === 'create_story_branch') sawBranch = true;
          else sawCrew = true;
          try {
            const answer =
              native.name === 'create_story_branch'
                ? await tools.createStoryBranch((parsed.data as { name: string }).name)
                : await tools.startRole((parsed.data as { role: string }).role);
            say(JSON.stringify(answer), native);
          } catch (error) {
            say(
              `The Hub refused ${native.name === 'create_story_branch' ? 'the branch' : 'the role'}: ` +
                (error instanceof Error ? error.message : String(error)),
              native,
            );
          }
          continue;
        }
        say(`Unknown tool: ${native.name}`, native);
        continue;
      }
      // No tool call: the final triage result.
      messages.push({ role: 'assistant', content: reply.content });
      let value: unknown;
      try {
        value = JSON.parse(reply.content);
      } catch {
        value = reply.content;
      }
      await report(value);
      const check = stageResults.triage.safeParse(value);
      if (check.success) {
        // Not on the last turn: a question beats a failed job.
        if (check.data.outcome === 'question' && !checkedMemory && turn < TURNS - 1) {
          checkedMemory = true;
          say(
            checkMemory('put the decision in acceptanceCriteria and in inferred, and reply with the ready result.') +
              ' Reply with only the result JSON.',
          );
          continue;
        }
        if (!reminded && (!sawCrew || !sawBranch)) {
          reminded = true;
          const missing = [
            sawCrew ? '' : 'check the crew with role_status and start_role for offline pipeline roles',
            sawBranch ? '' : "handle the story's branch with list_story_branches / create_story_branch",
          ].filter(Boolean).join('; ');
          say(`Before your final answer you must ${missing}. Call those tools now, then reply with only the result JSON.`);
          continue;
        }
        return check.data.outcome === 'ready'
          ? { ...check.data, inferred: confirmNotes(check.data.inferred, memory) }
          : check.data;
      }
      say(`That is not a valid triage result: ${z.prettifyError(check.error)}. Reply with only the result JSON.`);
    }
    throw new Error(`The chief of staff made ${String(TURNS)} moves without a triage result`);
  };
}
