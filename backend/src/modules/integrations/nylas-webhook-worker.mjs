import { randomUUID } from 'node:crypto';

const maxAttempts = 8;
const retryableErrors = new Set([
  'provider_limit',
  'provider_unavailable',
  'provider_rejected',
  'provider_not_found',
  'invalid_response',
]);
const retryDelay = (error, attempts, now) => {
  const hint = error?.retryAfter;
  const seconds = /^\d{1,6}$/.test(hint ?? '') ? Number(hint) * 1000 : 0;
  return new Date(
    now + Math.max(seconds, Math.min(30 * 60_000, 15_000 * 2 ** (attempts - 1))),
  ).toISOString();
};

export function createNylasWebhookWorker({
  queue,
  archive,
  client,
  settings,
  now = Date.now,
  log = console.error,
}) {
  let busy = false;
  let lastPrune = 0;
  async function runOne() {
    if (busy) return false;
    busy = true;
    try {
      const token = randomUUID();
      const job = await queue.claim(token);
      if (!job) return false;
      const account = { id: job.grant_ref, email: job.email };
      const observed = new Date(now()).toISOString();
      let state;
      try {
        try {
          const { data } = await client.message(settings, account.id, job.message_ref);
          if (
            data?.id !== job.message_ref ||
            typeof data.thread_id !== 'string' ||
            !data.thread_id ||
            typeof data.body !== 'string'
          )
            throw Object.assign(new Error(), { code: 'invalid_response' });
          state = data;
        } catch (error) {
          if (job.kind !== 'message.deleted' || error?.code !== 'provider_not_found') throw error;
          // A notification alone is not enough to hide mail. Verify the current
          // upstream state and don't overwrite a row observed after receipt.
          await archive.markMissing(
            settings,
            account,
            job.message_ref,
            new Date(job.received_at).toISOString(),
          );
        }
        if (state) await archive.write(settings, account, state, observed);
      } catch (error) {
        const code =
          retryableErrors.has(error?.code) || error?.code === 'provider_auth'
            ? error.code
            : 'storage_error';
        if (job.attempts < maxAttempts && code !== 'provider_auth')
          await queue.finish(job.id, token, retryDelay(error, job.attempts, now()), code);
        else {
          await queue.finish(job.id, token, null, code);
          log('A Nylas webhook job exhausted retries; scheduled reconciliation remains active.');
        }
        return true;
      }
      await queue.finish(job.id, token);
      return true;
    } finally {
      busy = false;
    }
  }
  async function maintain() {
    if (now() - lastPrune >= 60 * 60_000) {
      lastPrune = now();
      await queue.prune();
    }
  }
  return { runOne, maintain };
}
