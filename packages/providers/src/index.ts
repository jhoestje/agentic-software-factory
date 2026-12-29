/** One message in a conversation with a model. */
export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: object;
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
}

export type ToolMessage = ChatMessage
  | { readonly role: 'assistant'; readonly content: string; readonly toolCalls: readonly ToolCall[]; readonly thinking?: string }
  | { readonly role: 'tool'; readonly content: string; readonly toolCall: ToolCall };

export interface ToolReply {
  readonly content: string;
  readonly toolCalls: readonly ToolCall[];
  readonly thinking?: string;
}

/** The models the factory can use to run role harnesses (Q4). Cloud providers can implement the same shape. */
export interface ModelProvider {
  /** Answers with `content` JSON conforming to `schema`. Throws when the model cannot be reached. */
  structured(model: string, messages: ChatMessage[], schema: object, signal?: AbortSignal): Promise<unknown>;
  /** Offers callable tools and returns native calls or text from one assistant turn. */
  toolTurn(model: string, messages: ToolMessage[], tools: readonly ToolDefinition[], signal?: AbortSignal): Promise<ToolReply>;
}

export { ModelError } from './http.js';
export { AnthropicModelProvider } from './anthropic.js';
export { OllamaModelProvider } from './ollama.js';
export { OpenAIModelProvider } from './openai.js';
