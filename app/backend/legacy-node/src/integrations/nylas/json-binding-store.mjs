import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function createLocalNylasStore(folder, basename = 'nylas.json') {
  const file = join(folder, basename);
  async function verify(path, directory) {
    const stat = await lstat(path);
    if (
      !(directory ? stat.isDirectory() : stat.isFile()) ||
      (stat.mode & 0o077) !== 0 ||
      stat.uid !== process.getuid()
    )
      throw new Error('insecure permissions');
  }
  return {
    async read() {
      try {
        await verify(folder, true);
        await verify(file, false);
        return JSON.parse(await readFile(file, 'utf8'));
      } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw e;
      }
    },
    async write(value) {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await verify(folder, true);
      const tmp = join(folder, '.nylas-' + randomBytes(12).toString('hex'));
      try {
        await writeFile(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
        await rename(tmp, file);
      } finally {
        await unlink(tmp).catch(() => {});
      }
    },
  };
}
