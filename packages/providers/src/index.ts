import { z } from 'zod';

/** One message in a conversation with a model. */
export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

/** The models the factory can use to run role harnesses (Q4). Cloud providers can implement the same shape. */
export interface ModelProvider {
  /** Answers with `content` JSON conforming to `schema`. Throws when the model cannot be reached. */
  structured(model: string, messages: ChatMessage[], schema: object, signal?: AbortSignal): Promise<unknown>;
}

/** The model could not be reached or its answer could not be read. */
export class ModelError extends Error {}

const response = z.object({
  message: z.object({ content: z.string(), thinking: z.string().optional() }),
  done: z.literal(true).optional(),
});

/** Talks to an Ollama server over its HTTP API (default http://127.0.0.1:11434). */
export class OllamaModelProvider implements ModelProvider {
  /**
   * `think`: pass `false` for tool loops that need every reply to be pure
   * JSON. Thinking models (gpt-oss, qwen3) otherwise put their whole answer
   * in `thinking` and return empty `content`.
   */
  constructor(
    readonly baseUrl = 'http://127.0.0.1:11434',
    private readonly think?: boolean,
  ) {}

  async structured(model: string, messages: ChatMessage[], schema: object, signal?: AbortSignal): Promise<unknown> {
    let reply: Response;
    try {
      reply = await fetch(new URL('/api/chat', this.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages, stream: false, format: schema, ...(this.think === false && { think: false }) }),
        signal: signal ?? AbortSignal.timeout(300_000),
      });
    } catch (error) {
      throw new ModelError(`Ollama cannot be reached at ${this.baseUrl}`, { cause: error });
    }
    const body = await reply.text().catch(() => '');
    if (!reply.ok) throw new ModelError(`Ollama answered ${String(reply.status)}: ${body.slice(0, 300)}`);
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw new ModelError(`Ollama's reply was not JSON: ${body.slice(0, 300)}`);
    }
    const parsed = response.safeParse(json);
    if (!parsed.success) throw new ModelError(`Ollama's reply did not match the API: ${body.slice(0, 300)}`);
    try {
      return JSON.parse(parsed.data.message.content) as unknown;
    } catch {
      const { content, thinking } = parsed.data.message;
      const detail = content || (thinking ? `only thinking: ${thinking}` : '');
      throw new ModelError(`The model did not return JSON: ${detail.slice(0, 500)}`);
    }
  }
}
