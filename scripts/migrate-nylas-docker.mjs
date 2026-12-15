import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rename, writeFile, lstat, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createLocalNylasStore } from '../app/backend/legacy-node/src/integrations/nylas/json-binding-store.mjs';
import {
  createManagedNylasStore,
  loadManagedNylas,
} from '../app/backend/legacy-node/src/integrations/nylas/server-configured-bindings.mjs';

const source = join(homedir(), '.facai-nylas');
const target = resolve(process.argv[2] || join(homedir(), '.facai-zongju'));
if (/['"$\\\r\n]/u.test(target))
  throw new Error('Choose a path without shell or dotenv delimiters.');
await lstat(target).then(
  () => {
    throw new Error('Target already exists. Refusing to replace credentials or grants.');
  },
  (error) => {
    if (error.code !== 'ENOENT') throw error;
  },
);
const old = await createLocalNylasStore(source).read();
if (!old) throw new Error('No existing Nylas configuration to migrate.');
const credentials = await loadManagedNylas({
  NYLAS_CLIENT_ID: old.applicationId,
  NYLAS_REGION: old.region,
  NYLAS_API_KEY: old.apiKey,
});
process.umask(0o077);
const staging = await mkdtemp(join(dirname(target), '.facai-nylas-migrate-'));
try {
  const directory = join(staging, 'grants');
  await mkdir(directory, { mode: 0o700 });
  const managed = createManagedNylasStore(directory, credentials);
  const empty = await managed.read();
  await managed.write({
    ...empty,
    accounts: old.accounts ?? [],
    callback: old.callback,
    environment: old.environment,
  });
  await writeFile(join(staging, 'nylas_api_key'), credentials.apiKey + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  await writeFile(join(staging, 'facai_master_key'), randomBytes(32).toString('base64url') + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  await writeFile(
    join(staging, 'compose.env.example'),
    [
      'FACAI_MAIL_PROVIDER=nylas',
      'NYLAS_CLIENT_ID=' + credentials.applicationId,
      'NYLAS_REGION=' + credentials.region,
      'FACAI_UID=' + process.getuid(),
      'FACAI_GID=' + process.getgid(),
      "FACAI_APP_DATA_SOURCE='" + join(target, 'grants') + "'",
      "FACAI_PG_SECRET_FILE='" + join(homedir(), '.facai-db', 'postgres-password') + "'",
      "FACAI_MASTER_KEY_SOURCE='" + join(target, 'facai_master_key') + "'",
      "NYLAS_API_KEY_SOURCE='" + join(target, 'nylas_api_key') + "'",
      '',
    ].join('\n'),
    { flag: 'wx', mode: 0o600 },
  );
  await rename(staging, target);
  console.log(
    'Prepared Docker credential file and migrated authorization count:',
    (old.accounts ?? []).length,
  );
} finally {
  await rm(staging, { recursive: true, force: true });
}
