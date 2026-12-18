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

export function registerAuthoritativeInvalidationHandler(
  handler: ((error: unknown) => void) | null,
): void {
  authoritativeInvalidationHandler = handler;
}

function handleAuthoritativeAbsence(cacheKey: string, error: unknown): void {
  void desktopPlatform.deleteLocalCache(cacheKey).catch(() => {});
  if (isAuthRejected(error)) {
    void desktopPlatform.clearRebuildableCache().catch(() => {});
    try {
      authoritativeInvalidationHandler?.(error);
    } catch {
      // ignore listener errors
    }
  }
}

function isNavigatorOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

async function readLocalFallback<T>(
  cacheKey: string,
  localReader?: () => Promise<T | null>,
): Promise<T | null> {
  if (localReader) {
    try {
      const local = await localReader();
      if (local !== null && local !== undefined) {
        return local;
      }
    } catch {
      // Fall through to kv_cache
    }
  }
  return desktopPlatform.getLocalCache<T>(cacheKey).catch(() => null);
}

/**
 * 桌面端本地持久化包装器：
 * - Web 端直接透传 fetcher，零额外开销；
 * - 桌面端在浏览器离线时直接读取本地 SQLite，不等待网络超时；
 * - 支持 localFirst 模式：在有效会话范围内先读本地 SQLite 立即渲染，同时后台拉取最新数据；
 * - 绝不吞掉 401/403/404 权限或权威缺失，也不让已取消请求的迟到响应落盘或覆盖视图。
 */
export async function withDesktopCache<T>(options: {
  namespace: string;
  cacheKey: string;
  signal?: AbortSignal;
  fetcher: () => Promise<T>;
  localReader?: () => Promise<T | null>;
  localFirst?: boolean;
  onBackgroundRefresh?: (fresh: T) => void;
  onFetched?: (data: T) => void;
}): Promise<T> {
  const {
    namespace,
    cacheKey,
    signal,
    fetcher,
    localReader,
    localFirst = false,
    onBackgroundRefresh,
    onFetched,
  } = options;
  if (!isDesktopRuntime()) {
    return fetcher();
  }
  signal?.throwIfAborted();

  if (isNavigatorOffline()) {
    const offlineCached = await readLocalFallback(cacheKey, localReader);
    signal?.throwIfAborted();
    if (offlineCached !== null) {
      return offlineCached;
    }
    throw new Error('当前处于离线状态，本地尚未缓存该内容。');
  }

  if (localFirst) {
    const localCached = await readLocalFallback(cacheKey, localReader);
    signal?.throwIfAborted();
    if (localCached !== null) {
      void fetcher()
        .then((fresh) => {
          if (signal?.aborted) return;
          void desktopPlatform.putLocalCache(namespace, cacheKey, fresh).catch(() => {});
          if (onFetched) {
            try {
              onFetched(fresh);
            } catch {
              // Ignore indexing failures
            }
          }
          onBackgroundRefresh?.(fresh);
        })
        .catch((err) => {
          if (isAuthoritativeAbsence(err)) {
            handleAuthoritativeAbsence(cacheKey, err);
          }
          // Keep local data only when background refresh fails transiently
        });
      return localCached;
    }
  }

  try {
    const fresh = await fetcher();
    signal?.throwIfAborted();
    void desktopPlatform.putLocalCache(namespace, cacheKey, fresh).catch(() => {});
    if (onFetched) {
      try {
        onFetched(fresh);
      } catch {
        // Ignore indexing failures
      }
    }
    return fresh;
  } catch (error) {
    signal?.throwIfAborted();
    if (isAuthoritativeAbsence(error)) {
      handleAuthoritativeAbsence(cacheKey, error);
      throw error;
    }
    const cached = await readLocalFallback(cacheKey, localReader);
    signal?.throwIfAborted();
    if (cached !== null) {
      return cached;
    }
    throw error;
  }
}
