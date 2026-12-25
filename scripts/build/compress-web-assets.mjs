import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const assets = resolve(process.argv[2] ?? 'dist', 'assets');
const isBundle = /-[A-Za-z0-9_-]{6,}\.(?:js|css)$/;
const isVaultWasm = /^bitwarden_wasm_internal_bg-[A-Za-z0-9_-]{6,}\.wasm$/;
const brotliBinary = {params:{[constants.BROTLI_PARAM_MODE]:constants.BROTLI_MODE_GENERIC,[constants.BROTLI_PARAM_QUALITY]:constants.BROTLI_MAX_QUALITY}};
// This is paid once in the image build, never in response handling.
const brotliText = {
  params: {
    [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
    [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
  },
};

async function publishVariant(path, bytes) {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, bytes);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

let compressed = 0;

for (const entry of await readdir(assets, { withFileTypes: true })) {
  if (!entry.isFile() || (!isBundle.test(entry.name) && !isVaultWasm.test(entry.name))) continue;
  const file = resolve(assets, entry.name);
  const raw = await readFile(file);
  const variants =
    raw.length < 1024
      ? []
      : [
          ['br', brotliCompressSync(raw, isVaultWasm.test(entry.name) ? brotliBinary : brotliText)],
          ['gz', gzipSync(raw, { level: 9 })],
        ];
  for (const extension of ['br', 'gz']) {
    const bytes = variants.find(([suffix]) => suffix === extension)?.[1];
    if (bytes && bytes.length < raw.length) {
      await publishVariant(`${file}.${extension}`, bytes);
      compressed++;
    } else {
      await rm(`${file}.${extension}`, { force: true });
    }
  }
}
console.log(`Prepared ${compressed} static compressed variants in ${assets}`);
