import { registerSessionRuntimeReset } from '../../lib/session-runtime-reset.ts';
import {
  PERSISTENT_CACHE_POLICIES,
  getActiveCacheScopeKey,
  invalidateToolsSettings,
  getCacheSessionGeneration,
  readPersistentCache,
  removePersistentCacheEntries,
  writePersistentCache,
  type PersistentCachePolicyId,
} from '../../lib/query-client.ts';
import {
  requestAccountOperation,
  requestApi,
  requestGeneratedOperation,
  type GmailIntegrationConfigurationResponse,
  type IntegrationLifecycleListResponse,
  type IntegrationLifecycleSummary,
  type ApiErrorResponse,
  type FrankfurterSettings,
  type FrankfurterTestRequest,
  type FrankfurterTestResponse,
  type FrankfurterUpdateRequest,
} from '../http-client.ts';
import { checkZernioConnection, mapZernioStatus, type ZernioCheckResult } from './zernio.ts';
import { VaultwardenChangeEvent, publishVaultwardenChange } from './vaultwarden-capability.ts';

export type IntegrationConnectionStatus =
  | 'not_connected'
  | 'healthy'
  | 'error'
  | 'unverified'
  | 'auth_expired'
  | 'disabled'
  | 'unimplemented';

export interface IntegrationReader<TData> {
  read: (signal: AbortSignal) => Promise<TData>;
  map: (data: TData | null) => IntegrationConnectionStatus;
}

export interface IntegrationStatusEntry<TData = unknown> {
  data?: TData | null;
  status: IntegrationConnectionStatus;
  pending: boolean;
  checkedAt?: number;
  error?: unknown;
}

export type IntegrationStatusSnapshot<TMap extends Record<string, unknown>> = {
  [K in keyof TMap]?: IntegrationStatusEntry<TMap[K]>;
};

export interface IntegrationStatusStore<TMap extends Record<string, unknown>> {
  getSnapshot: () => IntegrationStatusSnapshot<TMap>;
  getGeneration: () => number;
  subscribe: (listener: () => void) => () => void;
  set: <K extends keyof TMap>(
    id: K,
    data: TMap[K],
    expectedGeneration?: number,
  ) => IntegrationStatusEntry<TMap[K]> | undefined;
  refresh: <K extends keyof TMap>(
    id: K,
    options?: { force?: boolean },
  ) => Promise<IntegrationStatusEntry<TMap[K]> | undefined>;
  invalidate: <K extends keyof TMap>(id: K) => void;
  reset: (options?: { clearPersisted?: boolean }) => void;
}

export interface IntegrationAppSummaryInput {
  id: string;
  [key: string]: unknown;
}

export type IntegrationAppSummary<TApp extends IntegrationAppSummaryInput> = TApp & {
  connectionStatus: IntegrationConnectionStatus;
  connected: boolean;
};

type BuiltinIntegrationDataMap = {
  zernio: ZernioCheckResult;
  gmail: GmailIntegrationConfigurationResponse;
  frankfurter: FrankfurterSettings;
  lifecycle: IntegrationLifecycleListResponse;
};

export function mapFrankfurterStatus(
  config?: FrankfurterSettings | null,
): IntegrationConnectionStatus {
  if (!config) return 'not_connected';
  if (!config.enabled) return 'disabled';
  if (config.lastStatus === 'healthy') return 'healthy';
  if (config.lastStatus === 'error') return 'error';
  return 'unverified';
}

async function fetchFrankfurterConfig(signal: AbortSignal): Promise<FrankfurterSettings> {
  const { response, data } = await requestApi<FrankfurterSettings>('frankfurterRead', {
    signal,
  });
  if (!response.ok || !data) throw new Error('无法读取 Frankfurter 配置');
  return data;
}

export const integrationRefreshInterval = PERSISTENT_CACHE_POLICIES.integrationStatuses.staleTimeMs;

interface PendingIntegrationRequest<TData> {
  controller: AbortController;
  promise?: Promise<IntegrationStatusEntry<TData> | undefined>;
}

interface PersistedStatusEntry {
  data: unknown;
  checkedAt: number;
}

function isPersistedStatusRecord(payload: unknown): payload is Record<string, PersistedStatusEntry> {
  return Boolean(payload) && typeof payload === 'object' && !Array.isArray(payload);
}

// All consumers observe the same immutable snapshots; a session reset invalidates in-flight reads.
export function createIntegrationStatusStore<TMap extends Record<string, unknown>>(
  readers: { [K in keyof TMap]: IntegrationReader<TMap[K]> },
  now: () => number = Date.now,
  persistPolicyId?: PersistentCachePolicyId,
): IntegrationStatusStore<TMap> {
  let hydratedScopeKey = '';
  let hydratedCacheGeneration = getCacheSessionGeneration();
  let snapshot: IntegrationStatusSnapshot<TMap> = {};
  let generation = 0;
  const listeners = new Set<() => void>();
  const requests = new Map<keyof TMap, PendingIntegrationRequest<TMap[keyof TMap]>>();

  function ensureScopeHydrated(): void {
    if (!persistPolicyId) return;
    const scopeKey = getActiveCacheScopeKey();
    const cacheGeneration = getCacheSessionGeneration();
    if (hydratedScopeKey === scopeKey && hydratedCacheGeneration === cacheGeneration) return;
    generation++;
    for (const { controller } of requests.values()) controller.abort();
    requests.clear();
    hydratedScopeKey = scopeKey;
    hydratedCacheGeneration = cacheGeneration;
    if (!scopeKey) {
      snapshot = {};
      return;
    }
    const restored = readPersistentCache<Record<string, PersistedStatusEntry>>(
      persistPolicyId,
      scopeKey,
      isPersistedStatusRecord,
      now(),
    );
    if (!restored) {
      snapshot = {};
      return;
    }
    const hydrated: IntegrationStatusSnapshot<TMap> = {};
    for (const key of Object.keys(readers) as Array<keyof TMap>) {
      const saved = restored.data[String(key)];
      // Other providers can update the envelope without rechecking this one.
      if (
        saved?.data == null ||
        !Number.isFinite(saved.checkedAt) ||
        saved.checkedAt > restored.updatedAt ||
        now() - saved.checkedAt > PERSISTENT_CACHE_POLICIES[persistPolicyId].diskTtlMs
      ) continue;
      const data = saved.data as TMap[keyof TMap];
      hydrated[key] = {
        data,
        status: readers[key].map(data),
        pending: false,
        checkedAt: saved.checkedAt,
        error: null,
      };
    }
    snapshot = hydrated;
  }

  function persistSnapshot(
    expectedScopeKey: string,
    expectedCacheGen: number,
  ): void {
    if (!persistPolicyId || !expectedScopeKey) return;
    const payload: Record<string, PersistedStatusEntry> = {};
    for (const [id, entry] of Object.entries(snapshot)) {
      if (entry && !entry.error && !entry.pending && entry.data != null && entry.checkedAt !== undefined) {
        payload[id] = { data: entry.data, checkedAt: entry.checkedAt };
      }
    }
    writePersistentCache(persistPolicyId, expectedScopeKey, payload, expectedCacheGen, now());
  }

  function publish<K extends keyof TMap>(
    id: K,
    entry: IntegrationStatusEntry<TMap[K]>,
    expectedScopeKey: string = persistPolicyId ? getActiveCacheScopeKey() : '',
    expectedCacheGen: number = getCacheSessionGeneration(),
  ): IntegrationStatusEntry<TMap[K]> {
    snapshot = { ...snapshot, [id]: entry };
    if (persistPolicyId && !entry.pending) {
      persistSnapshot(expectedScopeKey, expectedCacheGen);
    }
    for (const listener of listeners) listener();
    return entry;
  }
  const store: IntegrationStatusStore<TMap> = {
    getSnapshot: () => {
      ensureScopeHydrated();
      return snapshot;
    },
    getGeneration: () => {
      ensureScopeHydrated();
      return generation;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set<K extends keyof TMap>(id: K, data: TMap[K], expectedGeneration?: number) {
      ensureScopeHydrated();
      if (expectedGeneration !== undefined && expectedGeneration !== generation) return;
      requests.get(id)?.controller.abort();
      requests.delete(id);
      return publish(id, {
        data,
        status: readers[id].map(data),
        pending: false,
        checkedAt: now(),
        error: null,
      });
    },
    refresh<K extends keyof TMap>(id: K, { force = false }: { force?: boolean } = {}) {
      ensureScopeHydrated();
      const existing = requests.get(id) as PendingIntegrationRequest<TMap[K]> | undefined;
      if (existing?.promise) return existing.promise;
      const previous = snapshot[id];
      if (
        !force &&
        previous &&
        !previous.error &&
        previous.checkedAt !== undefined &&
        now() - previous.checkedAt < integrationRefreshInterval
      ) {
        return Promise.resolve(previous);
      }
      const controller = new AbortController();
      const currentGeneration = generation;
      const expectedScopeKey = persistPolicyId ? getActiveCacheScopeKey() : '';
      const expectedCacheGen = getCacheSessionGeneration();
      const current: PendingIntegrationRequest<TMap[K]> = { controller };
      // Defer the read so requests is populated even for synchronous adapters.
      current.promise = Promise.resolve()
        .then(() => readers[id].read(controller.signal))
        .then(
          (data) => ({ data, status: readers[id].map(data), error: null }),
          (error: unknown) => ({
            data: previous?.data ?? null,
            status: previous?.status ?? 'unverified',
            error,
          }),
        )
        .then((entry) => {
          ensureScopeHydrated();
          if (currentGeneration !== generation || requests.get(id) !== current) return;
          requests.delete(id);
          return publish(
            id,
            { ...entry, pending: false, checkedAt: now() },
            expectedScopeKey,
            expectedCacheGen,
          );
        });
      requests.set(id, current as PendingIntegrationRequest<TMap[keyof TMap]>);
      publish(id, {
        ...previous,
        status: previous?.status ?? 'unverified',
        pending: true,
      });
      return current.promise;
    },
    invalidate<K extends keyof TMap>(id: K) {
      ensureScopeHydrated();
      requests.get(id)?.controller.abort();
      requests.delete(id);
      const prev = snapshot[id];
      if (prev) {
        publish(id, { ...prev, checkedAt: undefined, pending: false });
      }
    },
    reset({ clearPersisted = true } = {}) {
      generation++;
      for (const { controller } of requests.values()) controller.abort();
      requests.clear();
      hydratedScopeKey = '';
      snapshot = {};
      if (persistPolicyId && clearPersisted) {
        removePersistentCacheEntries(getActiveCacheScopeKey() || undefined);
      }
      for (const listener of listeners) listener();
    },
  };
  return store;
}

export const integrationStatuses = createIntegrationStatusStore<BuiltinIntegrationDataMap>({
  zernio: { read: checkZernioConnection, map: mapZernioStatus },
  gmail: {
    read: (signal) => requestGeneratedOperation('getGmailIntegration', { signal }),
    map: (data) =>
      !data?.configured
        ? 'not_connected'
        : data.enabled === false
          ? 'disabled'
          : 'unverified',
  },
  frankfurter: { read: fetchFrankfurterConfig, map: mapFrankfurterStatus },
  lifecycle: {
    read: (signal) => requestAccountOperation('integrationLifecycleList', { signal }),
    map: () => 'healthy',
  },
}, Date.now, 'integrationStatuses');
registerSessionRuntimeReset('integrationStatuses', (options) => integrationStatuses.reset(options));

// A completed write makes any pre-write snapshot (including an outstanding read) obsolete.
export function refreshIntegrationAfterWrite<K extends keyof BuiltinIntegrationDataMap>(id: K) {
  integrationStatuses.invalidate(id);
  if (id === 'lifecycle') void invalidateToolsSettings();
  return integrationStatuses.refresh(id);
}

export function getLifecycleSummary(
  snapshot: { lifecycle?: IntegrationStatusEntry<IntegrationLifecycleListResponse> },
  providerId: string,
): IntegrationLifecycleSummary | undefined {
  return snapshot.lifecycle?.data?.integrations?.find((item) => item.providerId === providerId);
}

const toggleSequence = new Map<string, number>();

export async function setIntegrationEnabled(
  providerId: string,
  enabled: boolean,
  revision?: string | null,
): Promise<void> {
  const generation = integrationStatuses.getGeneration();
  const seq = (toggleSequence.get(providerId) ?? 0) + 1;
  toggleSequence.set(providerId, seq);
  const snap = integrationStatuses.getSnapshot();
  const hasBuiltinReader =
    providerId === 'gmail' ||
    providerId === 'zernio' ||
    providerId === 'frankfurter';
  const previous = hasBuiltinReader ? snap[providerId] : undefined;
  const previousLifecycle = getLifecycleSummary(snap, providerId);

  function replaceLifecycleEntry(update: IntegrationLifecycleSummary) {
    const latest = integrationStatuses.getSnapshot().lifecycle?.data?.integrations;
    if (!latest?.some((item) => item.providerId === providerId)) return;
    integrationStatuses.set(
      'lifecycle',
      { integrations: latest.map((item) => item.providerId === providerId ? update : item) },
      generation,
    );
  }

  if (previousLifecycle) {
    replaceLifecycleEntry({
      ...previousLifecycle,
      enabled,
      runtimeState: enabled ? 'active' : 'paused',
      health: enabled ? (previousLifecycle.health === 'disabled' ? 'unverified' : previousLifecycle.health) : 'disabled',
    });
  }
  if (providerId === 'gmail' && previous?.data && typeof previous.data === 'object') {
    integrationStatuses.set(
      'gmail',
      { ...(previous.data as GmailIntegrationConfigurationResponse), enabled },
      generation,
    );
  } else if (providerId === 'zernio' && previous?.data && typeof previous.data === 'object') {
    if (!enabled) {
      integrationStatuses.set('zernio', { state: 'disabled' } as ZernioCheckResult, generation);
    }
  } else if (providerId === 'frankfurter' && previous?.data && typeof previous.data === 'object') {
    integrationStatuses.set(
      'frankfurter',
      { ...(previous.data as FrankfurterSettings), enabled },
      generation,
    );
  }

  try {
    const result = await requestAccountOperation('integrationSetEnabled', {
      path: { provider: providerId },
      body: { enabled, revision: revision ?? null },
    });
    if (
      generation !== integrationStatuses.getGeneration() ||
      toggleSequence.get(providerId) !== seq
    ) {
      return;
    }
    replaceLifecycleEntry(result.integration);
    if (providerId === 'vaultwarden' && typeof window !== 'undefined') {
      publishVaultwardenChange(new VaultwardenChangeEvent());
    }
    if (hasBuiltinReader) {
      await Promise.allSettled([
        refreshIntegrationAfterWrite('lifecycle'),
        refreshIntegrationAfterWrite(providerId),
      ]);
    } else {
      await refreshIntegrationAfterWrite('lifecycle');
    }
  } catch (error) {
    if (generation === integrationStatuses.getGeneration() && toggleSequence.get(providerId) === seq) {
      if (previousLifecycle) {
        // A failed mutation can only roll back its own card, not other providers.
        replaceLifecycleEntry(previousLifecycle);
      }
      if (hasBuiltinReader && previous?.data !== undefined) {
        integrationStatuses.set(providerId, previous.data as never, generation);
      }
      // Conflicts mean another client owns the latest state; reload before retrying.
      const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
      if (code === 'integration_changed') void refreshIntegrationAfterWrite('lifecycle');
    }
    throw error;
  }
}

export function summarizeIntegration<
  TApp extends IntegrationAppSummaryInput & { implemented?: boolean },
>(
  app: TApp,
  entry?: IntegrationStatusEntry<unknown>,
  lifecycle?: IntegrationLifecycleSummary,
): IntegrationAppSummary<TApp> {
  if (app.implemented === false && !['zernio', 'gmail', 'frankfurter'].includes(app.id)) {
    return { ...app, connectionStatus: 'unimplemented', connected: false };
  }
  let status: IntegrationConnectionStatus =
    entry?.status ??
    (['zernio', 'gmail', 'frankfurter'].includes(app.id) ? 'unverified' : 'not_connected');
  const result = entry?.data;
  let connected = false;
  // Saved OAuth configuration alone does not prove mailbox authorization.
  if (app.id === 'gmail' && !lifecycle && result && typeof result === 'object' && 'configured' in result) {
    const gmail = result as GmailIntegrationConfigurationResponse;
    connected = gmail.configured === true && (gmail.enabled === false || status === 'healthy');
  } else if (
    app.id === 'frankfurter' &&
    result &&
    typeof result === 'object' &&
    'enabled' in result
  ) {
    connected = (result as FrankfurterSettings).enabled === true;
  } else if (
    app.id === 'zernio' &&
    result &&
    typeof result === 'object' &&
    'state' in result &&
    ((result as ZernioCheckResult).state === 'verified' ||
      (result as ZernioCheckResult).state === 'disabled')
  ) {
    connected = true;
  } else if (lifecycle) {
    if (!lifecycle.configured) {
      status = 'not_connected';
      connected = false;
    } else if (!lifecycle.enabled) {
      status = 'disabled';
      connected = true;
    } else if (lifecycle.health === 'healthy') {
      status = 'healthy';
      connected = true;
    } else if (lifecycle.health === 'auth_expired') {
      status = 'auth_expired';
      connected = false;
    } else if (lifecycle.health === 'error') {
      status = 'error';
      connected = false;
    } else {
      status = 'unverified';
      connected = false;
    }
    return {
      ...app,
      configured: lifecycle.configured,
      enabled: lifecycle.enabled,
      connectedAccounts: lifecycle.connectedAccounts,
      connectionStatus: status,
      connected,
    };
  }
  return { ...app, connectionStatus: status, connected };
}

export async function readFrankfurterConfig(signal?: AbortSignal): Promise<FrankfurterSettings> {
  const generation = integrationStatuses.getGeneration();
  const refreshed = await integrationStatuses.refresh('frankfurter', { force: true });
  signal?.throwIfAborted();
  if (generation !== integrationStatuses.getGeneration())
    throw new Error('会话已变更，请重新打开配置。');
  // A successful write can invalidate the GET while the dialog is opening.
  const entry = refreshed ?? integrationStatuses.getSnapshot().frankfurter;
  if (!entry?.data && !entry?.error) throw new Error('无法读取 Frankfurter 配置');
  if (entry.error) throw entry.error;
  return entry.data as FrankfurterSettings;
}

let frankfurterWrite: { generation: number; done: Promise<void> } | undefined;
export function updateFrankfurterConfig(
  patch: FrankfurterUpdateRequest,
  signal?: AbortSignal,
): Promise<FrankfurterSettings> {
  const generation = integrationStatuses.getGeneration();
  const previous = frankfurterWrite?.generation === generation ? frankfurterWrite.done : null;
  const operation = Promise.resolve(previous).then(async () => {
    signal?.throwIfAborted();
    if (generation !== integrationStatuses.getGeneration()) throw new Error('会话已变更，请重试。');
    const { response, data } = await requestApi<FrankfurterSettings | ApiErrorResponse>(
      'frankfurterUpdate',
      { payload: patch, signal },
    );
    if (generation !== integrationStatuses.getGeneration()) throw new Error('会话已变更，请重试。');
    if (!response.ok || !data || 'error' in data) {
      const errorMessage = data && 'error' in data ? data.error : undefined;
      throw new Error(errorMessage || '保存 Frankfurter 配置失败');
    }
    integrationStatuses.set('frankfurter', data, generation);
    return data;
  });
  // Within a tab, keep card and dialog writes in click order; other tabs are guarded by the DB.
  frankfurterWrite = {
    generation,
    done: operation.then(
      () => undefined,
      () => undefined,
    ),
  };
  return operation;
}

export async function testFrankfurterConnection(
  payload: FrankfurterTestRequest,
  signal?: AbortSignal,
): Promise<FrankfurterTestResponse> {
  const { response, data } = await requestApi<FrankfurterTestResponse | ApiErrorResponse>(
    'frankfurterTest',
    { payload, signal },
  );
  if (!response.ok || !data || 'error' in data) {
    const errorMessage = data && 'error' in data ? data.error : undefined;
    throw new Error(errorMessage || '无法测试 Frankfurter 连接');
  }
  return data;
}
