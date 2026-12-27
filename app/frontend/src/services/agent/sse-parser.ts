import type { AgentEvent } from '@/generated/api';
import { operationSchemaLoader } from '../../generated/api/validation-loader.gen.ts';

/**
 * Validate per-event JSON using the generated SSE operation contract. Keep the
 * reader local to this run and drop malformed or repeated frames without
 * reordering later valid events.
 */
export async function consumeAgentSseFrames(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: AgentEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();

  let ended = false;
  let terminal = false;
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  let last: AgentEvent | undefined;

  try {
    const schemas = await operationSchemaLoader('agentRunsStream')?.load();
    const schema = schemas?.responses['200']?.schema;
    if (!schema) throw new Error('missing_agent_sse_schema');

    const dispatch = () => {
      if (!dataLines.length || signal?.aborted) return;
      const json = dataLines.join('\n');
      dataLines = [];
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch {
        return;
      }
      if (!schema.safeParse(parsed).success) return;
      // The generated contract has validated the wire object, whose numeric
      // fields have the JSON types expected by the generated SDK.
      const event = parsed as AgentEvent;
      if (event.sequence <= 0) return;
      if (
        last &&
        (event.type === 'started' ||
          event.runId !== last.runId ||
          event.sessionId !== last.sessionId ||
          event.messageId !== last.messageId ||
          event.sequence <= last.sequence)
      )
        return;
      last = event;
      terminal =
        event.type === 'completed' || event.type === 'cancelled' || event.type === 'failed';
      onEvent(event);
    };

    const processBuffer = (eof = false) => {
      const newline = /\r\n?|\n/g;
      let cursor = 0;
      let match: RegExpExecArray | null;
      while (!terminal && !signal?.aborted && (match = newline.exec(buffer))) {
        // Preserve a trailing CR until LF (if any) arrives in the next chunk.
        if (!eof && match[0] === '\r' && newline.lastIndex === buffer.length) break;
        const line = buffer.slice(cursor, match.index);
        cursor = newline.lastIndex;
        if (!line) dispatch();
        else if (line === 'data') dataLines.push('');
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
      }
      buffer = buffer.slice(cursor);
    };

    while (!terminal && !signal?.aborted) {
      const { done, value } = await reader.read();
      if (signal?.aborted) break;
      if (done) {
        ended = true;
        buffer += decoder.decode();
        processBuffer(true);
        // No blank line at EOF means the last event was incomplete. Never
        // interpret a truncated terminal message as a successful run.
        break;
      }
      if (value) {
        buffer += decoder.decode(value, { stream: true });
        processBuffer();
      }
    }
  } catch (error) {
    if (!signal?.aborted) throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (!ended) cancel();
    reader.releaseLock();
  }
}
