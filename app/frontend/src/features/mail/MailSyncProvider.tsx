import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { notify } from '@/components/common/notifications';
import { workspaceSettingsPath } from '@/config/page-paths';
import { appQueryClient, getActiveCacheScopeKey, getMemoryCacheScope, queryKeys, subscribeCacheScope } from '@/lib/query-client';
import { desktopPlatform, isDesktopRuntime } from '@/lib/platform';
import { integrationStatuses } from '@/services/integrations/connection-state';
import { createMailSendQueue, type MailSendQueue } from './mail-send-queue';
import { createMailboxPoller } from './mail-sync-poller';
import { createMailSyncMicrobatch } from './mail-sync-microbatch';
import { createMailSyncEntryStore, type MailSyncEntryState } from './mail-sync-entry-store';
export type { MailSyncEntryState } from './mail-sync-entry-store';
import {
  readMailHealthSummary,
  readMailSyncBatch,
  retryMailSync,
  resyncMail,
} from '@/services/integrations/mail';
import {
  isSyncInProgress,
  lastSyncTimestamp,
  mailSyncStatusChanged,
  mailSyncFeedback,
  normalizeMailSyncStatus,
  syncFreshnessAdvanced,
  type MailSyncStatusInput,
  type NormalizedMailSyncStatus,
} from './mail-sync-status';

export interface SyncAccountEntry {
  id: string;
  email?: string | null;
}

interface MailSyncRegistration {
  watchAccounts: (mailboxes: SyncAccountEntry[]) => void;
  setNotificationPolicy: (quiet: boolean, mailbox: string | null) => void;
}

interface MailSyncService {
  scope: string;
  store: ReturnType<typeof createMailSyncEntryStore>;
  retry: (id: string, action?: 'retry' | 'resync') => Promise<void>;
}

// A provider value must not carry polling snapshots. Only consumers observing
// a changed mailbox should render; registration and the global send queue have
// independent lifetimes and do not subscribe to any mailbox status.
const MailSyncRegistrationContext = createContext<MailSyncRegistration | null>(null);
const MailSyncServiceContext = createContext<MailSyncService | null>(null);
const MailSendQueueContext = createContext<MailSendQueue | null>(null);
const activePollInterval = 4_000;
const inactivePollInterval = 30_000;
const healthPollInterval = 120_000;
const seenKey = 'getrich-mail-sync-observed:v2:';
const requestStatus = '暂时无法读取同步进度';
const syncNoticeId = (id: string) => `mail-sync:${id}`;
const disconnectedId = (id: string) => `mail-health:disconnected:${id}`;
const unconfirmedId = 'mail-health:send:unconfirmed';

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
  const [store] = useState(() => createMailSyncEntryStore(scope));
  const resumeMailboxPoll = useRef<(id: string) => void>(() => {});
  const mailSyncEnabled = useSyncExternalStore(
    integrationStatuses.subscribe,
    () => integrationStatuses.getSnapshot().gmail?.data?.syncEnabled,
  );
  const latest = useRef(new Map<string, NormalizedMailSyncStatus>());
  const retryRequests = useRef(new Map<string, AbortController>());
  const version = useRef(new Map<string, number>());
  const notifiedAlerts = useRef(new Map<string, string>());
  const dismissedProgress = useRef(new Set<string>());
  const syncSequence = useRef(0);
  const quietHoursRef = useRef(false);
  const notificationMailbox = useRef<string | null>('all');
  const resumeHealth = useRef<(() => void) | null>(null);

  const setNotificationPolicy = useCallback((quiet: boolean, mailbox: string | null) => {
    quietHoursRef.current = quiet;
    if (notificationMailbox.current === mailbox) return;
    notificationMailbox.current = mailbox;
    if (mailbox !== null) resumeHealth.current?.();
    for (const id of notifiedAlerts.current.keys()) {
      if (mailbox === null || (mailbox !== 'all' && id !== unconfirmedId && id !== disconnectedId(mailbox))) {
        notifiedAlerts.current.delete(id);
        notify.dismiss(id);
      }
    }
    notify.dismissWhere(item => {
      if (item.id === unconfirmedId) return mailbox === null;
      if (item.id.startsWith('mail-health:disconnected:')) return mailbox !== 'all' && item.id !== disconnectedId(mailbox ?? '');
      return item.event === 'syncRunning' && item.id.startsWith('mail-sync:') &&
        mailbox !== 'all' && item.id !== syncNoticeId(mailbox ?? '');
    });
  }, []);

  const dismissAlert = useCallback((id: string) => {
    // The same health card can originate from foreground delivery or a local poll.
    notifiedAlerts.current.delete(id);
    if (notify.has(id)) notify.dismiss(id);
  }, []);

  const emitErrorToast = useCallback(
    (id: string, title: string, description: string) => {
      const previous = notifiedAlerts.current.get(id);
      if (quietHoursRef.current || !document.hasFocus() || previous === description) return;
      notifiedAlerts.current.set(id, description);
      if (!previous && notify.has(id)) return;
      const disconnected = id !== unconfirmedId;
      notify.show({
        id, title, description, source: 'sync', placement: 'corner',
        tone: disconnected ? 'error' : 'warning', event: disconnected ? 'authorizationExpired' : 'mailSendFailed',
        duration: Infinity,
        href: disconnected ? workspaceSettingsPath('mail') : '/app/mail?tab=sent',
        linkLabel: disconnected ? '前往邮箱设置' : '查看发件记录',
      });
    },
    [],
  );

  useLayoutEffect(() => {
    // Scope generations can change while this provider stays mounted.
    sendQueue.deactivate();
    sendQueue.activate();
    for (const id of latest.current.keys()) notify.dismiss(syncNoticeId(id));
    latest.current.clear();
    dismissedProgress.current.clear();
    version.current.clear();
    for (const request of retryRequests.current.values()) request.abort();
    retryRequests.current.clear();
    for (const id of notifiedAlerts.current.keys()) notify.dismiss(id);
    notifiedAlerts.current.clear();
    store.reset(scope);
    setAccounts([]);
  }, [scope, sendQueue, store]);

  const watchAccounts = useCallback((mailboxes: SyncAccountEntry[]) => {
    if (scope !== getMemoryCacheScope()) return;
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

  useEffect(() => {
    const watched = new Set(accounts.map(account => account.id));
    for (const id of latest.current.keys()) {
      if (watched.has(id)) continue;
      latest.current.delete(id);
      dismissedProgress.current.delete(id);
      notify.dismiss(syncNoticeId(id));
      dismissAlert(disconnectedId(id));
    }
    if (!watched.size) dismissAlert(unconfirmedId);
  }, [accounts, dismissAlert]);

  const apply = useCallback(({ id }: SyncAccountEntry, payload: MailSyncStatusInput & { requested?: boolean | null }, manual = false) => {
    if (scope !== getMemoryCacheScope()) return;
    const previous = latest.current.get(id);
    const last = previous ?? previousStatus(id);
    const next = normalizeMailSyncStatus(payload);
    if (!next) {
      store.update(scope, id, (current) => current?.unavailable === requestStatus
        ? current : { ...current, unavailable: requestStatus });
      return;
    }
    // A response lacking the semantic revision cannot reset an already
    // observed revision, e.g. a suspended mailbox's partial status.
    if (next.enabled && last?.enabled && next.dataRevision === null && last.dataRevision !== null) {
      next.dataRevision = last.dataRevision;
    }
    latest.current.set(id, next);
    const key = syncNoticeId(id);
    const running = next.enabled && isSyncInProgress(next);
    const ongoing = previous?.enabled && isSyncInProgress(previous);
    if (manual || !running || !ongoing) dismissedProgress.current.delete(id);
    const hidden = dismissedProgress.current.has(id);
    const selected = notificationMailbox.current === 'all' || notificationMailbox.current === id;
    const focused = selected && !quietHoursRef.current && document.hasFocus() && document.visibilityState === 'visible';
    const resume = running && !hidden && focused && !notify.has(key, 'syncRunning');
    const notice = mailSyncFeedback(previous, next, manual ? payload : undefined, resume);
    const recovered = !notice && next.enabled && (next.state === 'idle' || next.state === 'complete');
    if (notice === 'dismiss' || (recovered && notify.has(key, 'syncFailed'))) {
      notify.dismiss(key);
    } else if (notice) {
      const active = notify.has(key);
      // Absence of a card can mean that this run started in a background tab.
      // Only an explicit dismissal mutes later progress for this run.
      const duplicateFailure = !manual && notice.tone === 'error' && notify.has(key, 'syncFailed');
      const canAnnounce = focused && (!ongoing || resume || notice.tone === 'error');
      if (!duplicateFailure && (manual || active || canAnnounce)) {
        notify.show({
          ...notice, id: key, source: 'sync', placement: 'corner', sequence: ++syncSequence.current,
          onDismiss: notice.event === 'syncRunning' ? () => {
            if (scope === getMemoryCacheScope()) dismissedProgress.current.add(id);
          } : undefined,
          ...(notice.tone === 'error' ? { href: workspaceSettingsPath('mail'), linkLabel: '查看同步状态' } : {}),
        });
      }
    }
    const changed = mailSyncStatusChanged(last, next);
    if (changed) rememberStatus(id, next);
    if (syncFreshnessAdvanced(last, next)) {
      if (isDesktopRuntime()) void desktopPlatform.triggerMailSync(id).catch(() => {});
      // A view can be closed while mail changes. Mark its cached data stale
      // so opening it later isn't dependent on seeing this event personally.
      for (const key of [queryKeys.mail.lists(id), queryKeys.mail.threads(id), queryKeys.mail.totalCount(id), queryKeys.mail.unreadCount(id)]) {
        void appQueryClient.invalidateQueries({ queryKey: key, type: 'inactive', refetchType: 'none' });
      }
    }
    store.update(scope, id, (current) =>
      !changed && current?.status && !current.unavailable ? current : { status: next },
    );
  }, [scope, store]);

  useEffect(() => {
    if (!accounts.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    const batch = createMailSyncMicrobatch({ read: readMailSyncBatch });
    const poller = createMailboxPoller({
      ids: accounts.map(({ id }) => id),
      canPoll: () => !signal.aborted && scope === getMemoryCacheScope() &&
        document.visibilityState === 'visible' && navigator.onLine,
      schedule: (callback, delay) => window.setTimeout(callback, delay),
      cancel: (timer) => window.clearTimeout(timer),
      read: async (id) => {
        const account = accounts.find((entry) => entry.id === id);
        if (!account) return null;
        if (retryRequests.current.has(id)) return activePollInterval;
        const start = version.current.get(id);
        const current = () => !signal.aborted && scope === getMemoryCacheScope() && start === version.current.get(id);
        try {
          const value = await batch.read(id, signal);
          if (current()) apply(account, value);
        } catch (error: unknown) {
          if (current()) {
            const code = typeof error === 'object' && error !== null && 'code' in error
              ? String((error as { code?: unknown }).code) : '';
            if (['mail_not_connected', 'mail_sync_unavailable'].includes(code)) {
              apply(account, { enabled: false });
            } else {
              store.update(scope, id, (entry) => entry?.unavailable === requestStatus
                ? entry : { ...entry, unavailable: requestStatus });
            }
          }
        }
        const status = latest.current.get(id);
        if (status?.enabled === false) return null;
        return !status || isSyncInProgress(status) ? activePollInterval : inactivePollInterval;
      },
    });
    const resume = () => poller.resume();
    resumeMailboxPoll.current = (id) => { void poller.kick(id); };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    poller.resume();
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
      resumeMailboxPoll.current = () => {};
      controller.abort();
      poller.dispose();
      batch.dispose();
    };
  }, [accounts, apply, mailSyncEnabled, scope, store]);

  useEffect(() => {
    if (!accounts.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let inFlight = false;

    async function checkHealth(): Promise<void> {
      if (inFlight || signal.aborted || scope !== getMemoryCacheScope() || document.visibilityState !== 'visible' ||
          !document.hasFocus() || notificationMailbox.current === null) return;
      window.clearTimeout(timer);
      inFlight = true;
      try {
        const summary = await readMailHealthSummary(signal);
        if (signal.aborted || scope !== getMemoryCacheScope()) return;
        const mailbox = notificationMailbox.current;
        if (mailbox === null) return;
        for (const item of summary.accounts ?? []) {
          if (mailbox !== 'all' && item.accountId !== mailbox) continue;
          if (item.connected === false) {
            emitErrorToast(
              disconnectedId(item.accountId),
              '邮箱授权已断开',
              '请前往邮箱设置重新授权。',
            );
          } else if (item.connected === true) {
            dismissAlert(disconnectedId(item.accountId));
          }
        }
        if (summary.sendUnconfirmed > 0) {
          emitErrorToast(
            unconfirmedId,
            '发送结果待核对',
            `有 ${summary.sendUnconfirmed} 封邮件尚未核对，请勿重复发送。`,
          );
        } else {
          dismissAlert(unconfirmedId);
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
    resumeHealth.current = resume;
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    void checkHealth();
    return () => {
      resumeHealth.current = null;
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [accounts, dismissAlert, emitErrorToast, scope]);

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
      if (scope !== getMemoryCacheScope() || !account || retryRequests.current.has(id)) return;
      const controller = new AbortController();
      retryRequests.current.set(id, controller);
      version.current.set(id, (version.current.get(id) ?? 0) + 1);
      store.update(scope, id, (current) => ({ ...current, pending: true, retryError: '' }));
      try {
        const value = await (action === 'resync' ? resyncMail : retryMailSync)(
          id,
          controller.signal,
        );
        if (!controller.signal.aborted && scope === getMemoryCacheScope()) {
          apply(account, value, true);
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
          const retryError = code === 'mail_sync_unavailable' ? '后台同步已关闭。'
            : code === 'mail_not_connected' ? '请检查邮箱授权。'
            : '未能确认同步请求，请稍后查看同步状态。';
          store.update(scope, id, (current) => ({ ...current, retryError }));
          notify.error({
            id: syncNoticeId(id), event: 'syncFailed', source: 'sync', sequence: ++syncSequence.current,
            title: action === 'resync' ? '未能启动邮件同步' : '未能重试邮件同步', description: retryError,
          });
        }
      } finally {
        if (retryRequests.current.get(id) === controller) retryRequests.current.delete(id);
        if (!controller.signal.aborted && scope === getMemoryCacheScope()) {
          store.update(scope, id, (current) =>
            current?.pending === false ? current : { ...current, pending: false });
          resumeMailboxPoll.current(id);
        }
      }
    },
    [accounts, apply, scope, store],
  );

  const registration = useMemo(() => ({ watchAccounts, setNotificationPolicy }), [watchAccounts, setNotificationPolicy]);
  const service = useMemo(() => ({ scope, store, retry }), [scope, store, retry]);
  return (
    <MailSendQueueContext.Provider value={sendQueue}>
      <MailSyncRegistrationContext.Provider value={registration}>
        <MailSyncServiceContext.Provider value={service}>
          {children}
        </MailSyncServiceContext.Provider>
      </MailSyncRegistrationContext.Provider>
    </MailSendQueueContext.Provider>
  );
}

export function useMailSendQueue(): MailSendQueue {
  const queue = useContext(MailSendQueueContext);
  if (!queue) throw new Error('useMailSendQueue must be used within MailSyncProvider');
  return queue;
}

export function useWatchMailSyncAccounts(
  accounts: SyncAccountEntry[] | null | undefined,
  quietHours?: boolean,
  mailbox: string | null = 'all',
): void {
  const { watchAccounts, setNotificationPolicy } = useContext(MailSyncRegistrationContext) ?? {};
  useEffect(() => {
    if (Array.isArray(accounts)) watchAccounts?.(accounts);
  }, [accounts, watchAccounts]);
  useLayoutEffect(() => {
    if (typeof quietHours === 'boolean') setNotificationPolicy?.(quietHours, mailbox);
  }, [quietHours, mailbox, setNotificationPolicy]);
}

export function useMailSyncStatus(accountId: string) {
  const service = useContext(MailSyncServiceContext);
  const subscribe = useCallback((listener: () => void) =>
    service?.store.subscribe(accountId, listener) ?? (() => {}), [service?.store, accountId]);
  const snapshot = useCallback(() =>
    service?.store.snapshot(service.scope, accountId), [service?.store, service?.scope, accountId]);
  const entry = useSyncExternalStore(subscribe, snapshot);
  const retry = useCallback(() => service?.retry(accountId), [service?.retry, accountId]);
  const resync = useCallback(() => service?.retry(accountId, 'resync'), [service?.retry, accountId]);
  return useMemo(() => ({ ...entry, retry, resync }), [entry, retry, resync]);
}

/** Select a primitive snapshot so progress/error fields cannot rerender
 * a consumer interested only in authoritative archive freshness. */
function useMailSyncSelector<T extends string | null>(accountId: string, select: (entry: MailSyncEntryState | undefined) => T): T {
  const service = useContext(MailSyncServiceContext);
  const subscribe = useCallback((listener: () => void) =>
    service?.store.subscribe(accountId, listener) ?? (() => {}), [service?.store, accountId]);
  const snapshot = useCallback(() => select(service?.store.snapshot(service.scope, accountId)),
    [service?.store, service?.scope, accountId, select]);
  return useSyncExternalStore(subscribe, snapshot);
}

const selectCompletedAt = (entry: MailSyncEntryState | undefined) =>
  entry?.status?.enabled ? entry.status.lastCompletedAt : null;

export function useMailLastCompletedAt(accountId: string): string | null {
  return useMailSyncSelector(accountId, selectCompletedAt);
}

const selectReaderMarker = (entry: MailSyncEntryState | undefined): string => {
  const status = entry?.status;
  return status?.enabled
    ? JSON.stringify([status.dataRevision ?? status.processedHistoryId ?? lastSyncTimestamp(status),
        status.dataRevision === null ? status.unresolvedBadMessages : null,
        status.dataRevision === null ? status.lastCompletedAt : null])
    : '';
};

/** Reader revalidation compares the last authoritative observation on a
 * semantic change. Reading the full status on demand avoids progress commits. */
export function useMailReaderSyncStatus(accountId: string) {
  const service = useContext(MailSyncServiceContext);
  const marker = useMailSyncSelector(accountId, selectReaderMarker);
  const readStatus = useCallback(() => service?.store.snapshot(service.scope, accountId)?.status,
    [service?.store, service?.scope, accountId]);
  return { marker, readStatus };
}
