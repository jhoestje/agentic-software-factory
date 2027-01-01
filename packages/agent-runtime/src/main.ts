import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerRequest } from '@factory/shared';
import { z } from 'zod';
import { runAgent } from './agent.js';
import { modelProviders, roleHandler } from './roles.js';

const agentConfig = z.strictObject({
  ...registerRequest.omit({ configHash: true }).shape,
  hubUrl: z.url(),
  provider: z.enum(modelProviders).optional(),
  modelUrl: z.url().optional(),
  apiKeyEnv: z.string().regex(/^[a-zA-Z_][a-zA-Z_0-9]*$/).optional(),
  harness: z.string().optional(),
  projects: z.string().optional(),
  memory: z.string().optional(),
});

const configPath = process.argv[2];
if (!configPath) throw new Error('Usage: pnpm agent <config file>');
const source = readFileSync(configPath, 'utf8');
const { hubUrl, provider, modelUrl, apiKeyEnv, harness, projects, memory, ...identity } = agentConfig.parse(JSON.parse(source));
const handler = roleHandler(identity.role, { model: identity.model, provider, modelUrl, apiKeyEnv, harness, hubUrl, projects, memory });

const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    stop.abort();
  });
}

await runAgent({
  hubUrl,
  registration: { ...identity, configHash: createHash('sha256').update(source).digest('hex') },
  handler,
  signal: stop.signal,
  log: (message) => {
    console.log(`[${identity.id}] ${message}`);
  },
});
