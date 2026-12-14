import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createLocalNylasStore } from './json-binding-store.mjs';

const validKey = /^[\x21-\x7e]{1,4096}$/;
const validId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

export async function loadManagedNylas(env, read = readFile) {
  if (Boolean(env.NYLAS_API_KEY) === Boolean(env.NYLAS_API_KEY_FILE))
    throw new Error('Configure exactly one Nylas credential source on the server.');
  const apiKey = (env.NYLAS_API_KEY || (await read(env.NYLAS_API_KEY_FILE, 'utf8'))).trim();
  const applicationId = env.NYLAS_CLIENT_ID?.trim();
  const region = env.NYLAS_REGION?.trim();
  if (
    !validId.test(applicationId || '') ||
    !['us', 'eu'].includes(region) ||
    !validKey.test(apiKey)
  )
    throw new Error('Invalid server-side Nylas configuration.');
  return { applicationId, region, apiKey };
}

export function createManagedNylasStore(directory, credentials) {
  const store = createLocalNylasStore(directory, 'grants.json');
  const { applicationId, region } = credentials;
  const revision = createHash('sha256').update(JSON.stringify(credentials)).digest('hex');
  const compatible = (record) =>
    record == null || (record.applicationId === applicationId && record.region === region);
  const safeAccounts = (accounts) => {
    if (!Array.isArray(accounts)) throw new Error('Invalid saved mailbox list.');
    return accounts.map(({ id, email, provider }) => {
      if (typeof id !== 'string' || !id || id.length > 1024)
        throw new Error('Invalid saved mailbox.');
      return {
        id,
        email: typeof email === 'string' ? email : null,
        provider: typeof provider === 'string' ? provider : null,
      };
    });
  };
  return {
    async read() {
      const row = await store.read();
      if (!compatible(row)) throw new Error('Saved mailboxes belong to another Nylas application.');
      return {
        ...credentials,
        name: 'Nylas',
        environment: row?.environment ?? null,
        revision,
        callback: row?.callback === 'registered' ? 'registered' : 'unknown',
        accounts: row ? safeAccounts(row.accounts) : [],
      };
    },
    async write(row) {
      if (!compatible(row) || row.revision !== revision) throw new Error('Configuration changed.');
      await store.write({
        applicationId,
        region,
        environment: row.environment ?? null,
        callback: row.callback === 'registered' ? 'registered' : 'unknown',
        accounts: safeAccounts(row.accounts),
      });
    },
  };
}
