import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompressSync, brotliDecompressSync, constants, gunzipSync } from 'node:zlib';

const script = fileURLToPath(new URL('../build/compress-web-assets.mjs', import.meta.url));
const run = promisify(execFile);

test('Web build sidecars are lossless and do not change original assets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'getrich-compression-test-'));
  try {
    const assets = join(dir, 'assets');
    await mkdir(assets);
    const code = Buffer.from('export const 文本="邮件与设置";\n'.repeat(300));
    const file = join(assets, 'entry-abcdef.js');
    const tiny = join(assets, 'tiny-abcdef.css');
    await writeFile(file, code);
    await writeFile(tiny, 'a{}');
    await writeFile(tiny + '.br', 'stale');
    await writeFile(join(assets, 'runtime.js'), code);
    await run(process.execPath, [script, dir]);

    const br = await readFile(file + '.br');
    assert.deepEqual(br, brotliCompressSync(code, {
      params: {
        [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
      },
    }));
    assert.deepEqual(brotliDecompressSync(br), code);
    assert.deepEqual(gunzipSync(await readFile(file + '.gz')), code);
    assert.deepEqual(await readFile(file), code);
    assert.deepEqual((await readdir(assets)).sort(), [
      'entry-abcdef.js', 'entry-abcdef.js.br', 'entry-abcdef.js.gz', 'runtime.js', 'tiny-abcdef.css',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
