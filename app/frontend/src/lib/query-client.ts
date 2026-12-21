import { QueryClient, type InfiniteData } from '@tanstack/react-query';
import { globalListScrollStore } from './list/scroll.ts';
import { isDesktopRuntime, registerAuthoritativeInvalidationHandler, registerDesktopCacheScope } from './platform/index.ts';

export interface CacheScopeInput {
  serverOrigin?: string;
  accountEmail?: string | null;
  dataSource?: string;
}

export interface PersistentCachePolicy {
  readonly owner: string;
  readonly storage: 'localStorage';
  readonly schemaVersion: number;
  readonly staleTimeMs: number;
  readonly gcTimeMs: number;
  readonly diskTtlMs: number;
  readonly allowedFields: readonly string[];
  readonly invalidationTriggers: readonly string[];
}

export const PERSISTENT_CACHE_POLICIES = {
  integrationStatuses: {
    owner: 'connections',
    storage: 'localStorage',
    schemaVersion: 2,
    staleTimeMs: 5 * 60_000,
    gcTimeMs: 15 * 60_000,
    diskTtlMs: 30 * 60_000,
    allowedFields: ['lifecycle', 'zernio', 'nylas', 'frankfurter'],
    invalidationTriggers: ['signOut', 'accountChange', 'session401', 'integrationMutation'],
  },
  socialInboxConfig: {
    owner: 'chat-settings',
    storage: 'localStorage',
    schemaVersion: 1,
    staleTimeMs: 60_000,
    gcTimeMs: 15 * 60_000,
    diskTtlMs: 30 * 60_000,
    allowedFields: [
      'configured',
      'serviceEnabled',
      'accountsUnavailable',
      'revision',
      'accounts',
      'selectedAccountIds',
      'channelSettings',
    ],
    invalidationTriggers: ['signOut', 'accountChange', 'session401', 'channelUpdate', 'inboxAccountUpdate'],
  },
  nylasConnection: {
    owner: 'mail-settings',
    storage: 'localStorage',
    schemaVersion: 1,
    staleTimeMs: 60_000,
    gcTimeMs: 15 * 60_000,
    diskTtlMs: 30 * 60_000,
    allowedFields: ['callbackUrl', 'configured', 'managed', 'trackingAvailable'],
    invalidationTriggers: ['signOut', 'accountChange', 'session401', 'nylasConfigUpdate'],
  },
  nylasAccounts: {
    owner: 'mail',
    storage: 'localStorage',
    schemaVersion: 1,
    staleTimeMs: 60_000,
    gcTimeMs: 15 * 60_000,
    diskTtlMs: 30 * 60_000,
    allowedFields: ['id', 'email', 'provider', 'canWrite', 'canTrack', 'aliases', 'senderName', 'signature'],
    invalidationTriggers: ['signOut', 'accountChange', 'session401', 'mailDisconnect', 'mailAuthCallback'],
  },
} as const satisfies Record<string, PersistentCachePolicy>;

export type PersistentCachePolicyId = keyof typeof PERSISTENT_CACHE_POLICIES;

const CACHE_KEY_PREFIX = 'fcj-cache:';
const LEGACY_CACHE_KEYS = [
  'fcj-social-inbox-config:v1',
  'fcj-integration-statuses:v1',
  'fcj-nylas-accounts:v1',
  'fcj-nylas-connection:v1',
] as const;

let activeScope: { serverOrigin: string; accountEmail: string; dataSource: string } | null = null;
let cacheSessionGeneration = 1;
const cacheScopeListeners = new Set<() => void>();

export function subscribeCacheScope(listener: () => void): () => void {
  cacheScopeListeners.add(listener);
  return () => { cacheScopeListeners.delete(listener); };
}

function notifyCacheScope(): void {
  for (const listener of cacheScopeListeners) listener();
}

export function getMemoryCacheScope(): string {
  return JSON.stringify([getActiveCacheScopeKey(), cacheSessionGeneration]);
}

function normalizeScope(input: CacheScopeInput): { serverOrigin: string; accountEmail: string; dataSource: string } | null {
  const email = input.accountEmail?.trim().toLowerCase();
  if (!email) return null;
  const origin = (input.serverOrigin || (typeof window !== 'undefined' ? window.location.origin : 'local'))
    .trim()
    .toLowerCase();
  const dataSource = (input.dataSource || 'live').trim().toLowerCase();
  return { serverOrigin: origin, accountEmail: email, dataSource };
}

export function formatCacheScopeKey(input: CacheScopeInput): string {
  const normalized = normalizeScope(input);
  if (!normalized) return '';
  return `${normalized.serverOrigin}::${normalized.accountEmail}::${normalized.dataSource}`;
}

export function getActiveCacheScopeKey(): string {
  return activeScope ? formatCacheScopeKey(activeScope) : '';
}

export function getCacheSessionGeneration(): number {
  return cacheSessionGeneration;
}

export function setActiveCacheScope(input: CacheScopeInput): void {
  const next = normalizeScope(input);
  const prevKey = activeScope ? formatCacheScopeKey(activeScope) : '';
  const nextKey = next ? formatCacheScopeKey(next) : '';
  const identityChanged =
    Boolean(activeScope && next) &&
    (activeScope!.accountEmail !== next!.accountEmail ||
      activeScope!.serverOrigin !== next!.serverOrigin);
  activeScope = next;
  if (identityChanged || (prevKey && !nextKey)) {
    cacheSessionGeneration += 1;
    void appQueryClient.cancelQueries();
    appQueryClient.clear();
    globalListScrollStore.clear();
    uiViewStateStore.clear();
  }
  if (prevKey !== nextKey) notifyCacheScope();
}

export function persistentCacheStorageKey(policyId: PersistentCachePolicyId, scopeKey: string): string {
  return `${CACHE_KEY_PREFIX}${policyId}:${scopeKey}`;
}

export function readPersistentCache<T>(
  policyId: PersistentCachePolicyId,
  scopeKey: string,
  validator?: (payload: unknown) => payload is T,
  now: number = Date.now(),
): { data: T; updatedAt: number } | undefined {
  if (!scopeKey) return undefined;
  const policy = PERSISTENT_CACHE_POLICIES[policyId];
  const key = persistentCacheStorageKey(policyId, scopeKey);
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (!raw) return undefined;
    const envelope = JSON.parse(raw) as {
      v?: unknown;
      scope?: unknown;
      savedAt?: unknown;
      payload?: unknown;
    } | null;
    if (
      !envelope ||
      envelope.v !== policy.schemaVersion ||
      envelope.scope !== scopeKey ||
      typeof envelope.savedAt !== 'number' ||
      !Number.isFinite(envelope.savedAt) ||
      now - envelope.savedAt > policy.diskTtlMs ||
      now - envelope.savedAt < -60_000
    ) {
      globalThis.localStorage?.removeItem(key);
      return undefined;
    }
    if (validator && !validator(envelope.payload)) {
      globalThis.localStorage?.removeItem(key);
      return undefined;
    }
    return {
      data: envelope.payload as T,
      updatedAt: envelope.savedAt,
    };
  } catch {
    try {
      globalThis.localStorage?.removeItem(key);
    } catch {
      // ignore
    }
    return undefined;
  }
}

export function writePersistentCache<T>(
  policyId: PersistentCachePolicyId,
  scopeKey: string,
  payload: T,
  expectedGeneration: number = cacheSessionGeneration,
  now: number = Date.now(),
): boolean {
  if (!scopeKey) return false;
  if (expectedGeneration !== cacheSessionGeneration) return false;
  if (activeScope && scopeKey !== getActiveCacheScopeKey()) return false;
  const policy = PERSISTENT_CACHE_POLICIES[policyId];
  const key = persistentCacheStorageKey(policyId, scopeKey);
  try {
    globalThis.localStorage?.setItem(
      key,
      JSON.stringify({
        v: policy.schemaVersion,
        scope: scopeKey,
        savedAt: now,
        payload,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export function removePersistentCacheEntry(
  policyId: PersistentCachePolicyId,
  scopeKey: string,
  expectedGeneration: number,
): void {
  if (!scopeKey || expectedGeneration !== cacheSessionGeneration) return;
  try {
    globalThis.localStorage?.removeItem(persistentCacheStorageKey(policyId, scopeKey));
  } catch {
    // Storage may be unavailable.
  }
}

export function removePersistentCacheEntries(scopeKey?: string): void {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return;
    for (const legacyKey of LEGACY_CACHE_KEYS) {
      storage.removeItem(legacyKey);
    }
    const toRemove: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (!k || !k.startsWith(CACHE_KEY_PREFIX)) continue;
      if (!scopeKey || k.endsWith(`:${scopeKey}`)) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) storage.removeItem(k);
  } catch {
    // Ignore storage unavailability
  }
}

const uiViewStateStore = new Map<string, unknown>();

export function getUiViewState<T>(key: string, fallback: T): T {
  const scope = getActiveCacheScopeKey() || 'default';
  const fullKey = `${scope}::${key}`;
  return uiViewStateStore.has(fullKey) ? (uiViewStateStore.get(fullKey) as T) : fallback;
}

export function setUiViewState<T>(key: string, value: T): void {
  const scope = getActiveCacheScopeKey() || 'default';
  uiViewStateStore.set(`${scope}::${key}`, value);
}

export function resetPersistentCacheScopeForTests(): void {
  activeScope = null;
  cacheSessionGeneration = 1;
  uiViewStateStore.clear();
}

const mailDetailStaleTime = 60_000;

export const cachePolicies = {
  staticConfig: { staleTime: 5 * 60_000, gcTime: 30 * 60_000 },
  integrationLifecycle: { staleTime: 60_000, gcTime: 15 * 60_000 },
  userPreferences: { staleTime: 2 * 60_000, gcTime: 20 * 60_000 },
  mailList: { staleTime: 3 * 60_000, gcTime: 10 * 60_000 },
  mailDetail: { staleTime: mailDetailStaleTime, gcTime: 15 * 60_000 },
  mailPreload: { staleTime: mailDetailStaleTime, gcTime: 2 * 60_000 },
  mailBody: { staleTime: 60_000, gcTime: 3 * 60_000 },
  unreadCount: { staleTime: 15_000, gcTime: 5 * 60_000 },
  contactPicture: { staleTime: 10 * 60_000, gcTime: 30 * 60_000 },
  socialInbox: { staleTime: 2 * 60_000, gcTime: 10 * 60_000 },
  jobStatus: { staleTime: 2_000, gcTime: 5 * 60_000 },
} as const;

const mailThreadsPrefix = (accountId: string) => ['mail', accountId, 'thread'] as const;
const mailThreadPrefix = (accountId: string, threadId: string) => [...mailThreadsPrefix(accountId), threadId] as const;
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
    codexStatus: (scope: string) => ['integrations', 'codex', 'status', scope] as const,
    codexUsage: (scope: string) => ['integrations', 'codex', 'usage', scope] as const,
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
    threads: mailThreadsPrefix,
    thread: mailThreadPrefix,
    threadPage: (
      scope: string,
      accountId: string,
      threadId: string,
      revision: string | null,
      scopeMode = 'conversation',
    ) =>
      [...mailThreadPrefix(accountId, threadId), 'pages', scope, revision, scopeMode] as const,
    conversationMeta: (accountId: string, targetId: string) =>
      ['mail', accountId, 'conversationMeta', targetId] as const,
    messageBody: (scope: string, accountId: string, threadId: string, messageId: string, revision: string | null) =>
      [...mailThreadPrefix(accountId, threadId), 'body', scope, messageId, revision] as const,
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
  crm: {
    all: ['crm'] as const,
    snapshot: (scope: string) => ['crm', 'snapshot', scope] as const,
    detail: (scope: string, kind: string, id: string) => ['crm', 'detail', scope, kind, id] as const,
    mail: (scope: string, kind: string, id: string, accountId?: string, search?: string) =>
      ['crm', 'mail', scope, kind, id, accountId ?? '', search ?? ''] as const,
    files: (scope: string, kind: string, id: string, search?: string, channel?: string, fileType?: string) =>
      ['crm', 'files', scope, kind, id, search ?? '', channel ?? '', fileType ?? ''] as const,
    tasks: (scope: string, kind: string, id: string, status?: string) =>
      ['crm', 'tasks', scope, kind, id, status ?? 'all'] as const,
  },
  tasks: {
    all: ['tasks'] as const,
    list: (scope: string, paramsKey = '') => ['tasks', 'list', scope, paramsKey] as const,
    board: (scope: string, paramsKey = '') => ['tasks', 'board', scope, paramsKey] as const,
    detail: (scope: string, taskId: string) => ['tasks', 'detail', scope, taskId] as const,
    summary: (scope: string) => ['tasks', 'summary', scope] as const,
    activities: (scope: string, taskId: string) => ['tasks', 'activities', scope, taskId] as const,
    related: (scope: string, entityType: string, refsKey: string) =>
      ['tasks', 'related', scope, entityType, refsKey] as const,
  },
  agent: {
    all: ['agent'] as const,
    providers: (scope: string) => ['agent', 'providers', scope] as const,
    models: (scope: string, providerId = '') => ['agent', 'models', scope, providerId] as const,
    preferences: (scope: string) => ['agent', 'preferences', scope] as const,
    sessions: (scope: string) => ['agent', 'sessions', scope] as const,
    messages: (scope: string, sessionId: string) =>
      ['agent', 'messages', scope, sessionId] as const,
    usage: (scope: string) => ['agent', 'usage', scope] as const,
  },
} as const;

export const appQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: cachePolicies.mailList.staleTime,
      gcTime: cachePolicies.mailList.gcTime,
      networkMode: isDesktopRuntime() ? 'offlineFirst' : 'online',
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
  // Inactive folders stay cached and refetch on open; the count prefix covers the sidebar snapshot.
  const keys = [mail.lists(accountId), mail.totalCount(accountId), mail.unreadCount(accountId)];
  const refreshes = keys.map((queryKey) => appQueryClient.invalidateQueries({ queryKey }));
  if (threadId) {
    refreshes.push(
      appQueryClient.invalidateQueries({ queryKey: mail.thread(accountId, threadId) }),
    );
  }
  await Promise.all(refreshes);
}

export interface SyncMailUnreadCacheOptions {
  accountId: string;
  threadId: string;
  unread: boolean;
  patchList?: boolean;
  refetchLists?: 'active' | 'inactive' | 'all' | 'none';
  cancelRefetch?: boolean;
}

export async function syncMailThreadUnreadCache({
  accountId,
  threadId,
  unread,
  patchList = true,
  refetchLists = 'active',
  cancelRefetch = true,
}: SyncMailUnreadCacheOptions): Promise<void> {
  const { mail } = queryKeys;
  const lists = mail.lists(accountId);
  if (patchList) {
    appQueryClient.setQueriesData<InfiniteData<{ threads: Array<{ id: string; unread?: boolean }> }>>(
      { queryKey: lists },
      (cached) =>
        cached && {
          ...cached,
          pages: cached.pages.map((entry) => ({
            ...entry,
            threads: entry.threads.map((item) =>
              item.id === threadId ? { ...item, unread } : item,
            ),
          })),
        },
    );
  }
  await Promise.all([
    appQueryClient.invalidateQueries(
      { queryKey: lists, refetchType: refetchLists },
      { cancelRefetch },
    ),
    appQueryClient.invalidateQueries({ queryKey: mail.unreadCount(accountId) }),
    appQueryClient.invalidateQueries({ queryKey: mail.totalCount(accountId) }),
  ]);
}

const QUERY_SYNC_CHANNEL = 'getrich-query-sync';
let syncChannel: BroadcastChannel | null = null;
const peerClearListeners = new Set<() => void>();

export function subscribePeerSessionClear(listener: () => void): () => void {
  peerClearListeners.add(listener);
  return () => { peerClearListeners.delete(listener); };
}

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
        // The sender already handled shared storage. Retire this tab's in-flight writes too.
        clearSessionQueryCache(false, false);
        for (const listener of peerClearListeners) listener();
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

export function clearSessionQueryCache(broadcast = false, clearPersisted = true): void {
  cacheSessionGeneration += 1;
  void appQueryClient.cancelQueries();
  appQueryClient.clear();
  globalListScrollStore.clear();
  uiViewStateStore.clear();
  if (clearPersisted) {
    removePersistentCacheEntries();
  }
  notifyCacheScope();
  if (broadcast) {
    ensureSyncChannel()?.postMessage({ type: 'clear' });
  }
}

export function disposeQuerySyncChannel(): void {
  syncChannel?.close();
  syncChannel = null;
}

registerDesktopCacheScope(getMemoryCacheScope);
registerAuthoritativeInvalidationHandler(() => {
  clearSessionQueryCache(false, true);
});
