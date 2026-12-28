import { existsSync, mkdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { GitHubIntake, IntakeWatcher } from './github-intake.js';
import { LimitsWatcher } from './limits.js';
import { RepoStore } from './repos.js';
import { HubStore } from './store.js';

// The Hub refuses to start when the limits file is missing or unusable, or when the optional intake file is unusable.
const limitsPath = resolve(process.env.HUB_LIMITS ?? 'config/policies/limits.yaml');
const intakePath = resolve(process.env.HUB_GITHUB_INTAKE ?? 'config/intake/github.yaml');
let limits: LimitsWatcher;
let intakeConfig: IntakeWatcher | undefined;
try {
  limits = new LimitsWatcher(limitsPath);
  if (existsSync(intakePath)) intakeConfig = new IntakeWatcher(intakePath);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const databasePath = resolve(process.env.HUB_DB ?? 'data/hub.sqlite');
mkdirSync(dirname(databasePath), { recursive: true });

const store = new HubStore(databasePath, { crashRetries: limits.current.crash_retries });
const token = process.env.HUB_GITHUB_TOKEN;
const hubId = process.env.HUB_ID ?? hostname();
const intake = intakeConfig && token ? new GitHubIntake({ store, limits, config: intakeConfig, token, hubId }) : undefined;
const repos =
  intakeConfig &&
  new RepoStore({
    dir: resolve(dirname(databasePath), 'repos'),
    worktrees: process.env.HUB_WORKTREES ? resolve(process.env.HUB_WORKTREES) : undefined,
    allowed: () => intakeConfig.current.repositories,
    token,
  });
const app = buildApp(store, { webRoot: fileURLToPath(new URL('../../web/dist', import.meta.url)), limits, intake, repos });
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
  console.log(`Pulling stories from GitHub with ${intakePath} as hub ${hubId}, worktrees in ${process.env.HUB_WORKTREES ?? resolve(dirname(databasePath), 'repos', 'worktrees')}`);
  void intake.start();
} else {
  console.log(`Not pulling stories from GitHub: ${intakeConfig ? 'HUB_GITHUB_TOKEN is not set' : `${intakePath} does not exist`}`);
}
