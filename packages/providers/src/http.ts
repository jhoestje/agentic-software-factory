import { z } from 'zod';

export class ModelError extends Error {}

export class ModelHttpError extends ModelError {
  constructor(label: string, readonly status: number, readonly unsupportedTools: boolean) {
    super(`${label} answered HTTP ${String(status)}`);
  }
}

const apiError = z.object({ error: z.string() });

export function apiEndpoint(baseUrl: string, path: string): URL {
  const base = new URL(baseUrl);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)
    throw new ModelError('The model URL must be an HTTP(S) base URL without credentials, a query or a fragment');
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/${path}`;
  return base;
}

export async function postModel(
  label: string, url: URL, body: object, options: {
    signal?: AbortSignal | undefined;
    headers?: Record<string, string>;
    secret?: string;
    detectUnsupportedTools?: boolean;
  } = {},
): Promise<unknown> {
  const signal = options.signal ?? AbortSignal.timeout(300_000);
  let reply: Response;
  try {
    reply = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...options.headers },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
  } catch {
    if (options.signal?.aborted) throw new ModelError(`${label} request was cancelled`);
    throw new ModelError(`${label} could not be reached`);
  }
  if (!reply.ok) {
    let unsupportedTools = false;
    if (options.detectUnsupportedTools && reply.status === 400) {
      const parsed = apiError.safeParse(await reply.json().catch(() => null));
      unsupportedTools = parsed.success && /does not support tools|does not support tool calling/i.test(parsed.data.error);
    }
    throw new ModelHttpError(label, reply.status, unsupportedTools);
  }
  let data: unknown;
  try {
    data = await reply.json();
  } catch {
    throw new ModelError(`${label}'s reply was not JSON`);
  }
  if (options.secret && JSON.stringify(data).includes(JSON.stringify(options.secret).slice(1, -1)))
    throw new ModelError(`${label}'s reply contained a credential`);
  return data;
}

export function parseContent(content: string, detail = ''): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    throw new ModelError(`The model did not return JSON${detail ? `: ${detail}` : ''}`);
  }
}

export function decodeToolArguments(args: unknown): unknown {
  if (typeof args !== 'string') return args;
  try {
    return JSON.parse(args) as unknown;
  } catch {
    return args;
  }
}

export function wrappedSchema(schema: object): object {
  const result = { ...schema } as Record<string, unknown>;
  delete result.$schema;
  return {
    type: 'object',
    properties: { result },
    required: ['result'],
    additionalProperties: false,
  };
}

export function unwrapResult(value: unknown): unknown {
  const parsed = z.object({ result: z.json() }).safeParse(value);
  if (!parsed.success) throw new ModelError('The model did not return the requested result');
  return parsed.data.result;
}
