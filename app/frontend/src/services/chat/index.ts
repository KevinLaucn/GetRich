import {
  requestAccountOperation,
  type ChatConnectionConversationsRequest,
  type ChatConnectionMessagesRequest,
  type ChatConnectionSendRequest,
  type ChatSendIntentQuery,
  type ChatResolveSendIntentRequest,
} from '@/services/http-client';

function invalidChatResponse() {
  return Object.assign(new Error('Invalid chat response'), { code: 'invalid_response', status: 502 });
}

function assertPageCursor(page: { hasMore: boolean; nextCursor?: string | null }, cursor?: string | null) {
  if (page.hasMore && (!page.nextCursor || page.nextCursor === cursor)) {
    throw Object.assign(new Error('Chat page cursor did not advance'), { code: 'inbox_page_changed', status: 409 });
  }
}

export async function fetchChatConnections(signal?: AbortSignal) {
  return requestAccountOperation('getConnections', { signal });
}

export async function fetchConnectionCapabilities(connectionId: string, signal?: AbortSignal) {
  return requestAccountOperation('getConnectionCapabilities', {
    path: { connection_id: connectionId },
    signal,
  });
}

export async function fetchConnectionConversations(
  body: ChatConnectionConversationsRequest,
  signal?: AbortSignal,
) {
  const page = await requestAccountOperation('postConnectionConversations', { body, signal });
  if (page.items.some((row) => row.connectionId !== body.connectionId || !row.externalThreadKey)) {
    throw invalidChatResponse();
  }
  assertPageCursor(page, body.cursor);
  return page;
}

export async function fetchConnectionMessages(
  body: ChatConnectionMessagesRequest,
  signal?: AbortSignal,
) {
  const page = await requestAccountOperation('postConnectionMessages', { body, signal });
  if (page.items.some((row) => row.connectionId !== body.connectionId || row.externalThreadKey !== body.externalThreadKey || !row.externalMessageId)) {
    throw invalidChatResponse();
  }
  assertPageCursor(page, body.cursor);
  return page;
}

export async function sendConnectionMessage(body: ChatConnectionSendRequest) {
  const receipt = await requestAccountOperation('postConnectionSend', { body });
  if (receipt.externalThreadKey !== body.externalThreadKey) throw invalidChatResponse();
  return receipt;
}

// The only implementation of internalMarkRead currently is the native endpoint.
export async function markConnectionRead(body: {
  connectionId: string;
  authGeneration: string;
  configurationRevision: string;
  externalThreadKey: string;
  seenMessageId: string;
}) {
  return requestAccountOperation('postNativeWebsiteMarkRead', { body });
}

export async function inspectConnectionSendIntent(body: ChatSendIntentQuery) {
  return requestAccountOperation('postConnectionSendIntent', { body });
}
export async function resolveConnectionSendIntent(body: ChatResolveSendIntentRequest) {
  return requestAccountOperation('postConnectionResolveSendIntent', { body });
}
