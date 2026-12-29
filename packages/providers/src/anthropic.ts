import { z } from 'zod';
import { apiEndpoint, ModelError, postModel, unwrapResult, wrappedSchema } from './http.js';
import type { ChatMessage, ModelProvider, ToolDefinition, ToolMessage, ToolReply } from './index.js';

const response = z.object({ content: z.array(z.unknown()) });
const text = z.object({ type: z.literal('text'), text: z.string() });
const use = z.object({ type: z.literal('tool_use'), id: z.string(), name: z.string(), input: z.json() });

function wireMessages(messages: ToolMessage[]): object[] {
  const result: { role: 'assistant' | 'user'; content: object[] }[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: message.toolCall.id, content: message.content };
      const last = result.at(-1);
      if (last?.role === 'user') last.content.push(block);
      else result.push({ role: 'user', content: [block] });
    } else {
      const content: object[] = message.content ? [{ type: 'text', text: message.content }] : [];
      if ('toolCalls' in message)
        content.push(...message.toolCalls.map(({ id, name, arguments: input }) => ({ type: 'tool_use', id, name, input })));
      if (content.length) result.push({ role: message.role, content });
    }
  }
  return result;
}

export class AnthropicModelProvider implements ModelProvider {
  readonly #apiKey: string;

  constructor(apiKey: string, readonly baseUrl = 'https://api.anthropic.com/v1') {
    this.#apiKey = apiKey;
  }

  async structured(model: string, messages: ChatMessage[], schema: object, signal?: AbortSignal): Promise<unknown> {
    const name = 'return_result';
    const reply = await this.#chat(model, messages, {
      tools: [{ name, description: 'Return the result for this job.', input_schema: wrappedSchema(schema) }],
      tool_choice: { type: 'tool', name },
    }, signal);
    return unwrapResult(reply.toolCalls.find((call) => call.name === name)?.arguments);
  }

  toolTurn(model: string, messages: ToolMessage[], tools: readonly ToolDefinition[], signal?: AbortSignal): Promise<ToolReply> {
    return this.#chat(model, messages, {
      tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })),
    }, signal);
  }

  async #chat(model: string, messages: ToolMessage[], options: object, signal?: AbortSignal): Promise<ToolReply> {
    const data = await postModel('Anthropic', apiEndpoint(this.baseUrl, 'messages'), {
      model, messages: wireMessages(messages), max_tokens: 4_096,
      system: messages.filter(({ role }) => role === 'system').map(({ content }) => content).join('\n\n'),
      ...options,
    }, { signal, secret: this.#apiKey, headers: { 'x-api-key': this.#apiKey, 'anthropic-version': '2023-06-01' } });
    const parsed = response.safeParse(data);
    if (!parsed.success) throw new ModelError("Anthropic's reply did not match the Messages API");
    const blocks = parsed.data.content;
    return {
      content: blocks.map((block) => text.safeParse(block).data?.text ?? '').join(''),
      toolCalls: blocks.flatMap((block) => {
        const call = use.safeParse(block).data;
        return call ? [{ id: call.id, name: call.name, arguments: call.input }] : [];
      }),
    };
  }
}
