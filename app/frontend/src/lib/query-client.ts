import { clearEmergencyDrafts } from './mail-draft-emergency.ts';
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
  readonly storage: 'localStorage' | 'indexedDB';
  readonly schemaVersion: number;
  readonly staleTimeMs: number;
  readonly gcTimeMs: number;
  readonly diskTtlMs: number;
  readonly maxEntries?: number;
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
    allowedFields: ['lifecycle', 'zernio', 'gmail', 'frankfurter'],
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
  mailConnection: {
    owner: 'mail-settings',
    storage: 'localStorage',
    schemaVersion: 1,
    staleTimeMs: 60_000,
    gcTimeMs: 15 * 60_000,
    diskTtlMs: 30 * 60_000,
    allowedFields: ['callbackUrl', 'configured', 'managed', 'trackingAvailable'],
    invalidationTriggers: ['signOut', 'accountChange', 'session401', 'mailConfigUpdate'],
  },
  mailAccounts: {
    owner: 'mail',
    storage: 'localStorage',
    schemaVersion: 2,
    staleTimeMs: 60_000,
    gcTimeMs: 15 * 60_000,
    diskTtlMs: 30 * 60_000,
    allowedFields: ['id', 'email', 'provider', 'canWrite', 'canTrack', 'aliases', 'senderName', 'signature', 'authStatus', 'reauthReason'],
    invalidationTriggers: ['signOut', 'accountChange', 'session401', 'mailDisconnect', 'mailAuthCallback'],
  },
  mailSentReceipts: {
    owner: 'mail',
    storage: 'localStorage',
    schemaVersion: 1,
    staleTimeMs: 0,
    gcTimeMs: 15 * 60_000,
    diskTtlMs: 7 * 24 * 60 * 60_000,
    maxEntries: 200,
    allowedFields: ['requestKey', 'accountId', 'timestamp', 'subject', 'recipient', 'jobId', 'threadId'],
    invalidationTriggers: ['signOut', 'accountChange', 'session401', 'mailDisconnect', 'formalSentArrival'],
  },
  mailLists: {
    owner: 'mail',
    storage: 'indexedDB',
    schemaVersion: 2,
    staleTimeMs: 3 * 60_000,
    gcTimeMs: 10 * 60_000,
    diskTtlMs: 12 * 60 * 60_000,
    maxEntries: 40,
    allowedFields: ['threads', 'nextCursor', 'refreshing', 'source'],
    invalidationTriggers: ['signOut', 'accountChange', 'session401', 'mailDisconnect', 'mailSend', 'mailArchive', 'mailTrash', 'mailUnread'],
  },
  mailThreads: {
    owner: 'mail',
    storage: 'indexedDB',
    schemaVersion: 2,
    staleTimeMs: 60_000,
    gcTimeMs: 15 * 60_000,
    diskTtlMs: 24 * 60 * 60_000,
    maxEntries: 200,
    allowedFields: ['messages', 'nextCursor', 'refreshing', 'source'],
    invalidationTriggers: ['signOut', 'accountChange', 'session401', 'mailDisconnect', 'mailSend', 'mailArchive', 'mailTrash', 'mailUnread'],
  },
} as const satisfies Record<string, PersistentCachePolicy>;

export type PersistentCachePolicyId = keyof typeof PERSISTENT_CACHE_POLICIES;

const CACHE_KEY_PREFIX = 'fcj-cache:';
const LEGACY_CACHE_KEYS = [
  'fcj-social-inbox-config:v1',
  'fcj-integration-statuses:v1',
  'fcj-mail-accounts:v1',
  'fcj-mail-connection:v1',
] as const;

// The following operational markers are not business records or user preferences.
// They retain only bounded dedupe/observation data and belong to an exact auth scope.
const SESSION_AUXILIARY_STORAGE = {
  mailNotificationSeen: { storage: 'localStorage', prefix: 'getrich-notified:v3:' },
  integrationAlert: { storage: 'localStorage', prefix: 'getrich-integration-alert:v2:', legacy: 'getrich-integration-alert:' },
  mailSyncObserved: { storage: 'sessionStorage', prefix: 'getrich-mail-sync-observed:v2:' },
  chatReplyAttempt: { storage: 'sessionStorage', prefix: 'getrich:chat-reply-attempt:v2:', legacy: 'getrich:chat-reply-attempt:' },
} as const;
type SessionAuxiliaryKind = keyof typeof SESSION_AUXILIARY_STORAGE;

export function sessionAuxiliaryStorageKey(kind: SessionAuxiliaryKind, scopeKey: string, id: string): string {
  return SESSION_AUXILIARY_STORAGE[kind].prefix + JSON.stringify([scopeKey, id]);
}

export function readSessionAuxiliaryStorage(kind: SessionAuxiliaryKind, scopeKey: string, id: string): string | null {
  if (!scopeKey || scopeKey !== getActiveCacheScopeKey()) return null;
  try {
    return globalThis[SESSION_AUXILIARY_STORAGE[kind].storage]?.getItem(sessionAuxiliaryStorageKey(kind, scopeKey, id)) ?? null;
  } catch {
    return null;
  }
}

export function writeSessionAuxiliaryStorage(
  kind: SessionAuxiliaryKind,
  scopeKey: string,
  id: string,
  value: string,
  expectedGeneration: number,
): boolean {
  if (!scopeKey || scopeKey !== getActiveCacheScopeKey() || expectedGeneration !== cacheSessionGeneration) return false;
  try {
    const storage = globalThis[SESSION_AUXILIARY_STORAGE[kind].storage];
    if (!storage) return false;
    storage.setItem(sessionAuxiliaryStorageKey(kind, scopeKey, id), value);
    return true;
  } catch {
    return false;
  }
}

/** Exact prefix + parsed scope, never substring matching or blanket storage.clear. */
function removeSessionAuxiliaryEntries(scopeKey?: string, legacyOnly = false, sessionOnly = false, keepScope?: string): void {
  for (const policy of Object.values(SESSION_AUXILIARY_STORAGE)) {
    if (sessionOnly && policy.storage !== 'sessionStorage') continue;
    try {
      const storage = globalThis[policy.storage];
      if (!storage) continue;
      const keys: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key) continue;
        if (key.startsWith(policy.prefix)) {
          try {
            const tuple: unknown = JSON.parse(key.slice(policy.prefix.length));
            if (!Array.isArray(tuple) || typeof tuple[0] !== 'string' || !tuple[0] ||
                (!legacyOnly && tuple[0] !== keepScope && (!scopeKey || tuple[0] === scopeKey))) keys.push(key);
          } catch {
            keys.push(key);
          }
        } else if ('legacy' in policy && key.startsWith(policy.legacy)) {
          // Legacy owner-only keys are ambiguous across servers and may even
          // contain old plaintext. Never adopt them into the active identity.
          keys.push(key);
        }
      }
      for (const key of keys) storage.removeItem(key);
    } catch {
      // Storage can be unavailable (e.g. privacy mode).
    }
  }
  if (!legacyOnly) {
    try {
      const storage = globalThis.sessionStorage;
      if (storage) clearEmergencyDrafts(storage, ({ scope }) =>
        scope !== keepScope && (!scopeKey || scope === scopeKey));
    } catch {
      // Ignore unavailable sessionStorage.
    }
  }
}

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

export const toolsSettingsKey = (scope: string) => ['account', 'tools-settings', scope] as const;

export async function invalidateToolsSettings(scope = getMemoryCacheScope()) {
  const queryKey = toolsSettingsKey(scope);
  // Even an initial read with no cached data can predate the integration write.
  // Cancel it explicitly; invalidateQueries alone can reuse that initial request.
  await appQueryClient.cancelQueries({ queryKey, exact: true });
  return appQueryClient.invalidateQueries({ queryKey, exact: true });
}

export const webdavSettingsKey = (scope: string) => ['account', 'webdav-settings', scope] as const;
export const webdavFilesKey = (scope: string, path: string, search = '') =>
  ['account', 'webdav-files', scope, path, search] as const;
export const webdavCredentialsKey = (scope: string) =>
  ['account', 'webdav-credentials', scope] as const;
export const webdavActivityKey = (scope: string) => ['account', 'webdav-activity', scope] as const;

export async function invalidateWebDavSettings(scope = getMemoryCacheScope()) {
  const queryKey = webdavSettingsKey(scope);
  await appQueryClient.cancelQueries({ queryKey, exact: true });
  return appQueryClient.invalidateQueries({ queryKey, exact: true });
}

export async function invalidateWebDavWorkspace(scope = getMemoryCacheScope()) {
  await appQueryClient.invalidateQueries({ queryKey: ['account', 'webdav-files', scope] });
  await appQueryClient.invalidateQueries({ queryKey: webdavCredentialsKey(scope), exact: true });
  await appQueryClient.invalidateQueries({ queryKey: webdavActivityKey(scope), exact: true });
  await invalidateWebDavSettings(scope);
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

/** The authenticated live owner, not a parsed cache key or a demo identity. */
export function getActiveLiveCacheOwner(): string | undefined {
  return activeScope?.dataSource === 'live' ? activeScope.accountEmail : undefined;
}

export function getCacheSessionGeneration(): number {
  return cacheSessionGeneration;
}

export function setActiveCacheScope(input: CacheScopeInput): void {
  const next = normalizeScope(input);
  const prevKey = activeScope ? formatCacheScopeKey(activeScope) : '';
  const nextKey = next ? formatCacheScopeKey(next) : '';
  const scopeChanged = Boolean(prevKey && prevKey !== nextKey);
  activeScope = next;
  // Legacy ambiguous keys are discarded even on initial bootstrap; exact
  // current-scope markers survive reload until the scope is actually retired.
  if (!prevKey || prevKey !== nextKey) removeSessionAuxiliaryEntries(prevKey || undefined, !prevKey);
  // SessionStorage belongs to one tab. On authenticated bootstrap, remove
  // operational markers from prior identities even if the page was reloaded
  // during a switch; preserve the newly verified identity's recovery keys.
  if (!prevKey && nextKey) removeSessionAuxiliaryEntries(undefined, false, true, nextKey);
  if (scopeChanged) {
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
  void removePersistentIdbEntries(scopeKey ? `:${scopeKey}:` : undefined);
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
const UI_VIEW_STATE_LIMIT = 200;

export function getUiViewState<T>(key: string, fallback: T): T {
  const scope = getActiveCacheScopeKey() || 'default';
  const fullKey = `${scope}::${key}`;
  if (!uiViewStateStore.has(fullKey)) return fallback;
  const value = uiViewStateStore.get(fullKey) as T;
  uiViewStateStore.delete(fullKey);
  uiViewStateStore.set(fullKey, value);
  return value;
}

export function setUiViewState<T>(key: string, value: T): void {
  const scope = getActiveCacheScopeKey() || 'default';
  const fullKey = `${scope}::${key}`;
  uiViewStateStore.delete(fullKey);
  uiViewStateStore.set(fullKey, value);
  if (uiViewStateStore.size > UI_VIEW_STATE_LIMIT) {
    const oldest = uiViewStateStore.keys().next().value;
    if (oldest !== undefined) uiViewStateStore.delete(oldest);
  }
}

export function resetPersistentCacheScopeForTests(): void {
  activeScope = null;
  cacheSessionGeneration = 1;
  uiViewStateStore.clear();
}

const IDB_CACHE_DB = 'fcj-mail-cache';
const IDB_CACHE_VERSION = 2;
const IDB_CACHE_STORE = 'entries';
const IDB_INDEX_SCOPE = 'scopeKey';
const IDB_INDEX_POLICY_SCOPE_UPDATED = 'policyScopeUpdatedAt';
const IDB_EVICT_BATCH_LIMIT = 64;
let idbPromise: Promise<IDBDatabase | null> | null = null;

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function projectMailThreadItem(raw: unknown): Record<string, unknown> | null {
  if (!isRecordObject(raw) || typeof raw.id !== 'string' || !raw.id) return null;
  const projected: Record<string, unknown> = {
    id: raw.id,
    subject: typeof raw.subject === 'string' ? raw.subject : '',
    snippet: typeof raw.snippet === 'string' ? raw.snippet : '',
    unread: Boolean(raw.unread),
    starred: Boolean(raw.starred),
    hasAttachments: Boolean(raw.hasAttachments),
    participants: Array.isArray(raw.participants) ? raw.participants : [],
  };
  if (typeof raw.customSubject === 'string' || raw.customSubject === null) projected.customSubject = raw.customSubject;
  if (typeof raw.timestamp === 'number' || raw.timestamp === null) projected.timestamp = raw.timestamp;
  if (typeof raw.count === 'number' || raw.count === null) projected.count = raw.count;
  if (typeof raw.providerThreadCount === 'number' || raw.providerThreadCount === null) {
    projected.providerThreadCount = raw.providerThreadCount;
  }
  if (typeof raw.isMerged === 'boolean' || raw.isMerged === null) projected.isMerged = raw.isMerged;
  if (Array.isArray(raw.originalThreadIds) && raw.originalThreadIds.every(id => typeof id === 'string')) {
    projected.originalThreadIds = raw.originalThreadIds;
  }
  if (typeof raw.trackingMessageId === 'string') projected.trackingMessageId = raw.trackingMessageId;
  if (typeof raw.conversationId === 'string' || raw.conversationId === null) projected.conversationId = raw.conversationId;
  if (Array.isArray(raw.representativeFrom) || raw.representativeFrom === null) {
    projected.representativeFrom = raw.representativeFrom;
  }
  if (Array.isArray(raw.representativeTo) || raw.representativeTo === null) {
    projected.representativeTo = raw.representativeTo;
  }
  if (raw.tracking === 'opened' || raw.tracking === 'pending' || raw.tracking === null) {
    projected.tracking = raw.tracking;
  }
  if (typeof raw.trackingOpenedAt === 'string' || raw.trackingOpenedAt === null) {
    projected.trackingOpenedAt = raw.trackingOpenedAt;
  }
  return projected;
}

function projectMailMessageSummary(raw: unknown): Record<string, unknown> | null {
  if (!isRecordObject(raw) || typeof raw.id !== 'string' || !raw.id) return null;
  const projected: Record<string, unknown> = {
    id: raw.id,
    from: Array.isArray(raw.from) ? raw.from : [],
    to: Array.isArray(raw.to) ? raw.to : [],
    cc: Array.isArray(raw.cc) ? raw.cc : [],
    replyTo: Array.isArray(raw.replyTo) ? raw.replyTo : [],
    subject: typeof raw.subject === 'string' ? raw.subject : '',
    snippet: typeof raw.snippet === 'string' ? raw.snippet : '',
    body: '',
    bodyMissing: true,
    truncated: Boolean(raw.truncated),
    inlineIds: Array.isArray(raw.inlineIds) ? raw.inlineIds : [],
    attachments: Array.isArray(raw.attachments) ? raw.attachments : [],
    files: Array.isArray(raw.files) ? raw.files : [],
  };
  if (typeof raw.timestamp === 'number' || raw.timestamp === null) projected.timestamp = raw.timestamp;
  if (typeof raw.sent === 'boolean' || raw.sent === null) projected.sent = raw.sent;
  if (typeof raw.unread === 'boolean' || raw.unread === null) projected.unread = raw.unread;
  if (raw.tracking === 'opened' || raw.tracking === 'pending' || raw.tracking === null) {
    projected.tracking = raw.tracking;
  }
  if (typeof raw.trackingOpenedAt === 'string' || raw.trackingOpenedAt === null) {
    projected.trackingOpenedAt = raw.trackingOpenedAt;
  }
  if (typeof raw.originalThreadId === 'string' || raw.originalThreadId === null) {
    projected.originalThreadId = raw.originalThreadId;
  }
  if (typeof raw.conversationId === 'string' || raw.conversationId === null) {
    projected.conversationId = raw.conversationId;
  }
  return projected;
}

export function projectPersistentIdbPayload(policyId: PersistentCachePolicyId, data: unknown): unknown | undefined {
  if (!isRecordObject(data)) return undefined;
  if (policyId === 'mailLists') {
    if (!Array.isArray(data.threads)) return undefined;
    const threads: Record<string, unknown>[] = [];
    for (const item of data.threads) {
      const projected = projectMailThreadItem(item);
      if (!projected) return undefined;
      threads.push(projected);
    }
    return {
      threads,
      nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
      refreshing: typeof data.refreshing === 'boolean' ? data.refreshing : null,
      source: typeof data.source === 'string' ? data.source : null,
    };
  }
  if (policyId === 'mailThreads') {
    if (!Array.isArray(data.messages)) return undefined;
    const messages: Record<string, unknown>[] = [];
    for (const item of data.messages) {
      const projected = projectMailMessageSummary(item);
      if (!projected) return undefined;
      messages.push(projected);
    }
    return {
      messages,
      nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
      refreshing: typeof data.refreshing === 'boolean' ? data.refreshing : null,
      source: typeof data.source === 'string' ? data.source : null,
    };
  }
  return undefined;
}

export function validatePersistentIdbPayload(policyId: PersistentCachePolicyId, data: unknown): boolean {
  if (!isRecordObject(data)) return false;
  if (policyId === 'mailLists') {
    if (!Array.isArray(data.threads)) return false;
    return data.threads.every(
      (item) =>
        isRecordObject(item) &&
        typeof item.id === 'string' &&
        item.id.length > 0 &&
        !('body' in item) &&
        !('html' in item) &&
        !('messages' in item),
    );
  }
  if (policyId === 'mailThreads') {
    if (!Array.isArray(data.messages)) return false;
    return data.messages.every(
      (item) =>
        isRecordObject(item) &&
        typeof item.id === 'string' &&
        item.id.length > 0 &&
        item.body === '' &&
        item.bodyMissing === true,
    );
  }
  return false;
}

function openPersistentIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (idbPromise) return idbPromise;
  idbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(IDB_CACHE_DB, IDB_CACHE_VERSION);
      request.onupgradeneeded = (event) => {
        const db = request.result;
        const tx = request.transaction;
        const store = db.objectStoreNames.contains(IDB_CACHE_STORE)
          ? tx?.objectStore(IDB_CACHE_STORE)
          : db.createObjectStore(IDB_CACHE_STORE, { keyPath: 'key' });
        if (!store) return;
        if (event.oldVersion > 0 && event.oldVersion < IDB_CACHE_VERSION) {
          // Purge v1 untrimmed caches and legacy persisted message bodies; drafts live in a separate store.
          store.clear();
        }
        if (!store.indexNames.contains(IDB_INDEX_SCOPE)) {
          store.createIndex(IDB_INDEX_SCOPE, 'scopeKey', { unique: false });
        }
        if (!store.indexNames.contains(IDB_INDEX_POLICY_SCOPE_UPDATED)) {
          store.createIndex(IDB_INDEX_POLICY_SCOPE_UPDATED, ['policyId', 'scopeKey', 'updatedAt'], { unique: false });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          idbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        idbPromise = null;
        resolve(null);
      };
      request.onblocked = () => resolve(null);
    } catch {
      idbPromise = null;
      resolve(null);
    }
  });
  return idbPromise;
}

function idbEntryKey(policyId: PersistentCachePolicyId, scopeKey: string, entryId: string): string {
  return `${policyId}:${scopeKey}:${entryId}`;
}

export async function readPersistentIdbEntry<T>(
  policyId: PersistentCachePolicyId,
  entryId: string,
  now: number = Date.now(),
  expectedGeneration: number = cacheSessionGeneration,
): Promise<{ data: T; updatedAt: number } | undefined> {
  const scopeKey = getActiveCacheScopeKey();
  if (!scopeKey || !entryId || expectedGeneration !== cacheSessionGeneration) return undefined;
  const policy = PERSISTENT_CACHE_POLICIES[policyId];
  if (policy.storage !== 'indexedDB') return undefined;
  const db = await openPersistentIdb();
  if (!db || expectedGeneration !== cacheSessionGeneration || getActiveCacheScopeKey() !== scopeKey) {
    return undefined;
  }
  const key = idbEntryKey(policyId, scopeKey, entryId);
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_CACHE_STORE, 'readonly');
      const req = tx.objectStore(IDB_CACHE_STORE).get(key);
      req.onsuccess = () => {
        if (expectedGeneration !== cacheSessionGeneration || getActiveCacheScopeKey() !== scopeKey) {
          resolve(undefined);
          return;
        }
        const record = req.result as
          | { key?: string; policyId?: string; scopeKey?: string; v?: number; updatedAt?: number; data?: T }
          | undefined;
        const recordUpdatedAt = record?.updatedAt;
        const invalid =
          !record ||
          record.policyId !== policyId ||
          record.scopeKey !== scopeKey ||
          record.v !== policy.schemaVersion ||
          typeof recordUpdatedAt !== 'number' ||
          !Number.isFinite(recordUpdatedAt) ||
          recordUpdatedAt > now + 60_000 ||
          now - recordUpdatedAt > policy.diskTtlMs ||
          !validatePersistentIdbPayload(policyId, record.data);
        if (invalid) {
          if (record) {
            try {
              const delTx = db.transaction(IDB_CACHE_STORE, 'readwrite');
              delTx.objectStore(IDB_CACHE_STORE).delete(key);
            } catch {
              // ignore cleanup failure
            }
          }
          resolve(undefined);
          return;
        }
        resolve({ data: record.data as T, updatedAt: recordUpdatedAt as number });
      };
      req.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

export async function trimPersistentIdbPolicy(
  db: IDBDatabase,
  policyId: PersistentCachePolicyId,
  scopeKey: string,
  maxEntries: number,
  batchLimit: number = IDB_EVICT_BATCH_LIMIT,
): Promise<number> {
  return new Promise<number>((resolve) => {
    try {
      const tx = db.transaction(IDB_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(IDB_CACHE_STORE);
      const index = store.index(IDB_INDEX_POLICY_SCOPE_UPDATED);
      const range = IDBKeyRange.bound([policyId, scopeKey, -Infinity], [policyId, scopeKey, Infinity]);
      const countReq = index.count(range);
      let deleted = 0;
      countReq.onsuccess = () => {
        const count = countReq.result;
        if (count <= maxEntries) {
          resolve(0);
          return;
        }
        const toDelete = Math.min(count - maxEntries, batchLimit);
        const keyCursorReq = index.openKeyCursor(range, 'next');
        keyCursorReq.onsuccess = () => {
          const cursor = keyCursorReq.result;
          if (!cursor || deleted >= toDelete) {
            resolve(deleted);
            return;
          }
          store.delete(cursor.primaryKey);
          deleted += 1;
          if (deleted >= toDelete) {
            resolve(deleted);
            return;
          }
          cursor.continue();
        };
        keyCursorReq.onerror = () => resolve(deleted);
      };
      countReq.onerror = () => resolve(0);
    } catch {
      resolve(0);
    }
  });
}

export async function writePersistentIdbEntry<T>(
  policyId: PersistentCachePolicyId,
  entryId: string,
  data: T,
  expectedGeneration: number = cacheSessionGeneration,
  now: number = Date.now(),
  expectedScopeKey?: string,
  accountId?: string,
): Promise<boolean> {
  const scopeKey = getActiveCacheScopeKey();
  if (!scopeKey || !entryId) return false;
  if (expectedScopeKey && scopeKey !== expectedScopeKey) return false;
  if (expectedGeneration !== cacheSessionGeneration) return false;
  const policy = PERSISTENT_CACHE_POLICIES[policyId];
  if (policy.storage !== 'indexedDB') return false;
  const projected = projectPersistentIdbPayload(policyId, data);
  if (projected === undefined) return false;
  const db = await openPersistentIdb();
  if (
    !db ||
    expectedGeneration !== cacheSessionGeneration ||
    getActiveCacheScopeKey() !== scopeKey
  ) {
    return false;
  }
  const key = idbEntryKey(policyId, scopeKey, entryId);
  const ok = await new Promise<boolean>((resolve) => {
    try {
      const tx = db.transaction(IDB_CACHE_STORE, 'readwrite');
      tx.objectStore(IDB_CACHE_STORE).put({
        key,
        policyId,
        scopeKey,
        ...(accountId ? { accountId } : {}),
        v: policy.schemaVersion,
        updatedAt: now,
        data: projected,
      });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
  if (ok && 'maxEntries' in policy && typeof policy.maxEntries === 'number') {
    void trimPersistentIdbPolicy(db, policyId, scopeKey, policy.maxEntries);
  }
  return ok;
}

export async function removePersistentIdbEntry(
  policyId: PersistentCachePolicyId,
  entryId: string,
  scopeKey: string = getActiveCacheScopeKey(),
): Promise<void> {
  if (!scopeKey || !entryId) return;
  const db = await openPersistentIdb();
  if (!db) return;
  const key = idbEntryKey(policyId, scopeKey, entryId);
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_CACHE_STORE, 'readwrite');
      tx.objectStore(IDB_CACHE_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function removePersistentIdbAccountEntries(
  scopeKey: string,
  accountId: string,
): Promise<void> {
  if (!scopeKey || !accountId) return;
  const db = await openPersistentIdb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(IDB_CACHE_STORE);
      const index = store.index(IDB_INDEX_SCOPE);
      const keyCursorReq = index.openKeyCursor(IDBKeyRange.only(scopeKey));
      keyCursorReq.onsuccess = () => {
        const cursor = keyCursorReq.result;
        if (!cursor) {
          resolve();
          return;
        }
        const key = String(cursor.primaryKey ?? '');
        if (
          key.startsWith(`mailLists:${scopeKey}:${accountId}:`) ||
          key.startsWith(`mailThreads:${scopeKey}:["${accountId}",`)
        ) {
          store.delete(cursor.primaryKey);
        }
        cursor.continue();
      };
      keyCursorReq.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function removePersistentIdbEntries(matchSubstring?: string): Promise<void> {
  const db = await openPersistentIdb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(IDB_CACHE_STORE);
      if (!matchSubstring) {
        store.clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        return;
      }
      const keyCursorReq = store.openKeyCursor();
      keyCursorReq.onsuccess = () => {
        const cursor = keyCursorReq.result;
        if (!cursor) {
          resolve();
          return;
        }
        const key = String(cursor.primaryKey ?? '');
        if (key.includes(matchSubstring)) store.delete(cursor.primaryKey);
        cursor.continue();
      };
      keyCursorReq.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

const mailDetailStaleTime = 60_000;

export const cachePolicies = {
  staticConfig: { staleTime: 5 * 60_000, gcTime: 30 * 60_000 },
  integrationLifecycle: { staleTime: 60_000, gcTime: 15 * 60_000 },
  userPreferences: { staleTime: 2 * 60_000, gcTime: 20 * 60_000 },
  crmList: { staleTime: 3 * 60_000, gcTime: 10 * 60_000 },
  crmDetail: { staleTime: 60_000, gcTime: 15 * 60_000 },
  tasks: { staleTime: 3 * 60_000, gcTime: 10 * 60_000 },
  agent: { staleTime: 3 * 60_000, gcTime: 10 * 60_000 },
  globalSearch: { staleTime: 3 * 60_000, gcTime: 10 * 60_000 },
  desktopSettings: { staleTime: 3 * 60_000, gcTime: 10 * 60_000 },
  integrationSettings: { staleTime: 3 * 60_000, gcTime: 10 * 60_000 },
  mailList: { staleTime: 3 * 60_000, gcTime: 10 * 60_000 },
  mailDetail: { staleTime: mailDetailStaleTime, gcTime: 15 * 60_000 },
  mailBody: { staleTime: 10 * 60_000, gcTime: 30 * 60_000 },
  unreadCount: { staleTime: 15_000, gcTime: 5 * 60_000 },
  contactPicture: { staleTime: 10 * 60_000, gcTime: 30 * 60_000 },
  socialInbox: { staleTime: 2 * 60_000, gcTime: 10 * 60_000 },
  socialHistory: { staleTime: 60_000, gcTime: 5 * 60_000 },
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
    mailStatus: (scope: string) => ['integrations', 'mail', 'status', scope] as const,
    mailAccounts: (scope: string) => ['integrations', 'mail', 'accounts', scope] as const,
    codexStatus: (scope: string) => ['integrations', 'codex', 'status', scope] as const,
    codexUsage: (scope: string) => ['integrations', 'codex', 'usage', scope] as const,
  },
  mail: {
    all: ['mail'] as const,
    account: (accountId: string) => ['mail', accountId] as const,
    receipt: (scope: string, accountId: string, message: string) =>
      ['mail', accountId, 'receipt', scope, message] as const,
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
    messageBody: (scope: string, accountId: string, threadId: string, messageId: string, revision: string | null, purpose: 'reader' | 'compose' = 'reader') =>
      [...mailThreadPrefix(accountId, threadId), 'body', scope, messageId, revision, ...(purpose === 'compose' ? ['compose'] : [])] as const,
    unreadCount: (accountId: string) => ['mail', accountId, 'unreadCount'] as const,
    totalCount: (accountId: string) => ['mail', accountId, 'totalCount'] as const,
    syncStatus: (accountId: string) => ['mail', accountId, 'syncStatus'] as const,
    contactPicture: (accountId: string, email: string, scope?: string) =>
      ['mail', accountId, 'contactPicture', email.trim().toLowerCase(), ...(scope ? [scope] : [])] as const,
  },
  social: {
    all: ['social'] as const,
    connections: (scope: string, memoryScope?: string) => ['social', 'connections', scope, ...(memoryScope ? [memoryScope] : [])] as const,
    config: (scope: string) => ['social', 'config', scope] as const,
    connectionInboxScope: (scope: string, connectionId?: string) =>
      ['social', 'connectionInbox', scope, ...(connectionId ? [connectionId] : [])] as const,
    connectionInbox: (scope: string, connectionId: string, identity: string, archived: boolean, memoryScope: string) =>
      ['social', 'connectionInbox', scope, connectionId, identity, archived, memoryScope] as const,
    participantScope: (scope: string, connectionId?: string) =>
      ['social', 'participant', scope, ...(connectionId ? [connectionId] : [])] as const,
    connectionMessagesScope: (scope: string, connectionId?: string, thread?: string) =>
      ['social', 'connectionMessages', scope, ...(connectionId ? [connectionId] : []), ...(thread ? [thread] : [])] as const,
    connectionMessages: (scope: string, connectionId: string, thread: string, identity: string, memoryScope: string) =>
      ['social', 'connectionMessages', scope, connectionId, thread, identity, memoryScope] as const,
    inbox: (scope: string) => ['social', 'inbox', scope] as const,
    messageScope: (scope: string) => ['social', 'messages', scope] as const,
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
    search: (scope: string, query: string) => ['crm', 'search', scope, query] as const,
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
    list: (scope: string, paramsKey = '', search = '') => ['tasks', 'list', scope, paramsKey, search] as const,
    board: (scope: string, paramsKey = '', search = '') => ['tasks', 'board', scope, paramsKey, search] as const,
    detail: (scope: string, taskId: string) => ['tasks', 'detail', scope, taskId] as const,
    summary: (scope: string) => ['tasks', 'summary', scope] as const,
    activities: (scope: string, taskId: string) => ['tasks', 'activities', scope, taskId] as const,
    related: (scope: string, entityType: string, refsKey: string) =>
      ['tasks', 'related', scope, entityType, refsKey] as const,
  },
  labels: {
    all: ['labels'] as const,
    list: (scope: string) => ['labels', 'list', scope] as const,
    entityAssignments: (scope: string, entityType: string) =>
      ['labels', 'assignments', scope, entityType] as const,
    assignments: (scope: string, entityType: string, refsKey: string) =>
      ['labels', 'assignments', scope, entityType, refsKey] as const,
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

/** Paint disk data immediately without cancelling the already-started authority read. */
export function showPagedMailSnapshot<T extends object>(queryKey: readonly unknown[], page: T, updatedAt: number): boolean {
  if (appQueryClient.getQueryData(queryKey) !== undefined) return false;
  appQueryClient.setQueryData(queryKey, { pages: [{ ...page, isDiskSnapshot: true }], pageParams: [null] }, { updatedAt });
  void appQueryClient.invalidateQueries(
    { queryKey, exact: true, refetchType: 'active' },
    { cancelRefetch: false },
  );
  return true;
}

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
        // SessionStorage is tab-local: the sender only cleared its own.
        removeSessionAuxiliaryEntries(undefined, false, true);
        for (const listener of peerClearListeners) listener();
      } else if (event.data?.type === 'invalidate' && isSafeQueryKey(event.data.key)) {
        let key = event.data.key;
        const memoryScope = getMemoryCacheScope();
        const provider = key[0] === 'integrations' && key[1] === 'provider';
        if (key[0] === 'social' || provider) {
          // Provider settings and legacy message keys include a local session
          // generation. Match server, account and mode before translating it.
          if (provider || key[1] === 'messages') {
            if (typeof key[2] !== 'string') return;
            if (provider && (key.length !== 4 || typeof key[3] !== 'string' || !getActiveCacheScopeKey())) return;
            try {
              const remoteScope = JSON.parse(key[2]);
              if (!Array.isArray(remoteScope) || remoteScope[0] !== getActiveCacheScopeKey()) return;
              if (provider && (remoteScope.length !== 2 || !Number.isSafeInteger(remoteScope[1]))) return;
              key = [key[0], key[1], memoryScope, ...key.slice(3)];
            } catch { return; }
          }
          // A chat event can arrive during the initial provider read; retire
          // that response before initiating a fresh read in this tab.
          void appQueryClient.cancelQueries({ queryKey: key }).then(() => {
            if (getMemoryCacheScope() === memoryScope) return appQueryClient.invalidateQueries({ queryKey: key });
          });
        } else if (key[0] === 'mail' && key[2] === 'contactPicture') {
          // OAuth success in another tab can change the authorized picture
          // source without changing the mailbox ID. Retire old in-flight
          // results and values before refetching, not simply mark them stale.
          void appQueryClient.cancelQueries({ queryKey: key }).then(() => {
            if (getMemoryCacheScope() === memoryScope) return appQueryClient.resetQueries({ queryKey: key });
          });
        } else {
          void appQueryClient.invalidateQueries({ queryKey: key });
        }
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
    removeSessionAuxiliaryEntries();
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
