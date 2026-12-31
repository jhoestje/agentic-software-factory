import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentProcess, AgentSpawner, buildApp, HubStore, type Limits } from '@factory/hub';
import type { Job } from '@factory/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const limits: Limits = {
  plan_reworks: 2,
  verifier_rejections: 2,
  crash_retries: 1,
  developer_attempts: 5,
  plan_reworks_with_two_architects: 1,
};

let directory: string;
let agentsDir: string;
let store: HubStore;
let spawned: { agentId: string; configPath: string }[];
let now: number;
let agentSpawner: AgentSpawner;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'spawn-'));
  agentsDir = join(directory, 'agents');
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(agentsDir, 'developer-local.json'), JSON.stringify({ id: 'dev-1', role: 'developer', model: 'm' }));
  writeFileSync(join(agentsDir, 'critic-local.json'), JSON.stringify({ id: 'crit-1', role: 'critic', model: 'm' }));
  store = new HubStore(':memory:', { leaseMs: 1_000 });
  store.importStory({ title: 'T', description: 'D' }, {
    type: 'github-issue', id: 's-1', number: 1, url: 'https://x/1', repository: 'chef/tasks',
  }, limits);
  spawned = [];
  now = 100_000;
  agentSpawner = new AgentSpawner({
    store,
    agentsDir,
    spawn: (agentId, configPath) => spawned.push({ agentId, configPath }),
    now: () => now,
  });
});

afterEach(() => {
  store.close();
  rmSync(directory, { recursive: true });
});

const claim = (role = 'chief-of-staff'): { job: Job; sessionId: string } => {
  const sessionId = store.register({ id: `agent-${role}`, role, model: 'm', configHash: 'h' });
  const job = store.claim(`agent-${role}`, sessionId);
  if (!job) throw new Error(`Nothing to claim for ${role}`);
  return { job, sessionId };
};

describe('AgentSpawner', () => {
  it('does nothing for an online role, spawns once for an offline one, and cools down', () => {
    store.register({ id: 'crit-1', role: 'critic', model: 'm', configHash: 'h' });
    expect(agentSpawner.start('critic')).toEqual({ role: 'critic', state: 'already-online', agent: 'crit-1' });
    expect(spawned).toEqual([]);

    const first = agentSpawner.start('developer');
    expect(first).toEqual({ role: 'developer', state: 'started', agent: 'dev-1' });
    expect(spawned).toEqual([{ agentId: 'dev-1', configPath: join(agentsDir, 'developer-local.json') }]);
    // A second call while the process registers does not start a duplicate.
    expect(agentSpawner.start('developer')).toEqual({ role: 'developer', state: 'starting', agent: 'dev-1' });
    expect(spawned).toHaveLength(1);
    now += 16_000;
    expect(agentSpawner.start('developer').state).toBe('started');
    expect(spawned).toHaveLength(2);
  });

  it('fails cleanly for a role with no agent config or an unreadable directory', () => {
    expect(() => agentSpawner.start('verifier')).toThrow('No agent config');
    const broken = new AgentSpawner({ store, agentsDir: join(directory, 'missing'), spawn: () => {} });
    expect(() => broken.start('developer')).toThrow('cannot be read');
  });
});

describe('agentProcess', () => {
  it.each(['win32', 'linux'] as const)('starts the agent on %s without the tokens only the Hub may hold', (platform) => {
    const { command, args, options } = agentProcess('dev-1', 'dev.json', 'main.js', platform, {
      PATH: '/bin', JAVA_HOME: '/java', OPENAI_API_KEY: 'model-key',
      HUB_GITHUB_TOKEN: 'github-secret', Hub_Monday_Token: 'monday-secret', HUB_ADO_TOKEN: 'ado-secret',
    });
    expect(command).toBe(platform === 'win32' ? 'cmd' : 'node');
    expect(args.slice(-2)).toEqual(['main.js', 'dev.json']);
    expect(options).toEqual({
      detached: true, stdio: 'ignore', env: { PATH: '/bin', JAVA_HOME: '/java', OPENAI_API_KEY: 'model-key' },
    });
  });
});

describe('the start-role route', () => {
  const call = (job: Job, sessionId: string, role: string, withSpawner = true) =>
    buildApp(store, { limits: { current: limits }, ...(withSpawner && { spawner: agentSpawner }) }).inject({
      method: 'POST', url: `/jobs/${String(job.id)}/start-role`,
      payload: { sessionId, attempt: job.attempt, role },
    });

  it('lets the owning triage job start a role and refuses everyone else', async () => {
    const { job, sessionId } = claim();
    // Unknown role, wrong session and a Hub without a spawner are refused first.
    expect((await call(job, sessionId, 'wizard')).statusCode).toBe(404);
    expect((await call(job, 'wrong-session', 'critic')).statusCode).toBe(409);
    expect((await call(job, sessionId, 'developer', false)).statusCode).toBe(503);
    const started = await call(job, sessionId, 'developer');
    expect(started.statusCode).toBe(200);
    expect(started.json()).toEqual({ role: 'developer', state: 'started', agent: 'dev-1' });
    expect(spawned).toHaveLength(1);
    // A job that is not triage may not start roles.
    store.report(job.id, {
      sessionId, attempt: job.attempt,
      outcome: { state: 'done', result: { outcome: 'ready', acceptanceCriteria: ['x'], reasons: [], inferred: [] } },
    });
    const architect = claim('architect');
    expect((await call(architect.job, architect.sessionId, 'developer')).statusCode).toBe(400);
  });
});
