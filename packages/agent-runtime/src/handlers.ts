import type { RoleHandler } from './agent.js';

export const handlers: Readonly<Partial<Record<string, RoleHandler>>> = {
  echo: (job) => Promise.resolve(job.payload),
};
