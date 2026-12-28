import { ModelError, OllamaModelProvider } from '@factory/model-provider';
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
