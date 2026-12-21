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
import { desktopPlatform, isDesktopRuntime } from '@/lib/platform';
import { integrationStatuses } from '@/services/integrations/connection-state';
import { createMailSendQueue, type MailSendQueue } from './mail-send-queue';
import {
  readNylasMailHealthSummary,
  readNylasMailSync,
  retryNylasMailSync,
  resyncNylasMail,
} from '@/services/integrations/nylas';
import {
  isSyncInProgress,
  normalizeMailSyncStatus,
  syncCountLabel,
  syncFailureHint,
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
const seenKey = 'getrich-mail-sync-observed:';
const requestStatus = '暂时无法读取同步进度';

function previousStatus(id: string): NormalizedMailSyncStatus | null {
  try {
    const raw = sessionStorage.getItem(seenKey + id);
    if (!raw) return null;
    return normalizeMailSyncStatus(JSON.parse(raw) as MailSyncStatusInput);
  } catch {
    return null;
  }
}

function rememberStatus(id: string, status: NormalizedMailSyncStatus): void {
  try {
    sessionStorage.setItem(seenKey + id, JSON.stringify(status));
  } catch {
    /* storage unavailable */
  }
}

function statusChanged(
  last: NormalizedMailSyncStatus | null,
  next: NormalizedMailSyncStatus,
): boolean {
  if (!last) return true;
  if (last.enabled !== next.enabled) return true;
  if (!last.enabled || !next.enabled) return last.lastSyncedAt !== next.lastSyncedAt;
  return (
    last.state !== next.state ||
    last.syncedCount !== next.syncedCount ||
    last.totalCount !== next.totalCount ||
    last.finishedAt !== next.finishedAt ||
    last.lastCompletedAt !== next.lastCompletedAt ||
    last.lastManualCompletedAt !== next.lastManualCompletedAt ||
    last.lastSyncedAt !== next.lastSyncedAt ||
    last.error !== next.error
  );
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

  const [accounts, setAccounts] = useState<SyncAccountEntry[]>([]);
  const [entries, setEntries] = useState<Record<string, MailSyncEntryState>>({});
  const [pollRevision, setPollRevision] = useState(0);
  const integrationSnapshot = useSyncExternalStore(
    integrationStatuses.subscribe,
    integrationStatuses.getSnapshot,
  );
  const nylasSyncEnabled = integrationSnapshot.nylas?.data?.syncEnabled;
  const latest = useRef(new Map<string, NormalizedMailSyncStatus>());
  const retryRequests = useRef(new Map<string, AbortController>());
  const version = useRef(new Map<string, number>());
  const notifiedAlerts = useRef(new Map<string, number>());
  const quietHoursRef = useRef(false);

  const setQuietHours = useCallback((quiet: boolean) => {
    quietHoursRef.current = quiet;
  }, []);

  const emitErrorToast = useCallback((key: string, title: string, description: string) => {
    if (quietHoursRef.current) return;
    const now = Date.now();
    const lastSent = notifiedAlerts.current.get(key);
    if (lastSent !== undefined && now - lastSent < alertCooldownMs) return;
    notifiedAlerts.current.set(key, now);
    notify.error({
      id: key,
      event: key.includes('disconnected') ? 'connectionLost' : 'syncFailed',
      source: 'sync',
      title,
      description,
    });
  }, []);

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
  }, []);

  const apply = useCallback((account: SyncAccountEntry, payload: MailSyncStatusInput) => {
    const { id, email } = account;
    const next = normalizeMailSyncStatus(payload);
    if (!next) return;
    const last = latest.current.get(id) ?? previousStatus(id);
    const event = syncNotification(last, next);
    latest.current.set(id, next);
    const changed = statusChanged(last, next);
    if (changed) rememberStatus(id, next);
    if (isDesktopRuntime() && next.enabled && (
      next.lastSyncedAt !== last?.lastSyncedAt ||
      (last?.enabled === true && next.lastCompletedAt !== last.lastCompletedAt)
    )) {
      void desktopPlatform.triggerMailSync(id).catch(() => {});
    }
    setEntries((current) =>
      !changed && current[id]?.status && !current[id]?.unavailable
        ? current
        : { ...current, [id]: { status: next } },
    );
    if (event === 'complete' && next.enabled) {
      notify.success({
        id: `mail-sync:${id}:complete:${next.lastManualCompletedAt ?? next.lastCompletedAt}`,
        event: 'syncCompleted',
        source: 'sync',
        title: '邮件同步完成',
        description: [email, syncCountLabel(next)].filter(Boolean).join(' · '),
      });
    } else if (next.enabled && next.state === 'failed') {
      emitErrorToast(
        `mail-sync:${id}:failed:${next.finishedAt ?? ''}`,
        '邮件同步暂停',
        [email, syncFailureHint(next)].filter(Boolean).join(' · '),
      );
    } else if (next.enabled && next.state === 'retrying' && next.error) {
      emitErrorToast(
        `mail-sync:${id}:retrying:${next.error}`,
        '邮件同步重试中',
        [email, next.error].filter(Boolean).join(' · '),
      );
    }
  }, [emitErrorToast]);

  useEffect(() => {
    if (!accounts.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let inFlight = false;
    async function poll(): Promise<void> {
      if (inFlight || signal.aborted || document.visibilityState !== 'visible') return;
      window.clearTimeout(timer);
      inFlight = true;
      await Promise.all(
        accounts.map(async (account) => {
          const { id } = account;
          if (retryRequests.current.has(id)) return;
          const start = version.current.get(id);
          try {
            const value = await readNylasMailSync(id, signal);
            if (!signal.aborted && start === version.current.get(id)) apply(account, value);
          } catch (error: unknown) {
            if (signal.aborted || start !== version.current.get(id)) return;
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
              emitErrorToast(
                `mail-sync:${id}:unavailable`,
                '邮件同步状态异常',
                [account.email, requestStatus].filter(Boolean).join(' · '),
              );
            }
          }
        }),
      );
      inFlight = false;
      if (signal.aborted) return;
      const anyEnabled = accounts.some(({ id }) => latest.current.get(id)?.enabled !== false);
      if (!anyEnabled) return;
      const fast = accounts.some(({ id }) => {
        const status = latest.current.get(id);
        return !status || (status.enabled && (status.state === 'idle' || isSyncInProgress(status)));
      });
      timer = window.setTimeout(poll, fast ? activePollInterval : inactivePollInterval);
    }
    const resume = () => {
      if (document.visibilityState === 'visible') void poll();
    };
    document.addEventListener('visibilitychange', resume);
    void poll();
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [accounts, apply, emitErrorToast, pollRevision, nylasSyncEnabled]);

  useEffect(() => {
    if (!accounts.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let inFlight = false;

    async function checkHealth(): Promise<void> {
      if (inFlight || signal.aborted || document.visibilityState !== 'visible') return;
      window.clearTimeout(timer);
      inFlight = true;
      try {
        const summary = await readNylasMailHealthSummary(signal);
        if (signal.aborted) return;
        for (const item of summary.accounts ?? []) {
          if (!item.connected) {
            emitErrorToast(
              `mail-health:disconnected:${item.accountId}`,
              '邮箱授权已断开',
              `${item.address || item.accountId} · 请前往系统设置重新授权`,
            );
          }
        }
        if (summary.sendFailed7d > 0 || summary.sendUnconfirmed > 0) {
          emitErrorToast(
            `mail-health:send:${summary.sendFailed7d}:${summary.sendUnconfirmed}`,
            '邮件发件存在异常',
            `最近 7 天失败 ${summary.sendFailed7d} 封，待确认 ${summary.sendUnconfirmed} 封`,
          );
        }
        if (summary.webhookErrors7d > 0) {
          emitErrorToast(
            `mail-health:webhook:${summary.webhookErrors7d}`,
            '邮件 Webhook 处理异常',
            `最近 7 天存在 ${summary.webhookErrors7d} 条失败任务`,
          );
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
  }, [accounts, emitErrorToast]);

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
        const value = await (action === 'resync' ? resyncNylasMail : retryNylasMailSync)(
          id,
          controller.signal,
        );
        if (!controller.signal.aborted) {
          apply(account, value);
          if (action === 'resync') {
            setPollRevision((current) => current + 1);
            if (value.requested) notify.success({ event: 'syncCompleted', source: 'sync', title: '已开始重新同步' });
            else notify.info({ source: 'sync', title: value.state === 'failed' ? '同步已暂停，请先重试。' : '同步正在进行中' });
          }
        }
      } catch (error: unknown) {
        if (!controller.signal.aborted) {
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
        retryRequests.current.delete(id);
        if (!controller.signal.aborted) {
          setEntries((current) => ({
            ...current,
            [id]: { ...current[id], pending: false },
          }));
        }
      }
    },
    [accounts, apply],
  );

  return (
    <MailSyncContext.Provider
      value={{ watchAccounts, setQuietHours, entries, retry, resync: (id) => retry(id, 'resync'), sendQueue }}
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
