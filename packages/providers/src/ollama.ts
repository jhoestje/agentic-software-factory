import { z } from 'zod';
import { apiEndpoint, decodeToolArguments, ModelError, ModelHttpError, parseContent, postModel } from './http.js';
import type { ChatMessage, ModelProvider, ToolDefinition, ToolMessage, ToolReply } from './index.js';

const response = z.object({
  message: z.object({
    content: z.string().nullish(),
    thinking: z.string().optional(),
    tool_calls: z.array(z.object({
      function: z.object({ name: z.string(), arguments: z.json() }),
    })).nullish(),
  }),
});

function wireMessage(message: ToolMessage): object {
  if (message.role === 'tool') return { role: 'tool', content: message.content, tool_name: message.toolCall.name };
  if ('toolCalls' in message)
    return {
      role: 'assistant', content: message.content,
      ...(message.thinking ? { thinking: message.thinking } : {}),
      tool_calls: message.toolCalls.map(({ name, arguments: args }) => ({ function: { name, arguments: args } })),
    };
  return message;
}

export class OllamaModelProvider implements ModelProvider {
  constructor(readonly baseUrl = 'http://127.0.0.1:11434', private readonly think?: boolean) {}

  async structured(model: string, messages: ChatMessage[], schema: object, signal?: AbortSignal): Promise<unknown> {
    const reply = await this.#chat(model, messages, { format: schema }, signal);
    const { content = '', thinking, tool_calls } = reply;
    const calls = tool_calls ?? [];
    const detail = content?.trim() ? '' : [
      ...(calls.length ? [`tool_calls: ${String(calls.length)} (${calls.slice(0, 5).map(({ function: { name } }) =>
        /^[a-zA-Z_][\w-]{0,49}$/.test(name) ? name : '[invalid name]',
      ).join(', ')})`] : []),
      ...(thinking ? ['thinking was present'] : []),
    ].join('; ');
    return parseContent(content ?? '', detail || (content?.trim() ? '' : 'empty content'));
  }

  async toolTurn(model: string, messages: ToolMessage[], tools: readonly ToolDefinition[], signal?: AbortSignal): Promise<ToolReply> {
    let reply: z.infer<typeof response>['message'];
    try {
      reply = await this.#chat(model, messages, { tools: tools.map((tool) => ({ type: 'function', function: tool })) }, signal);
    } catch (error) {
      if (!(error instanceof ModelHttpError && error.unsupportedTools)) throw error;
      reply = await this.#chat(model, messages, { format: 'json' }, signal);
    }
    return {
      content: reply.content ?? '',
      ...(reply.thinking ? { thinking: reply.thinking } : {}),
      toolCalls: (reply.tool_calls ?? []).map(({ function: call }, index) => ({
        name: call.name, arguments: decodeToolArguments(call.arguments), id: `call_${String(messages.length)}_${String(index)}`,
      })),
    };
  }

  async #chat(model: string, messages: ToolMessage[], options: object, signal?: AbortSignal) {
    const data = await postModel('Ollama', apiEndpoint(this.baseUrl, 'api/chat'), {
      model, messages: messages.map(wireMessage), stream: false, ...options,
      ...(this.think === undefined ? {} : { think: this.think }),
    }, { signal, detectUnsupportedTools: 'tools' in options });
    const parsed = response.safeParse(data);
    if (!parsed.success) throw new ModelError("Ollama's reply did not match the chat API");
    return parsed.data.message;
  }
}
