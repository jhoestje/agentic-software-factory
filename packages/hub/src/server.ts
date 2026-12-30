import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { AdoIntake, AdoIntakeWatcher } from './azuredevops-intake.js';
import { GitHubIntake, IntakeWatcher } from './github-intake.js';
import { CompositeIntake, type Intake } from './intake.js';
import { LimitsWatcher } from './limits.js';
import { MondayIntake, MondayIntakeWatcher } from './monday-intake.js';
import { GitHubPullRequests, ensurePullRequest } from './pull-requests.js';
import { RepoStore } from './repos.js';
import { AgentSpawner } from './spawn-agents.js';
import { HubStore } from './store.js';

// The Hub refuses to start when the limits file is missing or unusable, or when a present intake file is unusable.
const limitsPath = resolve(process.env.HUB_LIMITS ?? 'config/policies/limits.yaml');
const githubPath = resolve(process.env.HUB_GITHUB_INTAKE ?? 'config/intake/github.yaml');
const mondayPath = resolve(process.env.HUB_MONDAY_INTAKE ?? 'config/intake/monday.yaml');
const adoPath = resolve(process.env.HUB_ADO_INTAKE ?? 'config/intake/azuredevops.yaml');
let limits: LimitsWatcher;
let githubConfig: IntakeWatcher | undefined;
let mondayConfig: MondayIntakeWatcher | undefined;
let adoConfig: AdoIntakeWatcher | undefined;
try {
  limits = new LimitsWatcher(limitsPath);
  if (existsSync(githubPath)) githubConfig = new IntakeWatcher(githubPath);
  if (existsSync(mondayPath)) mondayConfig = new MondayIntakeWatcher(mondayPath);
  if (existsSync(adoPath)) adoConfig = new AdoIntakeWatcher(adoPath);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const databasePath = resolve(process.env.HUB_DB ?? 'data/hub.sqlite');
mkdirSync(dirname(databasePath), { recursive: true });

const store = new HubStore(databasePath, { crashRetries: limits.current.crash_retries });
const providers: { name: string; intake: Intake }[] = [];
const missing: string[] = [];
if (githubConfig) {
  const token = process.env.HUB_GITHUB_TOKEN;
  if (token) providers.push({ name: 'GitHub', intake: new GitHubIntake({ store, limits, config: githubConfig, token }) });
  else missing.push(`${githubPath} needs HUB_GITHUB_TOKEN`);
}
if (mondayConfig) {
  const token = process.env.HUB_MONDAY_TOKEN;
  if (token) providers.push({ name: 'monday.com', intake: new MondayIntake({ store, limits, config: mondayConfig, token }) });
  else missing.push(`${mondayPath} needs HUB_MONDAY_TOKEN`);
}
if (adoConfig) {
  const token = process.env.HUB_ADO_TOKEN;
  if (token) providers.push({ name: 'Azure DevOps', intake: new AdoIntake({ store, limits, config: adoConfig, token }) });
  else missing.push(`${adoPath} needs HUB_ADO_TOKEN`);
}
const intake = providers.length > 0 ? new CompositeIntake(providers.map(({ intake }) => intake)) : undefined;
const repos =
  (githubConfig ?? mondayConfig ?? adoConfig) &&
  new RepoStore({
    dir: resolve(dirname(databasePath), 'repos'),
    worktrees: process.env.HUB_WORKTREES ? resolve(process.env.HUB_WORKTREES) : undefined,
    allowed: () => [
      ...(githubConfig?.current.repositories ?? []),
      ...(mondayConfig?.current.repository ? [mondayConfig.current.repository] : []),
      ...(adoConfig?.current.repository ? [adoConfig.current.repository] : []),
    ],
    token: process.env.HUB_GITHUB_TOKEN,
  });
// Pull requests are opened through the same GitHub token; merging always stays with the human.
const pullRequests = process.env.HUB_GITHUB_TOKEN
  ? new GitHubPullRequests(process.env.HUB_GITHUB_TOKEN)
  : undefined;
// The chief of staff can bring a role's agent up through POST /jobs/:id/start-role.
// The spawned agent inherits this process's environment (JAVA_HOME, PATH, tokens
// for its model provider) — set them in the Hub's shell. Each agent gets its own
// console window; on a headless host it just runs detached.
const agentMain = resolve('packages/agent-runtime/dist/main.js');
const spawner = new AgentSpawner({
  store,
  agentsDir: resolve(process.env.HUB_AGENTS_DIR ?? 'config/agents'),
  spawn: (agentId, configPath) => {
    const child =
      process.platform === 'win32'
        ? spawn('cmd', ['/c', 'start', `"agent:${agentId}"`, 'cmd', '/k', 'node', agentMain, configPath], {
            detached: true,
            stdio: 'ignore',
          })
        : spawn('node', [agentMain, configPath], { detached: true, stdio: 'ignore' });
    child.unref();
  },
});
const app = buildApp(store, {
  webRoot: fileURLToPath(new URL('../../web/dist', import.meta.url)),
  limits,
  intake,
  repos,
  pullRequests,
  spawner,
});
// Stories that reached ready-for-review while the Hub was down still get their PR.
if (repos && pullRequests) {
  for (const story of store.listStories()) {
    void ensurePullRequest(store, repos, pullRequests, story.id, (message) => {
      console.log(message);
    });
  }
}
const sweep = setInterval(() => {
  store.releaseExpiredClaims();
}, 5_000);

app.addHook('onClose', async () => {
  clearInterval(sweep);
  await intake?.stop();
  store.close();
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void app.close());

const address = await app.listen({ host: '127.0.0.1', port: Number(process.env.HUB_PORT ?? 4100) });
console.log(`Hub listening on ${address}, database ${databasePath}, limits ${limitsPath}`);
if (intake) {
  const names = providers.map(({ name, intake: provider }) => `${name} as hub ${provider.id}`).join(', ');
  console.log(`Pulling stories from ${names}, worktrees in ${process.env.HUB_WORKTREES ?? resolve(dirname(databasePath), 'repos', 'worktrees')}`);
  for (const entry of missing) console.log(`Not set up: ${entry}`);
  void intake.start();
} else {
  console.log(`Not pulling stories: ${missing.join('; ') || 'no intake file exists'}`);
}
