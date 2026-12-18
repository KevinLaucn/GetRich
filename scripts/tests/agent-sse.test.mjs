import assert from 'node:assert/strict';
import test from 'node:test';
import { consumeAgentSseFrames } from '../../app/frontend/src/services/agent/sse-parser.ts';

test('SSE decoder handles UTF-8 split across chunks, multi-event chunks, and heartbeats', async () => {
  const encoder = new TextEncoder();
  const payload1 = JSON.stringify({
    type: 'text_delta',
    runId: 'r1',
    sessionId: 's1',
    messageId: 'm1',
    sequence: 1,
    timestamp: '2026-12-18T00:00:00Z',
    text: '你好，搞钱办 🚀 ',
  });
  const payload2 = JSON.stringify({
    type: 'completed',
    runId: 'r1',
    sessionId: 's1',
    messageId: 'm1',
    sequence: 2,
    timestamp: '2026-12-18T00:00:01Z',
  });
  const raw = `: keepalive\n\ndata: ${payload1}\n\ndata: ${payload2}\n\n`;
  const bytes = encoder.encode(raw);

  // Split deliberately mid-UTF-8 multibyte sequence
  const chunks = [
    bytes.slice(0, 19),
    bytes.slice(19, 34),
    bytes.slice(34, 80),
    bytes.slice(80),
  ];

  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

  const events = [];
  await consumeAgentSseFrames(stream, (ev) => events.push(ev));

  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'text_delta');
  assert.equal(events[0].text, '你好，搞钱办 🚀 ');
  assert.equal(events[1].type, 'completed');
});
