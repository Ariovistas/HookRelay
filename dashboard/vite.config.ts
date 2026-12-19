import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The built dashboard is served by the HookRelay API from ../public (same origin, strict CSP).
// `npm run dev` proxies API calls to a local `hookrelay serve --demo` on port 8080.
export default defineConfig({
  plugins: [react()],
  build: { outDir: '../public', emptyOutDir: true, sourcemap: false },
  server: { proxy: { '/api': 'http://127.0.0.1:8080', '/health': 'http://127.0.0.1:8080' } },
});
