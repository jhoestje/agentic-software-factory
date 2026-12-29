import { z } from 'zod';
import { apiEndpoint, decodeToolArguments, ModelError, ModelHttpError, parseContent, postModel, unwrapResult, wrappedSchema } from './http.js';
import type { ChatMessage, ModelProvider, ToolDefinition, ToolMessage, ToolReply } from './index.js';

const response = z.object({
  choices: z.array(z.object({
    message: z.object({
      content: z.string().nullish(),
      tool_calls: z.array(z.object({
        id: z.string(),
        function: z.object({ name: z.string(), arguments: z.string() }),
      })).nullish(),
    }),
  })),
});

function wireMessage(message: ToolMessage): object {
  if (message.role === 'tool')
    return { role: 'tool', content: message.content, tool_call_id: message.toolCall.id };
  if ('toolCalls' in message)
    return {
      role: 'assistant', content: message.content || null,
      tool_calls: message.toolCalls.map(({ id, name, arguments: args }) => ({
        id, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })),
    };
  return message;
}

export class OpenAIModelProvider implements ModelProvider {
  readonly #apiKey: string;

  constructor(apiKey: string, readonly baseUrl = 'https://api.openai.com/v1') {
    this.#apiKey = apiKey;
  }

  async structured(model: string, messages: ChatMessage[], schema: object, signal?: AbortSignal): Promise<unknown> {
    const wrapped = wrappedSchema(schema);
    let reply: z.infer<typeof response>['choices'][number]['message'];
    try {
      reply = await this.#chat(model, messages, {
        response_format: { type: 'json_schema', json_schema: { name: 'role_result', schema: wrapped } },
      }, signal);
    } catch (error) {
      if (!(error instanceof ModelHttpError && (error.status === 400 || error.status === 422))) throw error;
      const instruction: ChatMessage = {
        role: 'user',
        content: `Return only a JSON object that matches this schema: ${JSON.stringify(wrapped)}`,
      };
      reply = await this.#chat(model, [...messages, instruction], { response_format: { type: 'json_object' } }, signal);
    }
    return unwrapResult(parseContent(reply.content ?? ''));
  }

  async toolTurn(model: string, messages: ToolMessage[], tools: readonly ToolDefinition[], signal?: AbortSignal): Promise<ToolReply> {
    const reply = await this.#chat(model, messages, { tools: tools.map((tool) => ({ type: 'function', function: tool })) }, signal);
    return {
      content: reply.content ?? '',
      toolCalls: (reply.tool_calls ?? []).map(({ id, function: call }) => ({
        id, name: call.name, arguments: decodeToolArguments(call.arguments),
      })),
    };
  }

  async #chat(model: string, messages: ToolMessage[], options: object, signal?: AbortSignal) {
    const data = await postModel('OpenAI', apiEndpoint(this.baseUrl, 'chat/completions'), {
      model, messages: messages.map(wireMessage), ...options,
    }, { signal, secret: this.#apiKey, headers: { authorization: `Bearer ${this.#apiKey}` } });
    const parsed = response.safeParse(data);
    const message = parsed.success ? parsed.data.choices[0]?.message : undefined;
    if (!message) throw new ModelError("OpenAI's reply did not match the chat API");
    return message;
  }
}
