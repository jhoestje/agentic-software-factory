import type { RoleHandler } from './agent.js';
import { developerRole } from './developer.js';
import { loadHarness } from './harness.js';
import { HubClient } from './hub-client.js';
import { modelRole } from './model-role.js';
import { OllamaModelProvider } from '@factory/model-provider';
import { verifierRole } from './verifier.js';

export interface RoleOptions {
  /** The model tag an Ollama-backed role uses, e.g. `gpt-oss:20b`. */
  readonly model?: string | undefined;
  /** Where the Ollama server listens. Default http://127.0.0.1:11434. */
  readonly modelUrl?: string | undefined;
  /** The role's harness folder. Default `agents/<role>` under the current directory. */
  readonly harness?: string | undefined;
  /** The Hub's address; model roles read repository snapshots through it. */
  readonly hubUrl?: string | undefined;
  /** Where the per-project files live. Default `config/projects` under the current directory. */
  readonly projects?: string | undefined;
}

/** The handler behind each role. Roles without an entry cannot run yet. */
export function roleHandler(role: string, options: RoleOptions = {}): RoleHandler {
  switch (role) {
    case 'echo':
      return (job) => Promise.resolve(job.payload);
    case 'chief-of-staff':
    case 'architect':
    case 'critic': {
      if (!options.model) throw new Error(`A ${role} agent needs "model" in its config file`);
      const handle = modelRole(
        loadHarness(options.harness ?? `agents/${role}`),
        new OllamaModelProvider(options.modelUrl),
        options.model,
        options.hubUrl === undefined ? undefined : new HubClient(options.hubUrl),
      );
      if (role !== 'critic') return handle;
      return async (job, signal, tools) => {
        if (job.type !== 'plan-review') throw new Error(`A critic only takes plan-review jobs; this is ${job.type}`);
        return handle(job, signal, tools);
      };
    }
    case 'verifier': {
      if (!options.model) throw new Error(`A ${role} agent needs "model" in its config file`);
      if (!options.hubUrl) throw new Error('A verifier agent needs "hubUrl" in its config file');
      return verifierRole(
        loadHarness(options.harness ?? `agents/${role}`),
        new OllamaModelProvider(options.modelUrl),
        options.model,
        new HubClient(options.hubUrl),
        options.projects ?? 'config/projects',
      );
    }
    case 'developer': {
      if (!options.model) throw new Error(`A ${role} agent needs "model" in its config file`);
      if (!options.hubUrl) throw new Error('A developer agent needs "hubUrl" in its config file');
      return developerRole(
        loadHarness(options.harness ?? `agents/${role}`),
        // The tool loop needs every reply to be one JSON call; thinking returns empty content.
        new OllamaModelProvider(options.modelUrl, false),
        options.model,
        options.projects ?? 'config/projects',
      );
    }
    default:
      throw new Error(`No handler is implemented for role ${role}`);
  }
}
