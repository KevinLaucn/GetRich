import { createManagedNylasStore, loadManagedNylas } from './server-configured-bindings.mjs';
import { openWorkspacePostgres } from '../../core/workspace-postgres.mjs';
import { createPostgresNylasStore } from './postgres-bindings.mjs';

// Explicit one-time import, never called on application start. No output of
// mailbox addresses or grant IDs, and no modification of the source file.
async function migrate() {
  const credentials = await loadManagedNylas(process.env);
  const legacy = createManagedNylasStore(
    process.env.FACAI_APP_DATA_DIR || '/data/app',
    credentials,
  );
  const { accounts } = await legacy.read();
  if (!accounts.length) throw new Error('No old mailbox bindings.');
  const pool = await openWorkspacePostgres();
  try {
    const store = createPostgresNylasStore(pool, credentials);
    await store.importAccounts(accounts);
    const saved = await store.read();
    if (!accounts.every(({ id }) => saved.accounts.some((row) => row.id === id)))
      throw new Error('Mailbox import did not verify.');
    console.log('Mailbox bindings migrated and verified: ' + accounts.length);
  } finally {
    await pool.end();
  }
}

await migrate().catch(() => {
  console.error('Mailbox binding import failed; the private source was not changed.');
  process.exitCode = 1;
});
