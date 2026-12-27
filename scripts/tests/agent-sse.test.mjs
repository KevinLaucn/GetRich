import assert from 'node:assert/strict';
import test from 'node:test';
import { consumeAgentSseFrames } from '../../app/frontend/src/services/agent/sse-parser.ts';

const encoder = new TextEncoder();
const runId = '9c7c36cd-cb48-4b24-87f8-f71f5dc2a0bb';
const sessionId = '13a572ef-15cd-4b22-a208-26caa3b8f43b';
const messageId = 'da84ebfa-51fe-4fc3-861c-b91120da9dd3';
const event = (sequence, type, extra = {}) => ({
  type,
  runId,
  sessionId,
  messageId,
  sequence,
  timestamp: '2026-12-18T00:00:00.000000Z',
  ...extra,
});
const frame = (value, newline = '\n') => `data: ${JSON.stringify(value)}${newline}${newline}`;
const stream = (chunks) =>
  new ReadableStream({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(chunk));
      controller.close();
    },
  });
async function collect(chunks) {
  const events = [];
  await consumeAgentSseFrames(stream(chunks), (ev) => events.push(ev));
  return events;
}

test('SSE decoder handles split UTF-8 and CRLF delimiters, multiline data, multiple events and heartbeats', async () => {
  const text = event(2, 'text_delta', { text: '你好，搞钱办 🚀 ' });
  const usage = event(3, 'usage_updated', {
    usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 2 },
  });
  const raw =
    ': keepalive\r\n\r\n' +
    frame(event(1, 'started'), '\r\n') +
    'event: message\r\ndata: ' +
    JSON.stringify(text).replace(',"text":', ',\r\ndata: "text":') +
    '\r\n\r\n' +
    frame(usage, '\r') +
    frame(event(4, 'completed'), '\n');
  // Every possible boundary, including inside multibyte code points and CRLF.
  const bytes = encoder.encode(raw);
  const events = await collect(Array.from(bytes, (_, i) => bytes.slice(i, i + 1)));
  assert.deepEqual(events, [event(1, 'started'), text, usage, event(4, 'completed')]);
});

test('malformed JSON / variant / required fields are skipped, including malformed terminal events', async () => {
  const invalid = [
    'data: not json\n\n',
    frame(event(2, 'unknown')),
    frame(event(-1, 'text_delta', { text: 'invalid sequence' })),
    frame(event(2, 'text_delta', { text: 123 })),
    frame(event(2, 'text_delta', { text: 'invalid ID', runId: 'not-a-uuid' })),
    frame(event(2, 'failed', { error: { code: 'x' } })),
    frame(event(2, 'text_delta', { sequence: '2', text: 'not a wire integer' })),
    frame(event(2, 'usage_updated', { usage: { inputTokens: '42' } })),
  ].join('');
  const good = event(2, 'text_delta', { text: 'valid' });
  assert.deepEqual(
    await collect([
      encoder.encode(
        frame(event(1, 'started')) + invalid + frame(good) + frame(event(3, 'completed')),
      ),
    ]),
    [event(1, 'started'), good, event(3, 'completed')],
  );
});

test('duplicate, out-of-order and cross-run events cannot mutate a turn; terminal is delivered once', async () => {
  const events = [
    event(1, 'started'),
    event(3, 'text_delta', { text: 'accepted gap' }),
    event(2, 'text_delta', { text: 'older' }),
    event(4, 'started'),
    event(3, 'text_delta', { text: 'duplicate' }),
    event(4, 'text_delta', { text: 'foreign', sessionId: runId }),
    event(4, 'completed'),
    event(5, 'text_delta', { text: 'after terminal' }),
    event(6, 'cancelled'),
  ];
  assert.deepEqual(await collect([encoder.encode(events.map((value) => frame(value)).join(''))]), [
    events[0],
    events[1],
    events[6],
  ]);
});

test('EOF without complete frame does not deliver unfinished terminal', async () => {
  const start = event(1, 'started');
  const incomplete = frame(event(2, 'completed')).slice(0, -1);
  assert.deepEqual(await collect([encoder.encode(frame(start) + incomplete)]), [start]);
});

test(
  'aborting an idle stream cancels its pending read; no callback after cancellation',
  { timeout: 2000 },
  async () => {
    const controller = new AbortController();
    let cancelled = false;
    let readStarted;
    const reading = new Promise((resolve) => {
      readStarted = resolve;
    });
    const body = new ReadableStream(
      {
        pull() {
          readStarted();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const events = [];
    const consuming = consumeAgentSseFrames(body, (ev) => events.push(ev), controller.signal);
    await reading;
    controller.abort();
    await consuming;
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
    assert.deepEqual(events, []);
  },
);

test('aborting within a batched event callback does not deliver the rest of the chunk', async () => {
  const controller = new AbortController();
  const events = [];
  const start = event(1, 'started');
  const body = stream([encoder.encode(frame(start) + frame(event(2, 'completed')))]);
  await consumeAgentSseFrames(
    body,
    (ev) => {
      events.push(ev);
      controller.abort();
    },
    controller.signal,
  );
  assert.deepEqual(events, [start]);
});

test('terminal event releases an otherwise open stream', { timeout: 2000 }, async () => {
  const start = event(1, 'started');
  const done = event(2, 'failed', {
    error: { code: 'fixture', message: 'fixture', retryable: true },
  });
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(frame(start) + frame(done)));
    },
    cancel() {
      cancelled = true;
    },
  });
  const events = [];
  await consumeAgentSseFrames(body, (value) => events.push(value));
  assert.deepEqual(events, [start, done]);
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
});

test('actual Agent HTTP entry rejects malformed bodies and streams validated events without JSON response coercion', async (t) => {
  const { requestAgentRunStream } = await import('../../app/frontend/src/services/http-client.ts');
  const started = event(1, 'started');
  const done = event(2, 'completed');
  let contentType = 'text/event-stream; charset=utf-8';
  const transport = t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    assert.equal(new URL(request.url).pathname, '/api/account/agent/runs');
    assert.equal(request.method, 'POST');
    assert.deepEqual(await request.json(), { prompt: 'fixture' });
    return new Response(stream([encoder.encode(frame(started) + frame(done))]), {
      headers: { 'Content-Type': contentType },
    });
  });
  await assert.rejects(requestAgentRunStream({ prompt: 42 }), {
    status: 400,
    code: 'invalid_request',
  });
  assert.equal(transport.mock.callCount(), 0);
  const response = await requestAgentRunStream({ prompt: 'fixture' });
  const events = [];
  await consumeAgentSseFrames(response.body, (event) => events.push(event));
  assert.deepEqual(events, [started, done]);
  assert.equal(transport.mock.callCount(), 1);
  contentType = 'application/json';
  await assert.rejects(requestAgentRunStream({ prompt: 'fixture' }), { status: 502 });
  assert.equal(transport.mock.callCount(), 2);
});

test('existing foreground EventSource dispatches valid mail and workspace frames once, ignoring invalid frames', async (t) => {
  const { watchNotificationStream } =
    await import('../../app/frontend/src/services/http-client.ts');
  const { setActiveCacheScope, resetPersistentCacheScopeForTests } =
    await import('../../app/frontend/src/lib/query-client.ts');
  resetPersistentCacheScopeForTests();
  t.after(resetPersistentCacheScopeForTests);
  const oldSource = globalThis.EventSource;
  const oldLocation = globalThis.location;
  t.after(() => {
    globalThis.EventSource = oldSource;
    globalThis.location = oldLocation;
  });
  class FakeSource extends EventTarget {
    static instance;
    constructor(url) {
      super();
      this.url = url;
      FakeSource.instance = this;
    }
    close() {}
    send(name, value) {
      this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(value) }));
    }
  }
  globalThis.EventSource = FakeSource;
  globalThis.location = { origin: 'https://fixture.example' };
  setActiveCacheScope({
    serverOrigin: globalThis.location.origin,
    accountEmail: 'fixture@example.com',
    dataSource: 'live',
  });
  const mailEvents = [];
  const notificationEvents = [];
  const close = watchNotificationStream(
    (value) => mailEvents.push(value),
    (value) => notificationEvents.push(value),
  );
  t.after(close);
  const mail = {
    receipt: runId,
    id: 'fixture',
    title: 'mail',
    subtitle: 'subtitle',
    description: 'description',
    account: 'fixture',
    path: '/app/mail?thread=fixture',
  };
  const notification = {
    receipt: messageId,
    id: 'fixture',
    kind: 'task_reminder',
    workspaceScope: 'fixture',
    recipient: 'fixture@example.com',
    sourceAccountId: 'fixture',
    createdAt: '2026-12-18T00:00:00Z',
    title: 'task',
    description: 'description',
    previewRedacted: true,
    target: { type: 'task_detail', taskId: 'fixture' },
    path: '/app/tasks',
  };
  const source = FakeSource.instance;
  source.dispatchEvent(new MessageEvent('mail', { data: 'not json' }));
  source.send('mail', { ...mail, receipt: 'not-a-uuid' });
  source.send('mail', { ...mail, path: 'https://foreign.example/app/mail' });
  source.send('mail', { ...mail, unexpected: true });
  source.send('notification', { ...notification, kind: 'unknown' });
  source.send('notification', { ...notification, target: { type: 'task_detail' } });
  source.send('mail', mail);
  source.send('notification', notification);
  assert.deepEqual(mailEvents, [mail]);
  assert.deepEqual(notificationEvents, [notification]);
});
