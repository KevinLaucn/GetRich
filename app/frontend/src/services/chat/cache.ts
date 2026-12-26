import type { QueryClient } from '@tanstack/react-query';
import {
  appQueryClient, broadcastQueryInvalidation, getActiveCacheScopeKey, getMemoryCacheScope, queryKeys,
} from '@/lib/query-client';
import type { ChannelConnection, WorkspaceNotificationPayload } from '@/services/http-client';

// Scope prefixes deliberately omit the session generation, so an event can
// invalidate the same authenticated workspace in other tabs. Actual cache
// entries additionally include both the generation and provider authorization.
export async function refreshChatKeys(keys: readonly (readonly unknown[])[], queryClient: QueryClient = appQueryClient) {
  const scope = getMemoryCacheScope();
  await Promise.all(keys.map((queryKey) => queryClient.cancelQueries({ queryKey })));
  if (getMemoryCacheScope() !== scope) return;
  await Promise.all(keys.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
}

export function refreshChatConnection(connectionId: string, thread?: string, refreshDirectory = false) {
  const scope = getActiveCacheScopeKey();
  if (!scope) return;
  const keys = [
    queryKeys.social.connectionInboxScope(scope, connectionId),
    ...(thread ? [queryKeys.social.connectionMessagesScope(scope, connectionId, thread)] : []),
    ...(refreshDirectory ? [queryKeys.social.connections(scope)] : []),
  ];
  void refreshChatKeys(keys);
  keys.forEach(broadcastQueryInvalidation);
}

export function invalidateChatNotification(target: WorkspaceNotificationPayload['target']) {
  const scope = getActiveCacheScopeKey();
  if (!scope) return;
  if (target.type === 'chat_connection_conversation') {
    // Only a missing/pending directory row needs a directory refresh. An
    // already verified event targets exactly its connection and thread.
    const directory = appQueryClient.getQueryData<ChannelConnection[]>(
      queryKeys.social.connections(scope, getMemoryCacheScope()),
    );
    const verified = directory?.some((item) => item.connectionId === target.connectionId && item.enabled &&
      item.authorizationState === 'authorized' && item.connectionState === 'connected');
    refreshChatConnection(target.connectionId, target.externalThreadKey, !verified);
    return;
  }
  if (target.type === 'chat_conversation') {
    const directory = appQueryClient.getQueryData<ChannelConnection[]>(
      queryKeys.social.connections(scope, getMemoryCacheScope()),
    );
    const connection = directory?.find((item) => item.provider === 'zernio' && item.providerAccountId === target.accountId);
    if (connection) refreshChatConnection(connection.connectionId, target.conversationId);
    else {
      const key = queryKeys.social.connections(scope);
      void refreshChatKeys([key]);
      broadcastQueryInvalidation(key);
    }
    const legacyKeys = [
      queryKeys.social.inbox(scope),
      queryKeys.social.messages(getMemoryCacheScope(), target.accountId, target.conversationId),
    ];
    void refreshChatKeys(legacyKeys);
    legacyKeys.forEach(broadcastQueryInvalidation);
    return;
  }
  const keys = [
    queryKeys.social.connections(scope), queryKeys.social.connectionInboxScope(scope),
    queryKeys.social.connectionMessagesScope(scope), queryKeys.social.inbox(scope),
    queryKeys.social.messageScope(getMemoryCacheScope()),
  ];
  void refreshChatKeys(keys);
  keys.forEach(broadcastQueryInvalidation);
}
