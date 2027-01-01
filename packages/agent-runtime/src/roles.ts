import { AnthropicModelProvider, type ModelProvider, OllamaModelProvider, OpenAIModelProvider } from '@factory/model-provider';
import type { RoleHandler } from './agent.js';
import { chiefOfStaffRole } from './chief-of-staff.js';
import { developerRole } from './developer.js';
import { loadHarness } from './harness.js';
import { HubClient } from './hub-client.js';
import { modelRole } from './model-role.js';
import { verifierRole } from './verifier.js';

export const modelProviders = ['ollama', 'openai', 'anthropic'] as const;

export interface RoleOptions {
  /** The model tag or identifier understood by the chosen provider. */
  readonly model?: string | undefined;
  readonly provider?: (typeof modelProviders)[number] | undefined;
  /** The API base URL; defaults to the chosen provider's usual base. */
  readonly modelUrl?: string | undefined;
  /** Environment variable containing the API key for OpenAI or Anthropic. */
  readonly apiKeyEnv?: string | undefined;
  /** The role's harness folder. Default `agents/<role>` under the current directory. */
  readonly harness?: string | undefined;
  /** The Hub's address; model roles read repository snapshots through it. */
  readonly hubUrl?: string | undefined;
  /** Where the per-project files live. Default `config/projects` under the current directory. */
  readonly projects?: string | undefined;
  /** Where the human's notes for the crew live. Default `config/memory` under the current directory. */
  readonly memory?: string | undefined;
}

function modelProvider({ provider = 'ollama', modelUrl, apiKeyEnv }: RoleOptions): ModelProvider {
  if (provider === 'ollama') return new OllamaModelProvider(modelUrl);
  const keyName = apiKeyEnv ?? (provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY');
  const key = process.env[keyName]?.trim();
  if (!key) throw new Error(`The ${provider} provider needs ${keyName} set in the agent's environment`);
  return provider === 'openai' ? new OpenAIModelProvider(key, modelUrl) : new AnthropicModelProvider(key, modelUrl);
}

/** The handler behind each role. Roles without an entry cannot run yet. */
export function roleHandler(role: string, options: RoleOptions = {}): RoleHandler {
  const memoryDir = options.memory ?? 'config/memory';
  switch (role) {
    case 'echo':
      return (job) => Promise.resolve(job.payload);
    case 'chief-of-staff': {
      if (!options.model) throw new Error(`A ${role} agent needs "model" in its config file`);
      return chiefOfStaffRole(
        loadHarness(options.harness ?? `agents/${role}`),
        modelProvider(options),
        options.model,
        options.hubUrl === undefined ? undefined : new HubClient(options.hubUrl),
        memoryDir,
      );
    }
    case 'architect':
    case 'critic': {
      if (!options.model) throw new Error(`A ${role} agent needs "model" in its config file`);
      const handle = modelRole(
        loadHarness(options.harness ?? `agents/${role}`),
        modelProvider(options),
        options.model,
        options.hubUrl === undefined ? undefined : new HubClient(options.hubUrl),
        { memoryDir },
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
        modelProvider(options),
        options.model,
        new HubClient(options.hubUrl),
        options.projects ?? 'config/projects',
        memoryDir,
      );
    }
    case 'developer': {
      if (!options.model) throw new Error(`A ${role} agent needs "model" in its config file`);
      if (!options.hubUrl) throw new Error('A developer agent needs "hubUrl" in its config file');
      return developerRole(
        loadHarness(options.harness ?? `agents/${role}`),
        modelProvider(options),
        options.model,
        options.projects ?? 'config/projects',
        options.apiKeyEnv,
        memoryDir,
      );
    }
    default:
      throw new Error(`No handler is implemented for role ${role}`);
  }
}
