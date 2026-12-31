import type { SpawnOptions } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type StartRoleView } from '@factory/shared';
import { z } from 'zod';
import { withoutHubTokens } from './hub-tokens.js';
import { StoreError } from './store.js';
import type { HubStore } from './store.js';

const agentConfig = z.object({ id: z.string().min(1), role: z.string().min(1) });
type AgentConfig = z.infer<typeof agentConfig> & { path: string };

const DEFAULT_COOLDOWN_MS = 15_000;

/**
 * How to start an agent: in its own console window on Windows, detached
 * elsewhere. It gets the Hub's environment (PATH, JAVA_HOME, model provider
 * keys) except the Hub's own tokens.
 */
export function agentProcess(
  agentId: string, configPath: string, agentMain: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv,
): { command: string; args: string[]; options: SpawnOptions } {
  const options: SpawnOptions = { detached: true, stdio: 'ignore', env: withoutHubTokens(env) };
  return platform === 'win32'
    ? { command: 'cmd', args: ['/c', 'start', `"agent:${agentId}"`, 'cmd', '/k', 'node', agentMain, configPath], options }
    : { command: 'node', args: [agentMain, configPath], options };
}

/**
 * Brings a role's agent process up on the Hub host. The chief of staff names a
 * role; this class resolves the agent config, decides whether a spawn is
 * needed and calls the injected `spawn` — which owns the process and any
 * terminal window. The model never sees a command, a path or an env var.
 */
export class AgentSpawner {
  readonly #options: {
    readonly store: HubStore;
    readonly agentsDir: string;
    readonly spawn: (agentId: string, configPath: string) => void;
    readonly cooldownMs: number;
    readonly now: () => number;
  };
  /** Role → last spawn time, so a burst of calls cannot start duplicates before registration lands. */
  readonly #recent = new Map<string, number>();

  constructor(options: {
    store: HubStore;
    agentsDir: string;
    spawn: (agentId: string, configPath: string) => void;
    cooldownMs?: number;
    now?: () => number;
  }) {
    this.#options = { cooldownMs: DEFAULT_COOLDOWN_MS, now: Date.now, ...options };
  }

  start(role: string): StartRoleView {
    const online = this.#options.store
      .listAgents()
      .find((agent) => agent.role === role && agent.status === 'online');
    if (online) return { role, state: 'already-online', agent: online.id };
    const config = this.#configFor(role);
    const last = this.#recent.get(role);
    if (last !== undefined && this.#options.now() - last < this.#options.cooldownMs)
      return { role, state: 'starting', agent: config.id };
    this.#recent.set(role, this.#options.now());
    this.#options.spawn(config.id, config.path);
    return { role, state: 'started', agent: config.id };
  }

  /** The agent config naming `role` in the agents directory (each file carries its role). */
  #configFor(role: string): AgentConfig {
    let files: string[];
    try {
      files = readdirSync(this.#options.agentsDir).filter((name) => name.endsWith('.json'));
    } catch {
      throw new StoreError(503, `The agents directory ${this.#options.agentsDir} cannot be read`);
    }
    for (const file of files) {
      const path = join(this.#options.agentsDir, file);
      const parsed = agentConfig.safeParse(JSON.parse(readFileSync(path, 'utf8')));
      if (parsed.success && parsed.data.role === role) return { ...parsed.data, path };
    }
    throw new StoreError(404, `No agent config in ${this.#options.agentsDir} names role ${role}`);
  }
}
