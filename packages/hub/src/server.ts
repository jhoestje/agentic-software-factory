import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { HubStore } from './store.js';

const databasePath = resolve(process.env.HUB_DB ?? 'data/hub.sqlite');
mkdirSync(dirname(databasePath), { recursive: true });

const store = new HubStore(databasePath);
const app = buildApp(store, { webRoot: fileURLToPath(new URL('../../web/dist', import.meta.url)) });
const sweep = setInterval(() => {
  store.releaseExpiredClaims();
}, 5_000);

app.addHook('onClose', () => {
  clearInterval(sweep);
  store.close();
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void app.close());

const address = await app.listen({ host: '127.0.0.1', port: Number(process.env.HUB_PORT ?? 4100) });
console.log(`Hub listening on ${address}, database ${databasePath}`);
