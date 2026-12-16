import { QueryClient } from '@tanstack/react-query';
import { globalListScrollStore } from './list/scroll.ts';

export const cachePolicies = {
  staticConfig: { staleTime: 5 * 60_000, gcTime: 30 * 60_000 },
  integrationLifecycle: { staleTime: 60_000, gcTime: 15 * 60_000 },
  userPreferences: { staleTime: 2 * 60_000, gcTime: 20 * 60_000 },
  mailList: { staleTime: 20_000, gcTime: 10 * 60_000 },
  mailDetail: { staleTime: 60_000, gcTime: 15 * 60_000 },
  unreadCount: { staleTime: 15_000, gcTime: 5 * 60_000 },
  contactPicture: { staleTime: 10 * 60_000, gcTime: 30 * 60_000 },
  socialInbox: { staleTime: 15_000, gcTime: 10 * 60_000 },
  jobStatus: { staleTime: 2_000, gcTime: 5 * 60_000 },
} as const;

const mailListPrefix = (accountId: string) => ['mail', accountId, 'inbox'] as const;

export const queryKeys = {
  account: {
    all: ['account'] as const,
    session: () => ['account', 'session'] as const,
    preferences: (email: string) => ['account', 'preferences', email] as const,
  },
  integrations: {
    all: ['integrations'] as const,
    lifecycle: (scope: string) => ['integrations', 'lifecycle', scope] as const,
    provider: (scope: string, providerId: string) =>
      ['integrations', 'provider', scope, providerId] as const,
    nylasStatus: (scope: string) => ['integrations', 'nylas', 'status', scope] as const,
    nylasAccounts: (scope: string) => ['integrations', 'nylas', 'accounts', scope] as const,
  },
  mail: {
    all: ['mail'] as const,
    account: (accountId: string) => ['mail', accountId] as const,
    lists: mailListPrefix,
    inbox: (
      accountId: string,
      view: string,
      params?: { search?: string; filter?: string; sort?: string },
    ) =>
      [
        ...mailListPrefix(accountId),
        view,
        params?.search ?? '',
        params?.filter ?? '',
        params?.sort ?? '',
      ] as const,
    thread: (accountId: string, threadId: string) => ['mail', accountId, 'thread', threadId] as const,
    unreadCount: (accountId: string) => ['mail', accountId, 'unreadCount'] as const,
    totalCount: (accountId: string) => ['mail', accountId, 'totalCount'] as const,
    syncStatus: (accountId: string) => ['mail', accountId, 'syncStatus'] as const,
    contactPicture: (accountId: string, email: string) =>
      ['mail', accountId, 'contactPicture', email.trim().toLowerCase()] as const,
  },
  social: {
    all: ['social'] as const,
    config: (scope: string) => ['social', 'config', scope] as const,
    inbox: (scope: string) => ['social', 'inbox', scope] as const,
    messages: (scope: string, accountId: string, conversationId: string, cursor?: string) =>
      ['social', 'messages', scope, accountId, conversationId, cursor ?? ''] as const,
  },
  jobs: {
    all: ['jobs'] as const,
    status: (jobId: string) => ['jobs', 'status', jobId] as const,
  },
} as const;

export const appQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: cachePolicies.mailList.staleTime,
      gcTime: cachePolicies.mailList.gcTime,
      retry: 1,
      refetchOnWindowFocus: false,
      refetchOnReconnect: true,
    },
    mutations: {
      retry: 0,
    },
  },
});

export async function invalidateMailAfterSend(accountId: string, threadId?: string): Promise<void> {
  const { mail } = queryKeys;
  // Inactive folders stay cached and refetch on open. Total counts include a revision suffix.
  const keys = [mail.lists(accountId), mail.totalCount(accountId), mail.unreadCount(accountId)];
  const refreshes = keys.map((queryKey) => appQueryClient.invalidateQueries({ queryKey }));
  if (threadId) {
    refreshes.push(
      appQueryClient.invalidateQueries({ queryKey: mail.thread(accountId, threadId), exact: true }),
    );
  }
  await Promise.all(refreshes);
}

const QUERY_SYNC_CHANNEL = 'getrich-query-sync';
let syncChannel: BroadcastChannel | null = null;

function isSafeQueryKey(key: unknown): key is readonly (string | number | boolean)[] {
  return (
    Array.isArray(key) &&
    key.length > 0 &&
    key.length <= 12 &&
    key.every(
      (part) =>
        typeof part === 'string' || typeof part === 'number' || typeof part === 'boolean',
    )
  );
}

function ensureSyncChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  if (!syncChannel) {
    syncChannel = new BroadcastChannel(QUERY_SYNC_CHANNEL);
    syncChannel.addEventListener('message', (event: MessageEvent<{ type?: string; key?: unknown }>) => {
      if (event.data?.type === 'clear') {
        void appQueryClient.cancelQueries();
        appQueryClient.clear();
        globalListScrollStore.clear();
      } else if (event.data?.type === 'invalidate' && isSafeQueryKey(event.data.key)) {
        void appQueryClient.invalidateQueries({ queryKey: event.data.key });
      }
    });
  }
  return syncChannel;
}

if (typeof window !== 'undefined') {
  ensureSyncChannel();
}

export function broadcastQueryInvalidation(queryKey: readonly unknown[]): void {
  if (!isSafeQueryKey(queryKey)) return;
  ensureSyncChannel()?.postMessage({ type: 'invalidate', key: queryKey });
}

export function clearSessionQueryCache(broadcast = false): void {
  void appQueryClient.cancelQueries();
  appQueryClient.clear();
  globalListScrollStore.clear();
  if (broadcast) {
    ensureSyncChannel()?.postMessage({ type: 'clear' });
  }
}

export function disposeQuerySyncChannel(): void {
  syncChannel?.close();
  syncChannel = null;
}
