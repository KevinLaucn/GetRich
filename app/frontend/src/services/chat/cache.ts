import type { QueryClient } from '@tanstack/react-query';
import {
  appQueryClient, broadcastQueryInvalidation, getActiveCacheScopeKey, getMemoryCacheScope, queryKeys,
} from '@/lib/query-client';
import type { ChatConnectionsResponse, WorkspaceNotificationPayload } from '@/services/http-client';

// An explicit change can mean a withdrawal. Preserve an open thread while
// reconciling, but never paint an invalidated snapshot on the next open.
// This also covers cross-window invalidations and leaving mid-refresh.
const historyCache = appQueryClient.getQueryCache();
const stopHistoryWatch = historyCache.subscribe((event) => {
  if (event.type !== 'observerRemoved' && !(event.type === 'updated' && event.action.type === 'invalidate')) return;
  const { query } = event;
  if (query.queryKey[0] === 'social' && query.queryKey[1] === 'connectionMessages' &&
      query.state.isInvalidated && !query.getObserversCount()) historyCache.remove(query);
});
if (import.meta.hot) import.meta.hot.dispose(stopHistoryWatch);

// Transport health is not provider health. Slow the bounded polling fallback
// only for a connection that recently delivered an actual notification while
// the foreground stream is open. Desktop/unknown providers remain on 30s.
let transportScope = '';
let transportOpen = false;
let transportVersion = 0;
const lastNotification = new Map<string, number>();
const transportListeners = new Set<() => void>();
const publishTransport = () => {
  transportVersion++;
  transportListeners.forEach((listener) => listener());
};
export const subscribeChatTransport = (listener: () => void) => {
  transportListeners.add(listener);
  return () => { transportListeners.delete(listener); };
};
export const chatTransportVersion = () => transportVersion;
export const chatTransportOpen = () => transportScope === getMemoryCacheScope() && transportOpen;
export function setChatTransportHealth(scope: string, open: boolean) {
  if (scope !== getMemoryCacheScope()) return;
  if (scope !== transportScope) {
    transportScope = scope;
    transportOpen = false;
    lastNotification.clear();
  }
  if (transportOpen === open) return;
  transportOpen = open;
  publishTransport();
}
function observeChatNotification(connectionId: string) {
  if (!chatTransportOpen()) return;
  lastNotification.set(connectionId, Date.now());
  publishTransport();
}
export function chatPollingInterval(connectionId: string): number {
  return chatTransportOpen() && Date.now() - (lastNotification.get(connectionId) ?? 0) < 5 * 60_000
    ? 90_000 : 30_000;
}
// Coalesce local, Redis and foreground hints. Re-fetch the directory first so
// only connections whose authoritative revisions moved refresh their data.
let pendingDirectory: { memory: string; timer: ReturnType<typeof setTimeout> } | undefined;
export function requestChatSync() {
  const scope = getActiveCacheScopeKey();
  const memory = getMemoryCacheScope();
  if (!scope || pendingDirectory?.memory === memory) return;
  clearTimeout(pendingDirectory?.timer);
  const timer = setTimeout(() => {
    pendingDirectory = undefined;
    if (memory !== getMemoryCacheScope()) return;
    void appQueryClient.invalidateQueries({ queryKey: queryKeys.social.connections(scope) });
  }, 80);
  pendingDirectory = { memory, timer };
}

export function broadcastChatDirectoryChange() {
  const scope = getActiveCacheScopeKey();
  if (!scope) return;
  broadcastQueryInvalidation(queryKeys.social.connections(scope));
}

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
    const directory = appQueryClient.getQueryData<ChatConnectionsResponse>(
      queryKeys.social.connections(scope, getMemoryCacheScope()),
    )?.connections;
    const verified = directory?.some((item) => item.connectionId === target.connectionId && item.enabled &&
      item.authorizationState === 'authorized' && item.connectionState === 'connected');
    observeChatNotification(target.connectionId);
    refreshChatConnection(target.connectionId, target.externalThreadKey, !verified);
    return;
  }
  if (target.type === 'chat_conversation') {
    const directory = appQueryClient.getQueryData<ChatConnectionsResponse>(
      queryKeys.social.connections(scope, getMemoryCacheScope()),
    )?.connections;
    const connection = directory?.find((item) => item.provider === 'zernio' && item.providerAccountId === target.accountId);
    if (connection) {
      observeChatNotification(connection.connectionId);
      refreshChatConnection(connection.connectionId, target.conversationId);
    }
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
