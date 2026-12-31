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
  invoke: <T>(
    cmd: string,
    args?: Record<string, unknown> | Uint8Array | ArrayBuffer,
    options?: { headers?: Record<string, string> },
  ) => Promise<T>;
  transformCallback?: <T>(callback: (payload: T) => void, once?: boolean) => number;
  unregisterCallback?: (handler: number) => void;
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

export function isWindowsDesktopRuntime(): boolean {
  return isDesktopRuntime() && navigator.userAgent.includes('Windows NT');
}

async function invokeDesktop<T>(
  cmd: string,
  args?: Record<string, unknown> | Uint8Array | ArrayBuffer,
  options?: { headers?: Record<string, string> },
): Promise<T> {
  const internals = getTauriInternals();
  if (!internals) {
    throw new Error('Desktop runtime unavailable');
  }
  return internals.invoke<T>(cmd, args, options);
}

export const desktopWindow = {
  isMaximized: (): Promise<boolean> => invokeDesktop<boolean>('plugin:window|is_maximized'),
  minimize: (): Promise<void> => invokeDesktop<void>('plugin:window|minimize'),
  toggleMaximize: (): Promise<void> => invokeDesktop<void>('plugin:window|toggle_maximize'),
  // CloseRequested saves window geometry and honors the user's minimize-to-tray setting.
  close: (): Promise<void> => invokeDesktop<void>('plugin:window|close'),
};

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

function listenDesktop<T>(event: string, listener: (value: T) => void): () => void {
  const internals = getTauriInternals();
  if (!internals || typeof internals.transformCallback !== 'function') {
    return () => {};
  }
  let disposed = false;
  let eventId: number | null = null;
  const handler = internals.transformCallback<{ payload: T }>((event) => {
    if (!disposed && event?.payload) {
      listener(event.payload);
    }
  });
  const unlisten = (id: number) => {
    void internals.invoke('plugin:event|unlisten', { event, eventId: id }).catch(() => {});
  };
  void internals
    .invoke<number>('plugin:event|listen', {
      event,
      target: { kind: 'Any' },
      handler,
    })
    .then((id) => {
      if (disposed) {
        unlisten(id);
      } else {
        eventId = id;
      }
    })
    .catch(() => {
      if (!disposed) internals.unregisterCallback?.(handler);
      disposed = true;
    });
  return () => {
    if (disposed) return;
    disposed = true;
    // Tauri's unlisten command releases the Rust subscription only. The JS
    // callback holds the session's click routes even if listen is still pending.
    internals.unregisterCallback?.(handler);
    if (eventId !== null) unlisten(eventId);
  };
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

  httpBinaryRequest: async (
    serverUrl: string,
    request: { method: string; path: string; headers?: Record<string, string>; body?: string },
  ): Promise<{
    status: number;
    headers: Record<string, string>;
    bodyBytes: Uint8Array;
  }> => {
    try {
      const buf = await invokeDesktop<ArrayBuffer>('desktop_http_binary_request', {
        serverUrl,
        request,
      });
      if (!(buf instanceof ArrayBuffer) || buf.byteLength < 4) {
        throw new Error('Invalid binary IPC frame');
      }
      const metaLen = new DataView(buf).getUint32(0, false);
      if (metaLen === 0 || metaLen > 64 * 1024 || 4 + metaLen > buf.byteLength) {
        throw new Error('Invalid binary IPC metadata length');
      }
      const meta: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true })
        .decode(new Uint8Array(buf, 4, metaLen)));
      if (typeof meta !== 'object' || meta === null || !('status' in meta) || !('headers' in meta)
        || typeof meta.status !== 'number' || !Number.isInteger(meta.status) || meta.status < 100 || meta.status > 599
        || typeof meta.headers !== 'object' || meta.headers === null || Array.isArray(meta.headers)
        || !Object.values(meta.headers).every(value => typeof value === 'string')) {
        throw new Error('Invalid binary IPC response metadata');
      }
      return { status: meta.status, headers: meta.headers as Record<string,string>,
        bodyBytes: new Uint8Array(buf, 4 + metaLen) };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      // Only the exact missing native command confirms an old host. Never
      // turn a real 404, damaged frame or other error into a second fetch.
      if (!/^(?:Command desktop_http_binary_request not found\.?|Unknown command: desktop_http_binary_request\.?)$/i.test(msg)) {
        throw error;
      }
    }
    const legacy = await invokeDesktop<{
      status: number;
      headers: Record<string, string>;
      body: string;
      bodyBase64?: string;
    }>('desktop_http_request', { serverUrl, request });
    let bodyBytes: Uint8Array;
    if (legacy.bodyBase64) {
      const binary = globalThis.atob(legacy.bodyBase64);
      bodyBytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bodyBytes[i] = binary.charCodeAt(i);
      }
    } else {
      bodyBytes = new TextEncoder().encode(legacy.body ?? '');
    }
    return { status: legacy.status, headers: legacy.headers, bodyBytes };
  },

  httpUploadBinary: async (
    serverUrl: string,
    request: {
      method: 'POST' | 'PUT';
      path: string;
      contentType: string;
      bytes: Uint8Array;
      signal?: AbortSignal;
      onProgress?: (loaded: number, total: number) => void;
    },
  ): Promise<{
    status: number;
    headers: Record<string, string>;
    body: string;
  }> => {
    const signal = request.signal;
    signal?.throwIfAborted();
    const headers = {
      'x-getrich-server-url': serverUrl,
      'x-getrich-method': request.method,
      'x-getrich-path': request.path,
      'content-type': request.contentType || 'application/octet-stream',
    };
    let uploadId: string;
    try {
      uploadId = await invokeDesktop<string>('desktop_begin_mail_attachment_upload', { serverUrl });
    } catch (error) {
      // Older host embedded assets may lack the reservation command; only
      // that exact compatibility error permits the original raw IPC path.
      const msg = error instanceof Error ? error.message : String(error);
      if (!/^(?:Command desktop_begin_mail_attachment_upload not found\.?|Unknown command: desktop_begin_mail_attachment_upload\.?)$/i.test(msg)) throw error;
      signal?.throwIfAborted();
      const result = await invokeDesktop<{ status: number; headers: Record<string, string>; body: string }>(
        'desktop_http_upload_binary', request.bytes, { headers });
      signal?.throwIfAborted();
      return result;
    }
    const cancel = () => {
      void invokeDesktop<void>('desktop_cancel_mail_attachment_upload', { uploadId }).catch(() => {});
    };
    signal?.addEventListener('abort', cancel, { once: true });
    let eventId: number | undefined;
    try {
      signal?.throwIfAborted();
      const internals = getTauriInternals();
      if (request.onProgress && internals?.transformCallback) {
        const handler = internals.transformCallback<{ payload: { id: string; loaded: number; total: number } }>((event) => {
          const value = event?.payload;
          if (!signal?.aborted && value?.id === uploadId && value.total === request.bytes.byteLength &&
              value.loaded >= 0 && value.loaded <= value.total) {
            request.onProgress?.(value.loaded, value.total);
          }
        });
        // A missing event bridge affects progress only, never cancellation.
        eventId = await internals.invoke<number>('plugin:event|listen', {
          event: 'desktop://mail-attachment-upload-progress',
          target: { kind: 'Any' },
          handler,
        }).catch(() => undefined);
      }
      signal?.throwIfAborted();
      const result = await invokeDesktop<{ status: number; headers: Record<string, string>; body: string }>(
        'desktop_http_upload_binary', request.bytes, {
          headers: { ...headers, 'x-getrich-upload-id': uploadId },
        });
      signal?.throwIfAborted();
      return result;
    } finally {
      signal?.removeEventListener('abort', cancel);
      // Also release a registration if abort won before the raw IPC began.
      cancel();
      if (eventId !== undefined) {
        void getTauriInternals()?.invoke('plugin:event|unlisten', {
          event: 'desktop://mail-attachment-upload-progress',
          eventId,
        }).catch(() => {});
      }
    }
  },

  vaultHttpRequest: (
    serverUrl: string,
    request: { method: string; path: string; headers?: Record<string, string>; body?: string },
  ): Promise<DesktopHttpResponse> => invokeDesktop('desktop_vault_http_request', { serverUrl, request }),

  async vaultSiteIcons(serverUrl: string, paths: string[], signal: AbortSignal): Promise<Array<DesktopHttpResponse | null>> {
    signal.throwIfAborted();
    const ticket = await invokeDesktop<string>('desktop_begin_vault_icons', { serverUrl });
    const cancel = () => { void invokeDesktop('desktop_cancel_vault_icons', { ticket }).catch(() => {}); };
    if (signal.aborted) { cancel(); signal.throwIfAborted(); }
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await invokeDesktop('desktop_vault_site_icons', { serverUrl, paths, ticket });
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  },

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

  readAttachmentCache: (params: {
    mailbox: string;
    assetId: string;
    sourceRevision: string;
    variant: 'original' | 'thumb';
    authGeneration: number;
  }): Promise<Uint8Array | null> =>
    isDesktopRuntime() && params.authGeneration > 0
      ? invokeDesktop<ArrayBuffer>('desktop_read_attachment_cache', {
          mailbox: params.mailbox,
          assetId: params.assetId,
          sourceRevision: params.sourceRevision,
          variant: params.variant,
          authGeneration: params.authGeneration,
        }).then((buf) => (buf && buf.byteLength > 0 ? new Uint8Array(buf) : null))
      : Promise.resolve(null),

  mailExportSession: () => invokeDesktop<string>('desktop_mail_export_session'),

  exportMailAttachment: (session: string, target: {
    mailbox: string;
    thread: string;
    date: string;
    subject: string;
    messageId: string;
    assetId: string;
    sourceRevision: string;
    authGeneration: number;
    filename: string;
  }, openFolder = false) =>
    invokeDesktop<boolean>('desktop_export_mail_attachment', { session, target, openFolder }),

  writeAttachmentCache: (params: {
    exportSession?: string;
    mailbox: string;
    assetId: string;
    sourceRevision: string;
    variant: 'original' | 'thumb';
    partKind: 'att' | 'cid' | 'chat_att';
    messageId: string;
    authGeneration: number;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<boolean> =>
    isDesktopRuntime() && params.authGeneration > 0
      ? invokeDesktop<boolean>('desktop_write_attachment_cache', params.bytes, {
          headers: {
            'x-getrich-mailbox': params.mailbox,
            'x-getrich-asset-id': params.assetId,
            'x-getrich-source-revision': params.sourceRevision,
            'x-getrich-variant': params.variant,
            'x-getrich-part-kind': params.partKind,
            ...(params.exportSession ? { 'x-getrich-export-session': params.exportSession } : {}),
            'x-getrich-message-id': params.messageId,
            'x-getrich-auth-generation': String(params.authGeneration),
            'x-getrich-mime-type': params.mimeType,
          },
        })
      : Promise.resolve(false),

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

  onUpdateStatus: (listener: (status: UpdateStatusSnapshot) => void) =>
    listenDesktop('desktop://update-status', listener),

  onNotificationClick: (listener: (id: string) => void) =>
    listenDesktop('desktop://notification-click', listener),

  aboutInfo: (): Promise<DesktopAboutInfo> => invokeDesktop<DesktopAboutInfo>('desktop_about_info'),

  notifyNative: (payload: {
    eventId: string;
    title: string;
    body: string;
    path?: string;
    test?: boolean;
    sound?: boolean;
  }): Promise<boolean> => invokeDesktop<boolean>('desktop_notify_native', { payload }),
};
