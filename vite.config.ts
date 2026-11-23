import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Served from a sub-path of the site (preview route). Override with BASE=/ for a standalone deploy.
const base = process.env.BASE ?? '/app/beta/';

export default defineConfig({
  base,
  plugins: [react()],
  // shown in the footer, so a stale cached copy is easy to spot
  define: { __BUILD__: JSON.stringify(new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC') },
  build: { target: 'es2022', sourcemap: false, chunkSizeWarningLimit: 1500 },
});
