import { createNylasClient } from '../backend/src/integrations/nylas/client.mjs';
import { createMailArchiveStore } from '../backend/src/integrations/nylas/mail-archive-store.mjs';
import { loadManagedNylas } from '../backend/src/integrations/nylas/server-configured-bindings.mjs';
import { createPostgresNylasStore } from '../backend/src/integrations/nylas/postgres-bindings.mjs';
import {
  createNylasWebhookQueue,
  openNylasWebhookDb,
} from '../backend/src/integrations/nylas/webhook-store.mjs';
import { createNylasMailSync } from '../backend/src/modules/integrations/nylas-mail-sync.mjs';
import { createNylasWebhookWorker } from '../backend/src/modules/integrations/nylas-webhook-worker.mjs';

const settings = await loadManagedNylas(process.env);
const pool = await openNylasWebhookDb('worker');
const client = createNylasClient();
const archive = createMailArchiveStore(pool);
const queue = createNylasWebhookQueue(pool, settings);
const worker = createNylasWebhookWorker({ queue, archive, client, settings });
const reconciliation = createNylasMailSync({
  webhookDestinationId: process.env.NYLAS_WEBHOOK_DESTINATION_ID?.trim(),
  archive,
  client,
  store: createPostgresNylasStore(pool, settings, { includeSignatures: false }),
});
// Deployment and acceptance checklist: docs/nylas-webhook.md.
// Keep the existing durable paging/checkpoints when webhooks are delayed or lost.
reconciliation.start();
let active,
  stopping = false,
  lastError = 0;
async function tick() {
  if (active || stopping) return;
  active = (async () => {
    try {
      await worker.runOne();
      await worker.maintain();
    } catch {
      if (Date.now() - lastError > 60_000) {
        lastError = Date.now();
        console.error('Nylas webhook queue is temporarily unavailable.');
      }
    }
  })();
  await active;
  active = null;
}
const timer = setInterval(() => void tick(), 1000);
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, async () => {
    stopping = true;
    clearInterval(timer);
    reconciliation.stop();
    await active;
    await pool.end();
  });
void tick();
