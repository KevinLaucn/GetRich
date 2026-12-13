import { defineConfig, loadEnv } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('./', import.meta.url));

export default defineConfig(() => ({
  root,
  define: {
    __FACAI_DEMO_VERIFIER__: JSON.stringify(
      loadEnv('demo', root, 'FACAI_DEMO_').FACAI_DEMO_VERIFIER ?? '',
    ),
  },
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: {
    outDir: fileURLToPath(new URL('../dist', import.meta.url)),
    emptyOutDir: true,
  },
}));
