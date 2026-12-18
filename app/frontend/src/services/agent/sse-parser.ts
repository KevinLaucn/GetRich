import type { AgentEvent } from '@/generated/api';

/**
 * Decodes SSE `data:` frames safely across arbitrary UTF-8 chunk splits,
 * multi-event chunks, heartbeat blank lines, and client cancellation.
 */
export async function consumeAgentSseFrames(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: AgentEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let buffer = '';

  const processBuffer = (flushAll = false) => {
    const normalized = buffer.replace(/\r\n/g, '\n');
    const frames = normalized.split('\n\n');
    if (!flushAll) {
      buffer = frames.pop() ?? '';
    } else {
      buffer = '';
    }
    for (const frame of frames) {
      const trimmed = frame.trim();
      if (!trimmed) continue;
      const dataLines: string[] = [];
      for (const line of trimmed.split('\n')) {
        if (line.startsWith(':')) continue;
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) continue;
      const rawJson = dataLines.join('\n');
      try {
        const parsed = JSON.parse(rawJson) as AgentEvent;
        onEvent(parsed);
      } catch {
        // Ignore malformed partial frame
      }
    }
  };

  try {
    while (true) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        processBuffer(true);
        break;
      }
      if (value) {
        buffer += decoder.decode(value, { stream: true });
        processBuffer(false);
      }
    }
  } finally {
    reader.releaseLock();
  }
}
