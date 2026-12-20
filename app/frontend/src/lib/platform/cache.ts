import { desktopPlatform, isDesktopRuntime } from './index.ts';

function isAuthoritativeAbsence(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    if (status === 401 || status === 403 || status === 404) return true;
  }
  return false;
}

function isAuthRejected(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    if (status === 401 || status === 403) return true;
  }
  return false;
}

let authoritativeInvalidationHandler: ((error: unknown) => void) | null = null;
let readCacheScope: (() => string) | null = null;

export function registerDesktopCacheScope(reader: (() => string) | null): void {
  readCacheScope = reader;
}

export function registerAuthoritativeInvalidationHandler(
  handler: ((error: unknown) => void) | null,
): void {
  authoritativeInvalidationHandler = handler;
}

const absent = { desktopCacheAbsent: 1 } as const;
type CachedValue<T> = { desktopCacheAt: number; data: T };

function nativeUpdatedAt(value: object): number {
  return 'nativeUpdatedAt' in value && typeof value.nativeUpdatedAt === 'string'
    ? Date.parse(value.nativeUpdatedAt)
    : Number.NaN;
}

async function handleAuthoritativeAbsence(namespace: string, cacheKey: string, error: unknown) {
  if (isAuthRejected(error)) {
    await desktopPlatform.clearRebuildableCache().catch(() => {});
    try {
      authoritativeInvalidationHandler?.(error);
    } catch {
      // ignore listener errors
    }
  } else {
    // A server 404 must outlive this renderer and suppress an older native row
    // until another authoritative response replaces this entry.
    await desktopPlatform.putLocalCache(namespace, cacheKey, absent).catch(() => {});
  }
}

function isNavigatorOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

async function readLocalFallback<T>(
  cacheKey: string,
  localReader?: () => Promise<T | null>,
): Promise<T | null> {
  const stored = await desktopPlatform
    .getLocalCache<T | CachedValue<T> | typeof absent>(cacheKey).catch(() => null);
  if (stored && typeof stored === 'object' && 'desktopCacheAbsent' in stored) return null;
  const wrapped = stored !== null && typeof stored === 'object' && 'desktopCacheAt' in stored
    ? stored as CachedValue<T>
    : null;
  if (localReader) {
    try {
      const local = await localReader();
      if (local !== null && local !== undefined && (
        stored === null ||
        (typeof local === 'object' && nativeUpdatedAt(local) > (wrapped?.desktopCacheAt ?? 0))
      )) {
        return local;
      }
    } catch {
      // No locally available content.
    }
  }
  return wrapped ? wrapped.data : stored as T | null;
}

/**
 * 桌面端本地持久化包装器：
 * - Web 端直接透传 fetcher，零额外开销；
 * - 桌面端在浏览器离线时直接读取本地 SQLite，不等待网络超时；
 * - 在线以服务端为准，已有的 React Query 内容可继续作为加载中的快照；
 * - 绝不吞掉 401/403/404 权限或权威缺失，也不让已取消请求的迟到响应落盘或覆盖视图。
 */
export async function withDesktopCache<T>(options: {
  namespace: string;
  cacheKey: string;
  signal?: AbortSignal;
  fetcher: () => Promise<T>;
  localReader?: () => Promise<T | null>;
}): Promise<T> {
  const {
    namespace,
    cacheKey,
    signal,
    fetcher,
    localReader,
  } = options;
  if (!isDesktopRuntime()) {
    return fetcher();
  }
  const scope = readCacheScope?.();
  function assertCurrentScope(): void {
    signal?.throwIfAborted();
    if (scope !== readCacheScope?.()) throw new DOMException('Mail session changed.', 'AbortError');
  }
  assertCurrentScope();

  if (isNavigatorOffline()) {
    const offlineCached = await readLocalFallback(cacheKey, localReader);
    assertCurrentScope();
    if (offlineCached !== null) {
      return offlineCached;
    }
    throw new Error('当前处于离线状态，本地尚未缓存该内容。');
  }

  try {
    const fresh = await fetcher();
    assertCurrentScope();
    void desktopPlatform.putLocalCache(namespace, cacheKey, { desktopCacheAt: Date.now(), data: fresh })
      .catch(() => {});
    return fresh;
  } catch (error) {
    assertCurrentScope();
    if (isAuthoritativeAbsence(error)) {
      await handleAuthoritativeAbsence(namespace, cacheKey, error);
      throw error;
    }
    const cached = await readLocalFallback(cacheKey, localReader);
    assertCurrentScope();
    if (cached !== null) {
      return cached;
    }
    throw error;
  }
}
