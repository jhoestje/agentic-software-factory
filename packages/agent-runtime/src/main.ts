import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerRequest } from '@factory/shared';
import { z } from 'zod';
import { runAgent } from './agent.js';
import { roleHandler } from './roles.js';

const agentConfig = z.strictObject({
  ...registerRequest.omit({ configHash: true }).shape,
  hubUrl: z.url(),
  modelUrl: z.url().optional(),
  harness: z.string().optional(),
  projects: z.string().optional(),
});

const configPath = process.argv[2];
if (!configPath) throw new Error('Usage: pnpm agent <config file>');
const source = readFileSync(configPath, 'utf8');
const { hubUrl, modelUrl, harness, projects, ...identity } = agentConfig.parse(JSON.parse(source));
const handler = roleHandler(identity.role, { model: identity.model, modelUrl, harness, hubUrl, projects });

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
