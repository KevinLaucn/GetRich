import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { notify } from '@/components/common/notifications';
import { getActiveCacheScopeKey, getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import { desktopPlatform, isDesktopRuntime } from '@/lib/platform';
import { integrationStatuses } from '@/services/integrations/connection-state';
import { createMailSendQueue, type MailSendQueue } from './mail-send-queue';
import {
  readMailHealthSummary,
  readMailSync,
  retryMailSync,
  resyncMail,
} from '@/services/integrations/mail';
import {
  isSyncInProgress,
  mailSyncStatusChanged,
  mailSyncRequestNotice,
  normalizeMailSyncStatus,
  syncCountLabel,
  syncFailureHint,
  syncFreshnessAdvanced,
  syncNotification,
  type MailSyncStatusInput,
  type NormalizedMailSyncStatus,
} from './mail-sync-status';

export interface SyncAccountEntry {
  id: string;
  email?: string | null;
}

export interface MailSyncEntryState {
  status?: NormalizedMailSyncStatus;
  unavailable?: string;
  pending?: boolean;
  retryError?: string;
}

export interface MailSyncContextValue {
  watchAccounts: (mailboxes: SyncAccountEntry[]) => void;
  setQuietHours: (quiet: boolean) => void;
  entries: Record<string, MailSyncEntryState>;
  retry: (id: string, action?: 'retry' | 'resync') => Promise<void>;
  resync: (id: string) => Promise<void>;
  sendQueue: MailSendQueue;
}

const MailSyncContext = createContext<MailSyncContextValue | null>(null);
const activePollInterval = 4_000;
const inactivePollInterval = 30_000;
const healthPollInterval = 120_000;
const alertCooldownMs = 5 * 60_000;
const seenKey = 'getrich-mail-sync-observed:v2:';
const requestStatus = '暂时无法读取同步进度';

function previousStatus(id: string): NormalizedMailSyncStatus | null {
  try {
    const raw = sessionStorage.getItem(seenKey + JSON.stringify([getActiveCacheScopeKey(), id]));
    if (!raw) return null;
    return normalizeMailSyncStatus(JSON.parse(raw) as MailSyncStatusInput);
  } catch {
    return null;
  }
}

function rememberStatus(id: string, status: NormalizedMailSyncStatus): void {
  try {
    sessionStorage.setItem(seenKey + JSON.stringify([getActiveCacheScopeKey(), id]), JSON.stringify(status));
  } catch {
    /* storage unavailable */
  }
}

export function MailSyncProvider({ children }: { children: ReactNode }) {
  const [sendQueue] = useState<MailSendQueue>(() => createMailSendQueue());
  useLayoutEffect(() => {
    sendQueue.activate();
    function warnWhileSending(event: BeforeUnloadEvent): void {
      if (!sendQueue.hasPending()) return;
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload', warnWhileSending);
    return () => {
      window.removeEventListener('beforeunload', warnWhileSending);
      sendQueue.deactivate();
    };
  }, [sendQueue]);

  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const [accounts, setAccounts] = useState<SyncAccountEntry[]>([]);
  const [entries, setEntries] = useState<Record<string, MailSyncEntryState>>({});
  const [pollRevision, setPollRevision] = useState(0);
  const integrationSnapshot = useSyncExternalStore(
    integrationStatuses.subscribe,
    integrationStatuses.getSnapshot,
  );
  const mailSyncEnabled = integrationSnapshot.gmail?.data?.syncEnabled;
  const latest = useRef(new Map<string, NormalizedMailSyncStatus>());
  const retryRequests = useRef(new Map<string, AbortController>());
  const version = useRef(new Map<string, number>());
  const notifiedAlerts = useRef(new Map<string, number>());
  const activeToastIds = useRef(new Map<string, Set<string>>());
  const quietHoursRef = useRef(false);

  const setQuietHours = useCallback((quiet: boolean) => {
    quietHoursRef.current = quiet;
  }, []);

  const dismissAlerts = useCallback((scopeKey: string) => {
    const ids = activeToastIds.current.get(scopeKey);
    if (!ids?.size) return;
    for (const toastId of ids) {
      notify.dismiss(toastId);
    }
    activeToastIds.current.delete(scopeKey);
  }, []);

  const emitErrorToast = useCallback(
    (scopeKey: string, key: string, title: string, description: string) => {
      if (quietHoursRef.current) return;
      const now = Date.now();
      const lastSent = notifiedAlerts.current.get(key);
      if (lastSent !== undefined && now - lastSent < alertCooldownMs) return;
      notifiedAlerts.current.set(key, now);
      let ids = activeToastIds.current.get(scopeKey);
      if (!ids) {
        ids = new Set();
        activeToastIds.current.set(scopeKey, ids);
      }
      ids.add(key);
      notify.error({
        id: key,
        event: key.includes('disconnected') ? 'connectionLost' : 'syncFailed',
        source: 'sync',
        title,
        description,
      });
    },
    [],
  );

  useLayoutEffect(() => {
    latest.current.clear();
    version.current.clear();
    for (const request of retryRequests.current.values()) request.abort();
    retryRequests.current.clear();
    notifiedAlerts.current.clear();
    for (const keys of activeToastIds.current.values()) for (const key of keys) notify.dismiss(key);
    activeToastIds.current.clear();
    setEntries({});
    setAccounts([]);
  }, [scope]);

  const watchAccounts = useCallback((mailboxes: SyncAccountEntry[]) => {
    const next = mailboxes
      .filter(({ id }) => typeof id === 'string' && Boolean(id))
      .map(({ id, email }) => ({ id, email }));
    setAccounts((current) =>
      current.length === next.length &&
      current.every(({ id, email }, index) => id === next[index].id && email === next[index].email)
        ? current
        : next,
    );
  }, [scope]);

  const apply = useCallback(({ id }: SyncAccountEntry, payload: MailSyncStatusInput) => {
    if (scope !== getMemoryCacheScope()) return;
    const next = normalizeMailSyncStatus(payload);
    if (!next) {
      setEntries((current) => ({ ...current, [id]: { ...current[id], unavailable: requestStatus } }));
      return;
    }
    const last = latest.current.get(id) ?? previousStatus(id);
    latest.current.set(id, next);
    const changed = mailSyncStatusChanged(last, next);
    if (changed) rememberStatus(id, next);
    if (isDesktopRuntime() && syncFreshnessAdvanced(last, next)) {
      void desktopPlatform.triggerMailSync(id).catch(() => {});
    }
    setEntries((current) =>
      !changed && current[id]?.status && !current[id]?.unavailable
        ? current
        : { ...current, [id]: { status: next } },
    );
  }, [scope]);

  useEffect(() => {
    if (!accounts.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let inFlight = false;
    async function poll(): Promise<void> {
      if (inFlight || signal.aborted || scope !== getMemoryCacheScope() || document.visibilityState !== 'visible') return;
      window.clearTimeout(timer);
      inFlight = true;
      await Promise.all(
        accounts.map(async (account) => {
          const { id } = account;
          if (retryRequests.current.has(id)) return;
          const start = version.current.get(id);
          try {
            const value = await readMailSync(id, signal);
            if (!signal.aborted && scope === getMemoryCacheScope() && start === version.current.get(id)) apply(account, value);
          } catch (error: unknown) {
            if (signal.aborted || scope !== getMemoryCacheScope() || start !== version.current.get(id)) return;
            const code =
              typeof error === 'object' && error !== null && 'code' in error
                ? String((error as { code?: unknown }).code)
                : '';
            if (['mail_not_connected', 'mail_sync_unavailable'].includes(code)) {
              apply(account, { enabled: false });
            } else {
              setEntries((current) => ({
                ...current,
                [id]: { ...current[id], unavailable: requestStatus },
              }));
            }
          }
        }),
      );
      inFlight = false;
      if (signal.aborted || scope !== getMemoryCacheScope()) return;
      const anyEnabled = accounts.some(({ id }) => latest.current.get(id)?.enabled !== false);
      if (!anyEnabled) return;
      const fast = accounts.some(({ id }) => {
        const status = latest.current.get(id);
        return !status || (status.enabled && isSyncInProgress(status));
      });
      timer = window.setTimeout(poll, fast ? activePollInterval : inactivePollInterval);
    }
    const resume = () => {
      if (document.visibilityState === 'visible') void poll();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    void poll();
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [accounts, apply, pollRevision, mailSyncEnabled, scope]);

  useEffect(() => {
    if (!accounts.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let inFlight = false;

    async function checkHealth(): Promise<void> {
      if (inFlight || signal.aborted || scope !== getMemoryCacheScope() || document.visibilityState !== 'visible') return;
      window.clearTimeout(timer);
      inFlight = true;
      try {
        const summary = await readMailHealthSummary(signal);
        if (signal.aborted || scope !== getMemoryCacheScope()) return;
        for (const item of summary.accounts ?? []) {
          if (!item.connected) {
            emitErrorToast(
              `health:disconnected:${item.accountId}`,
              `mail-health:disconnected:${item.accountId}`,
              '邮箱授权已断开',
              `${item.address || item.accountId} · 请前往系统设置重新授权`,
            );
          } else {
            dismissAlerts(`health:disconnected:${item.accountId}`);
          }
        }
        if (summary.sendUnconfirmed > 0) {
          emitErrorToast(
            'health:send-unconfirmed',
            `mail-health:send:unconfirmed:${summary.sendUnconfirmed}`,
            '邮件发件存在待确认任务',
            `当前有 ${summary.sendUnconfirmed} 封已发邮件待确认状态`,
          );
        } else {
          dismissAlerts('health:send-unconfirmed');
        }
      } catch {
        // Ignore transient network errors here; sync poll already reports connectivity issues.
      } finally {
        inFlight = false;
        if (!signal.aborted) {
          timer = window.setTimeout(checkHealth, healthPollInterval);
        }
      }
    }

    const resume = () => {
      if (document.visibilityState === 'visible') void checkHealth();
    };
    document.addEventListener('visibilitychange', resume);
    void checkHealth();
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [accounts, dismissAlerts, emitErrorToast, scope]);

  useEffect(
    () => () => {
      for (const request of retryRequests.current.values()) request.abort();
      retryRequests.current.clear();
    },
    [],
  );

  const retry = useCallback(
    async (id: string, action: 'retry' | 'resync' = 'retry') => {
      const account = accounts.find((item) => item.id === id);
      if (!account || retryRequests.current.has(id)) return;
      const controller = new AbortController();
      retryRequests.current.set(id, controller);
      version.current.set(id, (version.current.get(id) ?? 0) + 1);
      setEntries((current) => ({
        ...current,
        [id]: { ...current[id], pending: true, retryError: '' },
      }));
      try {
        const value = await (action === 'resync' ? resyncMail : retryMailSync)(
          id,
          controller.signal,
        );
        if (!controller.signal.aborted && scope === getMemoryCacheScope()) {
          apply(account, value);
          if (action === 'resync') {
            setPollRevision((current) => current + 1);
            if (value.requested)
              notify.success({ event: 'syncCompleted', source: 'sync', title: mailSyncRequestNotice(value) });
            else
              notify.info({ source: 'sync', title: mailSyncRequestNotice(value) });
          }
        }
      } catch (error: unknown) {
        if (!controller.signal.aborted && scope === getMemoryCacheScope()) {
          const code =
            typeof error === 'object' && error !== null && 'code' in error
              ? String((error as { code?: unknown }).code)
              : '';
          if (['mail_not_connected', 'mail_sync_unavailable'].includes(code)) {
            apply(account, { enabled: false });
          }
          const message =
            code === 'mail_sync_unavailable'
              ? '后台同步已关闭。'
              : error instanceof Error
                ? error.message
                : '';
          setEntries((current) => ({
            ...current,
            [id]: {
              ...current[id],
              retryError:
                action === 'resync'
                  ? message || '未能启动同步，请稍后再试。'
                  : message || '未能重试，请稍后再试。',
            },
          }));
        }
      } finally {
        if (retryRequests.current.get(id) === controller) retryRequests.current.delete(id);
        if (!controller.signal.aborted && scope === getMemoryCacheScope()) {
          setEntries((current) => ({
            ...current,
            [id]: { ...current[id], pending: false },
          }));
        }
      }
    },
    [accounts, apply, scope],
  );

  return (
    <MailSyncContext.Provider
      value={{
        watchAccounts,
        setQuietHours,
        entries,
        retry,
        resync: (id) => retry(id, 'resync'),
        sendQueue,
      }}
    >
      {children}
    </MailSyncContext.Provider>
  );
}

export function useMailSendQueue(): MailSendQueue {
  const ctx = useContext(MailSyncContext);
  if (!ctx) throw new Error('useMailSendQueue must be used within MailSyncProvider');
  return ctx.sendQueue;
}

export function useWatchMailSyncAccounts(
  accounts: SyncAccountEntry[] | null | undefined,
  quietHours?: boolean,
): void {
  const { watchAccounts, setQuietHours } = useContext(MailSyncContext) ?? {};
  useEffect(() => {
    if (Array.isArray(accounts)) watchAccounts?.(accounts);
  }, [accounts, watchAccounts]);
  useEffect(() => {
    if (typeof quietHours === 'boolean') setQuietHours?.(quietHours);
  }, [quietHours, setQuietHours]);
}

export function useMailSyncStatus(accountId: string) {
  const service = useContext(MailSyncContext);
  return {
    ...service?.entries[accountId],
    retry: () => service?.retry(accountId),
    resync: () => service?.resync(accountId),
  };
}
