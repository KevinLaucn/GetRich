import type {
  CapabilityCheckResult,
  DesktopAboutInfo,
  DesktopBootstrapState,
  DesktopHttpResponse,
  DesktopSettings,
  LocalSearchHit,
  StorageStats,
  SyncHistoryRange,
  SyncMode,
  SyncStatusSnapshot,
  UpdateStatusSnapshot,
} from './types.ts';

export * from './cache.ts';
export type * from './types.ts';

interface TauriInternals {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  transformCallback?: <T>(callback: (payload: T) => void, once?: boolean) => number;
}

const ACTIVE_SERVER_STORAGE_KEY = 'getrich.desktop.activeServer';

function getTauriInternals(): TauriInternals | null {
  const g = globalThis as { __TAURI_INTERNALS__?: TauriInternals };
  if (g.__TAURI_INTERNALS__ && typeof g.__TAURI_INTERNALS__.invoke === 'function') {
    return g.__TAURI_INTERNALS__;
  }
  return null;
}

export function isDesktopRuntime(): boolean {
  return getTauriInternals() !== null;
}

async function invokeDesktop<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const internals = getTauriInternals();
  if (!internals) {
    throw new Error('Desktop runtime unavailable');
  }
  return internals.invoke<T>(cmd, args);
}

export function getActiveDesktopServer(): string | null {
  try {
    return globalThis.localStorage?.getItem(ACTIVE_SERVER_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

export function setActiveDesktopServer(serverUrl: string | null): void {
  try {
    if (!globalThis.localStorage) return;
    if (serverUrl) globalThis.localStorage.setItem(ACTIVE_SERVER_STORAGE_KEY, serverUrl);
    else globalThis.localStorage.removeItem(ACTIVE_SERVER_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

export const desktopPlatform = {
  bootstrapState: (): Promise<DesktopBootstrapState> =>
    invokeDesktop<DesktopBootstrapState>('desktop_bootstrap_state'),

  connectServer: async (serverUrl: string): Promise<CapabilityCheckResult> => {
    const res = await invokeDesktop<CapabilityCheckResult>('desktop_connect_server', {
      serverUrl,
    });
    setActiveDesktopServer(res.serverOrigin);
    return res;
  },

  completeSignIn: (serverUrl: string, email: string, autoLogin: boolean): Promise<string> =>
    invokeDesktop<string>('desktop_sign_in_complete', { serverUrl, email, autoLogin }),

  restoreSession: (serverUrl: string, email: string): Promise<boolean> =>
    invokeDesktop<boolean>('desktop_restore_session', { serverUrl, email }),

  signOut: (serverUrl?: string | null, email?: string | null): Promise<void> =>
    invokeDesktop<void>('desktop_sign_out', { serverUrl: serverUrl ?? null, email: email ?? null }),

  httpRequest: (
    serverUrl: string,
    request: { method: string; path: string; headers?: Record<string, string>; body?: string },
  ): Promise<{
    status: number;
    headers: Record<string, string>;
    body: string;
    bodyBase64?: string;
  }> => invokeDesktop('desktop_http_request', { serverUrl, request }),

  vaultHttpRequest: (
    serverUrl: string,
    request: { method: string; path: string; headers?: Record<string, string>; body?: string },
  ): Promise<DesktopHttpResponse> => invokeDesktop('desktop_vault_http_request', { serverUrl, request }),

  putLocalCache: (namespace: string, cacheKey: string, payload: unknown): Promise<void> =>
    invokeDesktop<void>('desktop_cache_put', {
      namespace,
      cacheKey,
      payloadJson: JSON.stringify(payload),
    }),

  getLocalCache: async <T>(cacheKey: string): Promise<T | null> => {
    const raw = await invokeDesktop<string | null>('desktop_cache_get', { cacheKey });
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  },

  deleteLocalCache: (cacheKey: string): Promise<void> =>
    invokeDesktop<void>('desktop_cache_delete', { cacheKey }),

  searchLocal: (query: string, kind?: string, limit = 30): Promise<LocalSearchHit[]> =>
    invokeDesktop<LocalSearchHit[]>('desktop_local_search', {
      query,
      kind: kind ?? null,
      limit,
    }),

  upsertSearchItem: (item: {
    itemId: string;
    kind: string;
    accountId: string;
    title: string;
    body: string;
    participants: string;
  }): Promise<void> => invokeDesktop<void>('desktop_search_index_upsert', { item }),

  upsertSearchItemsBatch: (
    items: Array<{
      itemId: string;
      kind: string;
      accountId: string;
      title: string;
      body: string;
      participants: string;
    }>,
  ): Promise<void> =>
    items.length
      ? invokeDesktop<void>('desktop_search_index_upsert_batch', { items })
      : Promise.resolve(),

  readMailInboxLocal: (
    accountId: string,
    folder: string,
    cursor?: string | null,
    limit = 15,
  ): Promise<unknown | null> =>
    invokeDesktop<unknown | null>('desktop_mail_inbox_local', {
      accountId,
      folder,
      cursor: cursor ?? null,
      limit,
    }),

  readMailThreadLocal: (
    accountId: string,
    threadId: string,
    cursor: string | null = null,
    originalOnly = false,
  ): Promise<unknown | null> =>
    invokeDesktop<unknown | null>('desktop_mail_thread_local', {
      accountId,
      threadId,
      cursor,
      originalOnly,
    }),

  readMailMessageLocal: (
    accountId: string,
    threadId: string,
    messageId: string,
  ): Promise<unknown | null> =>
    invokeDesktop<unknown | null>('desktop_mail_message_local', {
      accountId,
      threadId,
      messageId,
    }),

  triggerMailSync: (mailAccountId?: string | null, force = false): Promise<SyncStatusSnapshot> =>
    invokeDesktop<SyncStatusSnapshot>('desktop_trigger_mail_sync', {
      mailAccountId: mailAccountId ?? null,
      force,
    }),

  storageStats: (): Promise<StorageStats> => invokeDesktop<StorageStats>('desktop_storage_stats'),

  clearAttachments: (): Promise<number> => invokeDesktop<number>('desktop_clear_attachments'),

  clearRebuildableCache: (): Promise<void> =>
    invokeDesktop<void>('desktop_clear_rebuildable_cache'),

  backupDatabase: (destination?: string): Promise<string> =>
    invokeDesktop<string>('desktop_backup_database', { destination: destination ?? null }),

  openInstallDir: (): Promise<void> => invokeDesktop<void>('desktop_open_install_dir'),

  openDataDir: (): Promise<void> => invokeDesktop<void>('desktop_open_data_dir'),

  openExternalUrl: async (url: string): Promise<void> => {
    if (isDesktopRuntime()) {
      await invokeDesktop<void>('desktop_open_external_url', { url });
      return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  },

  getSettings: (): Promise<DesktopSettings> =>
    invokeDesktop<DesktopSettings>('desktop_get_settings'),

  saveSettings: (settings: DesktopSettings): Promise<DesktopSettings> =>
    invokeDesktop<DesktopSettings>('desktop_save_settings', { settings }),

  getSyncStatus: (): Promise<SyncStatusSnapshot> =>
    invokeDesktop<SyncStatusSnapshot>('desktop_sync_status'),

  setSyncMode: (mode: SyncMode, historyRange: SyncHistoryRange): Promise<SyncStatusSnapshot> =>
    invokeDesktop<SyncStatusSnapshot>('desktop_set_sync_mode', { mode, historyRange }),

  getUpdateStatus: (): Promise<UpdateStatusSnapshot> =>
    invokeDesktop<UpdateStatusSnapshot>('desktop_update_status'),

  checkUpdates: (): Promise<UpdateStatusSnapshot> =>
    invokeDesktop<UpdateStatusSnapshot>('desktop_check_updates'),

  downloadAndInstallUpdate: (): Promise<UpdateStatusSnapshot> =>
    invokeDesktop<UpdateStatusSnapshot>('desktop_download_and_install_update'),

  restartApp: (): Promise<void> => invokeDesktop<void>('desktop_restart_app'),

  onUpdateStatus: (listener: (status: UpdateStatusSnapshot) => void): (() => void) => {
    const internals = getTauriInternals();
    if (!internals || typeof internals.transformCallback !== 'function') {
      return () => {};
    }
    let disposed = false;
    let eventId: number | null = null;
    const handler = internals.transformCallback<{ payload: UpdateStatusSnapshot }>((event) => {
      if (!disposed && event?.payload) {
        listener(event.payload);
      }
    });
    void internals
      .invoke<number>('plugin:event|listen', {
        event: 'desktop://update-status',
        target: { kind: 'Any' },
        handler,
      })
      .then((id) => {
        if (disposed) {
          void internals.invoke('plugin:event|unlisten', {
            event: 'desktop://update-status',
            eventId: id,
          });
        } else {
          eventId = id;
        }
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (eventId !== null) {
        void internals
          .invoke('plugin:event|unlisten', {
            event: 'desktop://update-status',
            eventId,
          })
          .catch(() => {});
      }
    };
  },

  aboutInfo: (): Promise<DesktopAboutInfo> => invokeDesktop<DesktopAboutInfo>('desktop_about_info'),

  notifyNative: (payload: {
    eventId: string;
    title: string;
    body: string;
    path?: string;
  }): Promise<boolean> => invokeDesktop<boolean>('desktop_notify_native', { payload }),
};
