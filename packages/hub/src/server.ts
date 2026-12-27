import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { LimitsWatcher } from './limits.js';
import { HubStore } from './store.js';

// The Hub refuses to start when the limits file is missing or unusable.
const limitsPath = resolve(process.env.HUB_LIMITS ?? 'config/policies/limits.yaml');
let limits: LimitsWatcher;
try {
  limits = new LimitsWatcher(limitsPath);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const databasePath = resolve(process.env.HUB_DB ?? 'data/hub.sqlite');
mkdirSync(dirname(databasePath), { recursive: true });

const store = new HubStore(databasePath, { crashRetries: limits.current.crash_retries });
const app = buildApp(store, { webRoot: fileURLToPath(new URL('../../web/dist', import.meta.url)), limits });
const sweep = setInterval(() => {
  store.releaseExpiredClaims();
}, 5_000);

app.addHook('onClose', () => {
  clearInterval(sweep);
  store.close();
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void app.close());

const address = await app.listen({ host: '127.0.0.1', port: Number(process.env.HUB_PORT ?? 4100) });
console.log(`Hub listening on ${address}, database ${databasePath}, limits ${limitsPath}`);
