import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createNylasWebhookHandler } from '../backend/src/modules/integrations/nylas-webhook.mjs';
import {
  createNylasWebhookQueue,
  openNylasWebhookDb,
} from '../backend/src/integrations/nylas/webhook-store.mjs';

// Deployment and acceptance checklist: docs/nylas-webhook.md.
// Expose only the exact webhook path via HTTPS; never the mailbox application API.
const port = Number(process.env.PORT || 4182);
const applicationId = process.env.NYLAS_CLIENT_ID?.trim();
const region = process.env.NYLAS_REGION?.trim();
if (
  !Number.isInteger(port) ||
  port < 1024 ||
  port > 65535 ||
  !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(applicationId ?? '') ||
  !['us', 'eu'].includes(region)
)
  throw new Error('Invalid Nylas webhook configuration.');

const secret = (await readFile(process.env.NYLAS_WEBHOOK_SECRET_FILE, 'utf8')).trim();
if (secret && !/^[\x21-\x7e]{16,4096}$/.test(secret))
  throw new Error('Invalid Nylas webhook secret.');
const pool = await openNylasWebhookDb('ingress');
const queue = createNylasWebhookQueue(pool, { applicationId, region });
const handler = createNylasWebhookHandler({ secret, applicationId, enqueue: queue.enqueue });
const server = createServer(
  { requestTimeout: 10_000, headersTimeout: 5_000, maxHeaderSize: 8192 },
  (req, res) => void handler(req, res),
);
server.setTimeout(12_000, (socket) => socket.destroy());
server.listen(port, '0.0.0.0');
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => server.close(() => void pool.end()));
