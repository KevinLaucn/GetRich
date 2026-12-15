import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import {
  createNylasWebhookHandler,
  nylasWebhookMaxBytes,
} from '../../app/backend/legacy-node/src/modules/integrations/nylas-webhook.mjs';
import { createNylasWebhookWorker } from '../../app/backend/legacy-node/src/modules/integrations/nylas-webhook-worker.mjs';

const secret = 'synthetic-webhook-key-for-tests';
const applicationId = 'fixture-app';
const source = (type = 'message.created', app = applicationId) => ({
  specversion: '1.0',
  id: 'fixture-delivery-1',
  type,
  data: {
    application_id: app,
    object: { id: 'fixture-message', grant_id: 'fixture-grant', body: 'not queued' },
  },
});
const sign = (raw) => createHmac('sha256', secret).update(raw).digest('hex');

async function http(t, handler) {
  const server = createServer((req, res) => void handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port + '/webhooks/nylas';
}
const send = (url, body, signature = sign(body), headers = {}) =>
  fetch(url, { method: 'POST', body, headers: { 'X-Nylas-Signature': signature, ...headers } });

test('Nylas webhook challenge returns the exact token without a signing secret', async (t) => {
  const url = await http(t, createNylasWebhookHandler({ applicationId, enqueue: assert.fail }));
  const res = await fetch(url + '?challenge=verify-123');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'verify-123');
  assert.equal((await fetch(url)).status, 400);
  assert.equal((await fetch(url + '?challenge=one&challenge=two')).status, 400);
  assert.equal((await fetch(url + '/other?challenge=one')).status, 404);
  assert.equal((await send(url, JSON.stringify(source()))).status, 503);
});

test('verify raw webhook bytes; compressed and metadata events enqueue only scope and references', async (t) => {
  const jobs = [];
  const url = await http(
    t,
    createNylasWebhookHandler({ secret, applicationId, enqueue: async (e) => jobs.push(e) }),
  );
  const original = JSON.stringify(source('message.created.truncated'));
  assert.equal((await send(url, original, 'invalid')).status, 401);
  assert.equal(
    (await send(url, JSON.stringify(source('message.updated')), sign(original))).status,
    401,
  );
  assert.equal(
    (await send(url, JSON.stringify(source('message.created', 'other-app')))).status,
    204,
  );
  assert.equal((await send(url, JSON.stringify(source('calendar.created')))).status, 204);
  assert.equal(jobs.length, 0);
  assert.equal((await send(url, original)).status, 204);
  const gzip = gzipSync(JSON.stringify(source('message.updated.metadata')));
  assert.equal((await send(url, gzip, sign(gzip), { 'Content-Encoding': 'gzip' })).status, 204);
  assert.deepEqual(
    jobs.map(({ kind }) => kind),
    ['message.created', 'message.updated'],
  );
  assert.deepEqual(jobs[0], {
    grant: 'fixture-grant',
    message: 'fixture-message',
    kind: 'message.created',
    digest: jobs[1].digest,
  });
  assert.match(jobs[0].digest, /^[a-f0-9]{64}$/);
  const oversize = Buffer.alloc(nylasWebhookMaxBytes + 1);
  const oversizeStatus = await new Promise((resolve, reject) => {
    const req = httpRequest(
      url,
      {
        method: 'POST',
        headers: {
          'X-Nylas-Signature': sign(oversize),
          'Content-Length': String(oversize.length),
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    // Server replies 413 with Connection: close before draining the full body.
    req.on('error', (err) => {
      if (err?.code !== 'ECONNRESET') reject(err);
    });
    req.end(oversize);
  });
  assert.equal(oversizeStatus, 413);
});

test('receipt only acknowledges after durable enqueue; storage errors are retryable', async (t) => {
  let stored = false;
  const url = await http(
    t,
    createNylasWebhookHandler({
      secret,
      applicationId,
      enqueue: async () => {
        if (!stored) throw new Error('offline');
      },
    }),
  );
  const body = JSON.stringify(source());
  const response = await send(url, body);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Retry-After'), '15');
  assert.equal(await response.text(), '');
  stored = true;
  assert.equal((await send(url, body)).status, 204);
});

test('worker fetches authoritative message, retries temporary errors and only hides confirmed deletions', async () => {
  const now = Date.parse('2026-01-01T00:01:00Z');
  const writes = [],
    hidden = [],
    outcomes = [];
  const base = {
    id: 'fixture-job',
    grant_ref: 'fixture-grant',
    email: 'fixture@example.test',
    message_ref: 'fixture-message',
    kind: 'message.created',
    attempts: 1,
    received_at: '2026-01-01T00:00:00Z',
  };
  let mode = 'found',
    next = base;
  const worker = createNylasWebhookWorker({
    settings: { applicationId, region: 'us' },
    now: () => now,
    log: () => {},
    queue: {
      claim: async () => next,
      finish: async (...args) => outcomes.push(args),
    },
    client: {
      async message(_settings, grant, id) {
        assert.equal(grant, base.grant_ref);
        assert.equal(id, base.message_ref);
        if (mode === 'limited')
          throw Object.assign(new Error(), { code: 'provider_limit', retryAfter: '40' });
        if (mode === 'missing') throw Object.assign(new Error(), { code: 'provider_not_found' });
        return { data: { id, thread_id: 'fixture-thread', body: '<p>Original body</p>' } };
      },
    },
    archive: {
      write: async (...args) => writes.push(args),
      markMissing: async (...args) => hidden.push(args),
    },
  });
  await worker.runOne();
  assert.equal(writes[0][2].body, '<p>Original body</p>');
  assert.equal(outcomes[0].length, 2);
  mode = 'limited';
  await worker.runOne();
  assert.deepEqual(outcomes[1].slice(2), ['2026-01-01T00:01:40.000Z', 'provider_limit']);
  mode = 'missing';
  await worker.runOne();
  assert.equal(hidden.length, 0);
  next = { ...base, kind: 'message.deleted' };
  await worker.runOne();
  assert.deepEqual(hidden[0].slice(2), ['fixture-message', '2026-01-01T00:00:00.000Z']);
  assert.equal(outcomes[3].length, 2);
});
