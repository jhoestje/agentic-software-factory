import {
  AnthropicModelProvider, ModelError, OllamaModelProvider, OpenAIModelProvider, type ToolDefinition, type ToolMessage,
} from '@factory/model-provider';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

const provider = new OllamaModelProvider('http://ollama.test');

afterEach(() => vi.unstubAllGlobals());

const ollamaReply = (content: string) =>
  new Response(JSON.stringify({ model: 'm', message: { role: 'assistant', content }, done: true }), { status: 200 });

it('sends the messages and schema, and parses the JSON content', async () => {
  const fetch = vi.fn().mockResolvedValue(ollamaReply('{"a":1}'));
  vi.stubGlobal('fetch', fetch);
  const schema = { type: 'object' };
  const result = await provider.structured('m', [{ role: 'user', content: 'hi' }], schema);
  expect(result).toEqual({ a: 1 });
  const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
  expect(String(url)).toBe('http://ollama.test/api/chat');
  expect(JSON.parse(init.body as string)).toEqual({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    format: schema,
  });
});

it('sends think:false for tool loops that need pure JSON replies', async () => {
  const noThink = new OllamaModelProvider('http://ollama.test', false);
  const fetch = vi.fn().mockResolvedValue(ollamaReply('{"a":1}'));
  vi.stubGlobal('fetch', fetch);
  await noThink.structured('m', [], {});
  const [, init] = fetch.mock.calls[0] as [URL, RequestInit];
  expect(JSON.parse(init.body as string)).toMatchObject({ think: false });
});

it('fails when Ollama cannot be reached', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
  await expect(provider.structured('m', [], {})).rejects.toBeInstanceOf(ModelError);
});

it('fails when Ollama answers an error', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status: 500 })));
  await expect(provider.structured('m', [], {})).rejects.toThrow('500');
});

it('fails when the reply is not JSON', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(ollamaReply('sure, here it is')));
  await expect(provider.structured('m', [], {})).rejects.toThrow('did not return JSON');
});

it('supports a zod-generated JSON schema as the format', () => {
  const schema = z.toJSONSchema(z.object({ a: z.number() }));
  expect(schema).toMatchObject({ type: 'object' });
});

const read: ToolDefinition = {
  name: 'read', description: 'Read a file', parameters: z.toJSONSchema(z.object({ path: z.string() })),
};
const user = { role: 'user', content: 'Read the file' } as const;
const json = (body: object, status = 200) => Response.json(body, { status });
const wire = (fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>, index = 0) => {
  const [url, init] = fetch.mock.calls[index] ?? [];
  if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body');
  const address = url instanceof URL ? url.href : url instanceof Request ? url.url : url;
  return { url: address, headers: new Headers(init.headers), body: JSON.parse(init.body) as unknown, init };
};

it('reports tool_calls instead of logging arguments when Ollama sends no structured content', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(json({
    message: { content: '', thinking: 'private trace', tool_calls: [{ function: { name: 'read', arguments: { path: 'argument' } } }] },
  }));
  vi.stubGlobal('fetch', fetch);
  const reply = provider.structured('gpt-oss:20b', [user], { type: 'object' });
  await expect(reply).rejects.toThrow('tool_calls: 1 (read)');
  await expect(reply).rejects.not.toThrow(/argument|private trace/);
});

it('uses Ollama JSON mode when the model rejects native tools', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(json({ error: 'model does not support tools' }, 400))
    .mockResolvedValueOnce(ollamaReply('{"action":"read","path":"README.md"}'));
  vi.stubGlobal('fetch', fetch);
  await expect(provider.toolTurn('no-tools', [user], [read])).resolves.toEqual({
    content: '{"action":"read","path":"README.md"}', toolCalls: [],
  });
  expect(wire(fetch).body).toMatchObject({ tools: [{ type: 'function', function: read }] });
  expect(wire(fetch, 1).body).toEqual({ model: 'no-tools', stream: false, messages: [user], format: 'json' });
});

it('uses the configured OpenAI-compatible base URL and wraps and unwraps the structured result', async () => {
  const cloud = new OpenAIModelProvider('fixture-key', 'https://compatible.test/api/v1/');
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(json({ choices: [{ message: { content: '{"result":{"ready":true}}' } }] }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  await expect(cloud.structured('m', [user], { type: 'object' }, signal)).resolves.toEqual({ ready: true });
  const request = wire(fetch);
  expect(request.url).toBe('https://compatible.test/api/v1/chat/completions');
  expect(request.headers.get('authorization')).toBe('Bearer fixture-key');
  expect(request.init).toMatchObject({ signal, redirect: 'error' });
  expect(request.body).toMatchObject({
    model: 'm',
    messages: [user],
    response_format: {
      type: 'json_schema',
      json_schema: { schema: { type: 'object', properties: { result: { type: 'object' } }, required: ['result'] } },
    },
  });
  expect(JSON.stringify(request.body)).not.toContain('fixture-key');
});

it('negotiates JSON mode with an OpenAI-compatible provider that does not support JSON schemas', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(json({ error: 'response_format json_schema not supported' }, 400))
    .mockResolvedValueOnce(json({ choices: [{ message: { content: '{"result":["ready"]}' } }] }));
  vi.stubGlobal('fetch', fetch);
  await expect(new OpenAIModelProvider('fixture-key').structured('m', [user], { type: 'array' })).resolves.toEqual(['ready']);
  expect(wire(fetch, 1).body).toMatchObject({ response_format: { type: 'json_object' } });
});

it('carries OpenAI function call IDs and arguments through the next tool turn', async () => {
  const cloud = new OpenAIModelProvider('fixture-key');
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(json({
      choices: [{ message: {
        content: null,
        tool_calls: [{ id: 'oa-1', function: { name: 'read', arguments: '{"path":"README.md"}' } }],
      } }],
    }))
    .mockResolvedValueOnce(json({ choices: [{ message: { content: 'done' } }] }));
  vi.stubGlobal('fetch', fetch);
  const first = await cloud.toolTurn('m', [user], [read]);
  expect(first).toEqual({ content: '', toolCalls: [{ id: 'oa-1', name: 'read', arguments: { path: 'README.md' } }] });
  const call = first.toolCalls[0];
  if (!call) throw new Error('Expected a tool call');
  await cloud.toolTurn('m', [user, { role: 'assistant', ...first }, { role: 'tool', toolCall: call, content: 'file contents' }], [read]);
  expect(wire(fetch, 1).body).toMatchObject({
    messages: [user, {
      role: 'assistant', content: null,
      tool_calls: [{ id: 'oa-1', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } }],
    }, { role: 'tool', tool_call_id: 'oa-1', content: 'file contents' }],
  });
});

it('uses a forced Anthropic result tool for structured responses and authenticates via headers', async () => {
  const system = { role: 'system', content: 'Review the change.' } as const;
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(json({ content: [{ type: 'tool_use', id: 'an-1', name: 'return_result', input: { result: { pass: true } } }] }));
  vi.stubGlobal('fetch', fetch);
  await expect(new AnthropicModelProvider('fixture-key').structured('claude-example', [system, user], {}))
    .resolves.toEqual({ pass: true });
  const request = wire(fetch);
  expect(request.url).toBe('https://api.anthropic.com/v1/messages');
  expect(request.headers.get('x-api-key')).toBe('fixture-key');
  expect(request.headers.get('anthropic-version')).toBe('2023-06-01');
  expect(request.body).toMatchObject({
    system: system.content,
    messages: [{ role: 'user', content: [{ type: 'text', text: user.content }] }],
    tools: [{ name: 'return_result', input_schema: { type: 'object', properties: { result: {} } } }],
    tool_choice: { type: 'tool', name: 'return_result' },
  });
  expect(JSON.stringify(request.body)).not.toContain('fixture-key');
});

it('groups Anthropic tool results in the following user message', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(json({
      content: [
        { type: 'text', text: 'Reading' },
        { type: 'tool_use', id: 'an-1', name: 'read', input: { path: 'a' } },
        { type: 'tool_use', id: 'an-2', name: 'read', input: { path: 'b' } },
      ],
    }))
    .mockResolvedValueOnce(json({ content: [{ type: 'text', text: '{"action":"question","question":"Done?"}' }] }));
  vi.stubGlobal('fetch', fetch);
  const anthropic = new AnthropicModelProvider('fixture-key');
  const first = await anthropic.toolTurn('claude-example', [user], [read]);
  const results: ToolMessage[] = first.toolCalls.map((toolCall) => ({
    role: 'tool', content: 'Call one tool', toolCall,
  }));
  await expect(anthropic.toolTurn('claude-example', [user, { role: 'assistant', ...first }, ...results], [read]))
    .resolves.toMatchObject({ content: '{"action":"question","question":"Done?"}', toolCalls: [] });
  expect(wire(fetch, 1).body).toMatchObject({
    messages: [
      { role: 'user' },
      { role: 'assistant', content: [
        { type: 'text', text: 'Reading' },
        { type: 'tool_use', id: 'an-1', name: 'read', input: { path: 'a' } },
        { type: 'tool_use', id: 'an-2', name: 'read', input: { path: 'b' } },
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'an-1', content: 'Call one tool' },
        { type: 'tool_result', tool_use_id: 'an-2', content: 'Call one tool' },
      ] },
    ],
    tools: [{ name: 'read', input_schema: read.parameters }],
  });
});

it('does not surface provider error bodies or a credential echoed in a successful reply', async () => {
  const cloud = new OpenAIModelProvider('fixture-key');
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(json({ error: 'authorization used fixture-key' }, 401))
    .mockResolvedValueOnce(json({ choices: [{ message: { content: 'echoed fixture-key' } }] }));
  vi.stubGlobal('fetch', fetch);
  await expect(cloud.structured('m', [user], {})).rejects.toThrow(/^OpenAI answered HTTP 401$/);
  await expect(cloud.toolTurn('m', [user], [read])).rejects.toThrow(/^OpenAI's reply contained a credential$/);
});
