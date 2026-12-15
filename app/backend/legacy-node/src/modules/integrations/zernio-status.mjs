import { readFile } from 'node:fs/promises';
import { createZernioClient } from '../../integrations/zernio/client.mjs';

export async function readZernioKey(env = process.env) {
  if (env.ZERNIO_API_KEY_FILE) {
    const fileKey = (await readFile(env.ZERNIO_API_KEY_FILE, 'utf8')).trim();
    if (fileKey) return fileKey;
  }
  return env.ZERNIO_API_KEY?.trim() ?? '';
}

export function createZernioStatus({
  readKey = readZernioKey,
  createClient = createZernioClient,
} = {}) {
  let pending;
  return function checkZernioStatus() {
    if (!pending) {
      pending = (async () => {
        try {
          const apiKey = await readKey();
          if (!apiKey) return { state: 'not_configured' };
          return await createClient({ apiKey }).checkConnection();
        } catch {
          return { state: 'unavailable' };
        }
      })().finally(() => {
        pending = null;
      });
    }
    return pending;
  };
}
