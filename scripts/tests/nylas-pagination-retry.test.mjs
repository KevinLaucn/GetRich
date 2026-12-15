import assert from 'node:assert/strict';
import test from 'node:test';
import {
  retryAfterSeconds,
  retryMailRead,
  waitForMailRetry,
} from '../../app/frontend/src/services/integrations/nylas-retry.ts';
import {
  readNylasInbox,
  sendNylasMessage,
} from '../../app/frontend/src/services/integrations/nylas.ts';

const account = 'a'.repeat(64);
const cursor = 'b'.repeat(64);
const nextCursor = 'c'.repeat(64);

const limited = (retryAfter = 0) =>
  Object.assign(new Error('Limited'), {
    code: 'provider_limit',
    retryAfter,
  });

test('mail reads wait for Retry-After and retry the same page without prefetching', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (request) => {
    calls.push({ url: request.url, request });
    return calls.length === 1
      ? Response.json({ error: 'provider_limit' }, { status: 429, headers: { 'Retry-After': '3' } })
      : Response.json({ threads: [], nextCursor });
  });
  const page = readNylasInbox(account, cursor);
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(2999);
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  const result = await page;
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, calls[1].url);
  assert.equal(new URL(calls[1].url, 'http://localhost').searchParams.get('cursor'), cursor);
  await new Promise(setImmediate);
  assert.equal(calls.length, 2);
  await readNylasInbox(account, result.nextCursor);
  assert.equal(calls.length, 3);
  assert.equal(new URL(calls[2].url, 'http://localhost').searchParams.get('cursor'), nextCursor);
});

test('persistent 429 has three bounded retries with exponential fallback', async () => {
  let calls = 0;
  const delays = [];
  await assert.rejects(
    retryMailRead(
      async () => {
        calls++;
        throw limited();
      },
      undefined,
      async (delay) => delays.push(delay),
    ),
    { code: 'provider_limit' },
  );
  assert.equal(calls, 4);
  assert.equal(delays.length, 3);
  for (const [index, delay] of delays.entries()) {
    assert.ok(delay >= 1000 * 2 ** index && delay < 1000 * 2 ** index + 250);
  }
});

test('leaving a mailbox cancels the retry delay and prevents another request', async () => {
  const controller = new AbortController();
  let calls = 0;
  const read = retryMailRead(async () => {
    calls++;
    throw limited(60);
  }, controller.signal);
  await new Promise(setImmediate);
  controller.abort();
  await assert.rejects(read, { name: 'AbortError' });
  assert.equal(calls, 1);
  await assert.rejects(async () => waitForMailRetry(60_000, controller.signal), {
    name: 'AbortError',
  });
});

test('non-rate-limit errors and mail writes never automatically retry', async (t) => {
  let calls = 0;
  await assert.rejects(
    retryMailRead(async () => {
      calls++;
      throw Object.assign(new Error('Denied'), { code: 'provider_auth' });
    }),
    { code: 'provider_auth' },
  );
  assert.equal(calls, 1);
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: 'provider_limit', retryAfter: 1 }, { status: 429 }),
  );
  await assert.rejects(sendNylasMessage(account, { kind: 'new', subject: 'Fixture', body: 'Hello', requestKey: 'test-only', to: [{ email: 'fixture@example.test' }] }), {
    code: 'provider_limit',
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test('Retry-After supports seconds, HTTP dates and missing or invalid headers', () => {
  const now = Date.parse('2026-12-14T00:00:00Z');
  assert.equal(retryAfterSeconds('15', now), 15);
  assert.equal(retryAfterSeconds('Mon, 14 Dec 2026 00:00:10 GMT', now), 10);
  assert.equal(retryAfterSeconds('Mon, 14 Dec 2026 00:00:00 GMT', now + 1000), 0);
  assert.equal(retryAfterSeconds(null, now), 0);
  assert.equal(retryAfterSeconds('invalid', now), 0);
});
