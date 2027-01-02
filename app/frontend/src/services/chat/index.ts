import {
  requestAccountOperation, requestApi, uploadBinaryApi,
  type ChatAttachmentMeta, type ChatDownloadData, type ChatUploadData,
  type ChannelConnection,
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

export async function setChatStar(connection: ChannelConnection, externalThreadKey: string, starred: boolean) {
  const saved = await requestAccountOperation('postConnectionStar', {
    body: { ...connectionPrecondition(connection), externalThreadKey, starred },
  });
  if (saved.starred !== starred) throw invalidChatResponse();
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

export function waitForChatChange(cursor: string | undefined, signal: AbortSignal) {
  return requestAccountOperation('postConnectionChanges', { body: { cursor }, signal });
}

export async function fetchChatParticipant(connection: ChannelConnection, thread: string, peer: string, signal: AbortSignal) {
  const profile = await requestAccountOperation('postConnectionParticipant', {
    body: { ...connectionPrecondition(connection), externalThreadKey: thread },
    signal,
  });
  if (profile.externalId !== peer) throw invalidChatResponse();
  return profile;
}

export const connectionPrecondition = (connection: ChannelConnection) => ({
  connectionId: connection.connectionId,
  authGeneration: connection.authGeneration,
  configurationRevision: connection.configurationRevision,
});

export async function uploadChatAttachment(connection: ChannelConnection, thread: string, file: File) {
  const query: ChatUploadData['query'] = {
    ...connectionPrecondition(connection), externalThreadKey: thread, filename: file.name,
  };
  return uploadBinaryApi<ChatAttachmentMeta>('chatUpload', query, file, { contentType: 'application/octet-stream' });
}

export async function downloadChatAttachment(query: ChatDownloadData['query'], signal?: AbortSignal) {
  const { response } = await requestApi('chatDownload', { query, signal });
  if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream') {
    void response.body?.cancel().catch(() => {});
    if (!response.ok) throw Object.assign(new Error('Chat attachment unavailable'), { status: response.status });
    throw invalidChatResponse();
  }
  const blob = await response.blob();
  if (!blob.size || blob.size > 10 * 1024 * 1024) throw invalidChatResponse();
  const type = response.headers.get('x-chat-media-type') ?? '';
  // A pending remote file may have a misleading suffix. Only the verified
  // response may choose the download extension or opt into inline playback.
  const extensions: Record<string, string> = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4',
    'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav',
    'text/plain': 'txt', 'application/pdf': 'pdf', 'application/zip': 'zip',
  };
  if (!Object.hasOwn(extensions, type)) throw invalidChatResponse();
  const suffix = extensions[type];
  const verified = blob.slice(0, blob.size, type.startsWith('application/') ? 'application/octet-stream' : type);
  return { blob: verified, suffix };
}

interface ChatTarget {
  connection?: ChannelConnection;
  id: string;
  accountId: string;
}

// The only unscoped target is the old server's legacy inbox. An error on
// the current protocol must never select another transport.
export async function sendChatReply(target: ChatTarget, text: string, idempotencyKey: string, attachmentId?: string, interaction?: import('@/services/http-client').ChatInteraction) {
  if (!target.connection) {
    if (attachmentId || interaction) throw invalidChatResponse();
    await requestAccountOperation('socialInboxReply', {
      body: { accountId: target.accountId, conversationId: target.id, text, idempotencyKey },
    });
    return;
  }
  const receipt = await sendConnectionMessage({
    ...connectionPrecondition(target.connection), externalThreadKey: target.id, text, idempotencyKey, attachmentId, interaction,
  });
  if (['unknown', 'pending', 'sending'].includes(receipt.deliveryStatus)) {
    throw Object.assign(new Error('Send is unconfirmed'), { code: 'inbox_reply_unconfirmed' });
  }
  if (receipt.deliveryStatus === 'failed') {
    throw Object.assign(new Error('Send refused'), { code: 'inbox_reply_refused' });
  }
  return receipt;
}

export async function fetchChatHistory(target: ChatTarget, signal: AbortSignal, cursor?: string) {
  const { connection, id } = target;
  if (!connection) {
    return requestAccountOperation('socialInboxMessagesRead', {
      body: { accountId: target.accountId, conversationId: id, cursor }, signal,
    });
  }
  const page = await fetchConnectionMessages({
    ...connectionPrecondition(connection), externalThreadKey: id, cursor,
  }, signal);
  if (page.items.some((item) => item.provider !== connection.provider || item.channel !== connection.channel)) {
    throw invalidChatResponse();
  }
  return {
    messages: page.items.filter((item) => item.visibility === 'public').map((message) => ({
      id: message.externalMessageId, messageId: message.messageId, direction: message.direction,
      outgoing: message.direction === 'outbound', text: message.deleted ? '消息已删除' : message.text,
      sentAt: message.sentAt, deliveryStatus: message.deleted ? 'deleted' : message.deliveryStatus,
      attachments: message.deleted ? [] : message.attachments,
      interaction: message.deleted ? undefined : message.interaction,
      canQuote: !message.deleted && message.canQuote, echo: !message.deleted && message.echo,
    })),
    replyWindow: page.replyWindow,
    historyEpoch: page.historyEpoch ?? undefined,
    nextCursor: page.hasMore ? page.nextCursor : null,
  };
}

export async function markConnectionRead(body: {
  connectionId: string;
  authGeneration: string;
  configurationRevision: string;
  externalThreadKey: string;
  seenMessageId: string;
}, connection: ChannelConnection) {
  // Old servers lack both the revision field and the generic mark-read operation.
  if (connection.changeRevision === undefined && connection.provider === 'native_website') {
    return requestAccountOperation('postNativeWebsiteMarkRead', { body });
  }
  return requestAccountOperation('postConnectionMarkRead', { body });
}

export async function inspectConnectionSendIntent(body: ChatSendIntentQuery) {
  return requestAccountOperation('postConnectionSendIntent', { body });
}
export async function resolveConnectionSendIntent(body: ChatResolveSendIntentRequest) {
  return requestAccountOperation('postConnectionResolveSendIntent', { body });
}
