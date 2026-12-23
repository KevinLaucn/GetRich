import { defineConfig, loadEnv } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('./', import.meta.url));

export default defineConfig(({ mode }) => {
  const desktopRelease = mode === 'desktop';
  const useAccountApi =
    process.env.FACAI_ACCOUNT_API_BUILD === '1' ||
    (process.env.FACAI_RUNTIME === 'docker' && process.env.FACAI_PREVIEW_MODE === 'development');
  return {
    root,
    define: {
      __FACAI_LOCAL_ACCOUNT_API__: JSON.stringify(useAccountApi),
      __GETRICH_PRODUCTION_BUILD__: JSON.stringify(desktopRelease || process.env.GETRICH_PRODUCTION_BUILD === '1'),
      __FACAI_DEMO_VERIFIER__: JSON.stringify(
        useAccountApi || desktopRelease ? '' : (loadEnv('demo', root, 'FACAI_DEMO_').FACAI_DEMO_VERIFIER ?? ''),
      ),
    },
    plugins: [react(), tailwindcss()],
    resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
    build: {
      outDir: fileURLToPath(new URL('../../dist', import.meta.url)),
      emptyOutDir: true,
    },
  };
});
