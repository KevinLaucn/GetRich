import { defineConfig, loadEnv } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { isAbsolute } from 'node:path';
import { readFileSync } from 'node:fs';
import { publicDocumentPaths } from '../contracts/navigation/page-paths.mjs';

const root = fileURLToPath(new URL('./', import.meta.url));

export default defineConfig(({ mode }) => {
  const sourceCommit = process.env.GETRICH_SOURCE_COMMIT || process.env.GITHUB_SHA || '';
  const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
  const sourceRef = /^[a-f0-9]{40}$/i.test(sourceCommit) ? sourceCommit : `v${version}`;
  const desktopRelease = mode === 'desktop';
  // Production and desktop use the identical pinned SDK worker, bundled from source.
  // The explicit dev override remains available for local experiments only.
  const vaultProof = process.env.GETRICH_VAULT_PROTOTYPE === '1';
  const vaultWorker = process.env.GETRICH_VAULT_SDK_WORKER_PATH;
  if (vaultProof && (!vaultWorker || !isAbsolute(vaultWorker) || desktopRelease || process.env.CI || process.env.GETRICH_PRODUCTION_BUILD === '1')) {
    throw new Error('External Vault development worker is not permitted in a release build.');
  }
  const bundledVaultWorker = fileURLToPath(new URL('./src/features/vault/worker/native-worker.js', import.meta.url));
  const useAccountApi =
    process.env.FACAI_ACCOUNT_API_BUILD === '1' ||
    (process.env.FACAI_RUNTIME === 'docker' && process.env.FACAI_PREVIEW_MODE === 'development');
  return {
    root,
    define: {
      __GETRICH_CLIENT_SOURCE_URL__: JSON.stringify(`https://github.com/KevinLaucn/GetRich/tree/${sourceRef}/docs/notices/GETRICH-CLIENT-SOURCE.md`),
      __GETRICH_VAULT_PROTOTYPE__: JSON.stringify(vaultProof || desktopRelease || mode === 'production'),
      __FACAI_LOCAL_ACCOUNT_API__: JSON.stringify(useAccountApi),
      __GETRICH_PRODUCTION_BUILD__: JSON.stringify(desktopRelease || process.env.GETRICH_PRODUCTION_BUILD === '1'),
      __FACAI_DEMO_VERIFIER__: JSON.stringify(
        useAccountApi || desktopRelease ? '' : (loadEnv('demo', root, 'FACAI_DEMO_').FACAI_DEMO_VERIFIER ?? ''),
      ),
    },
    plugins: [react(), tailwindcss()],
    optimizeDeps: {
      // Pre-bundle dynamically imported attachment decoders so dev/CI sessions
      // do not trigger a mid-request Vite full-reload on first TIFF decode.
      include: ['utif'],
    },
    resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)), '@getrich/vault-sdk-worker?worker': (vaultProof ? vaultWorker : bundledVaultWorker) + '?worker' } },
    build: {
      rollupOptions: {
        input: ['index', ...Object.values(publicDocumentPaths).map((path) => path.slice(1))]
          .map((name) => fileURLToPath(new URL(`./${name}.html`, import.meta.url))),
      },
      outDir: fileURLToPath(new URL('../../dist', import.meta.url)),
      emptyOutDir: true,
    },
  };
});
