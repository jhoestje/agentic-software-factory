import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const hub = 'http://127.0.0.1:4100';

export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', proxy: { '/agents': hub, '/jobs': hub, '/roles': hub } },
});
